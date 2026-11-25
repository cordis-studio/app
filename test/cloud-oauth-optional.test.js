import assert from 'node:assert/strict'
import test from 'node:test'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'

const actor = { id: 'alice', kind: 'user', credential: { kind: 'session' },
  permissions: ['storage:access', 'storage:read', 'plugins:develop'] }
const existing = { id: 'drive-one', label: 'Synthetic', type: 'google-drive', subjects: ['alice'], revision: 1,
  google: { clientId: 'synthetic.apps.googleusercontent.com', grantId: 'synthetic-grant',
    refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access', expiresAt: Date.now() + 3_600_000 } }
const tls = { trustedOrigin: 'https://fixture.example', trustedTransport: 'https' }
const lan = { trustedOrigin: 'http://192.0.2.20:3000', trustedTransport: 'http' }

function fixture(t, origin, googleCallbackOrigin) {
  const root = { version: 1, overrides: [structuredClone(existing)], removed: [] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  const routes = new Map(), actions = new Map(), routeOptions = new Map(), actionOptions = new Map(), disposers = []
  const fetcher = async input => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname !== 'www.googleapis.com' || url.pathname !== '/drive/v3/files') throw new Error('unexpected_synthetic_request')
    return Response.json({ files: [] })
  }
  const plugin = createExternalStoragePlugin({ sources: [], state, origin, googleCallbackOrigin, fetcher,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, options, fn) { routes.set(name, fn); routeOptions.set(name, options) } },
    platformActions: { register(name, options, fn) { actions.set(name, fn); actionOptions.set(name, options) } }, platformStorage: {}, platformTasks: {} })
  t.after(() => { for (const dispose of disposers) dispose?.() })
  const context = { principal: actor, reauthorize: async () => true, signal: new AbortController().signal, ...lan }
  const input = { label: 'Synthetic', clientId: 'synthetic.apps.googleusercontent.com', clientSecret: 'synthetic-secret' }
  const run = (name, transport, extra = {}) => actions.get(name)({ principal: actor, input: name === 'google-start' ? input : { flowId: 'synthetic' },
    reauthorize: async () => true, ...transport, ...extra })
  const capability = transport => routes.get('google/capabilities')({ url: '/google/capabilities' }, { ...context, ...transport })
  return { root, routes, actions, routeOptions, actionOptions, context, input, run, capability }
}

test('a missing or invalid explicit callback leaves existing grants readable without creating flows', async t => {
  for (const [origin, callback] of [['http://192.0.2.20:3000', undefined], ['https://fixture.example', undefined],
    [undefined, undefined], ['https://fixture.example', 'https://user@fixture.example'],
    ['https://fixture.example', 'http://localhost:3000/path']]) {
    const f = fixture(t, origin, callback)
    const sources = await f.routes.get('sources')({ url: '/sources' }, f.context)
    assert.equal(sources.find(source => source.id === existing.id)?.configured, true)
    const listing = await f.routes.get('listing')({ url: '/listing?source=drive-one' }, f.context)
    assert.deepEqual(listing.entries, [])
    assert.deepEqual(Object.keys(listing.thumbnailCache), ['namespace'])
    const before = structuredClone(f.root)
    assert.equal((await f.capability(tls)).authorizationAvailable, false)
    await assert.rejects(f.run('google-start', tls), error => error.code === 'external_source_unavailable' && error.status === 503)
    await assert.rejects(f.run('google-finish', tls), error => error.code === 'external_source_unavailable' && error.status === 503)
    assert.equal(f.routes.get('google/callback')({ url: '/google/callback?state=synthetic' }, tls).status, 503)
    assert.deepEqual(f.root, before)
  }
})

test('verified HTTPS uses only its explicit HTTPS callback and rejects spoofed callbacks', async t => {
  const f = fixture(t, 'http://192.0.2.20:3000', 'https://fixture.example')
  assert.equal(f.actionOptions.get('google-start').requireHttps, true)
  assert.equal(f.actionOptions.get('google-start').allowLoopbackHttp, true)
  assert.equal(f.actionOptions.get('google-finish').requireHttps, true)
  assert.equal(f.actionOptions.get('google-finish').allowLoopbackHttp, true)
  assert.equal(f.routeOptions.get('google/callback').requireHttps, true)
  assert.equal(f.routeOptions.get('google/callback').allowLoopbackHttp, true)
  assert.equal((await f.capability(tls)).authorizationAvailable, true)
  const started = await f.run('google-start', tls)
  const url = new URL(started.authorizationUrl)
  assert.equal(url.origin, 'https://accounts.google.com')
  assert.equal(url.searchParams.get('redirect_uri'), 'https://fixture.example/v1/plugins/external-storage/google/callback')
  const state = url.searchParams.get('state'), before = structuredClone(f.root)
  const request = { url: '/google/callback?state=' + encodeURIComponent(state) + '&code=synthetic-code',
    headers: { origin: 'https://fixture.example', 'x-forwarded-proto': 'https' } }
  assert.equal(f.routes.get('google/callback')(request, lan).status, 403)
  assert.equal(f.routes.get('google/callback')(request, { ...tls, trustedTransport: 'http' }).status, 403)
  assert.equal(f.routes.get('google/callback')(request, {}).status, 403)
  assert.deepEqual(f.root, before)
  assert.equal(f.routes.get('google/callback')(request, tls).status, 200)
  assert.equal(f.root.googleFlows[0].status, 'received')
})

test('only host-verified loopback development can use an explicit loopback callback', async t => {
  const loopback = { trustedOrigin: 'http://localhost:3000', trustedTransport: 'loopback-development' }
  const callback = { trustedOrigin: 'http://127.0.0.1:3000', trustedTransport: 'loopback-development' }
  const f = fixture(t, 'http://localhost:3000', callback.trustedOrigin)
  const before = structuredClone(f.root)
  assert.equal((await f.capability({ ...loopback, trustedTransport: 'http' })).authorizationAvailable, false)
  await assert.rejects(f.run('google-start', { ...loopback, trustedTransport: 'http' }), error => error.code === 'forbidden' && error.status === 403)
  assert.deepEqual(f.root, before)
  assert.equal((await f.capability(loopback)).authorizationAvailable, true)
  const started = await f.run('google-start', loopback)
  const authorization = new URL(started.authorizationUrl)
  assert.equal(authorization.searchParams.get('redirect_uri'), 'http://127.0.0.1:3000/v1/plugins/external-storage/google/callback')
  const request = { url: '/google/callback?state=' + encodeURIComponent(authorization.searchParams.get('state')) + '&code=synthetic-code' }
  assert.equal(f.routes.get('google/callback')(request, { ...callback, trustedTransport: 'http' }).status, 403)
  assert.equal(f.routes.get('google/callback')(request, callback).status, 200)
})

test('non-secure or mismatched transports cannot start authorization even with spoofed request details', async t => {
  const f = fixture(t, 'http://192.0.2.20:3000', 'https://fixture.example')
  const before = structuredClone(f.root)
  for (const transport of [{}, lan, { trustedOrigin: 'http://localhost:3000', trustedTransport: 'http' },
    { trustedOrigin: 'https://fixture.example', trustedTransport: 'http' },
    { trustedOrigin: 'http://192.0.2.20:3000', trustedTransport: 'https' },
    { trustedOrigin: 'https://fixture.example/', trustedTransport: 'https' }]) {
    assert.equal((await f.capability(transport)).authorizationAvailable, false)
    await assert.rejects(f.run('google-start', transport), error => error.code === 'forbidden' && error.status === 403)
    await assert.rejects(f.run('google-finish', transport), error => error.code === 'forbidden' && error.status === 403)
    assert.deepEqual(f.root, before)
  }
  const withoutPermission = await f.routes.get('google/capabilities')({ url: '/google/capabilities' },
    { ...f.context, ...tls, principal: { ...actor, permissions: ['storage:access', 'storage:read'] } })
  assert.equal(withoutPermission.status, 403)
})

test('a callback of the wrong transport class is unavailable rather than starting a broken flow', async t => {
  const f = fixture(t, 'https://fixture.example', 'http://127.0.0.1:3000')
  const before = structuredClone(f.root)
  assert.equal((await f.capability(tls)).authorizationAvailable, false)
  await assert.rejects(f.run('google-start', tls), error => error.code === 'external_source_unavailable' && error.status === 503)
  assert.deepEqual(f.root, before)
})
