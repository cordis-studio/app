import assert from 'node:assert/strict'
import test from 'node:test'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'

const source = (id, subjects = ['alice', 'bob']) => ({ id, label: 'Synthetic', type: 'google-drive', subjects, revision: 1,
  google: { grantId: 'synthetic-grant-' + id, refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access',
    expiresAt: Date.now() + 3_600_000 } })
const principal = id => ({ id, kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] })

function fixture(t) {
  const root = { version: 1, overrides: [source('drive-one'), source('drive-two', ['alice'])], removed: [] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  const routes = new Map(), disposers = []
  const fetcher = async input => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname !== 'www.googleapis.com' || url.pathname !== '/drive/v3/files') throw new Error('unexpected_synthetic_request')
    return Response.json({ files: [] })
  }
  const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'https://fixture.example', fetcher,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  t.after(() => { for (const dispose of disposers) dispose?.() })
  const call = (name, id, user, trustedOrigin, options = {}) => routes.get(name)({
    url: `/v1/plugins/external-storage/${name}?source=${id}`,
    headers: options.headers ?? {},
  }, { principal: principal(user), signal: new AbortController().signal, reauthorize: options.reauthorize ?? (async () => true),
    ...(trustedOrigin === undefined ? {} : { trustedOrigin }),
    ...(options.trustedTransport === undefined ? {} : { trustedTransport: options.trustedTransport }) })
  return { call }
}

test('HTTP and unknown origins receive authorization namespace without a cache key even with spoofed headers', async t => {
  const { call } = fixture(t)
  const forgedHeaders = { origin: 'https://fixture.example', host: 'fixture.example',
    'x-forwarded-proto': 'https', forwarded: 'proto=https;host=fixture.example' }
  const entries = [[undefined, undefined], [null, null], ['', 'https'], ['http://192.0.2.20:3000', 'http'],
    ['http://fixture.example', 'https'], ['http://192.0.2.20:3000', 'loopback-development'],
    ['http://localhost:3000', 'http'], ['http://127.0.0.1:3000', undefined],
    ['https://fixture.example', 'http'], ['https://fixture.example', 'loopback-development'],
    ['https://fixture.example/', 'https'], ['https://user@fixture.example', 'https'], ['https://fixture.example/path', 'https'], ['not-an-origin', 'https']]
  for (const [origin, trustedTransport] of entries) for (const name of ['listing', 'thumbnail-cache-context']) {
    const result = await call(name, 'drive-one', 'alice', origin, { headers: forgedHeaders, trustedTransport })
    assert.ok(result.thumbnailCache?.namespace, `${name}: namespace remains available`)
    assert.deepEqual(Object.keys(result.thumbnailCache), ['namespace'], `${name}: no key for ${String(origin)}`)
  }
})

test('trusted HTTPS and explicitly verified loopback retain cache keys without weakening account or source isolation', async t => {
  const { call } = fixture(t)
  const entries = [['https://fixture.example', 'https'], ['https://192.0.2.20:8443', 'https'],
    ['http://localhost:3000', 'loopback-development'], ['http://127.0.0.1:3000', 'loopback-development'],
    ['http://[::1]:3000', 'loopback-development']]
  for (const [origin, trustedTransport] of entries) {
    const context = await call('thumbnail-cache-context', 'drive-one', 'alice', origin, { trustedTransport })
    const listing = await call('listing', 'drive-one', 'alice', origin, { trustedTransport })
    assert.match(context.thumbnailCache?.key ?? '', /^[A-Za-z0-9_-]{43}$/)
    assert.deepEqual(listing.thumbnailCache, context.thumbnailCache)
  }
  const a = (await call('thumbnail-cache-context', 'drive-one', 'alice', 'https://fixture.example', { trustedTransport: 'https' })).thumbnailCache
  const b = (await call('thumbnail-cache-context', 'drive-one', 'bob', 'https://fixture.example', { trustedTransport: 'https' })).thumbnailCache
  const c = (await call('thumbnail-cache-context', 'drive-two', 'alice', 'https://fixture.example', { trustedTransport: 'https' })).thumbnailCache
  assert.notEqual(a.namespace, b.namespace); assert.notEqual(a.key, b.key)
  assert.notEqual(a.namespace, c.namespace); assert.notEqual(a.key, c.key)
  const lanA = (await call('thumbnail-cache-context', 'drive-one', 'alice', 'http://192.0.2.20:3000', { trustedTransport: 'http' })).thumbnailCache
  const lanB = (await call('thumbnail-cache-context', 'drive-one', 'bob', 'http://192.0.2.20:3000', { trustedTransport: 'http' })).thumbnailCache
  const lanC = (await call('thumbnail-cache-context', 'drive-two', 'alice', 'http://192.0.2.20:3000', { trustedTransport: 'http' })).thumbnailCache
  assert.equal(lanA.namespace, a.namespace)
  assert.notEqual(lanA.namespace, lanB.namespace); assert.notEqual(lanA.namespace, lanC.namespace)
  for (const value of [lanA, lanB, lanC]) assert.equal(Object.hasOwn(value, 'key'), false)
  assert.equal((await call('thumbnail-cache-context', 'drive-two', 'bob', 'https://fixture.example')).status, 404)
  assert.equal((await call('thumbnail-cache-context', 'drive-one', 'alice', 'https://fixture.example', { reauthorize: async () => false })).status, 403)
  assert.equal((await call('listing', 'drive-one', 'alice', 'https://fixture.example', { reauthorize: async () => false })).status, 409)
})
