import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { Context, FiberState, Service } from 'cordis'
import identity from '../src/index.js'
import { openIdentityStore } from '../src/store.js'

const candidate = await import('../src/origins.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/plugins/identity/src/origins.js')) return null
  throw error
})
const { createOriginPolicy, isPasskeyOrigin, originCookieName } = candidate ?? {}
const dualOriginTest = (name, options, fn) => {
  if (typeof options === 'function') { fn = options; options = {} }
  return test(name, { ...options, skip: candidate ? false : 'Dual-origin identity candidate is not part of this release' }, fn)
}

const password = 'synthetic multi origin password'
const prefix = '/v1/plugins/identity/'
const hash = value => createHash('sha256').update(value).digest()

class FixtureRoutes extends Service {
  entries = new Map()
  constructor(ctx) { super(ctx, 'platformRoutes') }
  register(path, options, handler) {
    this.ctx.effect(() => {
      const key = `${options.method} ${path}`
      this.entries.set(key, { options, handler })
      return () => this.entries.delete(key)
    })
  }
}
class FixtureActions extends Service {
  constructor(ctx) { super(ctx, 'platformActions') }
  register() {}
}

function makeAuthenticator(origin) {
  const credentialId = randomBytes(32)
  const id = credentialId.toString('base64url')
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const cose = isoCBOR.encode(new Map([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')],
  ]))
  let handle
  function data(counter, attested = false) {
    const result = Buffer.alloc(37)
    hash('fixture.local').copy(result)
    result[32] = 1 | 4 | (attested ? 64 : 0)
    result.writeUInt32BE(counter, 33)
    return result
  }
  function client(type, challenge) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  }
  return {
    registration({ ceremonyId, options }) {
      handle = options.user.id
      const clientDataJSON = client('webauthn.create', options.challenge)
      const header = Buffer.alloc(18)
      header.writeUInt16BE(credentialId.length, 16)
      const authData = Buffer.concat([data(0, true), header, credentialId, cose])
      const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))
      return { ceremonyId, response: { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: Buffer.from(attestation).toString('base64url'), transports: ['internal'],
      } } }
    },
    assertion({ ceremonyId, options }) {
      const clientDataJSON = client('webauthn.get', options.challenge)
      const authenticatorData = data(1)
      return { ceremonyId, response: { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
        clientDataJSON: clientDataJSON.toString('base64url'), authenticatorData: authenticatorData.toString('base64url'),
        signature: sign('sha256', Buffer.concat([authenticatorData, hash(clientDataJSON)]), privateKey).toString('base64url'),
        userHandle: handle,
      } } }
    },
  }
}

function call(origin, path, { body, cookie, headers = {}, rawHeaders, ca } = {}) {
  const url = new URL(origin)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const normalHeaders = { Host: url.host, ...headers,
    ...(payload !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
    ...(cookie && { Cookie: cookie }),
  }
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: url.port, path: prefix + path,
      method: payload === undefined ? 'GET' : 'POST', headers: rawHeaders ?? normalHeaders,
      ...(url.protocol === 'https:' && { ca, ...(url.hostname !== '127.0.0.1' && { servername: 'fixture.local' }) }),
    }, async response => {
      try { resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(await text(response)) }) }
      catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.end(payload)
  })
}

dualOriginTest('real HTTP and trusted TLS listeners isolate sessions, CSRF, passkeys and an upgraded v11 database', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-dual-origin-'))
  const databasePath = join(directory, 'identity.sqlite')
  let ctx
  const servers = []
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
    await ctx?.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  const initial = openIdentityStore({ databasePath })
  const admin = await initial.bootstrapAdministrator({ username: 'admin', password, permissions: ['probe:read'] })
  const old = await initial.login({ username: 'admin', password })
  const group = initial.createGroup(old.principal, { name: 'Synthetic group', permissions: ['probe:read'] })
  await initial.createSubject(old.principal, { username: 'other', password, kind: 'user', groupIds: [group.id] })
  const key = initial.createKey(old.principal, { name: 'Synthetic legacy key', permissions: ['probe:read'] })
  initial.close()
  const legacy = new DatabaseSync(databasePath)
  legacy.prepare(`INSERT INTO passkey_credentials (id, subject_id, rp_id, credential_id, name, public_key, counter,
    transports, device_type, backed_up, created_at) VALUES (?, ?, 'old.local', ?, 'Old RP', ?, 0, '[]', 'singleDevice', 0, 1)`)
    .run('00000000-0000-0000-0000-000000000001', admin.id, 'old-key', Buffer.from([1]))
  legacy.prepare('INSERT INTO oidc_links VALUES (?, ?, ?, ?, ?)').run('https://issuer.example/', 'old-client', 'old-subject', admin.id, 1)
  legacy.exec('ALTER TABLE sessions DROP COLUMN origin; PRAGMA user_version = 11')
  const tables = ['subjects', 'groups', 'memberships', 'api_keys', 'plugin_credentials', 'passkey_credentials', 'oidc_links']
  const original = Object.fromEntries(tables.map(table => [table, legacy.prepare(`SELECT * FROM ${table}`).all()]))
  legacy.close()

  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'fixture.key'),
    '-out', join(directory, 'fixture.crt'), '-days', '1', '-subj', '/CN=fixture.local',
    '-addext', 'subjectAltName=DNS:fixture.local,DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })
  const [keyPem, cert] = await Promise.all([readFile(join(directory, 'fixture.key')), readFile(join(directory, 'fixture.crt'))])
  const bound = new WeakMap()
  let allowed, routeRegistry, authenticate
  async function dispatch(request, response, isTls) {
    const reply = (status, body, headers = {}) => { response.writeHead(status, headers); response.end(JSON.stringify(body)) }
    if (request.headersDistinct.host?.length !== 1 || (request.headersDistinct.origin?.length ?? 0) > 1) return reply(421, {})
    const origin = `${isTls ? 'https' : 'http'}://${request.headers.host}`
    if (!allowed.has(origin) || Boolean(request.socket.encrypted) !== isTls) return reply(421, {})
    bound.set(request, origin)
    const path = request.url.split('?', 1)[0]
    const route = routeRegistry.entries.get(`${request.method} ${path.slice(prefix.length)}`)
    if (!route || !path.startsWith(prefix)) return reply(404, {})
    const input = route.options.body === 'json' ? JSON.parse(await text(request)) : undefined
    const principal = route.options.authenticate === 'optional' ? authenticate({ request }) : null
    const view = Object.freeze({ method: request.method, url: request.url, headers: Object.freeze({ ...request.headers }),
      headersDistinct: request.headersDistinct, remoteAddress: request.socket.remoteAddress })
    bound.set(view, origin)
    const result = await route.handler(view, { principal, input, trustedOrigin: origin })
    return reply(result.status, result.body ?? null, result.headers)
  }
  for (const isTls of [false, false, true, true]) {
    const handler = (request, response) => dispatch(request, response, isTls).catch(() => {
      if (!response.headersSent) { response.writeHead(500); response.end('{}') }
      else response.destroy()
    })
    const server = isTls ? createHttpsServer({ key: keyPem, cert }, handler) : createHttpServer(handler)
    servers.push(server)
    await once(server.listen(0, '127.0.0.1'), 'listening')
  }
  const [http1, http2, tls1, tls2] = servers.map(server => server.address().port)
  const origins = {
    http: `http://fixture.local:${http1}`, httpOtherPort: `http://fixture.local:${http2}`,
    httpIp: `http://127.0.0.1:${http1}`, https: `https://fixture.local:${tls1}`,
    httpsOtherPort: `https://fixture.local:${tls2}`, httpsIp: `https://127.0.0.1:${tls1}`,
  }
  allowed = new Set(Object.values(origins))
  ctx = new Context()
  await ctx.use(FixtureRoutes)
  await ctx.use(FixtureActions)
  const mounted = ctx.use(identity, {
    databasePath, origins: [...allowed], passkeyOrigins: [origins.https, origins.httpsOtherPort],
    oidcOrigins: [origins.httpIp], oidcProviders: [{ id: 'loopback', label: 'Fixture', issuer: 'http://127.0.0.1:1',
      clientId: 'fixture-client', allowLoopbackHttp: true }],
    resolveRequestOrigin: request => bound.get(request) ?? null,
    respond: (status, body, headers) => ({ status, body, headers }),
  })
  await mounted
  assert.equal(mounted.state, FiberState.ACTIVE)
  routeRegistry = ctx.get('platformRoutes')
  authenticate = ctx.get('platformAuthenticate', false)
  const migrated = new DatabaseSync(databasePath)
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 12)
  for (const table of tables) assert.deepEqual(migrated.prepare(`SELECT * FROM ${table}`).all(), original[table], table)
  assert.equal(migrated.prepare('SELECT origin FROM sessions').get().origin, null)
  migrated.close()

  const login = origin => call(origin, 'login', { ca: cert, headers: { Origin: origin }, body: { username: 'admin', password } })
  const oldCookie = origin => `${originCookieName(origin, 'session')}=${old.token}`
  for (const origin of Object.values(origins)) {
    const result = await call(origin, 'me', { ca: cert, cookie: oldCookie(origin) })
    assert.equal(result.body.principal, null, `legacy session accepted on ${origin}`)
  }
  const httpLogin = await login(origins.http)
  const httpOtherLogin = await login(origins.httpOtherPort)
  const secureLogin = await login(origins.https)
  assert.equal(httpLogin.status, 200)
  assert.equal(httpOtherLogin.status, 200)
  assert.equal(secureLogin.status, 200)
  const cookieFor = response => response.headers['set-cookie'][0].split(';', 1)[0]
  const httpCookie = cookieFor(httpLogin), httpOtherCookie = cookieFor(httpOtherLogin), secureCookie = cookieFor(secureLogin)
  assert.notEqual(httpCookie.split('=')[0], httpOtherCookie.split('=')[0])
  assert.notEqual(originCookieName('http://fixture.local:5000', 'session'), originCookieName('https://fixture.local:5000', 'session'))
  assert.match(secureLogin.headers['set-cookie'][0], /^__Host-.*; Secure$/)
  for (const [origin, cookie] of [[origins.http, httpCookie], [origins.httpOtherPort, httpOtherCookie], [origins.https, secureCookie]]) {
    assert.equal((await call(origin, 'me', { ca: cert, cookie })).body.principal.id, admin.id)
  }
  const scope = ctx.get('platformCredentials').forPlugin('proxy-services')
  const proxyCredential = scope.issue({ type: 'proxy-subscription', subjectId: admin.id,
    resourceId: 'fixture-proxy', name: 'Synthetic proxy subscription' }).credential
  let providerFailure
  const privateMarker = 'synthetic-provider-private-secret'
  const unregister = scope.registerPersonal('proxy-subscription', { actions: ['reveal'], manage() {
    throw Object.assign(new Error(privateMarker), providerFailure)
  } })
  for (const [origin, cookie] of [[origins.http, httpCookie], [origins.https, secureCookie]]) {
    for (providerFailure of [{ code: 'engine_unavailable', status: 503 }, { code: 'unavailable', status: 503 },
      { code: 'credential_storage_unavailable', status: 503 }, { code: privateMarker, status: 503 },
      { code: 'forbidden', status: 403 }]) {
      const response = await call(origin, 'me/credentials/manage', { ca: cert, cookie, headers: { Origin: origin },
        body: { type: 'proxy-subscription', id: proxyCredential.id, operation: 'reveal' } })
      assert.equal(response.status, providerFailure.status)
      const expected = providerFailure.status === 403 ? 'forbidden' : providerFailure.code === 'credential_storage_unavailable'
        ? 'credential_storage_unavailable' : 'credential_provider_unavailable'
      assert.deepEqual(response.body, { error: expected })
      assert.equal(JSON.stringify(response.body).includes(privateMarker), false)
    }
  }
  unregister()
  const renamed = (sourceCookie, destination) => `${originCookieName(destination, 'session')}=${sourceCookie.split('=')[1]}`
  for (const [cookie, target] of [[httpCookie, origins.https], [secureCookie, origins.http], [httpCookie, origins.httpOtherPort],
    [secureCookie, origins.httpsOtherPort]]) {
    assert.equal((await call(target, 'me', { ca: cert, cookie: renamed(cookie, target) })).body.principal, null)
  }
  const mutate = (origin, cookie, source) => call(origin, 'me/profile', { ca: cert, cookie, headers: { Origin: source }, body: { bio: 'synthetic' } })
  assert.equal((await mutate(origins.http, httpCookie, origins.http)).status, 200)
  assert.equal((await mutate(origins.https, secureCookie, origins.https)).status, 200)
  assert.equal((await mutate(origins.http, httpCookie, origins.https)).status, 403)
  assert.equal((await mutate(origins.https, renamed(httpCookie, origins.https), origins.https)).status, 401)
  const forged = await call(origins.http, 'login', { headers: { Origin: origins.https, 'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': new URL(origins.https).host }, body: { username: 'admin', password } })
  assert.equal(forged.status, 403)
  const badHost = await call(origins.http, 'me', { headers: { Host: 'attacker.example' } })
  assert.equal(badHost.status, 421)
  const duplicateHost = await call(origins.http, 'me', { rawHeaders: ['Host', new URL(origins.http).host, 'Host', new URL(origins.http).host] })
  assert.equal(duplicateHost.status, 421)
  const duplicateOrigin = await call(origins.http, 'me', { rawHeaders: ['Host', new URL(origins.http).host,
    'Origin', origins.http, 'Origin', origins.http] })
  assert.equal(duplicateOrigin.status, 421)

  for (const origin of [origins.http, origins.httpIp, origins.httpsIp]) {
    assert.equal((await call(origin, 'login-options', { ca: cert })).body.passkeys, false)
    const denied = await call(origin, 'passkeys/login/options', { ca: cert, headers: { Origin: origin }, body: {} })
    assert.deepEqual([denied.status, denied.body.error], [409, 'passkey_unavailable'])
  }
  assert.equal((await call(origins.http, 'login-options')).body.providers.length, 0)
  assert.equal((await call(origins.httpIp, 'login-options')).body.providers[0].id, 'loopback')
  assert.equal((await call(origins.https, 'login-options', { ca: cert })).body.passkeys, true)
  const authenticator = makeAuthenticator(origins.https)
  const registration = await call(origins.https, 'me/passkeys/options', { ca: cert, cookie: secureCookie,
    headers: { Origin: origins.https }, body: { name: 'Fixture device', currentPassword: password } })
  assert.equal(registration.status, 200)
  const registered = await call(origins.https, 'me/passkeys/finish', { ca: cert, cookie: secureCookie,
    headers: { Origin: origins.https }, body: authenticator.registration(registration.body) })
  assert.equal(registered.status, 200)
  const keys = await call(origins.https, 'me/security', { ca: cert, cookie: secureCookie })
  assert.deepEqual(keys.body.passkeys.map(value => value.name), ['Fixture device'])
  const challenge = await call(origins.https, 'passkeys/login/options', { ca: cert, headers: { Origin: origins.https }, body: {} })
  const assertion = authenticator.assertion(challenge.body)
  const cross = await call(origins.httpsOtherPort, 'passkeys/login/finish', { ca: cert,
    headers: { Origin: origins.httpsOtherPort }, body: assertion })
  assert.deepEqual([cross.status, cross.body.error], [409, 'passkey_ceremony_expired'])
  const passkeyLogin = await call(origins.https, 'passkeys/login/finish', { ca: cert, headers: { Origin: origins.https }, body: assertion })
  assert.equal(passkeyLogin.status, 200)
  assert.equal((await call(origins.https, 'me', { ca: cert, cookie: cookieFor(passkeyLogin) })).body.principal.id, admin.id)

  const view = { method: 'GET', headers: {} }
  bound.set(view, origins.http)
  const me = routeRegistry.entries.get('GET me').handler
  assert.equal((await me(view, { trustedOrigin: origins.https })).status, 403)
  assert.equal((await me(view, { trustedOrigin: null })).status, 403)
  assert.equal((await me(view, {})).status, 403)
  const logout = await call(origins.http, 'logout', { cookie: httpCookie, headers: { Origin: origins.http }, body: {} })
  assert.equal(logout.status, 200)
  assert.equal((await call(origins.http, 'me', { cookie: httpCookie })).body.principal, null)
  assert.equal((await call(origins.https, 'me', { ca: cert, cookie: secureCookie })).body.principal.id, admin.id)
  const reopened = openIdentityStore({ databasePath })
  assert.equal(reopened.resolveApiKey(key.token).id, admin.id)
  reopened.close()
})

dualOriginTest('origin policy rejects unsafe passkey names and requires a controlled resolver', () => {
  for (const [origin, expected] of [
    ['https://nas.local:8443', true], ['https://localhost:8443', true], ['https://intranet:8443', false],
    ['https://co.uk', false], ['https://github.io', false], ['https://127.0.0.1', false], ['https://[::1]', false],
    ['https://xn--fsqu00a.xn--0zwm56d', true], ['https://nas.local.', false], ['https://-bad.local', false],
    ['http://localhost:3000', false],
  ]) assert.equal(isPasskeyOrigin(origin), expected, origin)
  assert.throws(() => createOriginPolicy({ origin: 'http://127.0.0.1:3000' }), /trusted request origin resolver/)
  assert.throws(() => createOriginPolicy({ origin: 'http://nas.local:3000', allowLegacyLoopbackOrigin: true }), /trusted request origin resolver/)
  assert.throws(() => createOriginPolicy({ origins: ['https://nas.local:8443'], passkeyOrigins: ['https://nas.local:8443'] }), /trusted request origin resolver/)
  assert.throws(() => createOriginPolicy({ origin: 'https://localhost:3000', allowLegacyLoopbackOrigin: true,
    passkeyOrigins: ['https://localhost:3000'] }), /trusted request origin resolver/)
  assert.throws(() => isPasskeyOrigin('https://例子.测试'), /Invalid browser origin/)
})
