import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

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

test('Google OAuth uses the current host-attested HTTPS proxy and preserves its callback origin', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-google-trusted-proxy-'))
  await mkdir(join(directory, 'identity'), { recursive: true, mode: 0o700 })
  const proof = randomBytes(32).toString('base64url'), credentials = { username: 'fixture-google-admin', password: randomBytes(24).toString('base64url') }
  await writeFile(join(directory, '.trusted-https-proxy'), proof, { mode: 0o600 })
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const originalFetch = globalThis.fetch, origin = 'https://fixture.example'
  let app, exchanges = 0
  t.after(async () => { globalThis.fetch = originalFetch; await app?.close(); await rm(directory, { recursive: true, force: true }) })
  globalThis.fetch = async input => {
    assert.equal(new URL(input).href, 'https://oauth2.googleapis.com/token')
    exchanges++
    return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer', expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file' })
  }
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', origin, dataDirectory: directory })
  await app.host.mountPlugin('probe', { inject: ['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('trust', { public: true }, (_request, context) => ({
      origin: context.trustedOrigin, transport: context.trustedTransport,
    }))
  } })
  const headers = { Host: 'fixture.example', 'X-Cordiss-Proxy-Proof': proof }
  const call = (path, { method = 'GET', headers: supplied = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: app.address.port, path, method, headers: supplied }, async response => {
      const chunks=[];for await(const chunk of response)chunks.push(chunk)
      resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString()})
    })
    request.on('error',reject);request.end(body)
  })
  assert.deepEqual(JSON.parse((await call('/v1/plugins/probe/trust', { headers })).body), { origin, transport: 'https' })
  const login = await call('/v1/plugins/identity/login', { method: 'POST',
    headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 200)
  const cookie = login.headers['set-cookie'][0].split(';')[0]
  const action = (name, input, withProof = true) => call('/v1/actions/external-storage.' + name, { method: 'POST',
    headers: { Host: 'fixture.example', ...(withProof && { 'X-Cordiss-Proxy-Proof': proof }), Origin: origin,
      Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
  const input = { label: 'Fixture Google', clientId: 'synthetic.apps.googleusercontent.com', clientSecret: 'fixture-secret' }
  assert.equal((await action('google-start', input, false)).status, 404)
  const started = await action('google-start', input)
  assert.equal(started.status, 200, started.body)
  const flow = JSON.parse(started.body).result, url = new URL(flow.authorizationUrl)
  assert.equal(url.searchParams.get('redirect_uri'), origin + '/v1/plugins/external-storage/google/callback')
  const callback = '/v1/plugins/external-storage/google/callback?state=' + url.searchParams.get('state') + '&code=fixture-code'
  assert.equal((await call(callback, { headers: { Host: 'fixture.example' } })).status, 404)
  assert.equal((await call(callback, { headers })).status, 200)
  const finished = await action('google-finish', { flowId: flow.flowId })
  assert.equal(finished.status, 200, finished.body)
  const result = JSON.parse(finished.body).result
  assert.equal(result.status, 'connected'); assert.equal(exchanges, 1)
  assert.equal(JSON.stringify(result).includes('fixture-refresh'), false)
})
