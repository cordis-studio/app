import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('PixAI tasks enforce ownership, model access, quotas, polling and account binding', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-pixai-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'pixai-admin', password }
  const first = { username: 'pixai-one', password }
  const second = { username: 'pixai-two', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = await identity.createGroup(principal, { name: 'PixAI users', permissions: ['device:read'] })
  const user1 = await identity.createSubject(principal, { ...first, kind: 'user', groupIds: [group.id] })
  const user2 = await identity.createSubject(principal, { ...second, kind: 'user', groupIds: [group.id] })
  identity.close()
  const imageModel = '2024383379556065549'
  const imageId = 'image-fixture-1'
  const posterId = 'poster-fixture-1'
  const videoId = 'video-fixture-1'
  const calls = []
  let createCount = 0
  let taskReads = 0
  const upstream = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null
      const url = new URL(request.url, 'http://localhost')
      calls.push({ path: url.pathname, method: request.method, body })
      assert.equal(request.headers.authorization, 'Bearer pixai-fixture-secret')
      const json = (status, payload) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(payload)) }
      if (request.method === 'GET' && url.pathname === '/v2/generation-model-version/999')
        return json(200, { id: '999', modelId: '888', name: 'Fixture LoRA', modelType: 'SDXL_LORA', status: 'available' })
      if (request.method === 'POST' && url.pathname === '/v2/image/create') {
        createCount++
        if (body.prompt === 'fail') return json(503, { message: 'fixture upstream detail' })
        return json(201, { id: 'up-image-' + createCount, status: 'waiting', outputs: { mediaIds: [], mediaUrls: [] } })
      }
      if (request.method === 'POST' && ['/v2/frame-video/create', '/v2/reference-video/create'].includes(url.pathname)) {
        createCount++
        return json(201, { id: 'up-video-' + createCount, status: 'waiting', outputs: { mediaIds: [] } })
      }
      if (url.pathname === '/v2/task/up-image-1') {
        taskReads++
        if (taskReads === 1) return json(404, {})
        return json(200, { id: 'up-image-1', status: 'completed', taskKind: 't2i', paidQuota: 100,
          outputs: { mediaIds: [imageId], mediaUrls: ['https://media.example.test/image.webp'] } })
      }
      if (url.pathname.startsWith('/v2/task/up-video-')) return json(200, { id: url.pathname.split('/').at(-1),
        status: 'completed', taskKind: 'i2v-inhouse', outputs: { mediaIds: [posterId], videoMediaId: videoId } })
      if (url.pathname === '/v2/media/batch') {
        const requested = url.searchParams.get('ids').split(',')
        return json(200, requested.map(value => ({ id: value, type: value === videoId ? 'VIDEO' : 'IMAGE',
          fileUrl: value === videoId ? 'https://media.example.test/video.mp4' : undefined,
          urls: [{ variant: 'PUBLIC', url: 'https://media.example.test/' + value + '.webp' }] })))
      }
      return json(404, {})
    } catch (error) { response.destroy(error) }
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (target.hostname === 'api.pixai.art') {
      target.protocol = 'http:'; target.hostname = '127.0.0.1'; target.port = String(upstream.address().port)
      return originalFetch(target, init)
    }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw new Error('non_fixture_network_blocked')
    return originalFetch(input, init)
  }
  let app = await startApplication({ port: 0, dataDirectory: directory })
  t.after(async () => { await app.close(); await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() });
    globalThis.fetch = originalFetch; await rm(directory, { recursive: true, force: true }) })
  let origin = `http://127.0.0.1:${app.address.port}`
  const login = async credentials => {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  let adminCookie = await login(admin); const firstCookie = await login(first); const secondCookie = await login(second)
  const install = await fetch(origin + '/v1/plugins/plugin-manager/install', { method: 'POST',
    headers: { Origin: origin, Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'model-services' }) })
  assert.equal(install.status, 200)
  const manage = (path, method = 'GET', input, cookie = adminCookie) => fetch(origin + '/v1/plugins/model-services/gateway/' + path, {
    method, headers: { Origin: origin, Cookie: cookie, ...(input && { 'Content-Type': 'application/json' }) },
    ...(input && { body: JSON.stringify(input) }),
  })
  const configuration = { name: 'PixAI fixture', provider: 'pixai', baseUrl: 'https://api.pixai.art/v2',
    credential: 'pixai-fixture-secret', models: [imageModel, 'tbkv1.0.1', 'v3.3'], enabled: true,
    capabilities: ['images', 'videos'], modelCapabilities: { [imageModel]: ['images'], 'tbkv1.0.1': ['videos'], 'v3.3': ['videos'] } }
  assert.equal((await manage('upstreams', 'POST', { ...configuration, capabilities: ['chat'] })).status, 400)
  const createdSource = await manage('upstreams', 'POST', configuration); assert.equal(createdSource.status, 200)
  const { upstream: source } = await createdSource.json()
  assert.equal(source.hasCredential, true)
  assert(!JSON.stringify(source).includes('pixai-fixture-secret'))
  const account = (userId, images) => ({ userId, enabled: true, models: [imageModel, 'tbkv1.0.1', 'v3.3', ...(userId === user1.id ? ['999'] : [])],
    period: 'monthly', timeZone: 'UTC', quotaTokens: null, quotaImages: images, quotaVideoSeconds: 10, quotaAudioRequests: null })
  assert.equal((await manage('accounts', 'POST', account(user1.id, 4))).status, 200)
  assert.equal((await manage('accounts', 'POST', account(user2.id, 1))).status, 200)
  const registration = await manage('upstreams/' + source.id + '/lora-versions', 'POST', { versionId: '999' })
  assert.equal(registration.status, 200, await registration.clone().text())
  const baseScope = await manage('scopes', 'POST', { name: 'PixAI base access', userIds: [user1.id, user2.id], groupIds: [],
    items: configuration.models.map(model => ({ sourceId: source.id, model })) })
  assert.equal(baseScope.status, 200, await baseScope.clone().text())
  const loraScope = await manage('scopes', 'POST', { name: 'PixAI LoRA access', userIds: [user1.id], groupIds: [],
    items: [{ sourceId: source.id, model: '999' }] })
  assert.equal(loraScope.status, 200, await loraScope.clone().text())
  calls.length = 0 // Registration is a separate read-only provider request.
  const key = async cookie => {
    const response = await manage('my/keys', 'POST', { name: 'fixture' }, cookie)
    assert.equal(response.status, 200); return (await response.json()).token
  }
  const token1 = await key(firstCookie), token1b = await key(firstCookie), token2 = await key(secondCookie)
  const call = (path, token, input) => fetch(origin + '/v1/plugins/model-services/v1/' + path, {
    method: input === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token,
      ...(input !== undefined && { 'Content-Type': 'application/json' }) }, ...(input !== undefined && { body: JSON.stringify(input) }),
  })
  const error = async (promise, status, code) => { const response = await promise; assert.equal(response.status, status); assert.equal((await response.json()).error.code, code) }
  const models = await (await call('pixai/models', token1)).json()
  assert.deepEqual(models.data.find(item => item.id === imageModel).capabilities, ['images'])
  assert.deepEqual((await (await call('models', token1)).json()).data, [], 'PixAI does not pretend to be OpenAI compatible')
  await error(call('pixai/image/create', 'bad', { modelVersionId: imageModel, prompt: 'x' }), 401, 'invalid_api_key')
  await error(call('pixai/image/create', token1, { modelVersionId: imageModel, prompt: 'x', batchSize: 8 }), 400, 'invalid_request')
  await error(call('pixai/image/create', token1, { modelVersionId: imageModel, prompt: 'x', callbackUrl: 'https://example.test' }), 400, 'unsupported_parameter')
  await error(call('pixai/image/create', token2, { modelVersionId: imageModel, prompt: 'x', loras: [{ modelId: '999', weight: 0.8 }] }), 403, 'model_forbidden')
  await error(call('pixai/reference-video/create', token1, { model: 'v3.3', duration: 5, generateAudio: false,
    referenceImageMediaIds: ['unowned'], ratio: '1:1' }), 400, 'unsupported_parameter')
  await error(call('images/generations', token1, { model: imageModel, prompt: 'x' }), 404, 'model_not_found')
  assert.equal(calls.length, 0)

  const created = await call('pixai/image/create', token1, { modelVersionId: imageModel, prompt: 'fixture prompt', batchSize: 4,
    aspectRatio: '2:3', loras: [{ modelId: '999', weight: 0.8 }] })
  assert.equal(created.status, 201)
  const image = await created.json()
  assert.match(image.id, /^cgp_/); assert.equal(image.status, 'waiting')
  assert.equal(Object.hasOwn(image, 'upstreamId'), false)
  assert.equal((await (await call('pixai/tasks', token1b)).json()).data[0].id, image.id)
  assert.deepEqual((await (await call('pixai/tasks', token2)).json()).data, [])
  assert.equal(calls[0].path, '/v2/image/create')
  assert.equal(calls[0].body.modelVersionId, imageModel)
  await error(call('pixai/tasks/' + image.id, token2), 404, 'not_found')
  assert.equal((await (await call('pixai/tasks/' + image.id, token1)).json()).status, 'waiting')
  await error(call('pixai/tasks/' + image.id, token1), 429, 'poll_too_fast')
  await new Promise(resolve => setTimeout(resolve, 1550))
  const completed = await call('pixai/tasks/' + image.id, token1b)
  assert.equal(completed.status, 200)
  const imageResult = await completed.json()
  assert.equal(imageResult.status, 'completed'); assert.equal(imageResult.paidQuota, 100)
  assert.deepEqual(imageResult.outputs.mediaIds, [imageId])
  await error(call('pixai/tasks/' + image.id, token1), 429, 'poll_too_fast')
  const media = await (await call('pixai/tasks/' + image.id + '/media', token1)).json()
  assert.equal(media.data[0].id, imageId)
  assert.equal(media.data[0].urls[0].url, 'https://media.example.test/' + imageId + '.webp')
  await error(call('pixai/tasks/' + image.id + '/media', token2), 404, 'not_found')
  const withoutLora = { ...account(user1.id, 4), models: [imageModel, 'tbkv1.0.1', 'v3.3'] }
  assert.equal((await manage('accounts/' + user1.id, 'PUT', withoutLora)).status, 200)
  await error(call('pixai/tasks/' + image.id + '/media', token1), 404, 'not_found')
  await error(call('pixai/frame-video/create', token1, { model: 'tbkv1.0.1', firstFrameMediaId: imageId, duration: 5, generateAudio: false }), 403, 'reference_forbidden')
  assert.equal((await manage('accounts/' + user1.id, 'PUT', account(user1.id, 4))).status, 200)
  await error(call('pixai/image/create', token1b, { modelVersionId: imageModel, prompt: 'over quota' }), 429, 'quota_exceeded')
  await error(call('pixai/image/create', token2, { modelVersionId: imageModel, prompt: 'try other user', contextImages: [imageId] }), 403, 'reference_forbidden')
  await error(call('pixai/frame-video/create', token2, { model: 'tbkv1.0.1', firstFrameMediaId: imageId, duration: 5, generateAudio: false }), 403, 'reference_forbidden')
  const video = await call('pixai/frame-video/create', token1, { model: 'tbkv1.0.1', firstFrameMediaId: imageId,
    prompt: 'move', duration: 5, generateAudio: false })
  assert.equal(video.status, 201)
  const videoTask = await video.json()
  assert.equal(calls.at(-1).path, '/v2/frame-video/create')
  assert.equal(calls.at(-1).body.mode, 'basic')
  const videoStatus = await (await call('pixai/tasks/' + videoTask.id, token1)).json()
  assert.equal(videoStatus.outputs.videoMediaId, videoId)
  const videoMedia = await (await call('pixai/tasks/' + videoTask.id + '/media', token1)).json()
  assert(videoMedia.data.some(item => item.id === videoId && item.fileUrl === 'https://media.example.test/video.mp4'))
  const reference = await call('pixai/reference-video/create', token1, { model: 'v3.3', referenceImageMediaIds: [imageId],
    duration: 5, generateAudio: false })
  assert.equal(reference.status, 201)
  assert.equal(calls.at(-1).path, '/v2/reference-video/create')
  await error(call('pixai/frame-video/create', token1b, { model: 'tbkv1.0.1', firstFrameMediaId: imageId, duration: 5, generateAudio: false }), 429, 'quota_exceeded')
  const accounts = (await (await manage('accounts')).json()).accounts
  assert.equal(accounts.find(item => item.userId === user1.id).usage.images, 4)
  assert.equal(accounts.find(item => item.userId === user1.id).usage.videoSeconds, 10)
  await error(call('pixai/image/create', token2, { modelVersionId: imageModel, prompt: 'fail' }), 502, 'upstream_error')
  await error(call('pixai/image/create', token2, { modelVersionId: imageModel, prompt: 'retry' }), 429, 'quota_exceeded')
  assert.equal((await (await manage('accounts')).json()).accounts.find(item => item.userId === user2.id).usage.reservedImages, 1)
  await new Promise(resolve => setTimeout(resolve, 1550))
  const concurrent = await Promise.all([call('pixai/tasks/' + image.id, token1), call('pixai/tasks/' + image.id, token1b)])
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 429])
  assert.equal(taskReads, 3)
  await app.close()
  app = await startApplication({ port: 0, dataDirectory: directory })
  origin = `http://127.0.0.1:${app.address.port}`
  adminCookie = await login(admin)
  assert.equal((await (await call('pixai/tasks/' + image.id + '/media', token1)).json()).data[0].id, imageId)
  const changed = await manage('upstreams/' + source.id, 'PUT', { ...configuration, credential: 'rotated-fixture' })
  assert.equal(changed.status, 200)
  await error(call('pixai/tasks/' + image.id, token1), 409, 'upstream_changed')
})
