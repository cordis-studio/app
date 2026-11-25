import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { createModelServicesPlugin } from '../plugins/model-services/backend.mjs'

const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))

test('central credentials preserve protocol adapters, media limits, and durable video routing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-expanded-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'gateway-admin', password }
  const first = { username: 'gateway-first', password }
  const second = { username: 'gateway-second', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = await identity.createGroup(principal, { name: 'Model access', permissions: ['device:read'] })
  const user1 = await identity.createSubject(principal, { ...first, kind: 'user', groupIds: [group.id] })
  const user2 = await identity.createSubject(principal, { ...second, kind: 'user', groupIds: [group.id] })
  identity.close()
  const activeUsers = new Set([user1.id, user2.id])
  let proxyTrace = '20261120000000-0123456789abcdef-fixture'
  const received = []
  const handleUpstream = isAnthropic => async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const data = Buffer.concat(chunks)
    const path = new URL(request.url, 'http://localhost').pathname
    received.push({ path, authorization: request.headers.authorization, contentType: request.headers['content-type'] })
    const json = value => { response.writeHead(200, { 'content-type': 'application/json',
      ...(path.startsWith('/openai/v1/videos') && { 'x-cpa-trace-id': proxyTrace }) }); response.end(JSON.stringify(value)) }
    if (path.startsWith('/v8/management/') || path.startsWith('/v0/management/')) {
      assert.equal(request.headers.authorization, 'Bearer management-secret')
      if (path.endsWith('/auth-url')) return json({ status: 'ok', url: 'https://example.com/authorize?state=codex-123', state: 'codex-123' })
      if (path.endsWith('/status')) return json({ status: 'ok' })
      if (path.endsWith('/callback')) { assert.equal(JSON.parse(data).provider, 'codex'); return json({ status: 'ok' }) }
      if (path.endsWith('/config')) return json({ routing: { strategy: 'round-robin' } })
      if (path.endsWith('/credentials')) return json({ files: [] })
    }
    if (isAnthropic && path === '/v1/models') {
      assert.equal(request.method, 'GET')
      assert.equal(request.headers['x-api-key'], 'upstream-secret')
      assert.equal(request.headers['anthropic-version'], '2023-06-01')
      assert.equal(request.headers.authorization, undefined)
      assert.equal(request.headers['x-goog-api-key'], undefined)
      return json({ data: [], has_more: false })
    }
    if (path.startsWith('/v1beta/')) assert.equal(request.headers['x-goog-api-key'], 'upstream-secret')
    else assert.equal(request.headers.authorization, 'Bearer upstream-secret')
    if (path === '/v1beta/models/gemini-fixture:generateContent') return json({ candidates: [],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } })
    if (path === '/v1beta/models/gemini-fixture:streamGenerateContent') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: {"candidates":[],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n')
      return
    }
    if (path === '/v1/chat/completions') return json({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
    if (path === '/v1/responses') {
      if (JSON.parse(data).stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end('data: {"type":"response.completed","response":{"output":[],"usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}\n\n')
        return
      }
      return json({ id: 'response-fixture', output: [], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } })
    }
    if (path === '/v1/messages') {
      assert.equal(request.headers['anthropic-version'], '2023-06-01')
      if (JSON.parse(data).stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end('data: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":0}}}\n\n' +
          'data: {"type":"message_delta","usage":{"output_tokens":2}}\n\ndata: {"type":"message_stop"}\n\n')
        return
      }
      return json({ id: 'message-fixture', usage: { input_tokens: 3, output_tokens: 2 } })
    }
    if (path === '/v1/images/generations' || path === '/v1/images/edits') {
      if (path.endsWith('/edits')) assert.match(request.headers['content-type'], /^multipart\/form-data;/)
      return json({ data: [{ b64_json: 'aW1hZ2U=' }], usage: { input_tokens: 4, output_tokens: 8, total_tokens: 12 } })
    }
    if (path === '/v1/audio/speech') {
      assert.equal(JSON.parse(data).input, 'Hello')
      response.writeHead(200, { 'content-type': 'audio/mpeg' }); return response.end('fake-audio')
    }
    if (path === '/v1/audio/transcriptions') {
      assert.match(request.headers['content-type'], /^multipart\/form-data;/)
      assert.match(data.toString(), /audio-fixture/)
      return json({ text: 'Hello' })
    }
    if ((path === '/v1/videos' || path === '/openai/v1/videos') && request.method === 'POST') return json({ id: 'video-upstream-1', status: 'queued' })
    if (path === '/v1/videos/video-upstream-1' || path === '/openai/v1/videos/video-upstream-1') return json({ id: 'video-upstream-1', status: 'completed', seconds: 6 })
    if (path === '/v1/videos/video-upstream-1/content' || path === '/openai/v1/videos/video-upstream-1/content') {
      response.writeHead(200, { 'content-type': 'video/mp4', ...(path.startsWith('/openai/') && { 'x-cpa-trace-id': proxyTrace }) }); return response.end('fake-video') }
    response.writeHead(404); response.end()
  }
  const upstream = createServer(handleUpstream(false))
  const anthropicUpstream = createServer(handleUpstream(true))
  upstream.listen(0, '127.0.0.1')
  anthropicUpstream.listen(0, '127.0.0.1')
  await Promise.all([once(upstream, 'listening'), once(anthropicUpstream, 'listening')])
  const upstreamRoot = `http://127.0.0.1:${upstream.address().port}`
  const anthropicRoot = `http://127.0.0.1:${anthropicUpstream.address().port}`
  let app
  let dispose
  t.after(async () => {
    await dispose?.(); await app?.close()
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() })
    await new Promise(resolve => { anthropicUpstream.close(resolve); anthropicUpstream.closeAllConnections() })
    await rm(directory, { recursive: true, force: true })
  })
  async function boot() {
    app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
    dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({ isActiveUser: id => activeUsers.has(id) }),
      { grants: ['device:read'], credentials: 1, config: {} })
    return `http://127.0.0.1:${app.address.port}`
  }
  let origin = await boot()
  async function login(credentials) {
    const result = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(result.status, 200)
    return result.headers.get('set-cookie').split(';')[0]
  }
  let adminCookie = await login(admin)
  const firstCookie = await login(first)
  const secondCookie = await login(second)
  const manage = (path, { method = 'GET', input, cookie = adminCookie } = {}) => fetch(origin + '/v1/plugins/model-services/gateway/' + path, {
    method, headers: { Origin: origin, Cookie: cookie, ...(input && { 'Content-Type': 'application/json' }) },
    ...(input && { body: JSON.stringify(input) }),
  })
  const createSource = async input => {
    const response = await manage('upstreams', { method: 'POST', input })
    assert.equal(response.status, 200)
    return (await response.json()).upstream
  }
  const openai = await createSource({ name: 'OpenAI compatible', provider: 'openai-compatible', baseUrl: upstreamRoot + '/v1',
    credential: 'upstream-secret', models: ['text-fixture', 'image-fixture', 'video-fixture', 'audio-fixture'], enabled: true,
    capabilities: ['chat', 'responses', 'images', 'videos', 'audio'], modelCapabilities: {
      'text-fixture': ['chat', 'responses'], 'image-fixture': ['images'], 'video-fixture': ['videos'], 'audio-fixture': ['audio'],
    } })
  const anthropic = await createSource({ name: 'Anthropic', provider: 'anthropic', baseUrl: anthropicRoot + '/v1',
    credential: 'upstream-secret', models: ['claude-fixture'], enabled: true, capabilities: ['messages'] })
  const gemini = await createSource({ name: 'Gemini', provider: 'gemini', baseUrl: upstreamRoot + '/v1beta',
    credential: 'upstream-secret', models: ['gemini-fixture'], enabled: true, capabilities: ['gemini'] })
  const proxy = await createSource({ name: 'Proxy', provider: 'cli-proxy', baseUrl: upstreamRoot + '/v1',
    credential: 'upstream-secret', models: ['proxy-fixture', 'proxy-video-fixture'], enabled: true, capabilities: ['chat', 'videos'],
    managementUrl: upstreamRoot + '/v8/management', managementCredential: 'management-secret' })
  assert.equal(proxy.hasManagementCredential, true)
  assert(!JSON.stringify(proxy).includes('management-secret'))
  const account = (userId, models) => ({ userId, enabled: true, models, quotaTokens: 1000000,
    quotaImages: 1, quotaVideoSeconds: 4, quotaAudioRequests: 2, period: 'monthly' })
  for (const input of [account(user1.id, ['text-fixture', 'image-fixture', 'video-fixture', 'audio-fixture', 'claude-fixture', 'gemini-fixture']),
    account(user2.id, ['text-fixture', 'proxy-video-fixture'])]) {
    assert.equal((await manage('accounts', { method: 'POST', input })).status, 200)
  }
  const scopeItems = [openai, anthropic, gemini, proxy].flatMap(source => source.models.map(model => ({ sourceId: source.id, model })))
  const scopeResponse = await manage('scopes', { method: 'POST', input: { name: 'Explicit test access',
    items: scopeItems, userIds: [user1.id, user2.id], groupIds: [] } })
  assert.equal(scopeResponse.status, 200, await scopeResponse.clone().text())
  const keyFor = async cookie => {
    const response = await manage('my/keys', { cookie, method: 'POST', input: { name: 'Personal' } })
    assert.equal(response.status, 200)
    return (await response.json()).token
  }
  const token1 = await keyFor(firstCookie)
  const token1b = await keyFor(firstCookie)
  const token2 = await keyFor(secondCookie)
  const call = (path, token, input, contentType = 'application/json') => fetch(origin + '/v1/plugins/model-services/v1/' + path, {
    method: input === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token,
      ...(input !== undefined && contentType && { 'Content-Type': contentType }) },
    ...(input !== undefined && { body: contentType === 'application/json' ? JSON.stringify(input) : input }),
  })
  const visible = await (await call('models', token2)).json()
  assert.deepEqual(visible.data.map(item => item.id), ['proxy-video-fixture', 'text-fixture'])
  assert.equal((await call('chat/completions', token2, { model: 'claude-fixture', messages: [{ role: 'user', content: 'hi' }] })).status, 403)
  assert.equal((await call('chat/completions', token1, { model: 'image-fixture', messages: [{ role: 'user', content: 'hi' }] })).status, 404)
  assert.equal((await call('chat/completions', token1, { model: 'text-fixture', messages: [{ role: 'user',
    content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'https://example.com/image.png' } }] }] })).status, 200)
  assert.equal((await call('responses', token1, { model: 'text-fixture', input: 'hi' })).status, 200)
  assert.equal((await call('responses', token1, { model: 'text-fixture', input: 'hi', tools: [{ type: 'image_generation' }] })).status, 200)
  const responseStream = await call('responses', token1, { model: 'text-fixture', input: 'hi', stream: true })
  assert.match(await responseStream.text(), /response.completed/)
  assert.equal((await call('messages', token1, { model: 'claude-fixture', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] })).status, 200)
  const nativeHeaders = { 'x-api-key': token1, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' }
  const nativeBody = JSON.stringify({ model: 'claude-fixture', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal((await fetch(origin + '/v1/plugins/model-services/v1/messages', { method: 'POST', headers: nativeHeaders, body: nativeBody })).status, 200)
  assert.equal((await fetch(origin + '/v1/plugins/model-services/v1/messages', { method: 'POST',
    headers: { ...nativeHeaders, Authorization: 'Bearer ' + token2 }, body: nativeBody })).status, 401)
  const messageStream = await call('messages', token1, { model: 'claude-fixture', max_tokens: 20, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.match(await messageStream.text(), /message_stop/)
  const geminiBase = origin + '/v1/plugins/model-services/v1beta/models'
  assert.equal((await (await fetch(geminiBase, { headers: { 'x-goog-api-key': token1 } })).json()).models[0].name, 'models/gemini-fixture')
  assert.equal((await fetch(geminiBase + '/gemini-fixture:generateContent', { method: 'POST',
    headers: { 'x-goog-api-key': token1, 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }) })).status, 200)
  const geminiStream = await fetch(geminiBase + '/gemini-fixture:streamGenerateContent?alt=sse', { method: 'POST',
    headers: { 'x-goog-api-key': token1, 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }) })
  assert.match(await geminiStream.text(), /usageMetadata/)
  const speech = await call('audio/speech', token1, { model: 'audio-fixture', input: 'Hello', voice: 'alloy' })
  assert.equal(speech.status, 200)
  assert.equal(speech.headers.get('content-type'), 'audio/mpeg')
  assert.equal(await speech.text(), 'fake-audio')
  const audioForm = new FormData()
  audioForm.set('model', 'audio-fixture')
  audioForm.set('file', new Blob(['fake-audio'], { type: 'audio/mpeg' }), 'speech.mp3')
  assert.equal((await (await call('audio/transcriptions', token1b, audioForm, null)).json()).text, 'Hello')
  assert.equal((await call('audio/speech', token1, { model: 'audio-fixture', input: 'Hello', voice: 'alloy' })).status, 429)
  assert.equal((await call('images/generations', token1, { model: 'image-fixture', prompt: 'small example' })).status, 200)
  assert.equal((await call('images/generations', token1b, { model: 'image-fixture', prompt: 'second image' })).status, 429)
  assert.equal((await fetch(geminiBase + '/gemini-fixture:generateContent', { method: 'POST',
    headers: { 'x-goog-api-key': token1, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [], generationConfig: { responseModalities: ['IMAGE'] } }) })).status, 429)
  assert.equal((await call('videos', token1, { model: 'video-fixture', prompt: 'test' })).status, 400)
  const video = await call('videos', token1, { model: 'video-fixture', prompt: 'test', seconds: 4 })
  assert.equal(video.status, 200)
  const videoId = (await video.json()).id
  assert.match(videoId, /^cgv_/)
  assert.equal((await call('videos', token1b, { model: 'video-fixture', prompt: 'test', seconds: 4 })).status, 429)
  assert.equal((await call('videos/' + videoId, token2)).status, 404)
  const proxyVideo = await call('videos', token2, { model: 'proxy-video-fixture', prompt: 'test', seconds: 4 })
  assert.equal(proxyVideo.status, 200)
  const proxyVideoId = (await proxyVideo.json()).id
  assert.equal((await call('videos/' + proxyVideoId, token2)).status, 200)
  assert.equal(await (await call('videos/' + proxyVideoId + '/content', token2)).text(), 'fake-video')
  proxyTrace = '20261120000000-fedcba9876543210-fixture'
  assert.equal((await call('videos/' + proxyVideoId, token2)).status, 409)
  proxyTrace = '20261120000000-0123456789abcdef-fixture'
  assert(received.some(item => item.path === '/openai/v1/videos'))
  assert.equal((await (await call('videos/' + videoId, token1b)).json()).id, videoId)
  assert.equal(await (await call('videos/' + videoId + '/content', token1)).text(), 'fake-video')
  let usage = (await (await manage('accounts')).json()).accounts.find(item => item.userId === user1.id).usage
  assert.equal(usage.images, 1)
  assert.equal(usage.videoSeconds, 6)
  assert.equal(usage.audioRequests, 2)
  assert.equal(usage.usedTokens, 64)
  const account1 = account(user1.id, ['text-fixture', 'image-fixture', 'video-fixture', 'audio-fixture', 'claude-fixture', 'gemini-fixture'])
  assert.equal((await manage('accounts/' + user1.id, { method: 'PUT', input: { ...account1, enabled: false } })).status, 200)
  assert.equal((await call('models', token1)).status, 403)
  assert.equal((await manage('accounts/' + user1.id, { method: 'PUT', input: account1 })).status, 200)
  const start = await manage(`subscriptions/${proxy.id}/start`, { method: 'POST', input: { provider: 'codex' } })
  assert.equal(start.status, 200)
  const session = await start.json()
  assert(!JSON.stringify(session).includes('management-secret'))
  const managementRequest = { method: 'GET', path: 'config' }
  const config = await manage(`management/${proxy.id}/request`, { method: 'POST', input: managementRequest })
  assert.deepEqual((await config.json()).result, { routing: { strategy: 'round-robin' } })
  const legacy = await manage(`management/${proxy.id}/request`, { method: 'POST', input: { ...managementRequest, apiVersion: 'v0' } })
  assert.equal((await legacy.json()).status, 200)
  assert.equal((await manage(`management/${proxy.id}/request`, { method: 'POST', input: managementRequest, cookie: firstCookie })).status, 403)
  assert.equal((await manage(`management/${proxy.id}/request`, { method: 'POST',
    input: { method: 'GET', path: '../config' } })).status, 400)
  assert.equal((await (await manage(`subscriptions/${proxy.id}/status/${session.id}`)).json()).status, 'ok')
  assert.equal((await manage(`subscriptions/${proxy.id}/callback/${session.id}`, { method: 'POST',
    input: { redirectUrl: 'http://127.0.0.1:1455/callback?state=wrong&code=fixture' } })).status, 400)
  assert.equal((await manage(`subscriptions/${proxy.id}/callback/${session.id}`, { method: 'POST',
    input: { redirectUrl: 'http://127.0.0.1:1455/callback?state=codex-123&code=fixture' } })).status, 200)
  await dispose(); dispose = undefined
  await app.close(); app = undefined
  origin = await boot()
  adminCookie = await login(admin)
  assert.equal((await (await call('videos/' + videoId, token1)).json()).id, videoId)
  const revised = { ...account(user1.id, ['text-fixture', 'image-fixture', 'video-fixture', 'audio-fixture', 'claude-fixture', 'gemini-fixture']), quotaImages: 2 }
  assert.equal((await manage('accounts/' + user1.id, { method: 'PUT', input: revised })).status, 200)
  const form = new FormData()
  form.set('model', 'image-fixture')
  form.set('prompt', 'edit')
  form.set('image', new Blob(['fake-image'], { type: 'image/png' }), 'image.png')
  assert.equal((await call('images/edits', token1, form, null)).status, 200)
  usage = (await (await manage('accounts')).json()).accounts.find(item => item.userId === user1.id).usage
  assert.equal(usage.images, 2)
  assert(received.some(item => item.path === '/v1/messages'))
})

test('installed model plugin binds account access to the live host identity service', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-host-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'model-host-admin', password }
  const user = { username: 'model-host-user', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = await identity.createGroup(principal, { name: 'Model host access', permissions: ['device:read'] })
  const subject = await identity.createSubject(principal, { ...user, kind: 'user', groupIds: [group.id] })
  identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory })
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = async credentials => {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const adminCookie = await login(admin)
  const userCookie = await login(user)
  const request = (path, cookie, method = 'GET', body) => fetch(origin + '/v1/plugins/' + path, {
    method, headers: { Origin: origin, Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  })
  assert.equal((await request('plugin-manager/install', adminCookie, 'POST', { id: 'model-services' })).status, 200)
  const created = await request('model-services/gateway/upstreams', adminCookie, 'POST', {
    name: 'Fixture', baseUrl: 'http://127.0.0.1:9/v1', models: ['fixture'], enabled: true,
  })
  assert.equal(created.status, 200)
  const source = (await created.json()).upstream
  const account = { userId: subject.id, enabled: true, models: ['fixture'], period: 'monthly', timeZone: 'UTC',
    quotaTokens: 10000, quotaImages: 0, quotaVideoSeconds: 0, quotaAudioRequests: 0 }
  assert.equal((await request('model-services/gateway/accounts', adminCookie, 'POST', account)).status, 200)
  assert.equal((await request('model-services/gateway/scopes', adminCookie, 'POST', { name: 'Fixture access',
    userIds: [subject.id], groupIds: [], items: [{ sourceId: source.id, model: 'fixture' }] })).status, 200)
  const issued = await request('model-services/gateway/my/keys', userCookie, 'POST', { name: 'Fixture' })
  assert.equal(issued.status, 200)
  const { token } = await issued.json()
  const models = () => fetch(origin + '/v1/plugins/model-services/v1/models', { headers: { Authorization: 'Bearer ' + token } })
  assert.equal((await models()).status, 200)
  assert.equal((await request('model-services/gateway/accounts/' + subject.id, adminCookie, 'PUT', { ...account, enabled: false })).status, 200)
  assert.equal((await models()).status, 403)
})
