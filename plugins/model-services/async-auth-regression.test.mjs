import test from 'node:test'
import assert from 'node:assert/strict'
import { registerGatewayExtras } from './gateway-extra.js'
import { createFishMcpTranscriber } from './fish-mcp-transcription.js'

class GatewayError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code }
}
const fail = (status, code) => { throw new GatewayError(status, code) }

function transcriptionFixture() {
  const state = { credential: true, group: true, calls: 0 }
  const source = { id: 'fish', fishMcpConnectionId: 'connection', fishAsrModels: [{ id: 'asr', upstream: 'standard' }] }
  const root = { upstreams: [source], records: [{ id: 'record', status: 'pending' }],
    fishMcpAuth: { connections: [{ id: 'connection', status: 'ready', grantId: 'grant' }] } }
  const h = {
    read: () => root, update: fn => fn(root),
    reserveRequest: (draft, token, spec) => { spec.prepareSource(source, draft); return { source, recordId: 'record', upstreamModel: 'asr' } },
    requireKey: () => state.credential ? { id: 'key' } : fail(401, 'invalid_api_key'),
    modelAllowed: () => state.group, sourceAllowed: () => state.group, sourceSupports: () => true,
    resolveModel: () => ({ model: 'asr' }), fishMcpAuth: { token: async () => 'synthetic' },
    active: new AbortController(), fail, ledger: () => ({}), settleMedia: () => { state.calls++ },
    asUnknown: (draft, id) => { const row = draft.records.find(item => item.id === id); if (row?.status === 'pending') row.status = 'unknown' },
    send: (status, body) => ({ status, body }), errorPayload: code => ({ code }),
    publicError: error => ({ status: error.status ?? 500, code: error.code }),
  }
  const client = {
    listTools: async () => ({ tools: [{ name: 'speech_to_text', inputSchema: { properties: { model: { enum: ['standard'] } } } }] }),
    callTool: async () => ({ structuredContent: { text: 'PRIVATE TRANSCRIPT' } }), close: async () => {},
  }
  h.openFishClient = async () => client
  return { state, root, client, run: () => createFishMcpTranscriber(h)(
    { bearerToken: 'synthetic' }, { signal: new AbortController().signal }, { model: 'asr', audioUrl: 'https://example.invalid/audio' }) }
}

for (const revoked of ['credential', 'group']) {
  test(`Fish transcription retains settlement but does not return text after ${revoked} revocation`, async () => {
    const f = transcriptionFixture()
    f.client.callTool = async () => { f.state[revoked] = false; return { structuredContent: { text: 'PRIVATE TRANSCRIPT' } } }
    const result = await f.run()
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(result.text, undefined)
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.state.calls, 1)
  })
}

test('Fish transcription returns text with active credential and scope', async () => {
  const f = transcriptionFixture()
  assert.equal((await f.run()).text, 'PRIVATE TRANSCRIPT')
  assert.equal(f.root.records[0].status, 'completed')
})

function videoFixture() {
  const routes = new Map(), ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler) }
  const state = { credential: true, group: true, canceled: false }
  const source = { id: 'src', enabled: true, provider: 'openai-compatible', baseUrl: 'https://example.invalid/v1/', credential: 'synthetic' }
  const root = { jobs: [{ id: 'job', upstreamId: 'up', keyId: 'key', ownerId: 'user', sourceId: 'src', model: 'model',
    recordId: 'record', status: 'running', accountPeriod: 'period', accountedSeconds: 2 }],
    upstreams: [source], accounts: [{ userId: 'user' }], records: [{ id: 'record', videoSeconds: 2 }] }
  const totals = { videoSeconds: 2 }
  const h = { GatewayError, fail, send: (status, body) => ({ status, body }), errorPayload: code => ({ code }),
    read: () => root, update: fn => fn(root), requireKey: () => state.credential ? { id: 'key', ownerId: 'user' } : fail(401, 'invalid_api_key'),
    modelAllowed: () => state.group, sourceAllowed: () => state.group, sourceSupports: () => true,
    requestHeaders: () => ({}), active: new AbortController(), mutation: fn => fn, checkManager: () => {}, fishMcpAuth: {},
    routingKey: () => '', resolveModel: () => ({}), ledger: () => totals, maxRequestBytes: 1024,
    readResponse: async () => ({ status: 'completed', seconds: 8, sensitive: 'PRIVATE METADATA' }),
  }
  h.response = () => ({ ok: true, headers: new Headers({ 'content-type': 'video/mp4' }), body: new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('PRIVATE VIDEO')); controller.close() },
    cancel() { state.canceled = true },
  }) })
  h.fetcher = async () => h.response()
  function register() { registerGatewayExtras(ctx, h) }
  function call(suffix) { return routes.get(`GET v1/videos/:id${suffix}`)(
    { bearerToken: 'synthetic' }, { params: { id: 'job' }, signal: new AbortController().signal }) }
  return { routes, state, root, source, totals, h, register, call }
}

for (const revoked of ['credential', 'group']) {
  test(`video content cancels upstream stream when ${revoked} is revoked during fetch`, async () => {
    const f = videoFixture()
    f.h.fetcher = async () => { f.state[revoked] = false; return f.h.response() }
    f.register()
    const result = await f.call('/content')
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(f.state.canceled, true)
  })
  test(`video status withholds metadata after ${revoked} revocation while preserving usage`, async () => {
    const f = videoFixture()
    f.h.readResponse = async () => { f.state[revoked] = false; return { status: 'completed', seconds: 8, sensitive: 'PRIVATE METADATA' } }
    f.register()
    const result = await f.call('')
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(result.sensitive, undefined)
    assert.equal(f.root.jobs[0].status, 'completed')
    assert.equal(f.root.records[0].videoSeconds, 8)
    assert.equal(f.totals.videoSeconds, 8)
  })
}

test('video content cancels if the source credentials change while fetching', async () => {
  const f = videoFixture()
  f.h.fetcher = async () => { f.source.credential = 'different'; return f.h.response() }
  f.register()
  const result = await f.call('/content')
  assert.equal(result.status, 409)
  assert.equal(f.state.canceled, true)
})

test('active video scope permits streaming and status while retaining accounting', async () => {
  const f = videoFixture()
  f.register()
  const content = await f.call('/content')
  let bytes = ''
  for await (const chunk of content.body) bytes += chunk.toString()
  assert.equal(content.status, 200)
  assert.equal(bytes, 'PRIVATE VIDEO')
  assert.equal(f.state.canceled, false)
  const status = await f.call('')
  assert.equal(status.id, 'job')
  assert.equal(status.sensitive, 'PRIVATE METADATA')
  assert.equal(f.totals.videoSeconds, 8)
})

function generationFixture() {
  const routes = new Map(), ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler) }
  const state = { credential: true, group: true, canceled: false, settled: 0 }
  const source = { id: 'src', enabled: true, provider: 'openai-compatible', baseUrl: 'https://example.invalid/v1/', credential: 'synthetic' }
  const root = { upstreams: [source], jobs: [], accounts: [], records: [{ id: 'record', status: 'pending' }] }
  const h = { GatewayError, fail, send: (status, body) => ({ status, body }), errorPayload: code => ({ code }),
    read: () => root, update: fn => fn(root), requireKey: () => state.credential ? { id: 'key', ownerId: 'user' } : fail(401, 'invalid_api_key'),
    modelAllowed: () => state.group, sourceAllowed: () => state.group, sourceSupports: () => true,
    reserveRequest: (draft, token, spec) => { spec.prepareSource?.(source, draft, { id: 'key', ownerId: 'user' }, 'model');
      return { source: { ...source }, recordId: 'record', keyId: 'key', ownerId: 'user', upstreamModel: 'model' } },
    requestHeaders: () => ({}), active: new AbortController(), mutation: fn => fn, checkManager: () => {}, fishMcpAuth: {},
    routingKey: () => 'src', resolveModel: () => ({ model: 'model', routingKey: null }), estimateTokens: () => 1,
    usageFrom: () => ({ promptTokens: 0, completionTokens: 1, totalTokens: 1 }),
    applyUsage: (_root, row) => { row.status = 'completed' }, settleMedia: () => { state.settled++ },
    asUnknown: (draft, id) => { const row = draft.records.find(item => item.id === id); if (row?.status === 'pending') row.status = 'unknown' },
    ledger: () => ({}), maxRequestBytes: 1024,
    readResponse: async () => ({ data: [{ url: 'https://example.invalid/private' }] }),
    fetcher: async () => ({ ok: true, headers: new Headers(), body: new ReadableStream({ cancel() { state.canceled = true } }) }),
  }
  return { state, source, root, h, routes, register: () => registerGatewayExtras(ctx, h) }
}

for (const revoked of ['credential', 'group']) {
  test(`image JSON is withheld after ${revoked} revocation and usage stays settled`, async () => {
    const f = generationFixture()
    f.h.readResponse = async () => { f.state[revoked] = false; return { data: [{ url: 'https://example.invalid/private' }] } }
    f.register()
    const result = await f.routes.get('POST v1/images/generations')({ bearerToken: 'synthetic', headers: {} },
      { input: { model: 'model', prompt: 'test' }, signal: new AbortController().signal })
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(result.data, undefined)
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.state.settled, 1)
  })
  test(`audio stream is canceled before returning when ${revoked} was revoked during fetch`, async () => {
    const f = generationFixture()
    f.h.fetcher = async () => {
      f.state[revoked] = false
      return { ok: true, headers: new Headers({ 'content-type': 'audio/mpeg' }),
        body: new ReadableStream({ cancel() { f.state.canceled = true } }) }
    }
    f.register()
    const result = await f.routes.get('POST v1/audio/speech')({ bearerToken: 'synthetic', headers: {} },
      { input: { model: 'model', input: 'private input' }, signal: new AbortController().signal })
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(f.state.canceled, true)
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.state.settled, 1)
  })
}

test('a source credential change during image generation denies its output after settling', async () => {
  const f = generationFixture()
  f.h.readResponse = async () => { f.source.credential = 'changed'; return { data: [{ url: 'https://example.invalid/private' }] } }
  f.register()
  const result = await f.routes.get('POST v1/images/generations')({ bearerToken: 'synthetic', headers: {} },
    { input: { model: 'model', prompt: 'test' }, signal: new AbortController().signal })
  assert.equal(result.status, 403)
  assert.equal(f.root.records[0].status, 'completed')
})

test('Gemini response withholds result if group is revoked during provider read', async () => {
  const f = generationFixture()
  f.h.readResponse = async () => { f.state.group = false; return { candidates: [{ content: 'private' }] } }
  f.register()
  const result = await f.routes.get('POST v1beta/models/:modelMethod')({ bearerToken: 'synthetic', headers: {} },
    { params: { modelMethod: 'model:generateContent' }, input: {}, signal: new AbortController().signal })
  assert.equal(result.status, 403)
  assert.equal(f.root.records[0].status, 'completed')
})

test('streaming response stops subsequent chunks and keeps usage uncertain when access is revoked mid-stream', async () => {
  const f = generationFixture()
  let controller
  f.h.fetcher = async () => ({ ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }), body: new ReadableStream({
    start(value) { controller = value; value.enqueue(new TextEncoder().encode('data: first\n\n')) },
    cancel() { f.state.canceled = true },
  }) })
  f.register()
  const result = await f.routes.get('POST v1/responses')({ bearerToken: 'synthetic', headers: {} },
    { input: { model: 'model', input: 'test', stream: true }, signal: new AbortController().signal })
  assert.equal(result.status, 200)
  const seen = []
  let revokedError
  try {
    for await (const chunk of result.body) {
      seen.push(chunk.toString())
      f.state.credential = false
      controller.enqueue(new TextEncoder().encode('data: SECRET\n\n'))
      controller.close()
    }
  } catch (error) { revokedError = error }
  assert.ok(revokedError)
  assert.deepEqual(seen, ['data: first\n\n'])
  assert.equal(f.root.records[0].status, 'unknown')
})

test('active image access retains its normal response', async () => {
  const f = generationFixture()
  f.register()
  const result = await f.routes.get('POST v1/images/generations')({ bearerToken: 'synthetic', headers: {} },
    { input: { model: 'model', prompt: 'test' }, signal: new AbortController().signal })
  assert.equal(result.data[0].url, 'https://example.invalid/private')
  assert.equal(f.root.records[0].status, 'completed')
})
