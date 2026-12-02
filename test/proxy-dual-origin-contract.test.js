import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, chown, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { createServer as createHttpServer, request as requestHttp } from 'node:http'
import { createServer as createHttpsServer, request as requestHttps } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkServerIdentity } from 'node:tls'
import { promisify } from 'node:util'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import identity, { openIdentityStore } from '../plugins/identity/src/index.js'
const candidate = await import('../plugins/identity/src/origins.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/plugins/identity/src/origins.js')) return null
  throw error
})
const { originCookieName } = candidate ?? {}
import { proxyDeploymentFromEnv } from '../plugins/proxy-services/gateway.js'
import { registerProxySubscriptions } from '../plugins/proxy-services/subscriptions.js'
import { createHost, httpResponse } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const identityPath = '/v1/plugins/identity'
const personalPath = identityPath + '/me/credentials/manage'
const loopback = '127.0.0.1'
const targetNode = 'n-' + 'a'.repeat(32)
const sourceId = 's-' + 'b'.repeat(24)
const password = 'synthetic dual origin password'
const run = promisify(execFile)
const listenerGroups = [...new Set([process.getgid?.(), ...(process.getgroups?.() ?? [])])]
  .filter(gid => Number.isSafeInteger(gid) && gid > 0)

async function bindEdge(protocol, socketPath, tls) {
  // A genuine listener chooses the socket. No request header selects ingress.
  // Keep other client-supplied headers intact to exercise the Host's rejection.
  const dispatch = (incoming, outgoing) => {
    const peer = incoming.socket.remoteAddress
    if (peer !== loopback) return outgoing.writeHead(400).end()
    const raw = incoming.rawHeaders
    const headers = []
    for (let index = 0; index < raw.length; index += 2) {
      if (raw[index].toLowerCase() !== 'x-cordiss-client-ip') headers.push(raw[index], raw[index + 1])
    }
    headers.push('X-CordisS-Client-IP', peer)
    const upstream = requestHttp({
      socketPath, path: incoming.url, method: incoming.method, headers, agent: false,
    }, response => {
      outgoing.writeHead(response.statusCode, response.headers)
      response.pipe(outgoing)
    })
    upstream.on('error', () => outgoing.destroy())
    incoming.pipe(upstream)
  }
  const server = protocol === 'https' ? createHttpsServer(tls, dispatch) : createHttpServer(dispatch)
  server.listen(0, loopback)
  await once(server, 'listening')
  const { port } = server.address()
  const origin = `${protocol}://${loopback}:${port}`
  return {
    origin, server,
    async request(path, { input, cookie, headers: overrides } = {}) {
      const payload = input === undefined ? undefined : JSON.stringify(input)
      const headers = {
        Host: new URL(origin).host,
        ...(payload !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(cookie && { Cookie: cookie }), ...overrides,
      }
      const request = protocol === 'https' ? requestHttps : requestHttp
      return new Promise((resolve, reject) => {
        const upstream = request({
          hostname: loopback, port, path, method: payload ? 'POST' : 'GET', headers, agent: false,
          signal: AbortSignal.timeout(4_000),
          ...(tls && { ca: tls.cert, servername: '', rejectUnauthorized: true,
            checkServerIdentity: (_name, certificate) => checkServerIdentity(loopback, certificate) }),
        }, async response => {
          try {
            const chunks = []
            for await (const chunk of response) chunks.push(chunk)
            resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() })
          } catch (error) { reject(error) }
        })
        upstream.once('error', reject)
        upstream.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'cdo-')))
  const databasePath = join(directory, 'id.db')
  let platform, state
  const edges = []
  t.after(async () => {
    try {
      for (const { server } of edges) await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
      await platform?.close()
    } finally {
      state?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
  const sockets = []
  for (const [index, name] of ['h', 's'].entries()) {
    const dir = join(directory, name)
    await mkdir(dir)
    await chown(dir, process.getuid(), listenerGroups[index])
    await chmod(dir, 0o2710)
    const info = await stat(dir)
    assert.equal(info.gid, listenerGroups[index])
    assert.equal(info.mode & 0o7777, 0o2710, 'The test filesystem must preserve setgid socket directories')
    sockets.push(join(dir, 'app.sock'))
  }
  const keyFile = join(directory, 'key.pem'), certFile = join(directory, 'cert.pem')
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + loopback, '-addext', 'subjectAltName=IP:' + loopback, '-out', certFile, '-keyout', keyFile])
  const http = await bindEdge('http', sockets[0])
  edges.push(http)
  const https = await bindEdge('https', sockets[1], { key: await readFile(keyFile), cert: await readFile(certFile) })
  edges.push(https)

  const accounts = new Map()
  const store = openIdentityStore({ databasePath })
  try {
    await store.bootstrapAdministrator({ username: 'fixture-admin', password, permissions: ['device:read', 'plugins:develop'] })
    const { principal } = await store.login({ username: 'fixture-admin', password })
    const group = store.createGroup(principal, { name: 'Fixture device access', permissions: ['device:read'] })
    for (const [name, groupIds] of [['fixture-ordinary', []], ['fixture-reader', [group.id]]]) {
      const account = await store.createSubject(principal, { kind: 'user', username: name, password, groupIds })
      accounts.set(name, account.id)
    }
  } finally { store.close() }
  state = await openPluginState(directory)
  state.forPlugin('proxy-services').update(root => {
    root.proxySubscriptions = {
      sources: [{ id: sourceId, label: 'Fixture source', kind: 'inline', error: null, skipped: 0, updatedAt: Date.now(), nodes: [{
        id: targetNode, label: 'Fixture node', type: 'http',
        proxy: { name: 'Fixture node', type: 'http', server: 'proxy.fixture.invalid', port: 8080 },
      }] }],
      grants: [], imported: [],
    }
  })
  platform = await createHost({
    pluginState: state,
    trustedListeners: [
      { protocol: 'http', socketPath: sockets[0], origins: [http.origin], gid: listenerGroups[0] },
      { protocol: 'https', socketPath: sockets[1], origins: [https.origin], gid: listenerGroups[1] },
    ],
  })
  platform.installActionRoutes()
  let canAssign
  await platform.mountPlugin('identity', identity, {
    origins: [https.origin, http.origin], resolveRequestOrigin: platform.resolveRequestOrigin,
    databasePath, respond: httpResponse,
    onSubjectEligibility: check => { canAssign = check },
  })
  await platform.mountPlugin('fixture-ingress', {
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('peer', { public: true }, (request, context) => ({
        client: request.remoteAddress, origin: context.trustedOrigin, transport: context.trustedTransport,
      }))
    },
  })
  const manifest = JSON.parse(await readFile(new URL('../plugins/proxy-services/cordiss.plugin.json', import.meta.url), 'utf8'))
  let ready = true
  const { publicOrigin } = proxyDeploymentFromEnv({ CORDISS_PROXY_SUBSCRIPTION_ORIGIN: https.origin })
  await mountServerPlugin(platform, manifest, {
    id: 'proxy-services', actions: true,
    async setup(ctx) {
      await registerProxySubscriptions(ctx, {
        publicOrigin,
        canAssign: (principal, id) => canAssign(principal, id),
        gateway: {
          ready: () => ready,
          describe: ({ label, username, password }) => ({
            name: label, username, password, type: 'http', server: 'gateway.fixture.invalid', port: 9443, tls: true,
          }),
        },
      })
    },
  }, { grants: manifest.permissions, credentials: 1 })
  await platform.listenSockets()

  async function login(edge, username) {
    const response = await edge.request(identityPath + '/login', { input: { username, password } })
    assert.equal(response.status, 200)
    const cookie = response.headers['set-cookie'][0].split(';')
    assert(cookie[0].startsWith(originCookieName(edge.origin, 'session') + '='))
    assert.equal(cookie.some(value => value.trim() === 'Secure'), edge === https)
    return cookie[0]
  }
  const action = (edge, name, input, cookie, headers) =>
    edge.request('/v1/actions/proxy-services.' + name, { input: { input }, cookie, headers })
  async function grant(edge, admin, name) {
    const response = await action(edge, 'share-save', {
      label: 'Fixture assignment', accountId: accounts.get(name), nodeIds: [targetNode],
    }, admin)
    assert.equal(response.status, 200)
    return JSON.parse(response.body).result.id
  }
  const reveal = (edge, id, cookie, headers) => edge.request(personalPath, {
    input: { id, type: 'proxy-subscription', operation: 'reveal' }, cookie, headers,
  })
  return { http, https, login, action, grant, reveal, offline: () => { ready = false } }
}

function checkLink(value, canonicalOrigin) {
  assert.equal(typeof value, 'string')
  const link = new URL(value)
  assert.equal(link.origin, canonicalOrigin)
  assert(/^\/v1\/plugins\/proxy-services\/subscription\/p-[A-Za-z0-9_-]{43}$/.test(link.pathname))
  assert(!link.username && !link.password && !link.search && !link.hash)
  return link
}

test('proxy links and permissions are immutable across the HTTP and HTTPS trusted sockets', {
  skip: !candidate ? 'Dual-socket listener candidate is not part of this release' :
    listenerGroups.length < 2 && 'Requires membership in two distinct nonzero POSIX groups for the trusted sockets',
}, async t => {
  const { http, https, login, grant, reveal, action, offline } = await fixture(t)
  const admin = await login(https, 'fixture-admin')
  const ordinaryGrant = await grant(https, admin, 'fixture-ordinary')
  const readerGrant = await grant(https, admin, 'fixture-reader')
  const sessions = new Map()
  let link
  for (const edge of [http, https]) {
    const proof = await edge.request('/v1/plugins/fixture-ingress/peer', {
      headers: { 'X-CordisS-Client-IP': '203.0.113.99' },
    })
    assert.equal(proof.status, 200)
    assert.deepEqual(JSON.parse(proof.body), {
      client: loopback, origin: edge.origin, transport: edge === https ? 'https' : 'http',
    })
    const ordinary = await login(edge, 'fixture-ordinary')
    const reader = await login(edge, 'fixture-reader')
    sessions.set(edge, { ordinary, reader })
    const personal = await reveal(edge, ordinaryGrant, ordinary)
    assert.equal(personal.status, 200)
    const issued = checkLink(JSON.parse(personal.body).url, https.origin)
    if (link) assert(issued.href === link.href)
    link = issued
    const legacy = await action(edge, 'subscription', { id: readerGrant }, reader)
    assert.equal(legacy.status, 200)
    checkLink(JSON.parse(legacy.body).result.url, https.origin)
    assert.equal((await action(edge, 'subscription', { id: ordinaryGrant }, ordinary)).status, 403)
    assert.equal((await action(edge, 'subscription', { id: ordinaryGrant }, reader)).status, 403)
    assert.equal((await reveal(edge, ordinaryGrant, reader)).status, 404)
  }

  const tlsCookie = sessions.get(https).ordinary
  const renamed = originCookieName(http.origin, 'session') + tlsCookie.slice(tlsCookie.indexOf('='))
  for (const cookie of [tlsCookie, renamed]) {
    const response = await reveal(http, ordinaryGrant, cookie)
    assert([401, 403].includes(response.status))
    assert(!Object.hasOwn(JSON.parse(response.body), 'url'))
  }
  const forged = {
    Host: link.host, Origin: https.origin, Forwarded: `host="${link.host}";proto=https`,
    'X-Forwarded-Host': link.host, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': link.port,
  }
  const local = sessions.get(http)
  assert.equal((await reveal(http, ordinaryGrant, local.ordinary, forged)).status, 421)
  assert.equal((await action(http, 'subscription', { id: readerGrant }, local.reader, forged)).status, 421)
  const foreignOrigin = await reveal(https, ordinaryGrant, tlsCookie, { Origin: http.origin })
  assert.equal(foreignOrigin.status, 403)
  assert.equal(JSON.parse(foreignOrigin.body).error, 'origin_forbidden')
  const plaintext = await http.request(link.pathname, { headers: { 'X-CordisS-Client-IP': '203.0.113.99' } })
  assert.equal(plaintext.status, 404)
  assert(!Object.hasOwn(JSON.parse(plaintext.body), 'proxies'))
  assert.equal((await http.request(link.pathname, { headers: forged })).status, 421)
  const secure = await https.request(link.pathname)
  assert.equal(secure.status, 200)
  assert.equal(JSON.parse(secure.body).proxies.length, 1)

  offline()
  for (const edge of [http, https]) {
    const unavailable = await reveal(edge, ordinaryGrant, sessions.get(edge).ordinary)
    assert.equal(unavailable.status, 503)
    assert.equal(JSON.parse(unavailable.body).error, 'credential_provider_unavailable')
    assert.equal((await action(edge, 'subscription', { id: readerGrant }, sessions.get(edge).reader)).status, 503)
  }
})
