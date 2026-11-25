import assert from 'node:assert/strict'
import test from 'node:test'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'
import { encodeGoogleSegment } from '../plugins/external-storage/google-drive.js'

const user = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] }
const ctx = () => ({ principal: user, signal: new AbortController().signal, reauthorize: async () => true,
  trustedOrigin: 'https://fixture.example', trustedTransport: 'https' })
const source = { id: 'gdrive-fail', label: 'Fixture', type: 'google-drive', subjects: ['alice'], revision: 1,
  google: { grantId: 'synthetic-grant', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access', expiresAt: Date.now() + 3_600_000 } }
const item = { id: 'picture', name: 'picture.png', mimeType: 'image/png', size: '10', version: '1', thumbnailVersion: '1',
  thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: true } }
const query = '?source=gdrive-fail&path=' + encodeURIComponent(encodeGoogleSegment(item))

test('a failed revocation write preserves the denial and fences old keys across this run and restart', async () => {
  const root = { version: 1, overrides: [source], removed: [] }
  let writeFailure = false, provider = 'online'
  const state = { read: () => structuredClone(root), update(callback) { if (writeFailure) throw new Error('synthetic_read_only'); return callback(root) } }
  const fetcher = async () => {
    if (provider === 'offline') throw new Error('synthetic_network_failure')
    if (provider === 'denied') return new Response(null, { status: 401 })
    return Response.json({ files: [item] })
  }
  function launch() {
    const routes = new Map(), disposers = []
    const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000', fetcher,
      respond: (status, body, headers) => ({ status, body, headers }) })
    plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
      platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
    return { routes, close() { for (const dispose of disposers) dispose?.() } }
  }
  let instance = launch()
  const context = () => instance.routes.get('thumbnail-cache-context')({ url: '/v1/plugins/external-storage/thumbnail-cache-context?source=gdrive-fail' }, ctx())
  const initial = await context()
  assert.ok(initial.thumbnailCache?.key)
  const previous = initial.thumbnailCache
  writeFailure = true; provider = 'denied'
  const denied = await instance.routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-fail' }, ctx())
  assert.equal(denied.status, 403, 'A storage fault must not hide the upstream denial')
  provider = 'offline'
  for (const [name, url] of [
    ['thumbnail-cache-context', '/v1/plugins/external-storage/thumbnail-cache-context?source=gdrive-fail'],
    ['listing', '/v1/plugins/external-storage/listing?source=gdrive-fail'],
    ['thumbnail', '/v1/plugins/external-storage/thumbnail' + query],
    ['preview', '/v1/plugins/external-storage/preview' + query],
  ]) {
    const result = await instance.routes.get(name)({ url }, ctx())
    assert.ok([403, 409, 503].includes(result.status), `${name} must stay fenced`)
    assert.doesNotMatch(JSON.stringify(result), new RegExp(previous.key))
  }
  instance.close()
  writeFailure = false
  instance = launch()
  const next = await context()
  assert.ok(next.thumbnailCache?.key)
  assert.notEqual(next.thumbnailCache.namespace, previous.namespace)
  assert.notEqual(next.thumbnailCache.key, previous.key)
  const offline = await instance.routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-fail' }, ctx())
  assert.equal(offline.status, 502); assert.equal(offline.body.error, 'upstream_unavailable')
  instance.close()
})

test('a clean single-instance shutdown preserves the authorized cache namespace', async () => {
  const root = { version: 1, overrides: [source], removed: [] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  function launch() {
    const routes = new Map(), disposers = []
    const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000',
      respond: (status, body, headers) => ({ status, body, headers }) })
    plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
      platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
    return { routes, close() { for (const dispose of disposers) dispose?.() } }
  }
  const request = instance => instance.routes.get('thumbnail-cache-context')({ url: '/v1/plugins/external-storage/thumbnail-cache-context?source=gdrive-fail' }, ctx())
  const first = launch(), before = (await request(first)).thumbnailCache
  first.close()
  const second = launch(), after = (await request(second)).thumbnailCache
  assert.deepEqual(after, before)
  second.close()
})

test('restoring a denied item compares the original tombstone and connection inside the write transaction', async () => {
  for (const mutation of ['tombstone', 'grant']) {
    const root = { version: 1, overrides: [structuredClone(source)], removed: [] }
    let inject = false, mode = 'deny'
    const state = { read: () => structuredClone(root), update(callback) {
      if (inject) {
        inject = false
        if (mutation === 'tombstone') Object.values(root.thumbnailCacheRevocations)[0].epoch = 'later-revocation'
        else { root.overrides[0].google.grantId = 'different-grant'; root.overrides[0].google.refreshToken = 'different-refresh' }
      }
      const before = structuredClone(root)
      try { return callback(root) } catch (error) { for (const key of Object.keys(root)) delete root[key]; Object.assign(root, before); throw error }
    } }
    const fetcher = async input => {
      const url = new URL(input.href ?? input)
      if (url.pathname === '/drive/v3/files') return Response.json({ files: [item] })
      if (url.pathname === '/drive/v3/files/picture') return mode === 'deny' ? new Response(null, { status: 403 }) : Response.json(item)
      throw new Error('unexpected_synthetic_request')
    }
    const routes = new Map(), disposers = []
    const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000', fetcher,
      respond: (status, body, headers) => ({ status, body, headers }) })
    plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
      platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
    const denied = await routes.get('thumbnail-check')({ url: '/v1/plugins/external-storage/thumbnail-check' + query + '&version=1%3A1' }, ctx())
    assert.equal(denied.status, 403)
    const record = () => Object.values(root.thumbnailCacheRevocations)[0]
    assert.equal(record().denied.length, 1)
    mode = 'allow'; inject = true
    const listing = await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-fail' }, ctx())
    assert.equal(listing.status, 409, `A stale ${mutation} check must not be published`)
    assert.equal(record().denied.length, 1, `A stale ${mutation} check must not remove a later denial`)
    for (const dispose of disposers) dispose?.()
  }
})

test('an old grant refusal cannot invalidate a newly connected grant or its capacity snapshot', async () => {
  const root = { version: 1, overrides: [structuredClone(source)], removed: [] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  let started, release
  const pendingFetch = new Promise(resolve => { release = resolve })
  const seen = new Promise(resolve => { started = resolve })
  const routes = new Map(), disposers = []
  const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000',
    fetcher: async () => { started(); await pendingFetch; return new Response(null, { status: 401 }) },
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  const oldListing = routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-fail' }, ctx())
  await seen
  root.overrides[0].google.grantId = 'grant-new'
  root.overrides[0].google.refreshToken = 'refresh-new'
  root.quotaCache = { newBinding: { sourceId: 'gdrive-fail', data: { account: { displayName: 'New account' } } } }
  release()
  const result = await oldListing
  assert.equal(result.status, 409)
  assert.equal(root.quotaCache.newBinding.data.account.displayName, 'New account')
  assert.equal(Object.keys(root.thumbnailCacheRevocations ?? {}).length, 0)
  for (const dispose of disposers) dispose?.()
})
