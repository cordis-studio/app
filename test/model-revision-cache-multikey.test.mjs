import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

test('four interleaved keys reuse policies, a fifth evicts, and each chunk resolves centrally', async () => {
  let state = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [{ id: 'source', name: 'Fixture', provider: 'openai-compatible', enabled: true,
      baseUrl: 'https://example.invalid/v1/', credential: 'synthetic', models: ['model'], capabilities: ['chat'] }],
    keys: Array.from({ length: 5 }, (_, index) => ({ id: `key${index}`, ownerId: 'user', name: `Key ${index}`, enabled: true,
      models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: false })),
    accounts: [{ userId: 'user', enabled: true, models: null, scopeIds: [], period: 'lifetime', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    modelScopes: [{ id: 'scope', groupIds: ['group'], items: [{ sourceId: 'source', model: 'model' }] }],
    modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  let revision = 0, resolutions = 0
  const pluginState = { read: () => structuredClone(state), revision: () => String(revision),
    readWithRevision: () => ({ state: structuredClone(state), revision: String(revision) }),
    update(fn) { const next = structuredClone(state), result = fn(next); state = next; revision++; return result } }
  const credentials = { resolve(_type, token) {
    resolutions++
    if (!/^key[0-4]$/.test(token)) return null
    return { type: 'model-api', issuer: 'model-services', id: token, resourceId: token, subjectId: 'user',
      disabled: false, revokedAt: null, expiresAt: null, subject: { id: 'user', kind: 'user', permissions: [], groupIds: ['group'] } }
  }, get: () => null, recordUsage() {} }
  const routes = new Map(), controllers = [], ctx = { credentials, pluginState,
    route: (path, _options, handler) => routes.set(path, handler), effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true, fetcher: async () => new Response(new ReadableStream({
    start(controller) { controllers.push(controller) },
  }), { status: 200 }) })
  const original = Intl.DateTimeFormat
  let compilations = 0
  Intl.DateTimeFormat = function (...args) { compilations++; return new original(...args) }
  try {
    const iterators = []
    for (let index = 0; index < 5; index++) {
      const response = await routes.get('v1/chat/completions')({ bearerToken: `key${index}` }, {
        input: { model: 'model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream: true },
        signal: new AbortController().signal })
      assert.equal(response.status, 200)
      iterators.push(response.body[Symbol.asyncIterator]())
    }
    const emit = async index => {
      controllers[index].enqueue(new TextEncoder().encode('data: ok\n\n'))
      assert.match((await iterators[index].next()).value.toString(), /ok/)
    }
    for (let index = 0; index < 4; index++) await emit(index)
    const warm = compilations, calls = resolutions
    for (let index = 0; index < 4; index++) await emit(index)
    assert.equal(compilations, warm)
    assert.ok(resolutions >= calls + 4)
    await emit(4)
    const withFifth = compilations
    await emit(0)
    assert.ok(compilations > withFifth)
    for (let index = 0; index < 5; index++) { controllers[index].close(); await iterators[index].next() }
  } finally { Intl.DateTimeFormat = original }
})
