import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

const token = 'cgk_' + 's'.repeat(43)
const trace = '20261120000000-0123456789abcdef-fixture'
const signal = () => new AbortController().signal
const url = path => new URL(path, 'https://127.0.0.1:8443')

async function fixture(t, { withManager = true, generation = true, withTransport = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-managed-egress-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(dir, { recursive: true, force: true }) })
  let root = { version: 1, upstreams: [{ id: 'managed', name: 'Managed', managed: true, enabled: true,
    provider: 'cli-proxy', baseUrl: url('/v1/').href, managementUrl: url('/v8/management/').href,
    credential: 'synthetic-upstream-key', managementCredential: 'synthetic-management-key', models: ['m'],
    capabilities: ['chat', 'responses', 'messages', 'embeddings', 'gemini', 'images', 'videos', 'audio'] }],
  keys: [{ id: 'key', ownerId: null, name: 'key', enabled: true, models: null, quotaTokens: null,
    digest: createHash('sha256').update(token).digest('hex'), usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
  managedProxy: { sourceId: 'managed', enabled: true },
  records: [], jobs: [], oauthSessions: [], modelScopes: [], accounts: [], legacyModelSnapshot: { managed: ['m'] },
  totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const pluginState = { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), value = fn(next); root = next; return value } }
  const routes = new Map(), received = [], generic = [], genericCalls = []
  const ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState, effect: () => {},
    route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler),
    respond: (status, body) => ({ status, body }) }
  const responder = (requestUrl, init) => {
    const path = new URL(requestUrl).pathname
    if (path === '/v8/management/oauth/auth-url') return Response.json({ url: 'https://example.invalid/auth', state: 'state123' })
    if (path === '/v8/management/oauth/status') return Response.json({ status: 'ok' })
    if (path === '/v8/management/oauth/callback' || path === '/v8/management/oauth/upload' || path === '/v8/management/config') return Response.json({ ok: true })
    if (path === '/v1/models') return Response.json({ data: [{ id: 'm' }] })
    if (path === '/v1/chat/completions') {
      if (JSON.parse(init.body).stream) return new Response('data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      return Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    }
    if (path === '/v1/responses') {
      if (JSON.parse(init.body).stream) return new Response('data: {\"type\":\"response.completed\",\"response\":{\"output\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2}}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
      return Response.json({ output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
    }
    if (path === '/v1/messages') return Response.json({ content: [], usage: { input_tokens: 1, output_tokens: 1 } })
    if (path === '/v1/embeddings') return Response.json({ data: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } })
    if (path === '/v1beta/models/m:countTokens') return Response.json({ totalTokens: 1 })
    if (path === '/v1beta/models/m:generateContent') return Response.json({ candidates: [], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })
    if (path === '/v1/images/generations' || path === '/v1/images/edits') return Response.json({ data: [{ b64_json: 'c3ludGhldGlj' }] })
    if (path === '/v1/audio/speech') return new Response('synthetic audio', { headers: { 'content-type': 'audio/mpeg' } })
    if (path === '/v1/audio/transcriptions') return Response.json({ text: 'synthetic transcript' })
    if (path === '/openai/v1/videos' && init.method === 'POST') return Response.json({ id: 'video-id', status: 'queued' }, { headers: { 'x-cpa-trace-id': trace } })
    if (path === '/openai/v1/videos/video-id') return Response.json({ id: 'video-id', status: 'completed', seconds: 1 }, { headers: { 'x-cpa-trace-id': trace } })
    if (path === '/openai/v1/videos/video-id/content') return new Response('synthetic video', { headers: { 'content-type': 'video/mp4', 'x-cpa-trace-id': trace } })
    throw new Error('Unexpected synthetic route: ' + path)
  }
  const manager = { restore: async () => {}, close: async () => {},
    assertReady() { if (!generation) throw new Error('managed_proxy_unavailable'); return 'generation-1' },
    fetchFor(source, requestUrl, init) {
      assert.equal(source.id, 'managed'); assert.equal(source.managed, true)
      assert.equal(new URL(requestUrl).origin, 'https://127.0.0.1:8443')
      assert.equal(init.redirect, 'error'); assert(init.signal instanceof AbortSignal)
      if (!generation) throw new Error('managed_proxy_unavailable')
      received.push({ path: new URL(requestUrl).pathname, method: init.method ?? 'GET', body: init.body })
      return responder(requestUrl, init)
    } }
  if (!withTransport) delete manager.fetchFor
  registerModelGateway(ctx, { dataDirectory: withManager ? dir : undefined,
    managedProxyFactory: () => manager, fetcher: async (requestUrl, init) => { const path = new URL(requestUrl).pathname; generic.push(path); genericCalls.push({ path, body: init.body }); return responder(requestUrl, init) } })
  const invoke = (method, path, request, context = {}) => {
    const handler = routes.get(`${method} ${path}`); assert(handler, `${method} ${path}`)
    return handler(request, { signal: signal(), ...context })
  }
  const actor = { id: 'admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const manage = (path, input, params = { id: 'managed' }) => invoke('POST', path, {}, { principal: actor, reauthorize: async () => true, params, input })
  const chat = (input = { model: 'm', messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1 }) =>
    invoke('POST', 'v1/chat/completions', { bearerToken: token }, { input })
  return { invoke, manage, chat, received, generic, genericCalls, pluginState, root: () => root }
}

async function consume(stream) { const chunks = []; for await (const part of stream) chunks.push(Buffer.from(part)); return Buffer.concat(chunks).toString() }
function multipartRequest(fields) {
  const form = new FormData()
  for (const [name, value] of Object.entries(fields)) form.set(name, value)
  const request = new Request('http://synthetic.invalid/', { method: 'POST', body: form })
  return { bearerToken: token, headers: { 'content-type': request.headers.get('content-type') }, body: request.body }
}

test('missing manager or generation fails closed without ordinary fetch', async t => {
  for (const options of [{ withManager: false }, { withTransport: false }, { generation: false }]) {
    const f = await fixture(t, options)
    assert.equal((await f.chat()).status, 503)
    assert.equal((await f.manage('gateway/management/:id/request', { method: 'GET', path: 'config' })).status, 500)
    assert.deepEqual(f.generic, [])
  }
})

test('ordinary model and management routes retain all existing formats', async t => {
  const f = await fixture(t)
  f.pluginState.update(root => { root.upstreams[0].managed = false; delete root.managedProxy })
  assert.equal((await f.chat()).usage.total_tokens, 2)
  const streamed = await f.chat({ model: 'm', messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1, stream: true })
  assert.match(await consume(streamed.body), /\[DONE\]/)
  const headers = { bearerToken: token, headers: {} }
  for (const [path, input] of [
    ['v1/responses', { model: 'm', input: 'synthetic' }],
    ['v1/messages', { model: 'm', messages: [{ role: 'user', content: 'synthetic' }] }],
    ['v1/embeddings', { model: 'm', input: 'synthetic' }],
    ['v1/images/generations', { model: 'm', prompt: 'synthetic' }],
  ]) {
    const output = await f.invoke('POST', path, headers, { input })
    assert.equal(output.status, undefined, `${path}: ${JSON.stringify(output)}`)
  }
  const responsesStream = await f.invoke('POST', 'v1/responses', headers, { input: { model: 'm', input: 'synthetic', stream: true } })
  assert.match(await consume(responsesStream.body), /response.completed/)
  assert.equal(f.root().records.at(-1).status, 'completed')
  for (const method of ['countTokens', 'generateContent']) {
    const output = await f.invoke('POST', 'v1beta/models/:modelMethod', headers, { params: { modelMethod: `m:${method}` }, input: { contents: [] } })
    assert.equal(output.status, undefined, method)
  }
  const image = multipartRequest({ model: 'm', image: new Blob(['synthetic image'], { type: 'image/png' }) })
  assert((await f.invoke('POST', 'v1/images/edits', image)).data)
  const audio = multipartRequest({ model: 'm', file: new Blob(['synthetic audio'], { type: 'audio/wav' }) })
  assert.equal((await f.invoke('POST', 'v1/audio/transcriptions', audio)).text, 'synthetic transcript')
  const speech = await f.invoke('POST', 'v1/audio/speech', headers, { input: { model: 'm', input: 'synthetic', voice: 'v' } })
  assert.equal(await consume(speech.body), 'synthetic audio')
  const bridge = multipartRequest({ request: JSON.stringify({ capability: 'speech_to_text', model: 'm', input: {} }),
    file: new Blob(['synthetic audio'], { type: 'audio/wav' }) })
  assert.equal((await f.invoke('POST', 'v1/bridge', bridge)).text, 'synthetic transcript')
  const video = await f.invoke('POST', 'v1/videos', multipartRequest({ model: 'm', seconds: '1' }))
  assert(video.id, JSON.stringify(video))
  assert.equal((await f.invoke('GET', 'v1/videos/:id', headers, { params: { id: video.id } })).id, video.id)
  const content = await f.invoke('GET', 'v1/videos/:id/content', headers, { params: { id: video.id } })
  assert.equal(await consume(content.body), 'synthetic video')
  assert.equal((await f.manage('gateway/management/:id/request', { method: 'GET', path: 'config' })).status, 200)
  assert.equal((await f.manage('gateway/management/:id/request', { method: 'POST', path: 'oauth/upload',
    file: { name: 'fixture.txt', type: 'text/plain', base64: 'c3ludGhldGlj' } })).status, 200)
  const session = await f.manage('gateway/subscriptions/:id/start', { provider: 'codex' })
  assert(session.id)
  const status = await f.invoke('GET', 'gateway/subscriptions/:id/status/:session', {}, {
    principal: { id: 'admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] },
    reauthorize: async () => true, params: { id: 'managed', session: session.id } })
  assert.equal(status.status, 'ok')
  assert.deepEqual(await f.manage('gateway/subscriptions/:id/callback/:session',
    { redirectUrl: 'http://127.0.0.1:1455/callback?state=state123&code=synthetic' }, { id: 'managed', session: session.id }), { ok: true })
  assert.deepEqual(f.received, [])
  assert(f.genericCalls.some(row => row.path === '/v1/images/edits' && row.body instanceof FormData))
  assert.equal(f.genericCalls.filter(row => row.path === '/v1/audio/transcriptions' && row.body instanceof FormData).length, 2)
  assert(f.genericCalls.some(row => row.path === '/v8/management/config'))
  assert(f.genericCalls.some(row => row.path === '/v8/management/oauth/upload' && row.body instanceof FormData))
  assert(f.genericCalls.some(row => row.path === '/v1/models'))
})

test('unmanaged upstream retains the ordinary fetcher', async t => {
  const f = await fixture(t)
  f.pluginState.update(root => { root.upstreams[0].managed = false; delete root.managedProxy })
  assert.equal((await f.chat()).usage.total_tokens, 2)
  assert.deepEqual(f.generic, ['/v1/chat/completions'])
  assert.deepEqual(f.received, [])
})


test('blocked managed model requests do not reserve quota or create uncertain usage', async t => {
  const f = await fixture(t, { generation: false })
  // Trigger one-time credential initialization before recording the state.
  await f.invoke('GET', 'v1/models', { bearerToken: token })
  const before = f.root()
  const headers = { bearerToken: token, headers: {} }
  for (let i = 0; i < 3; i++) assert.equal((await f.chat()).status, 503)
  for (const [path, input] of [
    ['v1/responses', { model: 'm', input: 'synthetic' }],
    ['v1/messages', { model: 'm', messages: [{ role: 'user', content: 'synthetic' }] }],
    ['v1/embeddings', { model: 'm', input: 'synthetic' }],
    ['v1/images/generations', { model: 'm', prompt: 'synthetic' }],
    ['v1/audio/speech', { model: 'm', input: 'synthetic', voice: 'v' }],
  ]) assert.equal((await f.invoke('POST', path, headers, { input })).status, 503, path)
  assert.equal((await f.invoke('POST', 'v1/images/edits', multipartRequest({ model: 'm', image: new Blob(['synthetic']) }))).status, 503)
  assert.equal((await f.invoke('POST', 'v1/videos', multipartRequest({ model: 'm', seconds: '1' }))).status, 503)
  assert.equal((await f.invoke('POST', 'v1/audio/transcriptions', multipartRequest({ model: 'm', file: new Blob(['synthetic']) }))).status, 503)
  const bridge = multipartRequest({ request: JSON.stringify({ capability: 'speech_to_text', model: 'm', input: {} }), file: new Blob(['synthetic']) })
  assert.equal((await f.invoke('POST', 'v1/bridge', bridge)).status, 503)
  const after = f.root()
  assert.deepEqual(after.keys, before.keys)
  assert.deepEqual(after.accounts, before.accounts)
  assert.deepEqual(after.records, before.records)
  assert.deepEqual(after.jobs, before.jobs)
  assert.deepEqual(after.totals, before.totals)
  assert.deepEqual(f.received, []); assert.deepEqual(f.generic, [])
})


test('a saved managed source ID stays blocked if the source marker is lost', async t => {
  const f = await fixture(t, { withManager: false })
  f.pluginState.update(root => { root.upstreams[0].managed = false; root.managedProxy = { sourceId: 'managed', enabled: true } })
  await f.invoke('GET', 'v1/models', { bearerToken: token })
  const before = f.root()
  assert.equal((await f.chat()).status, 503)
  assert.equal((await f.manage('gateway/management/:id/request', { method: 'GET', path: 'config' })).status, 503)
  assert.deepEqual(f.root().keys, before.keys)
  assert.deepEqual(f.root().records, before.records)
  assert.deepEqual(f.generic, [])
})


test('ready managed source carries model, media, streaming and management through the managed transport', async t => {
  const f = await fixture(t)
  assert.equal((await f.chat()).usage.total_tokens, 2)
  const streamed = await f.chat({ model: 'm', messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1, stream: true })
  assert.match(await consume(streamed.body), /\[DONE\]/)
  const headers = { bearerToken: token, headers: {} }
  for (const [path, input] of [
    ['v1/responses', { model: 'm', input: 'synthetic' }],
    ['v1/messages', { model: 'm', messages: [{ role: 'user', content: 'synthetic' }] }],
    ['v1/embeddings', { model: 'm', input: 'synthetic' }],
    ['v1/images/generations', { model: 'm', prompt: 'synthetic' }],
  ]) assert.equal((await f.invoke('POST', path, headers, { input })).status, undefined, path)
  for (const method of ['countTokens', 'generateContent']) {
    assert.equal((await f.invoke('POST', 'v1beta/models/:modelMethod', headers, { params: { modelMethod: `m:${method}` }, input: { contents: [] } })).status, undefined)
  }
  assert((await f.invoke('POST', 'v1/images/edits', multipartRequest({ model: 'm', image: new Blob(['synthetic']) }))).data)
  assert.equal((await f.invoke('POST', 'v1/audio/transcriptions', multipartRequest({ model: 'm', file: new Blob(['synthetic']) }))).text, 'synthetic transcript')
  const audio = await f.invoke('POST', 'v1/audio/speech', headers, { input: { model: 'm', input: 'synthetic', voice: 'v' } })
  assert.equal(await consume(audio.body), 'synthetic audio')
  const bridge = multipartRequest({ request: JSON.stringify({ capability: 'speech_to_text', model: 'm', input: {} }), file: new Blob(['synthetic']) })
  assert.equal((await f.invoke('POST', 'v1/bridge', bridge)).text, 'synthetic transcript')
  const video = await f.invoke('POST', 'v1/videos', multipartRequest({ model: 'm', seconds: '1' }))
  assert(video.id); assert.equal((await f.invoke('GET', 'v1/videos/:id', headers, { params: { id: video.id } })).id, video.id)
  assert.equal(await consume((await f.invoke('GET', 'v1/videos/:id/content', headers, { params: { id: video.id } })).body), 'synthetic video')
  assert.equal((await f.manage('gateway/management/:id/request', { method: 'GET', path: 'config' })).status, 200)
  assert.equal((await f.manage('gateway/management/:id/request', { method: 'POST', path: 'oauth/upload', file: { name: 'fixture.txt', type: 'text/plain', base64: 'c3ludGhldGlj' } })).status, 200)
  assert.deepEqual(f.generic, [])
  assert(f.received.some(row => row.path === '/v1/images/edits' && row.body instanceof FormData))
  assert.equal(f.received.filter(row => row.path === '/v1/audio/transcriptions' && row.body instanceof FormData).length, 2)
  assert(f.received.some(row => row.path === '/v8/management/config'))
})
