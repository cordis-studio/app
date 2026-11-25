import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openPluginState } from '../src/plugin-state.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

test('ciphertext corruption without a revision change stops a stream at its next timed full validation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'model-snapshot-corruption-'))
  const store = await openPluginState(directory), state = store.forPlugin('model-services')
  const raw = new DatabaseSync(join(directory, 'plugin-state', 'state.sqlite'))
  t.after(async () => { raw.close(); store.close(); await rm(directory, { recursive: true, force: true }) })
  state.update(root => Object.assign(root, { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [{ id: 'source', name: 'Fixture', provider: 'openai-compatible', enabled: true,
      baseUrl: 'https://example.invalid/v1/', credential: 'synthetic', models: ['model'], capabilities: ['chat'] }],
    keys: [{ id: 'key', ownerId: 'user', name: 'Fixture', enabled: true, models: null,
      quotaTokens: null, usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: false }],
    accounts: [{ userId: 'user', enabled: true, models: null, scopeIds: [], period: 'lifetime', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    modelScopes: [{ id: 'scope', groupIds: ['group'], items: [{ sourceId: 'source', model: 'model' }] }],
    modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }))
  let clock = 0, controller, canceled = false
  const credentials = { resolve() {
    return { type: 'model-api', issuer: 'model-services', id: 'key', resourceId: 'key', subjectId: 'user', name: 'Fixture',
      disabled: false, revokedAt: null, expiresAt: null,
      subject: { id: 'user', kind: 'user', permissions: [], groupIds: ['group'] } }
  }, get: () => null, recordUsage() {} }
  const routes = new Map(), ctx = { credentials, pluginState: state, route: (path, _options, handler) => routes.set(path, handler),
    effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true, authorizationNow: () => clock,
    fetcher: async () => new Response(new ReadableStream({ start(value) { controller = value }, cancel() { canceled = true } }), { status: 200 }) })
  const response = await routes.get('v1/chat/completions')({ bearerToken: 'synthetic' }, {
    input: { model: 'model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream: true },
    signal: new AbortController().signal })
  assert.equal(response.status, 200)
  const iterator = response.body[Symbol.asyncIterator]()
  controller.enqueue(new TextEncoder().encode('data: FIRST\n\n'))
  assert.match((await iterator.next()).value.toString(), /FIRST/)
  const beforeRevision = state.revision()
  const row = raw.prepare('SELECT value FROM plugin_state WHERE id = ?').get('model-services')
  const original = Buffer.from(row.value), damaged = Buffer.from(original)
  damaged[0] ^= 1
  raw.prepare('UPDATE plugin_state SET value = ? WHERE id = ?').run(damaged, 'model-services')
  assert.equal(state.revision(), beforeRevision)
  clock = 999
  controller.enqueue(new TextEncoder().encode('data: BEFORE_DEADLINE\n\n'))
  assert.match((await iterator.next()).value.toString(), /BEFORE_DEADLINE/)
  clock = 1000
  controller.enqueue(new TextEncoder().encode('data: MUST_NOT_ESCAPE\n\n'))
  await assert.rejects(iterator.next())
  assert.equal(canceled, true)
  assert.equal(state.revision(), beforeRevision)
  raw.prepare('UPDATE plugin_state SET value = ? WHERE id = ?').run(original, 'model-services')
  // The damaged row prevented settlement; the original reservation remains.
  assert.equal(state.read().records[0].status, 'pending')
})
