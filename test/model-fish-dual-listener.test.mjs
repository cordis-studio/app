import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, chown, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as requestHttp } from 'node:http'
import { createServer as createHttpsServer, request as requestHttps } from 'node:https'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { checkServerIdentity } from 'node:tls'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { createModelServicesPlugin } from '../plugins/model-services/backend.mjs'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const run = promisify(execFile), ip = '127.0.0.1'
const fish = '/v1/plugins/model-services/gateway/fish-mcp/'
const dualCandidate = await import('../src/trusted-listeners.js').then(() => true).catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/src/trusted-listeners.js')) return false
  throw error
})

async function edge(protocol, socketPath, tls) {
  const dispatch = (incoming, outgoing) => {
    const headers = []
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      if (incoming.rawHeaders[i].toLowerCase() !== 'x-cordiss-client-ip') headers.push(incoming.rawHeaders[i], incoming.rawHeaders[i + 1])
    }
    headers.push('X-Cordiss-Client-IP', ip)
    const upstream = requestHttp({ socketPath, path: incoming.url, method: incoming.method, headers, agent: false }, response => {
      outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing)
    })
    upstream.on('error', () => outgoing.destroy()); incoming.pipe(upstream)
  }
  const server = protocol === 'https' ? createHttpsServer(tls, dispatch) : createHttpServer(dispatch)
  server.listen(0, ip); await once(server, 'listening')
  const port = server.address().port, origin = `${protocol}://${ip}:${port}`
  const call = (path, { input, raw, cookie, headers: extra = {} } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (input === undefined ? undefined : JSON.stringify(input))
    const headers = { Host: new URL(origin).host, ...(payload !== undefined && { Origin: origin,
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(cookie && { Cookie: cookie }), ...extra }
    const makeRequest = protocol === 'https' ? requestHttps : requestHttp
    const request = makeRequest({ hostname: ip, port, path, method: payload === undefined ? 'GET' : 'POST', headers, agent: false,
      signal: AbortSignal.timeout(5000), ...(tls && { ca: tls.cert, servername: '', rejectUnauthorized: true,
        checkServerIdentity: (_name, certificate) => checkServerIdentity(ip, certificate) }) }, async response => {
      const chunks = []; for await (const chunk of response) chunks.push(chunk)
      resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() })
    })
    request.on('error', reject); request.end(payload)
  })
  return { origin, server, call }
}

test('Fish OAuth uses real dual-listener transport and keeps HTTP manual authorization', {
  timeout: 45000, skip: dualCandidate ? false : 'Dual-socket listener candidate is not part of this release',
}, async t => {
  const groups = [...new Set([process.getgid(), ...process.getgroups()])].filter(group => group > 0)
  if (groups.length < 2) return t.skip('Two permitted non-root groups are required for isolated gateway sockets')
  const directory = await realpath(await mkdtemp(join(await realpath('/tmp'), 'cfi-')))
  let app, dispose
  const edges = [], originalFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = originalFetch
    await dispose?.()
    await app?.close()
    for (const item of edges) { item.server.closeAllConnections(); await new Promise(done => item.server.close(done)) }
    await rm(directory, { recursive: true, force: true })
  })
  const sockets = []
  for (const [index, name] of ['h', 's'].entries()) {
    const dir = join(directory, name); await mkdir(dir); await chown(dir, process.getuid(), groups[index]); await chmod(dir, 0o2710); sockets.push(join(dir, 'app.sock'))
  }
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem')
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + ip,
    '-addext', 'subjectAltName=IP:' + ip, '-out', cert, '-keyout', key])
  const http = await edge('http', sockets[0]); edges.push(http)
  const https = await edge('https', sockets[1], { key: await readFile(key), cert: await readFile(cert) }); edges.push(https)
  const credentials = { username: 'synthetic-fish-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  let registrations = 0, exchanges = 0
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input)
    if (url.origin !== 'https://api.fish.audio') throw new Error('unexpected_external_network')
    if (url.pathname === '/oauth/register') { registrations++; return Response.json({ client_id: 'synthetic-client-' + registrations }) }
    if (url.pathname === '/oauth/token') { exchanges++; return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', token_type: 'Bearer', scope: 'mcp', expires_in: 3600 }) }
    throw new Error('unexpected_provider_endpoint')
  }
  app = await startApplication({ dataDirectory: directory, pluginStore: [], passkeyOrigins: [], oidcOrigins: [],
    trustedListeners: [{ protocol: 'http', socketPath: sockets[0], origins: [http.origin], gid: groups[0] },
      { protocol: 'https', socketPath: sockets[1], origins: [https.origin], gid: groups[1] }] })
  const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
  dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({}), { grants: manifest.permissions, credentials: 1, config: {} })
  async function login(target) {
    const result = await target.call('/v1/plugins/identity/login', { input: credentials })
    assert.equal(result.status, 200, result.body)
    return result.headers['set-cookie'][0].split(';')[0]
  }
  const httpCookie = await login(http), httpsCookie = await login(https)
  const plainOverview = await http.call('/v1/plugins/model-services/gateway/overview', { cookie: httpCookie })
  const tlsOverview = await https.call('/v1/plugins/model-services/gateway/overview', { cookie: httpsCookie })
  assert.equal(JSON.parse(plainOverview.body).fishMcpAutomaticAvailable, false)
  assert.equal(JSON.parse(tlsOverview.body).fishMcpAutomaticAvailable, true)
  const forbidden = await http.call(fish + 'authorize/start', { raw: '{broken', cookie: httpCookie,
    headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': new URL(https.origin).host, 'X-Cordiss-Client-IP': '203.0.113.7' } })
  assert.equal(forbidden.status, 404); assert.equal(registrations, 0)
  const started = await https.call(fish + 'authorize/start', { input: { mode: 'automatic' }, cookie: httpsCookie })
  assert.equal(started.status, 200, started.body)
  const automatic = JSON.parse(started.body), state = new URL(automatic.authorizationUrl).searchParams.get('state')
  assert.equal(automatic.redirectUri, https.origin + fish + 'callback')
  const callbackUrl = automatic.redirectUri + '?state=' + state + '&code=synthetic-code'
  const bypass = await http.call(fish + 'authorize/finish-manual', { input: { flowId: automatic.flowId, callbackUrl }, cookie: httpCookie })
  assert.equal(bypass.status, 400); assert.equal(exchanges, 0)
  const callbackPath = fish + 'callback?state=' + state + '&code=synthetic-code'
  assert.equal((await http.call(callbackPath, { headers: { 'X-Forwarded-Proto': 'https' } })).status, 404)
  const callback = await https.call(callbackPath)
  assert.equal(callback.status, 200); assert(!callback.body.includes('synthetic-code'))
  const finished = await https.call(fish + 'authorize/finish', { input: { flowId: automatic.flowId }, cookie: httpsCookie })
  assert.equal(finished.status, 200, finished.body)
  const sourceId = JSON.parse(finished.body).sourceId
  const manualStart = await http.call(fish + 'authorize/manual', { input: { mode: 'manual', sourceId }, cookie: httpCookie })
  assert.equal(manualStart.status, 200, manualStart.body)
  const manual = JSON.parse(manualStart.body)
  assert.equal(manual.redirectUri, 'http://127.0.0.1:14573/fish-mcp/callback')
  const manualState = new URL(manual.authorizationUrl).searchParams.get('state')
  const manualFinish = await http.call(fish + 'authorize/finish-manual', { input: { flowId: manual.flowId,
    callbackUrl: `${manual.redirectUri}?state=${manualState}&code=synthetic-manual` }, cookie: httpCookie })
  assert.equal(manualFinish.status, 200, manualFinish.body)
  assert.equal(JSON.parse(manualFinish.body).sourceId, sourceId)
  assert.equal(registrations, 2); assert.equal(exchanges, 2)
})

test('Fish automatic OAuth uses the current host-attested HTTPS proxy', { timeout: 30000 }, async t => {
  const directory = await realpath(await mkdtemp(join(await realpath('/tmp'), 'fish-trusted-proxy-')))
  const data = join(directory, 'data'), key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem')
  const proof = randomBytes(32).toString('base64url')
  await mkdir(data, { mode: 0o700 })
  await writeFile(join(data, '.trusted-https-proxy'), proof, { mode: 0o600 })
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + ip,
    '-addext', 'subjectAltName=IP:' + ip, '-out', cert, '-keyout', key])
  const certificate = await readFile(cert), credentials = { username: 'fixture-proxy-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(data, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  let app, dispose, backendPort, registrations = 0, exchanges = 0
  const originalFetch = globalThis.fetch
  const proxy = createHttpsServer({ key: await readFile(key), cert: certificate }, (incoming, outgoing) => {
    const headers = { ...incoming.headers, 'x-cordiss-proxy-proof': proof }
    const upstream = requestHttp({ host: ip, port: backendPort, path: incoming.url, method: incoming.method, headers, agent: false }, response => {
      outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing)
    })
    upstream.on('error', () => outgoing.destroy()); incoming.pipe(upstream)
  })
  proxy.listen(0, ip); await once(proxy, 'listening')
  t.after(async () => {
    globalThis.fetch = originalFetch
    await dispose?.(); await app?.close()
    proxy.closeAllConnections(); await new Promise(done => proxy.close(done))
    await rm(directory, { recursive: true, force: true })
  })
  const port = proxy.address().port, origin = `https://${ip}:${port}`
  globalThis.fetch = async input => {
    const url = new URL(input)
    if (url.href === 'https://api.fish.audio/oauth/register') { registrations++; return Response.json({ client_id: 'synthetic-client' }) }
    if (url.href === 'https://api.fish.audio/oauth/token') { exchanges++; return Response.json({ access_token: 'synthetic-access',
      refresh_token: 'synthetic-refresh', token_type: 'Bearer', scope: 'mcp', expires_in: 3600 }) }
    throw new Error('unexpected_external_network')
  }
  app = await startApplication({ port: 0, bindHost: ip, origin, dataDirectory: data, pluginStore: [] })
  backendPort = app.address.port
  const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
  dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({}), { grants: manifest.permissions, credentials: 1, config: {} })
  async function call(path, { input, cookie, direct = false } = {}) {
    const payload = input === undefined ? undefined : JSON.stringify(input)
    const headers = { Host: new URL(origin).host, ...(payload !== undefined && { Origin: origin, 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload) }), ...(cookie && { Cookie: cookie }), ...(direct && { 'X-Forwarded-Proto': 'https' }) }
    return new Promise((resolve, reject) => {
      const send = direct ? requestHttp : requestHttps
      const req = send({ host: ip, port: direct ? backendPort : port, path, method: payload === undefined ? 'GET' : 'POST', headers,
        agent: false, signal: AbortSignal.timeout(5000), ...(direct ? {} : { ca: certificate, servername: '', rejectUnauthorized: true,
          checkServerIdentity: (_name, peer) => checkServerIdentity(ip, peer) }) }, async response => {
        const chunks=[];for await(const chunk of response)chunks.push(chunk)
        resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString()})
      })
      req.on('error',reject);req.end(payload)
    })
  }
  const login = await call('/v1/plugins/identity/login', { input: credentials })
  assert.equal(login.status, 200, login.body)
  const cookie = login.headers['set-cookie'][0].split(';')[0]
  const forged = await call(fish + 'authorize/start', { input: { mode: 'automatic' }, cookie, direct: true })
  assert.equal(forged.status, 404); assert.equal(registrations, 0)
  const overview = await call('/v1/plugins/model-services/gateway/overview', { cookie })
  assert.equal(JSON.parse(overview.body).fishMcpAutomaticAvailable, true)
  const started = await call(fish + 'authorize/start', { input: { mode: 'automatic' }, cookie })
  assert.equal(started.status, 200, started.body)
  const flow = JSON.parse(started.body), state = new URL(flow.authorizationUrl).searchParams.get('state')
  assert.equal(flow.redirectUri, origin + fish + 'callback')
  const callback = fish + 'callback?state=' + state + '&code=synthetic-code'
  assert.equal((await call(callback, { direct: true })).status, 404)
  assert.equal((await call(callback)).status, 200)
  const finished = await call(fish + 'authorize/finish', { input: { flowId: flow.flowId }, cookie })
  assert.equal(finished.status, 200, finished.body)
  const connected = JSON.parse(finished.body)
  assert.equal(connected.status, 'connected')
  // An already-open older HTTPS UI may still use these paths for manual mode.
  const legacyStart = await call(fish + 'authorize/start', { input: { mode: 'manual', sourceId: connected.sourceId }, cookie })
  assert.equal(legacyStart.status, 200, legacyStart.body)
  const legacy = JSON.parse(legacyStart.body), legacyState = new URL(legacy.authorizationUrl).searchParams.get('state')
  const legacyFinish = await call(fish + 'authorize/finish', { input: { flowId: legacy.flowId,
    callbackUrl: legacy.redirectUri + '?state=' + legacyState + '&code=synthetic-legacy' }, cookie })
  assert.equal(legacyFinish.status, 200, legacyFinish.body)
  assert.equal(JSON.parse(legacyFinish.body).sourceId, connected.sourceId)
  assert.equal(registrations, 2); assert.equal(exchanges, 2)
})

for (const allowLoopbackSecureContext of [false, true]) {
  test(`Fish loopback automatic authorization follows the explicit host opt-in (${allowLoopbackSecureContext})`, { timeout: 30000 }, async t => {
    const directory = await realpath(await mkdtemp(join(await realpath('/tmp'), 'cfl-')))
    let app, dispose, registrations = 0
    const originalFetch = globalThis.fetch
    t.after(async () => { globalThis.fetch = originalFetch; await dispose?.(); await app?.close(); await rm(directory, { recursive: true, force: true }) })
    const credentials = { username: 'synthetic-loopback-admin', password: randomBytes(24).toString('base64url') }
    const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
    try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
    globalThis.fetch = async input => {
      const url = new URL(input)
      if (url.href !== 'https://api.fish.audio/oauth/register') throw new Error('unexpected_external_network')
      registrations++; return Response.json({ client_id: 'synthetic-loopback-client' })
    }
    app = await startApplication({ port: 0, bindHost: ip, dataDirectory: directory, pluginStore: [], allowLoopbackSecureContext })
    const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
    dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({}), { grants: manifest.permissions, credentials: 1, config: {} })
    const origin = `http://${ip}:${app.address.port}`
    const login = await originalFetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const overview = await originalFetch(origin + '/v1/plugins/model-services/gateway/overview', { headers: { Cookie: cookie } })
    assert.equal((await overview.json()).fishMcpAutomaticAvailable, allowLoopbackSecureContext)
    const started = await originalFetch(origin + fish + 'authorize/start', { method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: JSON.stringify({ mode: 'automatic' }) })
    if (!allowLoopbackSecureContext) {
      assert.equal(started.status, 404); assert.equal(registrations, 0)
      return
    }
    assert.equal(started.status, 200)
    const value = await started.json(), state = new URL(value.authorizationUrl).searchParams.get('state')
    assert.equal(value.redirectUri, origin + fish + 'callback')
    const callback = await originalFetch(origin + fish + 'callback?state=' + state + '&code=synthetic-loopback')
    assert.equal(callback.status, 200)
    assert.equal(registrations, 1)
  })
}
