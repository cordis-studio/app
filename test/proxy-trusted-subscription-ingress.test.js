import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request as requestHttp } from 'node:http'
import { createServer as createHttps, request as requestHttps } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkServerIdentity } from 'node:tls'
import { promisify } from 'node:util'
import { registerProxySubscriptions } from '../plugins/proxy-services/subscriptions.js'

const sharedOrigin = 'https://shares.fixture.test:8443'
const downloadPath = '/v1/plugins/proxy-services/subscription/'
const token = 'p-' + Buffer.alloc(32, 1).toString('base64url')
const password = Buffer.alloc(32, 2).toString('base64url')
const grantId = 'g-' + '0'.repeat(24)
const nodeId = 'n-' + '1'.repeat(32)
const routeSeed = Buffer.alloc(32, 3).toString('base64url')
const member = { id: 'fixture-member', kind: 'user', permissions: [], credential: { kind: 'session' } }

async function fixture(t, publicOrigin) {
  let subscribedRoute
  let personal
  const audit = []
  let resolutions = 0
  const credential = type => ({
    issuer: 'proxy-services', id: grantId, resourceId: grantId, subjectId: member.id,
    disabled: false, revokedAt: null, expiresAt: null, type,
  })
  const ctx = {
    pluginState: {
      read: () => ({
        proxySubscriptions: {
          grants: [{ id: grantId, accountId: member.id, label: 'Fixture grant', nodeIds: [nodeId], routeSeed, legacyDeviceReadRequired: false }],
          sources: [{
            id: 's-' + 'f'.repeat(24), label: 'Fixture source', kind: 'inline', nodes: [{
              id: nodeId, label: 'Fixture node', type: 'http',
              proxy: { name: 'Fixture node', type: 'http', server: 'upstream.fixture.test', port: 8443 },
            }],
          }],
          imported: [],
        },
      }),
    },
    credentials: {
      subject: id => id === member.id ? member : null,
      get: (type, id) => id === grantId ? credential(type) : null,
      resolve(type, supplied) {
        resolutions++
        return type === 'proxy-subscription' && supplied === token ? { ...credential(type), subject: member } : null
      },
      reveal: (type, id) => id === grantId ? type === 'proxy-subscription' ? token : password : null,
      registerPersonal(type, handler) {
        assert.equal(type, 'proxy-subscription')
        personal = handler
      },
    },
    effect(setup) { t.after(setup()) },
    platformActions: { register() {} },
    route(path, options, handler) {
      assert.equal(path, 'subscription/:token')
      assert.deepEqual(options, { method: 'GET', public: true, requireHttps: true, allowLoopbackHttp: true })
      subscribedRoute = handler
    },
    respond: (status, body, headers) => ({ status, body, headers }),
  }
  await registerProxySubscriptions(ctx, {
    publicOrigin,
    gateway: {
      ready: () => true,
      describe({ label, username, password }) {
        return { name: label, type: 'http', server: 'gateway.fixture.test', port: 9443, tls: true, username, password }
      },
    },
  })
  return {
    download(trustedOrigin, trustedTransport, request = {}, suppliedToken = token) {
      return subscribedRoute(request, {
        trustedOrigin, trustedTransport, params: { token: suppliedToken },
        auditCredential(...event) { audit.push(event); return true },
      })
    },
    reveal(extra = {}) {
      return personal.manage({ ...extra, principal: member, credential: credential('proxy-subscription') })
    },
    resolutions: () => resolutions,
    audit,
  }
}

test('download requires the exact attested HTTPS origin before resolving or auditing a token', async t => {
  const f = await fixture(t, sharedOrigin)
  const injection = {
    remoteAddress: '127.0.0.1',
    url: downloadPath + token,
    trustedOrigin: sharedOrigin,
    trustedTransport: 'https',
    headers: {
      host: 'shares.fixture.test:8443', origin: sharedOrigin, forwarded: 'proto=https;host=shares.fixture.test:8443',
      'x-forwarded-host': 'shares.fixture.test:8443', 'x-forwarded-proto': 'https',
      'x-cordiss-trusted-origin': sharedOrigin, 'x-cordiss-trusted-transport': 'https',
    },
  }
  for (const rejected of [undefined, null, 'http://shares.fixture.test:8443', 'https://shares.fixture.test',
    'https://other.fixture.test:8443', sharedOrigin + '/', { origin: sharedOrigin }]) {
    assert.equal(f.download(rejected, 'https', injection).status, 404)
  }
  for (const rejected of [undefined, null, 'http', 'loopback-development', 'https:', { transport: 'https' }]) {
    assert.equal(f.download(sharedOrigin, rejected, injection).status, 404)
  }
  assert.equal(f.resolutions(), 0)
  assert.deepEqual(f.audit, [])

  const result = f.download(sharedOrigin, 'https')
  assert.equal(result.status, 200)
  assert.equal(result.headers['Content-Type'], 'text/yaml; charset=utf-8')
  const { proxies } = JSON.parse(result.body)
  assert.equal(proxies.length, 1)
  assert.equal(proxies[0].server, 'gateway.fixture.test')
  assert.equal(proxies[0].password, password)
  assert(!JSON.stringify(proxies).includes('upstream.fixture.test'))
  assert.deepEqual(f.audit, [['proxy-subscription', grantId, 'download']])
  assert.equal(f.download(sharedOrigin, 'https', {}, 'p-' + Buffer.alloc(32, 7).toString('base64url')).status, 404)
  assert.equal(f.audit.length, 1)
})

test('the trusted HTTP loopback fixture requires the configured exact endpoint and emits its fixed link', async t => {
  const origin = 'http://127.0.0.1:19443'
  const f = await fixture(t, origin)
  assert.equal(f.download(undefined, undefined, { remoteAddress: '127.0.0.1', headers: { host: '127.0.0.1:19443' } }).status, 404)
  assert.equal(f.download('http://localhost:19443', 'loopback-development').status, 404)
  assert.equal(f.download('http://127.0.0.1:19444', 'loopback-development').status, 404)
  for (const rejected of [undefined, null, 'http', 'https']) assert.equal(f.download(origin, rejected).status, 404)
  assert.equal(f.download(origin, 'loopback-development').status, 200)
  assert.deepEqual(f.reveal(), { url: origin + downloadPath + token })
})

test('incoming host and forwarded headers cannot change the configured origin in a revealed link', async t => {
  const f = await fixture(t, sharedOrigin + '/')
  const poisoned = {
    trustedOrigin: 'https://spoofed.fixture.test',
    request: { headers: { host: 'spoofed.fixture.test', origin: 'https://spoofed.fixture.test', 'x-forwarded-host': 'spoofed.fixture.test' } },
  }
  assert.deepEqual(await f.reveal(poisoned), { url: sharedOrigin + downloadPath + token })
})

test('a non-loopback HTTP public origin never issues or serves a subscription', async t => {
  const origin = 'http://shares.fixture.test'
  const f = await fixture(t, origin)
  assert.equal(f.download(origin, 'loopback-development').status, 404)
  assert.throws(() => f.reveal(), { code: 'engine_unavailable', status: 503 })
  assert.equal(f.resolutions(), 0)
  assert.deepEqual(f.audit, [])
})

// This fixture covers projection consumption, not Host enforcement of
// requireHttps. The legacy Host ignores that option and provides no proof.
async function projectedListener(t, { tls, loopbackTest = false } = {}) {
  const server = tls ? createHttps(tls) : createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  const port = server.address().port
  const authority = '127.0.0.1:' + port
  const origin = (tls ? 'https://' : 'http://') + authority
  return {
    port, authority, origin,
    serve(fixture) {
      server.on('request', (request, response) => {
        const host = request.headersDistinct.host
        const trustedOrigin = (request.socket.encrypted === true || loopbackTest) &&
          request.socket.localAddress === '127.0.0.1' && request.socket.remoteAddress === '127.0.0.1' &&
          host?.length === 1 && host[0] === authority ? origin : null
        const supplied = request.url.startsWith(downloadPath) ? request.url.slice(downloadPath.length) : ''
        const transport = trustedOrigin === null ? null : request.socket.encrypted === true ? 'https' : 'loopback-development'
        const result = fixture.download(trustedOrigin, transport, request, supplied)
        response.writeHead(result.status, { ...result.headers, 'Cache-Control': 'no-store' })
        response.end(result.body)
      })
    },
  }
}

async function downloadOverSocket(listener, { ca, headers } = {}) {
  const send = ca ? requestHttps : requestHttp
  const outgoing = send(listener.origin + downloadPath + token, {
    method: 'GET', headers, agent: false, signal: AbortSignal.timeout(5_000),
    // Verify the expected IP even in tests that send a forged HTTP Host.
    ...(ca && { ca, rejectUnauthorized: true, servername: '',
      checkServerIdentity: (_name, certificate) => checkServerIdentity('127.0.0.1', certificate) }),
  })
  outgoing.end()
  const [response] = await once(outgoing, 'response')
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  return { status: response.statusCode, body: Buffer.concat(chunks), headers: response.headers }
}

test('loopback TLS and explicitly trusted HTTP test sockets work without trusting browser or forwarding headers', {
  timeout: 20_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-subscription-ingress-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certificate = join(directory, 'cert.pem'), key = join(directory, 'key.pem')
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', certificate, '-keyout', key])
  const ca = await readFile(certificate)
  const [https, http, local] = await Promise.all([
    projectedListener(t, { tls: { cert: ca, key: await readFile(key) } }),
    projectedListener(t),
    projectedListener(t, { loopbackTest: true }),
  ])
  const f = await fixture(t, https.origin)
  https.serve(f)
  http.serve(f)
  const poisoned = { Host: https.authority, Origin: https.origin,
    'X-Forwarded-Host': https.authority, 'X-Forwarded-Proto': 'https', Forwarded: 'proto=https' }
  const denied = await downloadOverSocket(http, { headers: poisoned })
  assert.equal(denied.status, 404)
  assert.equal(denied.headers.location, undefined)
  assert.equal(denied.body.length, 0)
  assert.equal((await downloadOverSocket(https, { ca, headers: { ...poisoned, Host: 'wrong.fixture.test' } })).status, 404)
  assert.equal(f.resolutions(), 0)
  assert.deepEqual(f.audit, [])
  const secure = await downloadOverSocket(https, { ca })
  assert.equal(secure.status, 200)
  assert.equal(JSON.parse(secure.body).proxies[0].password, password)

  const localFixture = await fixture(t, local.origin)
  local.serve(localFixture)
  assert.equal((await downloadOverSocket(local, { headers: poisoned })).status, 404)
  assert.equal(localFixture.resolutions(), 0)
  assert.equal((await downloadOverSocket(local)).status, 200)
  assert.equal(localFixture.reveal().url, local.origin + downloadPath + token)
})
