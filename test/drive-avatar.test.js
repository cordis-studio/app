import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { avatarImageDimensions } from '../plugins/external-storage/avatar-image.js'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z', 'base64')
const signal = () => new AbortController().signal
const principal = id => ({ id, kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] })
const context = user => ({ principal: user, signal: signal(), reauthorize: async () => true })

test('avatar containers are bounded before browser decoding', () => {
  assert.deepEqual(avatarImageDimensions(png, 'image/png'), { width: 1, height: 1 })
  assert.deepEqual(avatarImageDimensions(jpeg, 'image/jpeg'), { width: 16, height: 16 })
  const huge = Buffer.from(png); huge.writeUInt32BE(0x7fffffff, 16)
  assert.equal(avatarImageDimensions(huge, 'image/png'), null)
  assert.equal(avatarImageDimensions(Buffer.concat([png, Buffer.from('trailing')]), 'image/png'), null)
  assert.equal(avatarImageDimensions(jpeg.subarray(0, -2), 'image/jpeg'), null)
  assert.equal(avatarImageDimensions(Buffer.from('<svg onload="x">'), 'image/png'), null)
  assert.equal(avatarImageDimensions(Buffer.alloc(128 * 1024 + 1), 'image/png'), null)
  const webp = Buffer.alloc(30); webp.write('RIFF', 0); webp.writeUInt32LE(22, 4); webp.write('WEBPVP8 ', 8)
  webp.writeUInt32LE(10, 16); webp[23] = 0x9d; webp[24] = 0x01; webp[25] = 0x2a
  webp.writeUInt16LE(32, 26); webp.writeUInt16LE(24, 28)
  assert.deepEqual(avatarImageDimensions(webp, 'image/webp'), { width: 32, height: 24 })
  webp.writeUInt16LE(10000, 26); assert.equal(avatarImageDimensions(webp, 'image/webp'), null)
})

test('account avatar is bound to current local user, source and grant and exposes no provider URL or credentials', async t => {
  const source = (id, subjects, grant) => ({ id, type: 'google-drive', label: 'Fixture', subjects, revision: 1,
    google: { grantId: grant, refreshToken: 'refresh-' + grant, accessToken: 'access-' + grant, expiresAt: Date.now() + 3600000 } })
  const root = { version: 1, removed: [], overrides: [source('drive-one', ['alice', 'bob'], 'one'), source('drive-two', ['alice'], 'two')] }
  const state = { read: () => structuredClone(root), update: fn => fn(root) }
  const routes = new Map(), disposers = [], seen = []
  let mode = 'ok', hold, started, release
  const fetcher = async (input, options) => {
    const url = new URL(input.href ?? input)
    assert.equal(url.href, 'https://www.googleapis.com/drive/v3/about?fields=user(photoLink)')
    const authorization = options.headers.Authorization; seen.push(authorization)
    if (mode === 'hold') { started(); await hold }
    if (mode === 'offline') throw new Error('synthetic_offline')
    if (mode === 'denied') return new Response(null, { status: 403 })
    if (mode === 'unknown-host') return Response.json({ user: { photoLink: 'https://evil.invalid/private' } })
    return Response.json({ user: { photoLink: 'https://lh3.googleusercontent.com/fixture-private' } })
  }
  const transport = async (url, credential) => {
    assert.equal(url, 'https://lh3.googleusercontent.com/fixture-private')
    assert.match(credential, /^access-/)
    return Object.assign(Readable.from([png]), { statusCode: 200, headers: { 'content-type': 'image/png', 'content-length': String(png.length) } })
  }
  const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000', fetcher, thumbnailTransport: transport,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  t.after(() => disposers.forEach(fn => fn()))
  const request = (id, user, query = '', overrides = {}) => routes.get('account-avatar')(
    { url: `/v1/plugins/external-storage/account-avatar?source=${id}${query}` }, { ...context(user), ...overrides })
  const alice = principal('alice'), bob = principal('bob')
  assert.deepEqual((await request('drive-one', alice, '&cached=1')).body, { status: 'unknown', image: null, validForMs: 0 })
  const first = await request('drive-one', alice)
  assert.equal(first.status, 200); assert.equal(first.body.status, 'connected'); assert.equal(first.body.image.mime, 'image/png')
  assert.deepEqual(Buffer.from(first.body.image.data, 'base64'), png)
  assert.equal(first.headers['Cache-Control'], 'no-store')
  assert.doesNotMatch(JSON.stringify(first.body), /fixture-private|access-|refresh-|grant-/)
  assert.equal((await request('drive-one', bob, '&cached=1')).body.image, null)
  assert.equal((await request('drive-two', bob, '&cached=1')).status, 404)
  assert.equal((await request('drive-one', { ...alice, permissions: ['storage:access'] })).status, 404)
  assert.equal((await request('drive-one', { ...alice, credential: { kind: 'api-key' } })).status, 404)
  assert.equal((await request('drive-one', alice, '&cached=1', { reauthorize: async () => false })).status, 403)
  const cached = await request('drive-one', alice, '&cached=1')
  assert.equal(cached.body.status, 'unknown'); assert.ok(cached.body.image)
  const throttle = await request('drive-one', alice)
  assert.equal(throttle.body.status, 'unknown'); assert.equal(seen.length, 1)
  const current = root.overrides.find(item => item.id === 'drive-one')
  current.google.grantId = 'replaced'; current.google.refreshToken = 'refresh-replaced'; current.google.accessToken = 'access-replaced'
  assert.equal((await request('drive-one', alice, '&cached=1')).body.image, null)
  mode = 'hold'; let ready
  const readyPromise = new Promise(resolve => { ready = resolve }); started = ready
  hold = new Promise(resolve => { release = resolve })
  const old = request('drive-one', alice); await readyPromise
  current.google.grantId = 'newer'; current.google.refreshToken = 'refresh-newer'; current.google.accessToken = 'access-newer'
  release(); assert.equal((await old).status, 409)
  mode = 'unknown-host'
  const unknownHost = await request('drive-one', alice)
  assert.equal(unknownHost.body.status, 'connected'); assert.equal(unknownHost.body.image, null)
})

test('observed About denial invalidates cloud caches even after disconnect, without poisoning a replacement grant', async t => {
  const originalNow = Date.now; let time = originalNow(); Date.now = () => time
  t.after(() => { Date.now = originalNow })
  const user = principal('alice')
  const root = { version: 1, removed: [], overrides: [{ id: 'drive-one', type: 'google-drive', label: 'Fixture', subjects: ['alice'], revision: 1,
    google: { grantId: 'one', refreshToken: 'refresh-one', accessToken: 'access-one', expiresAt: time + 3_600_000 } }] }
  const state = { read: () => structuredClone(root), update: fn => fn(root) }, routes = new Map(), disposers = []
  let mode = 'ok', started, release, held
  const fetcher = async input => {
    const url = new URL(input.href ?? input)
    if (url.searchParams.get('fields') === 'storageQuota,user(displayName,emailAddress)') {
      return Response.json({ storageQuota: { usage: '10', limit: '100' }, user: { displayName: 'Fixture' } })
    }
    if (mode === 'hold-denied') { started(); await held; return new Response(null, { status: 403 }) }
    if (mode === 'offline') throw new Error('synthetic_offline')
    if (mode === 'denied') return new Response(null, { status: 403 })
    return Response.json({ user: { photoLink: 'https://lh3.googleusercontent.com/fixture-private' } })
  }
  const transport = async () => Object.assign(Readable.from([png]), { statusCode: 200, headers: { 'content-type': 'image/png' } })
  const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000', fetcher, thumbnailTransport: transport,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  t.after(() => disposers.forEach(fn => fn()))
  const request = (name, extra = '', options = {}) => routes.get(name)(
    { url: `/v1/plugins/external-storage/${name}?source=drive-one${extra}` }, { ...context(user), ...options })
  const namespace = async () => (await request('thumbnail-cache-context')).thumbnailCache.namespace
  await request('quota')
  for (let i = 0; i < 40 && !(await request('quota')).body?.quota; i++) await new Promise(resolve => setImmediate(resolve))
  assert.ok(Object.keys(root.quotaCache ?? {}).length)
  assert.equal((await request('account-avatar')).body.status, 'connected')
  const first = await namespace(); time += 31_000; mode = 'denied'
  const denied = await request('account-avatar')
  assert.equal(denied.body.status, 'failed'); assert.equal(denied.body.image, null)
  assert.notEqual(await namespace(), first)
  assert.equal(Object.keys(root.quotaCache ?? {}).length, 0)
  mode = 'offline'
  assert.equal((await request('account-avatar', '&cached=1')).body.image, null)
  assert.equal((await request('quota')).status, 403)

  const source = root.overrides[0]
  source.google = { ...source.google, grantId: 'two', refreshToken: 'refresh-two', accessToken: 'access-two' }
  root.externalCacheSafety.sources['drive-one'] = { epoch: 'replacement-two', denied: false }
  mode = 'ok'; assert.equal((await request('account-avatar')).body.status, 'connected')
  const second = await namespace(); time += 31_000; mode = 'hold-denied'
  const controller = new AbortController(), ready = new Promise(resolve => { started = resolve })
  held = new Promise(resolve => { release = resolve })
  const disconnected = request('account-avatar', '', { signal: controller.signal }); await ready
  controller.abort(); release(); await disconnected
  assert.notEqual(await namespace(), second, 'An observed refusal must still be recorded after the client disconnects')

  source.google = { ...source.google, grantId: 'three', refreshToken: 'refresh-three', accessToken: 'access-three' }
  root.externalCacheSafety.sources['drive-one'] = { epoch: 'replacement-three', denied: false }
  mode = 'ok'; assert.equal((await request('account-avatar')).body.status, 'connected')
  time += 31_000; mode = 'hold-denied'
  const readyOld = new Promise(resolve => { started = resolve }); held = new Promise(resolve => { release = resolve })
  const old = request('account-avatar'); await readyOld
  source.google = { ...source.google, grantId: 'four', refreshToken: 'refresh-four', accessToken: 'access-four' }
  root.externalCacheSafety.sources['drive-one'] = { epoch: 'replacement-four', denied: false }
  const replacement = await namespace(); release()
  assert.equal((await old).status, 409)
  assert.equal(await namespace(), replacement, 'A refusal from the old grant must not invalidate the new one')
})

test('avatar checks cap per-user concurrency and cancelled work may retry promptly', async t => {
  const user = principal('alice'), sources = Array.from({ length: 5 }, (_, index) => ({ id: `drive-${index}`, type: 'google-drive',
    label: `Fixture ${index}`, subjects: ['alice'], revision: 1, google: { grantId: `grant-${index}`, refreshToken: `refresh-${index}`,
      accessToken: `access-${index}`, expiresAt: Date.now() + 3_600_000 } }))
  const root = { version: 1, removed: [], overrides: sources }, state = { read: () => structuredClone(root), update: fn => fn(root) }
  const routes = new Map(), disposers = [], holds = []; let calls = 0, mode = 'hold'
  const fetcher = async () => {
    calls++
    if (mode === 'hold') await new Promise(resolve => holds.push(resolve))
    return Response.json({ user: {} })
  }
  const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000', fetcher,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  t.after(() => { holds.splice(0).forEach(release => release()); disposers.forEach(fn => fn()) })
  const request = (id, options = {}) => routes.get('account-avatar')({ url: `/v1/plugins/external-storage/account-avatar?source=${id}` },
    { ...context(user), ...options })
  const pending = [request('drive-0'), request('drive-1'), request('drive-2')]
  for (let i = 0; i < 30 && holds.length !== 3; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(holds.length, 3)
  const limited = await request('drive-3')
  assert.equal(limited.body.status, 'unknown'); assert.equal(limited.body.retryAfterMs, 2000); assert.equal(calls, 3)
  mode = 'ok'; holds.splice(0).forEach(release => release())
  assert.ok((await Promise.all(pending)).every(result => result.body.status === 'connected'))
  assert.equal((await request('drive-3')).body.status, 'connected')
  mode = 'hold'; const controller = new AbortController()
  const cancelled = request('drive-4', { signal: controller.signal })
  for (let i = 0; i < 30 && !holds.length; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(holds.length, 1); controller.abort(); mode = 'ok'; holds.shift()()
  assert.equal((await cancelled).status, 503)
  assert.equal((await request('drive-4')).body.status, 'connected')
})
