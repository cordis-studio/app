import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttp, request } from 'node:http'
import { createServer as createHttps, request as requestHttps } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const archive = process.env.CORDISS_TEST_PROXY_1102_PACKAGE
const expectedArchiveDigest = '2b5f662fa717ab72eafe1fa15f029ba4c8924fe8056023858d1df02e986a425f'
const engine = process.env.CORDISS_TEST_PROXY_ENGINE
const expected = process.env.CORDISS_TEST_LEGACY_SUBSCRIPTION_STATUS
const defaultHostedOrigin = 'https://shares.fixture.invalid:8443'
const feedPrefix = '/v1/plugins/proxy-services/subscription/'
const identityPath = '/v1/plugins/identity'
const permissions = ['device:read', 'plugins:develop']

function restrictEnvironment(t, overrides) {
  const previous = new Map()
  for (const key of new Set([...Object.keys(process.env).filter(key => key.startsWith('CORDISS_PROXY_')), ...Object.keys(overrides)])) {
    previous.set(key, process.env[key])
    delete process.env[key]
  }
  Object.assign(process.env, overrides)
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

async function allocatePort() {
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

async function rpc(port, path, { method = 'GET', body, headers = {}, socketPath, ca } = {}) {
  const outgoing = (ca ? requestHttps : request)({
    ...(socketPath ? { socketPath } : { hostname: '127.0.0.1', port }), path, method, agent: false,
    ...(ca && { ca, rejectUnauthorized: true }),
    signal: AbortSignal.timeout(8_000),
    headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
  })
  outgoing.end(body === undefined ? undefined : JSON.stringify(body))
  const [response] = await once(outgoing, 'response')
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }
}

async function edgeFixture(t, directory, protocol, gid, tls) {
  const dir = join(directory, protocol === 'https' ? 'secure' : 'plain')
  await mkdir(dir)
  await chown(dir, process.getuid(), gid)
  await chmod(dir, 0o2710)
  const info = await lstat(dir)
  assert.equal(info.mode & 0o7777, 0o2710, 'Use a local setup that preserves setgid socket directory permissions')
  const socketPath = join(dir, 'app.sock')
  const server = tls ? createHttps(tls) : createHttp()
  server.on('request', (incoming, response) => {
    const headers = { ...incoming.headers, 'x-cordiss-client-ip': incoming.socket.remoteAddress }
    const upstream = request({ socketPath, path: incoming.url, method: incoming.method, headers, agent: false }, result => {
      response.writeHead(result.statusCode, result.headers)
      result.pipe(response)
    })
    upstream.once('error', () => response.destroy())
    incoming.pipe(upstream)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  const { port } = server.address()
  const origin = protocol + '://127.0.0.1:' + port
  return { origin, port, listener: { socketPath, protocol, gid, origins: [origin] } }
}

function parsed(result, status = 200) {
  assert.equal(result.status, status)
  try { return JSON.parse(result.body) }
  catch { throw new Error('Synthetic HTTP fixture returned invalid JSON') }
}

async function eventually(check) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await check()
    if (result !== undefined) return result
    await delay(50)
  }
  assert.fail('Synthetic gateway did not reach the expected state')
}

test('installed proxy-services 1.10.2 reproduces the old HTTP bearer exposure or is blocked by upgraded Host', {
  skip: !engine || !archive || !expected ? 'Set sandbox engine, 1.10.2 package and expected status' : false, timeout: 35_000,
}, async t => {
  assert(['200', '404'].includes(expected), 'Expected status must be 200 (baseline) or 404 (upgraded Host)')
  const digest = createHash('sha256').update(await readFile(archive)).digest('hex')
  assert.equal(digest, expectedArchiveDigest, 'Use the recorded old bundle artifact')
  const directory = await realpath(await mkdtemp(join(expected === '404' ? '/tmp' : tmpdir(), 'c-old-bundle-')))
  const dataDirectory = join(directory, 'data'), web = join(directory, 'web'), extraction = join(directory, 'marketplace')
  let platform
  t.after(async () => {
    try { await platform?.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  await Promise.all([dataDirectory, web, extraction].map(path => mkdir(path, { mode: 0o700 })))
  await writeFile(join(web, 'index.html'), '<!doctype html><title>Fixture</title>', { mode: 0o600 })
  await promisify(execFile)('tar', ['-xzf', archive, '-C', extraction], { timeout: 5_000, maxBuffer: 64 * 1024 })
  const bundle = join(extraction, 'package')
  const manifest = JSON.parse(await readFile(join(bundle, 'cordiss.plugin.json')))
  assert.equal(manifest.id, 'proxy-services')
  assert.equal(manifest.version, '1.10.2')
  const packagedBackend = await readFile(join(bundle, manifest.entries.backend))

  let ca, httpsEdge, httpEdge
  if (expected === '404') {
    const certFile = join(directory, 'cert.pem'), keyFile = join(directory, 'key.pem')
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', certFile, '-keyout', keyFile])
    ca = await readFile(certFile)
    const httpGid = process.getgid()
    const httpsGid = process.getgroups().find(id => id !== httpGid)
    assert(httpsGid !== undefined, 'The isolated fixture needs two groups available to its user')
    httpsEdge = await edgeFixture(t, directory, 'https', httpsGid, { cert: ca, key: await readFile(keyFile) })
    httpEdge = await edgeFixture(t, directory, 'http', httpGid)
  }
  const hostedOrigin = httpsEdge?.origin ?? defaultHostedOrigin
  const admin = { username: 'fixture-owner', password: randomBytes(32).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions }) }
  finally { identity.close() }

  const gatewayPort = await allocatePort()
  restrictEnvironment(t, {
    CORDISS_PROXY_GATEWAY_URL: 'http://127.0.0.1:' + gatewayPort,
    CORDISS_PROXY_SUBSCRIPTION_ORIGIN: hostedOrigin,
    CORDISS_PROXY_ENGINE: engine,
  })
  async function start(store) {
    return startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory, pluginStore: store,
      ...(httpsEdge && { trustedListeners: [httpEdge.listener, httpsEdge.listener] }) },
      { webRoot: new URL(pathToFileURL(web).href + '/') })
  }
  function client() {
    const port = httpsEdge?.port ?? platform.address.port
    const origin = httpsEdge?.origin ?? 'http://127.0.0.1:' + port
    async function login(credential) {
      const reply = await rpc(port, identityPath + '/login', { ca, method: 'POST', body: credential, headers: { Origin: origin } })
      assert.equal(reply.status, 200)
      const cookie = reply.headers['set-cookie']?.[0]
      assert(typeof cookie === 'string' && (httpsEdge ? /(?:^|;)\s*Secure(?:;|$)/.test(cookie) : cookie.startsWith('cordiss-session=')))
      return cookie.split(';', 1)[0]
    }
    function browser(cookie, path, body) {
      return rpc(port, path, { ca, method: body === undefined ? 'GET' : 'POST', body, headers: { Cookie: cookie, Origin: origin } })
    }
    async function action(cookie, name, input) {
      return parsed(await browser(cookie, '/v1/actions/' + name, { input })).result
    }
    return { port, login, browser, action }
  }

  platform = await start([{ directory: bundle, trusted: true, label: 'Fixture legacy package', permissions }])
  let api = client()
  let owner = await api.login(admin)
  const catalog = parsed(await api.browser(owner, '/v1/plugins/plugin-manager/install', { id: 'proxy-services' }))
  assert(catalog.installed?.some(item => item.id === manifest.id && item.version === manifest.version && item.enabled))
  const installedBackend = join(dataDirectory, 'plugin-manager', manifest.id, 'package', manifest.entries.backend)
  assert((await readFile(installedBackend)).equals(packagedBackend), 'Installed backend must match the archived bytes')

  await platform.close()
  platform = undefined
  await rm(extraction, { recursive: true, force: true })
  // The restarted app can load only the package installed into the fixture data directory.
  platform = await start([])
  api = client()
  owner = await api.login(admin)
  const installed = parsed(await api.browser(owner, '/v1/plugins/plugin-manager/catalog'))
  assert(installed.installed?.some(item => item.id === manifest.id && item.version === manifest.version && item.enabled))

  const member = { username: 'fixture-member', password: randomBytes(32).toString('base64url') }
  const subject = await api.action(owner, 'identity.create-subject', { ...member, kind: 'user', groupIds: [] })
  assert.equal(subject.kind, 'user')
  assert.deepEqual(subject.permissions, [])
  // Use a literal that passes the production parser. It is never dialed; the
  // egress sandbox additionally denies non-loopback traffic even if a bug dials.
  await api.action(owner, 'proxy-services.source-save', { label: 'Fixture inventory', kind: 'inline', content: JSON.stringify({
    proxies: [{ name: 'Fixture route', type: 'http', server: '1.1.1.1', port: 38080 }],
  }) })
  const sources = await api.action(owner, 'proxy-services.sources', {})
  assert.equal(sources.nodes.length, 1)
  const grant = await api.action(owner, 'proxy-services.share-save', { accountId: subject.id, label: 'Fixture grant', nodeIds: [sources.nodes[0].id] })
  assert(/^g-[a-f0-9]{24}$/.test(grant.id))
  const recipient = await api.login(member)
  const revealed = await eventually(async () => {
    const result = await api.browser(recipient, identityPath + '/me/credentials/manage', {
      type: 'proxy-subscription', id: grant.id, operation: 'reveal',
    })
    return result.status === 503 ? undefined : parsed(result)
  })
  let url
  try { url = new URL(revealed.url) } catch { throw new Error('Legacy fixture did not mint a URL') }
  assert(url.origin === hostedOrigin && /^\/v1\/plugins\/proxy-services\/subscription\/p-[A-Za-z0-9_-]{43}$/.test(url.pathname))

  async function downloads() {
    const result = await api.browser(recipient, identityPath + '/me/credentials/proxy-subscription/' + grant.id + '/usage')
    const events = parsed(result).events
    return events.filter(entry => entry.operation === 'download').length
  }
  const before = await downloads()
  const headers = {
    Host: url.host, Origin: url.origin, Forwarded: 'for=127.0.0.1;proto=https;host=' + url.host,
    'X-Forwarded-Host': url.host, 'X-Forwarded-Proto': 'https',
    'X-CordisS-Trusted-Origin': url.origin, 'X-CordisS-Trusted-Transport': 'https',
  }
  if (httpEdge) {
    const socket = httpEdge.listener.socketPath
    const authority = new URL(httpEdge.origin).host
    // Exercise the actual HTTP Unix listener both without and with spoofed
    // forwarding metadata. The trusted Host must remain the HTTP authority.
    for (const extra of [{}, { ...headers, Host: authority, Origin: httpEdge.origin }]) {
      const received = await rpc(undefined, url.pathname, { socketPath: socket, headers: {
        Host: authority, ...extra, 'X-CordisS-Client-IP': '127.0.0.1',
      } })
      assert.equal(received.status, 404)
      assert.equal(received.headers.location, undefined)
      assert(!received.body.includes(Buffer.from('proxies')))
    }
    const viaHttp = await rpc(httpEdge.port, url.pathname, { headers: {
      ...headers, Host: authority, Origin: httpEdge.origin, 'X-CordisS-Client-IP': '203.0.113.7',
    } })
    assert.equal(viaHttp.status, 404)
    assert.equal(viaHttp.headers.location, undefined)
    assert.equal(await downloads(), before)

    const secure = await rpc(httpsEdge.port, url.pathname, { ca })
    const feed = parsed(secure)
    assert(feed.proxies?.length === 1 && typeof feed.proxies[0].password === 'string')
    await eventually(async () => await downloads() === before + 1 ? true : undefined)
    t.diagnostic('HTTP direct, spoofed, and edge requests returned 404; TLS edge returned 200 and added the only download event')
    return
  }
  for (const requestHeaders of [{}, headers]) {
    const received = await rpc(api.port, url.pathname, { headers: requestHeaders })
    assert.equal(received.status, Number(expected))
    assert.equal(received.headers.location, undefined)
    if (expected === '200') {
      const exported = parsed(received)
      assert(exported.proxies?.length === 1 && typeof exported.proxies[0].password === 'string')
    } else {
      assert(received.body.length === 0 || !received.body.includes(Buffer.from('proxies')))
    }
  }
  if (expected === '200') {
    await eventually(async () => await downloads() === before + 2 ? true : undefined)
  } else {
    // A valid token against the old handler would record the download before
    // rendering. The old engine is ready because reveal succeeded above.
    assert.equal(await downloads(), before)
  }
  t.diagnostic('Direct and spoofed HTTP each returned ' + expected + ' from the restarted fixture')
})
