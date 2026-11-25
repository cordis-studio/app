import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { connect, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import tls from 'node:tls'
import { promisify } from 'node:util'
import { createProxyGateway } from '../plugins/proxy-services/gateway.js'
import { fetchSourceBody } from '../plugins/proxy-services/proxy-source.js'
import { startPrivateEgressGuard } from '../scripts/private-egress-guard.mjs'
import { createGoogleThumbnailTransport } from '../plugins/external-storage/image-proxy.js'

const binary = process.env.CORDISS_TEST_PROXY_ENGINE
const execute = promisify(execFile)

async function listen(t, server) {
  const sockets = new Set()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

test('subscription DNS pin, domain policy and TLS compose through the real authenticated Mihomo gateway', {
  skip: !binary, timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-egress-compose-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cert = join(root, 'cert.pem'), key = join(root, 'key.pem')
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=feed.fixture.test', '-addext', 'subjectAltName=DNS:feed.fixture.test', '-out', cert, '-keyout', key])
  const certificate = await readFile(cert)
  const delivered = []
  const origin = createHttpsServer({ cert: certificate, key: await readFile(key) }, (request, response) => {
    delivered.push({ host: request.headers.host, servername: request.socket.servername,
      authorization: request.headers.authorization, proxyAuthorization: request.headers['proxy-authorization'],
      expectedIp: request.headers['x-cordiss-expected-ip'] })
    response.end('{"proxies":[]}')
  })
  const originPort = await listen(t, origin)
  const forwarded = []
  const upstream = createHttpServer()
  upstream.on('connect', (request, client, head) => {
    forwarded.push(request.url)
    assert.equal(request.headers['x-cordiss-expected-ip'], undefined)
    if (request.url !== `1.1.1.1:${originPort}`) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    const target = connect(originPort, '127.0.0.1')
    target.once('error', () => client.destroy())
    client.once('close', () => target.destroy())
    target.once('close', () => client.destroy())
    target.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      client.pipe(target).pipe(client)
    })
  })
  const upstreamPort = await listen(t, upstream)
  const reservation = createTcpServer()
  const gatewayPort = await listen(t, reservation)
  await new Promise(resolve => reservation.close(resolve))
  const username = 'fixture'
  const password = randomBytes(32).toString('base64url')
  let addresses = [{ address: '1.1.1.1', family: 4 }]
  let policy = { mode: 'rule', rules: [{ kind: 'DOMAIN', value: 'feed.fixture.test', target: 'proxy' }], fallback: 'reject' }
  const gateway = createProxyGateway({ endpoint: `http://127.0.0.1:${gatewayPort}`, binary,
    allowPrivateHosts: true, readPolicy: () => policy }, {
    lookupHost: async host => { assert.equal(host, 'feed.fixture.test'); return addresses },
  })
  await gateway.attach({ effect(setup) { t.after(setup()) } }, {
    authorize(user, secret) { return user === username && secret === password ? { id: 'fixture', routes: ['node'] } : null },
    snapshot: () => ({ nodes: [{ id: 'node', proxy: { type: 'http', server: '127.0.0.1', port: upstreamPort } }], pools: [] }),
    subscribe: () => () => {},
  })
  for (let count = 0; count < 160 && !gateway.ready(['node']); count++) await delay(50)
  assert(gateway.ready(['node']))

  const previous = Object.fromEntries(['HTTPS_PROXY', 'https_proxy', 'CORDISS_PROXY_SUBSCRIPTION_EGRESS'].map(key => [key, process.env[key]]))
  const originalLookup = dns.lookup, originalTlsConnect = tls.connect
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    dns.lookup = originalLookup
    tls.connect = originalTlsConnect
    syncBuiltinESMExports()
  })
  dns.lookup = async host => {
    assert.equal(host, 'feed.fixture.test')
    return [{ address: '1.1.1.1', family: 4 }]
  }
  tls.connect = options => originalTlsConnect({ ...options, ca: certificate })
  syncBuiltinESMExports()
  process.env.HTTPS_PROXY = `http://${username}:${password}@127.0.0.1:${gatewayPort}`
  delete process.env.https_proxy
  process.env.CORDISS_PROXY_SUBSCRIPTION_EGRESS = 'loopback'
  const url = `https://feed.fixture.test:${originPort}/subscription`
  const fetch = () => fetchSourceBody(url, AbortSignal.timeout(5_000))
  assert.equal(await fetch(), '{"proxies":[]}')
  assert.deepEqual(forwarded, [`1.1.1.1:${originPort}`])
  assert.deepEqual(delivered, [{ host: `feed.fixture.test:${originPort}`, servername: 'feed.fixture.test',
    authorization: undefined, proxyAuthorization: undefined, expectedIp: undefined }])

  addresses = [{ address: '8.8.8.8', family: 4 }]
  await assert.rejects(fetch(), { code: 'source_unavailable', status: 502 })
  addresses = [{ address: '1.1.1.1', family: 4 }]
  policy = { mode: 'rule', rules: [], fallback: 'reject' }
  await assert.rejects(fetch(), { code: 'source_unavailable', status: 502 })
  policy = { mode: 'rule', rules: [{ kind: 'DOMAIN', value: 'feed.fixture.test', target: 'proxy' }], fallback: 'reject' }
  process.env.HTTPS_PROXY = `http://${username}:${randomBytes(32).toString('base64url')}@127.0.0.1:${gatewayPort}`
  await assert.rejects(fetch(), { code: 'source_unavailable', status: 502 })
  assert.equal(delivered.length, 1)
  assert.equal(forwarded.length, 1)
})

test('certificate-pinned local guard composes with the actual TLS gateway and subscription transport', {
  skip: !binary, timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-egress-guard-integration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const originCertFile = join(root, 'origin.pem'), originKey = join(root, 'origin-key.pem')
  const gatewayCertFile = join(root, 'gateway.pem'), gatewayKey = join(root, 'gateway-key.pem')
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=feed.fixture.test', '-addext', 'subjectAltName=DNS:feed.fixture.test,DNS:lh3.googleusercontent.com',
    '-out', originCertFile, '-keyout', originKey])
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', gatewayCertFile, '-keyout', gatewayKey])
  const originCertificate = await readFile(originCertFile)
  const gatewayCertificate = await readFile(gatewayCertFile)
  const hits = []
  const origin = createHttpsServer({ cert: originCertificate, key: await readFile(originKey) }, (request, response) => {
    hits.push({ host: request.headers.host, servername: request.socket.servername,
      authorization: request.headers.authorization, proxyAuthorization: request.headers['proxy-authorization'],
      pin: request.headers['x-cordiss-expected-ip'] })
    response.end('{"proxies":[]}')
  })
  const originPort = await listen(t, origin)
  const upstream = createHttpServer()
  upstream.on('connect', (request, client, head) => {
    assert([`1.1.1.1:${originPort}`, '1.1.1.1:443'].includes(request.url))
    assert.equal(request.headers['x-cordiss-expected-ip'], undefined)
    const target = connect(originPort, '127.0.0.1')
    target.once('error', () => client.destroy())
    client.once('close', () => target.destroy())
    target.once('close', () => client.destroy())
    target.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      client.pipe(target).pipe(client)
    })
  })
  const upstreamPort = await listen(t, upstream)
  const reservation = createTcpServer()
  const gatewayPort = await listen(t, reservation)
  await new Promise(resolve => reservation.close(resolve))
  const username = 'fixture', password = randomBytes(32).toString('base64url')
  let policy = { mode: 'rule', rules: [{ kind: 'DOMAIN', value: 'feed.fixture.test', target: 'proxy' },
    { kind: 'DOMAIN', value: 'lh3.googleusercontent.com', target: 'proxy' }], fallback: 'reject' }
  const gateway = createProxyGateway({ endpoint: `https://127.0.0.1:${gatewayPort}`, binary,
    certFile: gatewayCertFile, keyFile: gatewayKey, internalCapability: true, allowPrivateHosts: true,
    readPolicy: () => policy }, { lookupHost: async () => [{ address: '1.1.1.1', family: 4 }] })
  await gateway.attach({ effect(setup) { t.after(setup()) } }, {
    authorize(user, secret) { return user === username && secret === password ? { id: 'fixture', routes: ['node'] } : null },
    snapshot: () => ({ nodes: [{ id: 'node', proxy: { type: 'http', server: '127.0.0.1', port: upstreamPort } }], pools: [] }),
    subscribe: () => () => {},
  })
  for (let count = 0; count < 160 && !gateway.ready(['node']); count++) await delay(50)
  assert(gateway.ready(['node']))
  const guard = await startPrivateEgressGuard({ port: gatewayPort, certificate: gatewayCertificate, username, password })
  t.after(() => guard.close())

  const previous = Object.fromEntries(['HTTPS_PROXY', 'https_proxy', 'CORDISS_PROXY_SUBSCRIPTION_EGRESS'].map(key => [key, process.env[key]]))
  const originalLookup = dns.lookup, originalTlsConnect = tls.connect
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    dns.lookup = originalLookup
    tls.connect = originalTlsConnect
    syncBuiltinESMExports()
  })
  dns.lookup = async hostname => {
    assert.equal(hostname, 'feed.fixture.test')
    return [{ address: '1.1.1.1', family: 4 }]
  }
  tls.connect = options => originalTlsConnect(options.host === 'feed.fixture.test' ? { ...options, ca: originCertificate } : options)
  syncBuiltinESMExports()
  process.env.HTTPS_PROXY = guard.url
  delete process.env.https_proxy
  process.env.CORDISS_PROXY_SUBSCRIPTION_EGRESS = 'loopback'
  const fetch = () => fetchSourceBody(`https://feed.fixture.test:${originPort}/subscription`, AbortSignal.timeout(5_000))
  assert.equal(await fetch(), '{"proxies":[]}')
  assert.deepEqual(hits, [{ host: `feed.fixture.test:${originPort}`, servername: 'feed.fixture.test',
    authorization: undefined, proxyAuthorization: undefined, pin: undefined }])
  const thumbnail = createGoogleThumbnailTransport({
    env: { HTTPS_PROXY: guard.url, CORDISS_PROXY_SUBSCRIPTION_EGRESS: 'loopback' },
    resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    wrapTls: options => originalTlsConnect({ ...options, ca: originCertificate }),
  })
  const image = await thumbnail('https://lh3.googleusercontent.com/fixture', 'fixture-origin-bearer', AbortSignal.timeout(5_000))
  for await (const _chunk of image) { /* drain the synthetic response */ }
  assert.deepEqual(hits[1], { host: 'lh3.googleusercontent.com', servername: 'lh3.googleusercontent.com',
    authorization: 'Bearer fixture-origin-bearer', proxyAuthorization: undefined, pin: undefined })
  policy = { mode: 'rule', rules: [], fallback: 'reject' }
  await assert.rejects(fetch(), { code: 'source_unavailable', status: 502 })
  await assert.rejects(thumbnail('https://lh3.googleusercontent.com/fixture', 'fixture-origin-bearer', AbortSignal.timeout(5_000)))
  assert.equal(hits.length, 2)
})
