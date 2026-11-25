import test from 'node:test'
import assert from 'node:assert/strict'
import { registerGatewayExtras } from './gateway-extra.js'

class GatewayError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code } }
const fail = (status, code) => { throw new GatewayError(status, code) }

function fixture() {
  const routes = new Map(), ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler) }
  const state = { credential: true, group: true, canceled: false, settled: 0 }
  const source = { id: 'src', enabled: true, provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1/', credential: 'synthetic' }
  const root = { upstreams: [source], jobs: [], accounts: [], records: [{ id: 'record', status: 'pending' }] }
  const h = { GatewayError, fail, send: (status, body) => ({ status, body }), errorPayload: code => ({ code }),
    read: () => root, update: fn => fn(root), requireKey: () => state.credential ? { id: 'key', ownerId: 'user' } : fail(401, 'invalid_api_key'),
    modelAllowed: () => state.group, sourceAllowed: () => state.group, sourceSupports: () => true,
    reserveRequest: (draft, token, spec) => {
      if (spec.sourceFilter && !spec.sourceFilter(source)) fail(403, 'model_forbidden')
      return { source: { ...source }, recordId: 'record', keyId: 'key', ownerId: 'user', upstreamModel: spec.model }
    },
    requestHeaders: () => ({}), active: new AbortController(), mutation: fn => fn, checkManager: () => {}, fishMcpAuth: {},
    routingKey: () => 'src', resolveModel: (_root, model) => ({ model }), estimateTokens: () => 1,
    usageFrom: () => null, applyUsage: (_root, row) => { row.status = 'completed' },
    settleMedia: () => { state.settled++ },
    asUnknown: (draft, id) => { const row = draft.records.find(item => item.id === id); if (row?.status === 'pending') row.status = 'unknown' },
    ledger: () => ({}), maxRequestBytes: 65536,
    readResponse: async () => ({ results: [{ title: 'PRIVATE', url: 'https://example.invalid/private' }] }),
    fetcher: async () => ({ ok: true, headers: new Headers(), body: new ReadableStream({ cancel() { state.canceled = true } }) }),
  }
  return { state, source, root, h, routes, register: () => registerGatewayExtras(ctx, h) }
}
function bridgeRequest() {
  const input = { capability: 'web_search', model: 'deepseek-tool-search', input: { query: 'hello' } }
  return { bearerToken: 'synthetic', headers: { 'content-type': 'application/json' },
    body: (async function * () { yield Buffer.from(JSON.stringify(input)) })() }
}

for (const revoked of ['credential', 'group']) {
  test(`DeepSeek search does not return JSON after ${revoked} revocation`, async () => {
    const f = fixture()
    f.h.readResponse = async () => { f.state[revoked] = false; return { results: [{ title: 'PRIVATE' }] } }
    f.register()
    const result = await f.routes.get('POST v1/deepseek/search')({ bearerToken: 'synthetic', url: '/', headers: {} },
      { input: { query: 'hello' }, signal: new AbortController().signal })
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(result.results, undefined)
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.state.settled, 1)
  })
  test(`Bridge search does not return JSON after ${revoked} revocation`, async () => {
    const f = fixture()
    f.h.readResponse = async () => { f.state[revoked] = false; return { results: [{ title: 'PRIVATE', url: 'https://example.invalid' }] } }
    f.register()
    const result = await f.routes.get('POST v1/bridge')(bridgeRequest(), { signal: new AbortController().signal })
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(result.results, undefined)
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.state.settled, 1)
  })
  test(`DeepSeek TTS cancels an unreturned stream after ${revoked} revocation`, async () => {
    const f = fixture()
    f.h.fetcher = async () => {
      f.state[revoked] = false
      return { ok: true, body: new ReadableStream({ cancel() { f.state.canceled = true } }) }
    }
    f.register()
    const result = await f.routes.get('POST v1/deepseek/tts')({ bearerToken: 'synthetic', url: '/', headers: {} },
      { input: { text: 'hello' }, signal: new AbortController().signal })
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(f.state.canceled, true)
    assert.equal(f.root.records[0].status, 'unknown')
  })
}

test('DeepSeek multipart upload stops before forwarding a chunk after revocation', async () => {
  const f = fixture(), sent = []
  f.h.fetcher = async (_url, options) => {
    for await (const chunk of options.body) sent.push(chunk.toString())
    return { ok: true }
  }
  f.register()
  const request = { bearerToken: 'synthetic', url: '/', headers: { 'content-type': 'multipart/form-data; boundary=synthetic' },
    body: (async function * () { yield Buffer.from('FIRST'); f.state.group = false; yield Buffer.from('SECRET') })() }
  const result = await f.routes.get('POST v1/deepseek/ocr')(request, { signal: new AbortController().signal })
  assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
  assert.deepEqual(sent, ['FIRST'])
  assert.equal(f.root.records[0].status, 'unknown')
})

test('DeepSeek TTS stops before a second chunk after revocation and retains uncertain accounting', async () => {
  const f = fixture()
  let controller
  f.h.fetcher = async () => ({ ok: true, body: new ReadableStream({ start(value) { controller = value; value.enqueue(Buffer.from('FIRST')) },
    cancel() { f.state.canceled = true } }) })
  f.register()
  const result = await f.routes.get('POST v1/deepseek/tts')({ bearerToken: 'synthetic', url: '/', headers: {} },
    { input: { text: 'hello' }, signal: new AbortController().signal })
  assert.equal(result.status, 200)
  const seen = []
  let denied
  try {
    for await (const chunk of result.body) {
      seen.push(chunk.toString())
      f.state.group = false
      controller.enqueue(Buffer.from('SECRET'))
      controller.close()
    }
  } catch (error) { denied = error }
  assert.ok(denied)
  assert.deepEqual(seen, ['FIRST'])
  assert.equal(f.root.records[0].status, 'unknown')
})

test('Bridge returns search results for an active credential and scope', async () => {
  const f = fixture()
  f.register()
  const result = await f.routes.get('POST v1/bridge')(bridgeRequest(), { signal: new AbortController().signal })
  assert.equal(result.results[0].title, 'PRIVATE')
  assert.equal(f.root.records[0].status, 'completed')
})
