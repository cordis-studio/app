import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import tls from 'node:tls'
import { promisify } from 'node:util'

const run = promisify(execFile)
const loopback = '127.0.0.1'
const publicAddress = '1.1.1.1'
const alternateAddress = '8.8.8.8'
const publicIpv6 = '2606:4700:4700::1111'
const feedHost = 'feed.fixture.test'
const body = '{"proxies":[]}'
const envKeys = ['CORDISS_PROXY_SUBSCRIPTION_EGRESS', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'CORDISS_PROXY_DNS_SOCKET']

function tracked(server, stops) {
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
  })
  stops.push(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  return server
}

async function listen(server) {
  server.listen(0, loopback)
  await once(server, 'listening')
  return server.address().port
}

test('subscription egress preserves validated origin and TLS over an explicit authenticated loopback tunnel', { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-source-egress-'))
  const certFile = join(directory, 'test.pem')
  const keyFile = join(directory, 'test.key')
  const previous = new Map(envKeys.map(key => [key, process.env[key]]))
  const originalLookup = dns.lookup
  const originalRequest = https.request
  const originalTlsConnect = tls.connect
  const stops = []
  t.after(async () => {
    try {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      dns.lookup = originalLookup
      https.request = originalRequest
      tls.connect = originalTlsConnect
      syncBuiltinESMExports()
      for (const stop of stops.reverse()) await stop()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  for (const key of envKeys) delete process.env[key]
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + feedHost, '-addext', `subjectAltName=DNS:${feedHost},IP:${publicIpv6}`,
    '-out', certFile, '-keyout', keyFile])
  const certificate = await readFile(certFile)
  const requests = []
  const connections = []
  const target = tracked(https.createServer({ cert: certificate, key: await readFile(keyFile) }, (req, res) => {
    requests.push({
      path: req.url, host: req.headers.host,
      hasProxyCredentials: Boolean(req.headers['proxy-authorization'] || req.headers.authorization),
      hasPin: Boolean(req.headers['x-cordiss-expected-ip']),
    })
    if (req.url === '/redirect') res.writeHead(302, { Location: 'https://127.0.0.1/forbidden' }).end()
    else if (req.url === '/compressed') res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(body)
    else if (req.url === '/large') res.writeHead(200).end(Buffer.alloc(1024 * 1024 + 1))
    else if (req.url !== '/silent') res.end(body)
  }), stops)
  const targetPort = await listen(target)
  const password = randomBytes(32).toString('base64url')
  const authorization = 'Basic ' + Buffer.from('fixture:' + password).toString('base64')
  const observedDns = new Map()
  const resolver = new Map([
    [feedHost, [publicAddress, alternateAddress]],
    ['wrong.fixture.test', [publicAddress]],
    ['rebound.fixture.test', [publicAddress]],
    ['silent-gateway.fixture.test', [publicAddress]],
    ['rejected.fixture.test', [publicAddress]],
    ['mixed.fixture.test', [publicAddress, loopback]],
    ['private.fixture.test', ['10.0.0.1']],
  ])
  const gateway = tracked(createServer(), stops)
  let signalSilentConnection
  const silentConnection = new Promise(resolve => { signalSilentConnection = resolve })
  const pendingTunnels = new Map()
  gateway.on('connect', (req, client, head) => {
    const expected = req.headers['x-cordiss-expected-ip']
    const authority = req.url
    connections.push({ authority, expected, authenticated: req.headers['proxy-authorization'] === authorization })
    const clientClosed = new Promise(resolve => client.once('close', resolve))
    pendingTunnels.set(client, clientClosed)
    client.once('close', () => pendingTunnels.delete(client))
    const fail = code => {
      client.resume()
      client.end(`HTTP/1.1 ${code} Test Failure\r\nConnection: close\r\n\r\n`)
    }
    if (req.headers['proxy-authorization'] !== authorization || req.headers.host !== authority || head.length) {
      fail(400)
      return
    }
    if (authority === `silent-gateway.fixture.test:${targetPort}`) {
      // An HTTP-upgraded socket stays half-open until its writer also ends.
      client.once('end', () => client.end())
      client.resume()
      signalSilentConnection()
      return
    }
    if (authority === `rejected.fixture.test:${targetPort}`) {
      fail(407)
      return
    }
    if (authority === `rebound.fixture.test:${targetPort}`) {
      // Model the gateway's independent DNS snapshot after the client's validated lookup.
      if (expected !== alternateAddress) {
        fail(403)
        return
      }
    }
    if (![
      `${feedHost}:${targetPort}`, `wrong.fixture.test:${targetPort}`,
      `[${publicIpv6}]:${targetPort}`,
    ].includes(authority)) {
      fail(400)
      return
    }
    if (expected !== (authority.startsWith('[') ? publicIpv6 : publicAddress)) {
      fail(403)
      return
    }
    const inside = connect(targetPort, loopback)
    inside.on('error', () => client.destroy())
    client.once('close', () => inside.destroy())
    // When the upstream closes, pipe() removes its consumer from the
    // client socket. Resume the client to observe its FIN before asserting close.
    inside.once('close', () => client.resume())
    inside.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      client.pipe(inside).pipe(client)
    })
  })
  const proxyPort = await listen(gateway)
  let directRequests = 0
  dns.lookup = async (host, options) => {
    assert.equal(options.all, true)
    assert(resolver.has(host))
    observedDns.set(host, (observedDns.get(host) ?? 0) + 1)
    return resolver.get(host).map(address => ({ address, family: 4 }))
  }
  https.request = (url, settings, handle) => {
    if (settings.agent !== false) return originalRequest(url, settings, handle)
    directRequests++
    assert.equal(url.hostname, feedHost)
    settings.lookup(url.hostname, { all: true }, (error, addresses) => {
      assert.ifError(error)
      assert.deepEqual(addresses, [{ address: publicAddress, family: 4 }])
    })
    const outgoing = new EventEmitter()
    outgoing.end = () => {
      const response = Readable.from([Buffer.from(body)])
      response.statusCode = 200
      response.headers = {}
      handle(response)
    }
    return outgoing
  }
  tls.connect = options => {
    assert.equal(options.rejectUnauthorized, true)
    assert(options.socket)
    return originalTlsConnect({ ...options, ca: certificate })
  }
  syncBuiltinESMExports()
  const { fetchSourceBody } = await import('../plugins/proxy-services/proxy-source.js')
  const url = (path, host = feedHost) => `https://${host}:${targetPort}${path}`
  const read = (path, host, signal = AbortSignal.timeout(3_000)) => fetchSourceBody(url(path, host), signal)
  const unavailable = { code: 'source_unavailable', status: 502, message: 'source_unavailable' }
  const proxy = (host = loopback) => `http://fixture:${password}@${host}:${proxyPort}`

  process.env.HTTPS_PROXY = proxy()
  assert.equal(await read('/legacy'), body)
  assert.equal(directRequests, 1)
  assert.equal(connections.length, 0)

  process.env.CORDISS_PROXY_SUBSCRIPTION_EGRESS = 'loopback'
  process.env.NO_PROXY = '*'
  process.env.HTTPS_PROXY = proxy('localhost')
  assert.equal(await read('/ok'), body)
  assert.deepEqual(connections[0], { authority: `${feedHost}:${targetPort}`, expected: publicAddress, authenticated: true })
  assert.deepEqual(requests[0], {
    path: '/ok', host: `${feedHost}:${targetPort}`, hasProxyCredentials: false, hasPin: false,
  })
  assert.equal(await read('/ipv6', `[${publicIpv6}]`), body)
  assert.deepEqual(connections[1], { authority: `[${publicIpv6}]:${targetPort}`, expected: publicIpv6, authenticated: true })

  await assert.rejects(read('/tls', 'wrong.fixture.test'), unavailable)
  await assert.rejects(read('/rebind', 'rebound.fixture.test'), unavailable)
  assert.equal(observedDns.get('rebound.fixture.test'), 1)
  assert.deepEqual(connections.find(({ authority }) => authority === `rebound.fixture.test:${targetPort}`), {
    authority: `rebound.fixture.test:${targetPort}`, expected: publicAddress, authenticated: true,
  })
  await assert.rejects(read('/auth', 'rejected.fixture.test'), unavailable)
  for (const path of ['/redirect', '/compressed', '/large']) await assert.rejects(read(path), unavailable)
  assert(!requests.some(({ path }) => ['/forbidden', '/tls', '/rebind', '/auth'].includes(path)))
  assert(requests.every(({ hasProxyCredentials, hasPin }) => !hasProxyCredentials && !hasPin))

  const before = connections.length
  for (const host of ['private.fixture.test', 'mixed.fixture.test', loopback]) {
    await assert.rejects(read('/address-denied', host), unavailable)
  }
  for (const value of [
    '', `https://fixture:${password}@${loopback}:${proxyPort}`, `http://${loopback}:${proxyPort}`,
    proxy('127.1'), proxy('gateway.fixture.test'), proxy() + '/path', proxy() + '?params', proxy() + '#fragment',
    `http://fixture:short@${loopback}:${proxyPort}`, proxy().replace(/:\d+$/, ':65536'),
  ]) {
    process.env.HTTPS_PROXY = value
    await assert.rejects(read('/bad-egress'), unavailable)
  }
  process.env.HTTPS_PROXY = proxy()
  process.env.https_proxy = proxy('localhost')
  await assert.rejects(read('/conflict'), unavailable)
  assert.equal(connections.length, before)
  delete process.env.HTTPS_PROXY

  // Cancel after the gateway sees CONNECT, and time out separately after TLS.
  const cancellation = new AbortController()
  const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(3_000)])
  const cancelled = assert.rejects(read('/cancel', 'silent-gateway.fixture.test', signal), unavailable)
  await Promise.race([
    silentConnection,
    cancelled.then(() => assert.fail('The CONNECT deadline elapsed without contacting the fixture')),
  ])
  cancellation.abort()
  await cancelled
  await assert.rejects(read('/silent', feedHost, AbortSignal.timeout(150)), unavailable)
  await Promise.race([
    Promise.all(pendingTunnels.values()),
    new Promise((_, reject) => setTimeout(() => reject(new Error('The fixture observed an open tunnel after completion')), 1_000).unref()),
  ])
  assert.equal(pendingTunnels.size, 0)
  assert.equal(directRequests, 1)
})
