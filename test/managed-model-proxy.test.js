import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createManagedProxy } from '../plugins/model-services/managed-proxy.js'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createModelServicesPlugin } from '../plugins/model-services/backend.mjs'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

function memoryState() {
  let value = { upstreams: [] }
  return {
    read: () => structuredClone(value),
    update: fn => { const draft = structuredClone(value); const result = fn(draft); value = draft; return result },
  }
}

test('managed proxy refuses an archive with an invalid publisher checksum', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-managed-proxy-'))
  t.after(() => rm(dataDirectory, { recursive: true, force: true }))
  const state = memoryState()
  const manager = createManagedProxy({ dataDirectory, ...state, download: async () => new Response('invalid archive') })
  t.after(() => manager.close())
  await assert.rejects(manager.enable(async () => true, new AbortController().signal), /checksum/)
  assert.equal(state.read().managedProxy, undefined)
  assert.deepEqual(state.read().upstreams, [])
})

test('managed proxy starts the real pinned server and preserves settings across restart and disable',
  { skip: !process.env.CORDISS_CLI_PROXY_ARCHIVE, timeout: 60_000 }, async t => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-managed-proxy-real-'))
    const archive = await readFile(process.env.CORDISS_CLI_PROXY_ARCHIVE)
    const state = memoryState()
    const options = { dataDirectory, ...state, download: async () => new Response(archive) }
    let manager = createManagedProxy(options)
    t.after(async () => { await manager.close(); await rm(dataDirectory, { recursive: true, force: true }) })
    const source = await manager.enable(async () => true, new AbortController().signal)
    assert.equal(source.managed, true)
    const call = (method, path, body) => manager.fetchFor(state.read().upstreams[0], new URL(path, state.read().upstreams[0].managementUrl), {
      method, headers: { Authorization: 'Bearer ' + state.read().managedProxy.managementKey,
        ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    assert.equal((await call('PATCH', 'config', { routing: { retry: { 'request-retry': 2 } } })).status, 200)
    const oauth = await call('GET', 'oauth/auth-url?provider=codex&is_webui=true')
    assert.equal(oauth.status, 200)
    const session = await oauth.json()
    assert.match(session.url, /^https:\/\//)
    assert.equal((await call('DELETE', 'oauth/session?state=' + encodeURIComponent(session.state))).status, 200)
    await manager.close()
    manager = createManagedProxy(options)
    await manager.restore()
    assert.equal(await (await call('GET', 'config/routing/retry/request-retry')).json(), 2)
    const authFixture = join(dataDirectory, 'model-services', 'cli-proxy', 'auth', 'fixture.json')
    await writeFile(authFixture, '{"fixture":"preserved"}', {mode:0o600})
    await manager.disable(async () => true)
    assert.equal(state.read().managedProxy.enabled, false)
    assert.equal(state.read().upstreams[0].enabled, false)
    await manager.close()
    manager = createManagedProxy(options)
    await manager.restore()
    assert.equal(state.read().managedProxy.enabled, false)
    assert.equal(await readFile(authFixture, 'utf8'), '{"fixture":"preserved"}')
    await assert.rejects(call('GET', 'config/routing/retry/request-retry'))
    await manager.enable(async () => true, new AbortController().signal)
    assert.equal(await (await call('GET', 'config/routing/retry/request-retry')).json(), 2)
  })

test('hosted plugin provisions and manages the real local proxy without exposing its keys',
  { skip: !process.env.CORDISS_CLI_PROXY_ARCHIVE, timeout: 60_000 }, async t => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-managed-plugin-real-'))
    const archive = await readFile(process.env.CORDISS_CLI_PROXY_ARCHIVE)
    const originalFetch = globalThis.fetch
    globalThis.fetch = (url, options) => String(url).startsWith('https://github.com/router-for-me/CLIProxyAPI/releases/')
      ? Promise.resolve(new Response(archive)) : originalFetch(url, options)
    const credentials = { username: 'managed-plugin-admin', password: randomBytes(24).toString('base64url') }
    const xai = createServer(async (request, response) => {
      for await (const _chunk of request) { /* synthetic input */ }
      const path = request.url.split('?')[0]
      if (path === '/asset.mp4') { response.writeHead(200, { 'content-type': 'video/mp4' }); response.end('fake-video'); return }
      assert.equal(request.headers.authorization, 'Bearer fixture-xai')
      response.writeHead(200, { 'content-type': 'application/json' })
      if (path === '/v1/videos/generations') response.end(JSON.stringify({ request_id: 'fixture-video' }))
      else response.end(JSON.stringify({ status: 'done', model: 'grok-imagine-video',
        video: { url: `http://127.0.0.1:${xai.address().port}/asset.mp4`, duration: 4 } }))
    })
    xai.listen(0, '127.0.0.1')
    await once(xai, 'listening')
    const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
    await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
    identity.close()
    const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
    const app = await startApplication({ port: 0, dataDirectory, pluginStore: [] })
    const dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({ dataDirectory }),
      { grants: ['device:read'], config: {} })
    t.after(async () => { await dispose(); await app.close(); globalThis.fetch = originalFetch;
      await new Promise(resolve => { xai.close(resolve); xai.closeAllConnections() }); await rm(dataDirectory, { recursive: true, force: true }) })
    const origin = `http://127.0.0.1:${app.address.port}`
    const login = await originalFetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const manage = (path, method = 'GET', body) => originalFetch(origin + '/v1/plugins/model-services/gateway/' + path, {
      method, headers: { Origin: origin, Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    })
    const enabled = await manage('managed-proxy', 'POST', {})
    assert.equal(enabled.status, 200)
    const source = (await enabled.json()).upstream
    assert.equal(source.managed, true)
    assert.equal(source.hasCredential, true)
    assert.equal(source.hasManagementCredential, true)
    assert.equal(Object.hasOwn(source, 'credential'), false)
    const management = await manage(`management/${source.id}/request`, 'POST', { method: 'GET', path: 'credentials' })
    assert.equal((await management.json()).status, 200)
    const loginStart = await manage(`subscriptions/${source.id}/start`, 'POST', { provider: 'codex' })
    assert.equal(loginStart.status, 200)
    assert.match((await loginStart.json()).url, /^https:\/\//)
    const configure = await manage(`management/${source.id}/request`, 'POST', { method: 'PUT', path: 'config/api-keys/xai', body: [{
      name: 'fixture-xai', 'base-url': `http://127.0.0.1:${xai.address().port}/v1`,
      keys: [{ 'api-key': 'fixture-xai' }], models: [{ name: 'grok-imagine-video' }],
    }] })
    const configureResult = await configure.json()
    const safeCode = ['gateway_unavailable', 'invalid_input', 'not_found', 'forbidden'].includes(configureResult.error) ? configureResult.error : 'other'
    assert.equal(configure.status, 200, `management configuration HTTP ${configure.status}, code ${safeCode}`)
    assert.equal(configureResult.status, 200)
    const discovered = (await (await manage('upstreams')).json()).upstreams.find(row => row.id === source.id)
    assert(discovered.models.includes('grok-imagine-video'))
    const key = await manage('keys', 'POST', { name: 'video-fixture', quotaTokens: null })
    const token = (await key.json()).token
    const call = (path, input) => originalFetch(origin + '/v1/plugins/model-services/v1/' + path, {
      method: input ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token,
        ...(input && { 'Content-Type': 'application/json' }) }, ...(input && { body: JSON.stringify(input) }),
    })
    const submitted = await call('videos', { model: 'grok-imagine-video', prompt: 'test', seconds: 4 })
    assert.equal(submitted.status, 200)
    const videoId = (await submitted.json()).id
    assert.equal((await call('videos/' + videoId)).status, 200)
    assert.equal(await (await call('videos/' + videoId + '/content')).text(), 'fake-video')
    assert.equal((await manage('managed-proxy', 'DELETE')).status, 200)
    assert.equal((await (await manage('upstreams')).json()).upstreams[0].enabled, false)
    assert.equal((await manage('managed-proxy', 'POST', {})).status, 200)
    assert.equal((await call('videos/' + videoId)).status, 200)
  })
