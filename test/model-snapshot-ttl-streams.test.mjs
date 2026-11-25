import test from 'node:test'
import assert from 'node:assert/strict'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

async function fleet() {
  let value = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [{ id: 'source', name: 'Fixture', provider: 'openai-compatible', enabled: true,
      baseUrl: 'https://example.invalid/v1/', credential: 'synthetic', models: ['model'], capabilities: ['chat'] }],
    keys: Array.from({ length: 4 }, (_, index) => ({ id: `key${index}`, ownerId: 'user', name: `Key ${index}`, enabled: true,
      models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: false })),
    accounts: [{ userId: 'user', enabled: true, models: null, scopeIds: [], period: 'lifetime', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    modelScopes: [{ id: 'scope', groupIds: ['group'], items: [{ sourceId: 'source', model: 'model' }] }],
    modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  let clock = 0, revision = 0, snapshotReads = 0, centralResolves = 0, revisionError = false, centralError = false, groupActive = true
  const pluginState = { read: () => structuredClone(value), revision() { if (revisionError) throw new Error('offline'); return String(revision) },
    readWithRevision() { snapshotReads++; return { state: structuredClone(value), revision: String(revision) } },
    update(fn) { const draft = structuredClone(value), result = fn(draft); value = draft; revision++; return result } }
  const credentials = { resolve(_type, token) {
    centralResolves++
    if (centralError) throw new Error('offline')
    if (!/^key[0-3]$/.test(token)) return null
    return { type: 'model-api', issuer: 'model-services', id: token, resourceId: token, subjectId: 'user',
      disabled: false, revokedAt: null, expiresAt: null,
      subject: { id: 'user', kind: 'user', permissions: [], groupIds: groupActive ? ['group'] : [] } }
  }, get: () => null, recordUsage() {} }
  const routes = new Map(), controllers = [], ctx = { credentials, pluginState,
    route: (path, _options, handler) => routes.set(path, handler), effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { authorizationNow: () => clock, isActiveUser: () => true,
    fetcher: async () => new Response(new ReadableStream({ start(controller) { controllers.push(controller) } }), { status: 200 }) })
  const iterators = []
  for (let index = 0; index < 4; index++) {
    const response = await routes.get('v1/chat/completions')({ bearerToken: `key${index}` }, {
      input: { model: 'model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream: true },
      signal: new AbortController().signal })
    assert.equal(response.status, 200)
    iterators.push(response.body[Symbol.asyncIterator]())
  }
  const emit = async (index, data = 'ok') => {
    controllers[index].enqueue(new TextEncoder().encode(`data: ${data}\n\n`))
    return iterators[index].next()
  }
  return { emit, iterators, controllers, pluginState, time: value => { clock = value }, group: value => { groupActive = value },
    offlineRevision: () => { revisionError = true }, offlineCentral: () => { centralError = true },
    stats: () => ({ snapshotReads, centralResolves, value }) }
}

async function stopOthers(f, excluded = -1) {
  for (let i = 0; i < 4; i++) if (i !== excluded) {
    try { await f.iterators[i].return() } catch { /* ignore cleanup failure */ }
  }
}

test('four interleaved streams share one timed full read and retain compiled policies', async () => {
  const original = Intl.DateTimeFormat
  let compilations = 0
  Intl.DateTimeFormat = function (...args) { compilations++; return new original(...args) }
  try {
    const f = await fleet(), initial = f.stats()
    f.time(999)
    for (let i = 0; i < 4; i++) assert.match((await f.emit(i)).value.toString(), /ok/)
    const warm = compilations
    assert.equal(f.stats().snapshotReads, initial.snapshotReads)
    f.time(1000)
    for (let i = 0; i < 4; i++) assert.match((await f.emit(i)).value.toString(), /ok/)
    assert.equal(f.stats().snapshotReads, initial.snapshotReads + 1)
    assert.equal(compilations, warm)
    assert.ok(f.stats().centralResolves >= initial.centralResolves + 8)
    await stopOthers(f)
  } finally { Intl.DateTimeFormat = original }
})

for (const kind of ['group', 'account', 'revision', 'central']) {
  test(`an active stream rejects ${kind} changes before the one-second deadline`, async () => {
    const f = await fleet()
    f.time(100)
    if (kind === 'group') f.group(false)
    if (kind === 'account') f.pluginState.update(root => { root.accounts[0].enabled = false })
    if (kind === 'revision') f.offlineRevision()
    if (kind === 'central') f.offlineCentral()
    await assert.rejects(f.emit(0, 'PRIVATE'))
    await stopOthers(f, 0)
  })
}
