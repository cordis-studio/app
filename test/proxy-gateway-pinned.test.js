import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as connectTls } from 'node:tls'
import { promisify } from 'node:util'
import { createProxyGateway, proxyDeploymentFromEnv } from '../plugins/proxy-services/gateway.js'

const expectedIpHeader = 'X-CordisS-Expected-IP'
const fixtureAuth = 'Basic ' + Buffer.from('operator:synthetic-gateway-password').toString('base64')
const capabilitiesPath = '/_cordiss_internal/capabilities'

async function socketFixture(t, server, host = '127.0.0.1') {
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

async function gatewayFixture(t, config = {}, { lookupHost, nodes = [] } = {}) {
  const reservation = createTcpServer()
  const port = await socketFixture(t, reservation)
  await new Promise(resolve => reservation.close(resolve))
  const protocol = config.certFile ? 'https' : 'http'
  const gateway = createProxyGateway({
    endpoint: protocol + '://127.0.0.1:' + port, binary: process.execPath, ...config,
  }, { lookupHost })
  await gateway.attach({ effect(setup) { t.after(setup()) } }, {
    authorize(username, password) {
      return username === 'operator' && password === 'synthetic-gateway-password'
        ? { id: 'fixture', routes: ['fixture-egress'] } : null
    },
    snapshot: () => ({ nodes, pools: [] }),
    subscribe: () => () => {},
  })
  return { gateway, port }
}

function openRequest(port, path, { method = 'CONNECT', headers = {}, authorized = true } = {}) {
  return request({
    hostname: '127.0.0.1', port, method, path, agent: false, signal: AbortSignal.timeout(8_000),
    headers: { ...(authorized && { 'Proxy-Authorization': fixtureAuth }), ...headers },
  })
}

async function connectVia(port, authority, { expected, authorized, status } = {}) {
  const outgoing = openRequest(port, authority, {
    headers: expected === undefined ? {} : { [expectedIpHeader]: expected }, authorized,
  })
  outgoing.end()
  const [response, socket] = await once(outgoing, 'connect')
  socket.on('error', () => socket.destroy())
  if (status !== 200 || response.statusCode !== 200) socket.destroy()
  assert.equal(response.statusCode, status)
  return socket
}

async function echo(socket) {
  const received = once(socket, 'data', { signal: AbortSignal.timeout(3_000) })
  socket.write(Buffer.from([42]))
  assert.deepEqual((await received)[0], Buffer.from([42]))
  socket.destroy()
}

async function until(predicate) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (predicate()) return
    await delay(50)
  }
  assert.fail('The expected isolated state did not arrive')
}

test('capability flag requires an actual TLS gateway bound exclusively to IPv4 loopback', () => {
  const http = 'http://127.0.0.1:18790'
  const https = 'https://127.0.0.1:18790'
  const env = { CORDISS_PROXY_GATEWAY_URL: https, CORDISS_PROXY_ENGINE: process.execPath }
  assert.equal(proxyDeploymentFromEnv(env).gatewayConfig.internalCapability, false)
  assert.equal(proxyDeploymentFromEnv({ ...env, CORDISS_INTERNAL_PROXY_CAPABILITY: '1' }).gatewayConfig.internalCapability, true)
  assert.equal(proxyDeploymentFromEnv({ ...env, CORDISS_INTERNAL_PROXY_CAPABILITY: 'true' }).gatewayConfig.internalCapability, false)
  const config = { binary: process.execPath, internalCapability: true }
  assert.throws(() => createProxyGateway({ ...config, endpoint: http }), /invalid_proxy_gateway/)
  assert.throws(() => createProxyGateway({ ...config, endpoint: https }), /invalid_proxy_gateway/)
  for (const bindHost of ['0.0.0.0', '::1', '127.0.0.2']) {
    assert.throws(() => createProxyGateway({ ...config, endpoint: https, bindHost,
      certFile: '/synthetic/cert.pem', keyFile: '/synthetic/key.pem' }), /invalid_proxy_gateway/)
  }
})

test('legacy plain HTTP gateway does not expose the private capability endpoint', async t => {
  const { port } = await gatewayFixture(t)
  const outgoing = openRequest(port, capabilitiesPath, { method: 'GET', authorized: false })
  outgoing.end()
  const [response] = await once(outgoing, 'response')
  response.resume()
  assert.equal(response.statusCode, 407)
  assert.equal(response.headers['x-cordiss-pinned-ip'], undefined)
})

async function tlsClient(t, port, ca) {
  const socket = connectTls({ host: '127.0.0.1', port, ca, rejectUnauthorized: true })
  t.after(() => socket.destroy())
  await once(socket, 'secureConnect', { signal: AbortSignal.timeout(5_000) })
  assert.equal(socket.authorized, true)
  return socket
}

function http1Headers(socket, message) {
  return new Promise((resolve, reject) => {
    let received = ''
    const signal = AbortSignal.timeout(5_000)
    function finish(error) {
      socket.off('data', collect)
      socket.off('error', finish)
      socket.off('close', closed)
      signal.removeEventListener('abort', timeout)
      if (error) reject(error)
      else resolve(received)
    }
    function collect(chunk) {
      received += chunk.toString('latin1')
      if (received.includes('\r\n\r\n')) finish()
    }
    function closed() { finish(new Error('connection closed before headers')) }
    function timeout() { finish(signal.reason) }
    socket.on('data', collect)
    socket.once('error', finish)
    socket.once('close', closed)
    signal.addEventListener('abort', timeout, { once: true })
    socket.write(message)
  })
}

test('only opted-in TLS exposes the capability, and the same trusted socket carries an authenticated CONNECT', {
  timeout: 15_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-gateway-capability-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certFile = join(directory, 'cert.pem')
  const keyFile = join(directory, 'key.pem')
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', certFile, '-keyout', keyFile])
  const ca = await readFile(certFile)
  const probe = 'GET ' + capabilitiesPath + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n'
  const legacy = await gatewayFixture(t, { certFile, keyFile })
  const legacyClient = await tlsClient(t, legacy.port, ca)
  const legacyResponse = await http1Headers(legacyClient, probe)
  assert.match(legacyResponse, /^HTTP\/1\.1 407 /)
  assert.doesNotMatch(legacyResponse, /X-CordisS-Pinned-IP/i)
  legacyClient.destroy()

  const targetPort = await socketFixture(t, createTcpServer(socket => socket.pipe(socket)))
  const active = await gatewayFixture(t, {
    certFile, keyFile, internalCapability: true, allowPrivateHosts: true,
    readPolicy: () => ({ mode: 'rule', rules: [], fallback: 'direct' }),
  })
  const malformed = await tlsClient(t, active.port, ca)
  const rejected = await http1Headers(malformed, probe.replace('GET ', 'POST '))
  assert.match(rejected, /^HTTP\/1\.1 407 /)
  assert.doesNotMatch(rejected, /X-CordisS-Pinned-IP/i)
  malformed.destroy()

  const socket = await tlsClient(t, active.port, ca)
  const response = await http1Headers(socket, probe)
  assert.match(response, /^HTTP\/1\.1 204 /)
  assert.match(response, /\r\nX-CordisS-Pinned-IP: 1\r\n/i)
  assert.match(response, /\r\nContent-Length: 0\r\n/i)
  assert.match(response, /\r\nConnection: keep-alive\r\n/i)
  assert.equal(response.slice(response.indexOf('\r\n\r\n') + 4), '')
  const authority = '127.0.0.1:' + targetPort
  const connected = await http1Headers(socket, 'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority
    + '\r\nProxy-Authorization: ' + fixtureAuth + '\r\n' + expectedIpHeader + ': 127.0.0.1\r\n\r\n')
  assert.match(connected, /^HTTP\/1\.1 200 Connection Established\r\n\r\n$/)
  await echo(socket)
})

test('expected IP is authenticated and confined to CONNECT, with strict single-literal validation', async t => {
  let lookups = 0
  const { port } = await gatewayFixture(t, { readPolicy: () => ({ mode: 'direct', rules: [], fallback: 'direct' }) }, {
    lookupHost: async () => { lookups++; return [] },
  })
  const target = 'isolated.fixture.test:443'
  await connectVia(port, target, { expected: ['bad', 'bad'], authorized: false, status: 407 })
  for (const invalid of [
    '', 'isolated.fixture.test', '127.0.0.007', '[::1]', '::1%lo0', '127.0.0.1, 127.0.0.1',
    ['127.0.0.1', '127.0.0.1'], ['127.0.0.1', '::1'],
  ]) await connectVia(port, target, { expected: invalid, status: 400 })
  const request = openRequest(port, 'http://isolated.fixture.test/', {
    method: 'GET', headers: { [expectedIpHeader]: '127.0.0.1' },
  })
  request.end()
  const [response] = await once(request, 'response')
  response.resume()
  assert.equal(response.statusCode, 400)
  assert.equal(lookups, 0)
})

test('gateway denies mismatched, mixed-private or rebound answers before evaluating any route', async t => {
  let answers = [{ address: '9.9.9.9', family: 4 }]
  let observed = 0
  const { port } = await gatewayFixture(t, {
    readPolicy: () => ({ mode: 'rule', rules: [{ kind: 'GEOIP', value: 'ZZ', target: 'reject' }], fallback: 'reject' }),
    lookupCountry() { observed++; return 'ZZ' },
  }, {
    lookupHost: async host => {
      assert.equal(host, 'isolated.fixture.test')
      return answers
    },
  })
  const target = 'isolated.fixture.test:443'
  await connectVia(port, target, { expected: '1.1.1.1', status: 403 })
  answers = [{ address: '9.9.9.9', family: 4 }, { address: '10.10.1.2', family: 4 }]
  await connectVia(port, target, { expected: '9.9.9.9', status: 403 })
  for (const address of ['127.0.0.1', '::1', '192.168.1.1', '::ffff:127.0.0.1', '169.254.169.254']) {
    answers = [{ address, family: address.includes(':') ? 6 : 4 }]
    await connectVia(port, target, { expected: address, status: 403 })
  }
  await connectVia(port, '1.1.1.1:443', { expected: '9.9.9.9', status: 403 })
  assert.equal(observed, 0)
})

test('canceled DNS waits release CONNECT quota without dialing, and mismatched IPs also fail closed', { timeout: 10_000 }, async t => {
  let visits = 0
  const destination = await socketFixture(t, createTcpServer(socket => { visits++; socket.pipe(socket) }))
  const signals = []
  const canceled = []
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const { port } = await gatewayFixture(t, {
    allowPrivateHosts: true, readPolicy: () => ({ mode: 'rule', rules: [], fallback: 'direct' }),
  }, {
    lookupHost(host, signal) {
      if (host === 'cancel.fixture.test') {
        signals.push(signal)
        return pending
      }
      return [{ address: '127.0.0.1', family: 4 }]
    },
  })
  await connectVia(port, 'mismatch.fixture.test:' + destination, { expected: '::1', status: 403 })
  t.after(() => canceled.forEach(outgoing => outgoing.destroy()))
  for (let count = 0; count < 24; count++) {
    const outgoing = openRequest(port, 'cancel.fixture.test:' + destination, {
      headers: { [expectedIpHeader]: '127.0.0.1' },
    })
    outgoing.on('error', () => {})
    outgoing.end()
    canceled.push(outgoing)
  }
  await until(() => signals.length === canceled.length)
  const directTarget = '127.0.0.1:' + destination
  await connectVia(port, directTarget, { status: 429 })
  for (const outgoing of canceled) outgoing.destroy()
  await until(() => signals.every(signal => signal.aborted))

  await echo(await connectVia(port, directTarget, { status: 200 }))
  // A resolver that completes late cannot open another socket.
  finish([{ address: '127.0.0.1', family: 4 }])
  await delay(30)
  assert.equal(visits, 1)
})

test('watching a pending CONNECT does not discard early tunnel bytes', { timeout: 8_000 }, async t => {
  const destination = await socketFixture(t, createTcpServer(socket => socket.pipe(socket)))
  let begin, finish
  const pending = new Promise(resolve => { finish = resolve })
  const started = new Promise(resolve => { begin = resolve })
  const { port } = await gatewayFixture(t, {
    allowPrivateHosts: true, readPolicy: () => ({ mode: 'rule', rules: [], fallback: 'direct' }),
  }, { lookupHost() { begin(); return pending } })
  const socket = connect({ host: '127.0.0.1', port })
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  const replied = new Promise((resolve, reject) => {
    let received = Buffer.alloc(0)
    socket.on('data', chunk => {
      received = Buffer.concat([received, chunk])
      const split = received.indexOf('\r\n\r\n')
      if (split !== -1 && received.length >= split + 6) resolve(received)
    })
    socket.once('error', reject)
    socket.once('end', () => reject(new Error('tunnel closed before echo')))
  })
  const target = 'early.fixture.test:' + destination
  socket.write(
    'CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\nProxy-Authorization: ' + fixtureAuth +
    '\r\n' + expectedIpHeader + ': 127.0.0.1\r\n\r\nA',
  )
  await started
  socket.write('B')
  finish([{ address: '127.0.0.1', family: 4 }])
  const response = (await replied).toString()
  assert.match(response, /^HTTP\/1\.1 200 Connection Established\r\n\r\nAB$/)
})

const binary = process.env.CORDISS_TEST_PROXY_ENGINE

test('real Mihomo forwards to the verified address while original domain, IP and GeoIP rules still apply', {
  skip: !binary, timeout: 30_000,
}, async t => {
  const ipv6 = await socketFixture(t, createTcpServer(socket => socket.pipe(socket)), '::1')
  const ipv4 = await socketFixture(t, createTcpServer(socket => socket.pipe(socket)))
  const dialed = []
  const upstream = createServer()
  upstream.on('connect', (req, client, head) => {
    assert.equal(req.headers[expectedIpHeader.toLowerCase()], undefined)
    dialed.push(req.url)
    const target = req.url === '[::1]:' + ipv6 ? { host: '::1', port: ipv6 }
      : req.url === '127.0.0.1:' + ipv4 ? { host: '127.0.0.1', port: ipv4 } : null
    if (!target) return client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    const socket = connect(target)
    socket.once('error', () => client.destroy())
    client.once('close', () => socket.destroy())
    socket.once('close', () => client.destroy())
    socket.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) socket.write(head)
      client.pipe(socket).pipe(client)
    })
  })
  const upstreamPort = await socketFixture(t, upstream)
  let policy = { mode: 'rule', rules: [{ kind: 'DOMAIN', value: 'isolated.fixture.test', target: 'proxy' }], fallback: 'reject' }
  const visitedGeo = []
  const { gateway, port } = await gatewayFixture(t, {
    binary, allowPrivateHosts: true, readPolicy: () => policy,
    lookupCountry: address => { visitedGeo.push(address); return address === '::1' ? 'ZZ' : 'AA' },
  }, {
    nodes: [{ id: 'fixture-egress', proxy: { type: 'http', server: '127.0.0.1', port: upstreamPort } }],
    lookupHost: async host => {
      assert.equal(host, 'isolated.fixture.test')
      return [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
    },
  })
  await until(() => gateway.ready(['fixture-egress']))
  const target = 'isolated.fixture.test:' + ipv6
  const expected = '0:0:0:0:0:0:0:1'
  await echo(await connectVia(port, target, { expected, status: 200 }))
  assert.deepEqual(dialed, ['[::1]:' + ipv6])

  policy = { mode: 'rule', rules: [{ kind: 'IP-CIDR6', value: '::1/128', target: 'direct' }], fallback: 'reject' }
  await echo(await connectVia(port, target, { expected, status: 200 }))
  await connectVia(port, target, { expected: '127.0.0.1', status: 403 })
  assert.equal(dialed.length, 1)

  policy = { mode: 'rule', rules: [{ kind: 'GEOIP', value: 'ZZ', target: 'direct' }], fallback: 'reject' }
  await echo(await connectVia(port, target, { expected, status: 200 }))
  assert.deepEqual(visitedGeo, ['::1'])
  assert.equal(dialed.length, 1)

  policy = { mode: 'rule', rules: [], fallback: 'proxy' }
  await echo(await connectVia(port, '127.0.0.1:' + ipv4, { status: 200 }))
  assert.deepEqual(dialed, ['[::1]:' + ipv6, '127.0.0.1:' + ipv4])
})
