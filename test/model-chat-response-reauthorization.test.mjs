import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

function fixture(fetcher) {
  const access = { credential: true, group: true }
  let state = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [{ id: 'source', name: 'Fixture', provider: 'openai-compatible', enabled: true,
      baseUrl: 'https://example.invalid/v1/', credential: 'synthetic', models: ['model'], capabilities: ['chat'] }],
    keys: [{ id: 'key', ownerId: 'user', name: 'Fixture', enabled: true, models: null,
      quotaTokens: null, usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: false }],
    accounts: [{ userId: 'user', enabled: true, models: null, scopeIds: [], period: 'lifetime', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    modelScopes: [{ id: 'scope', groupIds: ['group'], items: [{ sourceId: 'source', model: 'model' }] }],
    modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const credentials = { resolve() {
    if (!access.credential) return null
    return { type: 'model-api', issuer: 'model-services', id: 'key', resourceId: 'key', subjectId: 'user',
      name: 'Fixture', disabled: false, revokedAt: null, expiresAt: null,
      subject: { id: 'user', kind: 'user', permissions: [], groupIds: access.group ? ['group'] : [] } }
  }, get() { return null }, recordUsage() {} }
  const pluginState = { read: () => structuredClone(state), update: fn => {
    const next = structuredClone(state), result = fn(next); state = next; return result
  } }
  const routes = new Map()
  const ctx = { credentials, pluginState, route: (path, _options, handler) => routes.set(path, handler),
    effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true, fetcher: (...args) => fetcher(access, ...args) })
  const call = stream => routes.get('v1/chat/completions')({ bearerToken: 'synthetic' }, {
    input: { model: 'model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream },
    signal: new AbortController().signal,
  })
  return { access, call, state: () => state }
}

for (const revoked of ['credential', 'group']) {
  test(`Chat withholds non-stream result after ${revoked} changes while retaining measured usage`, async () => {
    const f = fixture(async access => {
      access[revoked] = false
      return Response.json({ choices: [{ message: { content: 'PRIVATE' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    })
    const response = await f.call(false)
    assert.ok([401, 403].includes(response.status))
    assert.equal(response.choices, undefined)
    assert.equal(f.state().records[0].status, 'completed')
    assert.equal(f.state().accounts[0].periods.lifetime.usedTokens, 2)
  })
}

test('Chat cancels a not-yet-returned stream after access changes', async () => {
  let canceled = false
  const f = fixture(async access => {
    access.credential = false
    return new Response(new ReadableStream({ cancel() { canceled = true } }), { status: 200 })
  })
  const response = await f.call(true)
  assert.equal(response.status, 401)
  assert.equal(canceled, true)
  assert.equal(f.state().records[0].status, 'unknown')
})

test('Chat stops an ongoing stream after access changes and retains an uncertain reservation', async () => {
  let controller, canceled = false
  const f = fixture(async () => new Response(new ReadableStream({
    start(value) { controller = value; value.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n')) },
    cancel() { canceled = true },
  }), { status: 200 }))
  const response = await f.call(true)
  assert.equal(response.status, 200)
  const iterator = response.body[Symbol.asyncIterator]()
  assert.match((await iterator.next()).value.toString(), /choices/)
  f.access.group = false
  controller.enqueue(new TextEncoder().encode('data: PRIVATE\n\n'))
  await assert.rejects(iterator.next())
  assert.equal(canceled, true)
  assert.equal(f.state().records[0].status, 'unknown')
})
