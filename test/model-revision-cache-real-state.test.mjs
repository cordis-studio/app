import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPluginState } from '../src/plugin-state.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

for (const revoke of ['scope', 'account']) {
  test(`a second SQLite connection revokes ${revoke} during central resolution`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'model-revision-auth-'))
    const first = await openPluginState(directory), second = await openPluginState(directory)
    t.after(async () => { first.close(); second.close(); await rm(directory, { recursive: true, force: true }) })
    const state = first.forPlugin('model-services'), concurrent = second.forPlugin('model-services')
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
    let hook, calls = 0, controller, canceled = false
    const credentials = { resolve() {
      calls++
      if (hook) { const invoke = hook; hook = null; invoke() }
      return { type: 'model-api', issuer: 'model-services', id: 'key', resourceId: 'key', subjectId: 'user', name: 'Fixture',
        disabled: false, revokedAt: null, expiresAt: null,
        subject: { id: 'user', kind: 'user', permissions: [], groupIds: ['group'] } }
    }, get: () => null, recordUsage() {} }
    const routes = new Map(), ctx = { credentials, pluginState: state, route: (path, _options, handler) => routes.set(path, handler),
      effect: () => {}, respond: (status, body) => ({ status, body }) }
    registerModelGateway(ctx, { isActiveUser: () => true,
      fetcher: async () => new Response(new ReadableStream({ start(value) { controller = value }, cancel() { canceled = true } }), { status: 200 }) })
    const response = await routes.get('v1/chat/completions')({ bearerToken: 'synthetic' }, {
      input: { model: 'model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream: true },
      signal: new AbortController().signal })
    assert.equal(response.status, 200)
    const iterator = response.body[Symbol.asyncIterator](), beforeCalls = calls, beforeRevision = state.revision()
    hook = () => concurrent.update(root => {
      if (revoke === 'scope') root.modelScopes[0].groupIds = []
      else root.accounts[0].enabled = false
    })
    controller.enqueue(new TextEncoder().encode('data: PRIVATE\n\n'))
    await assert.rejects(iterator.next())
    assert.notEqual(state.revision(), beforeRevision)
    assert.ok(calls >= beforeCalls + 2)
    assert.equal(canceled, true)
    assert.equal(state.read().records[0].status, 'unknown')
  })
}
