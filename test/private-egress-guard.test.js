import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createServer } from 'node:tls'
import { startPrivateEgressGuard } from '../scripts/private-egress-guard.mjs'

const local = '127.0.0.1'
const gatewayUser = 'fixture-gateway'
const gatewayPassword = 'fixture-gateway-payload'
const basic = (username, password) => 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
const gatewayBasic = basic(gatewayUser, gatewayPassword)
const capabilityPath = '/_cordiss_internal/capabilities'
const authority = 'proxy-fixture.invalid:443'
const expectedIp = '8.8.8.8'
const capability = 'X-CordisS-Pinned-IP: 1\r\n'
const preflightResponse = headers => 'HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: keep-alive\r\n' + headers + '\r\n'
const wait = (emitter, event) => once(emitter, event, { signal: AbortSignal.timeout(2500) })

async function certificate(directory, tag) {
  const key = join(directory, tag + '.key')
  const cert = join(directory, tag + '.cert')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' })
  return { key: await readFile(key), cert: await readFile(cert) }
}

async function makeGateway(t, identity, respond) {
  const sockets = new Set()
  const attempts = []
  const peers = []
  const server = createServer({ ...identity, allowHalfOpen: true }, socket => {
    const peer = { id: peers.length + 1, requests: [], raw: '', tunnelData: '', ended: false, closed: false, established: false }
    peers.push(peer)
    socket.on('error', () => {})
    socket.on('close', () => { peer.closed = true })
    socket.on('end', () => { peer.ended = true; if (!socket.writableEnded) socket.end() })
    let pending = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      peer.raw += chunk
      pending += chunk
      while (!peer.established) {
        const end = pending.indexOf('\r\n\r\n')
        if (end === -1) return
        const [requestLine, ...lines] = pending.slice(0, end).split('\r\n')
        pending = pending.slice(end + 4)
        const [method, target] = requestLine.split(' ')
        const headers = Object.fromEntries(lines.map(line => {
          const split = line.indexOf(':')
          return [line.slice(0, split).toLowerCase(), line.slice(split + 1).trim()]
        }))
        const request = {
          method, target, gatewayBasic: headers['proxy-authorization'] === gatewayBasic,
          authorizationHeader: Object.hasOwn(headers, 'proxy-authorization'),
          pinnedIp: headers['x-cordiss-expected-ip'],
        }
        peer.requests.push(request)
        respond({ socket, peer, request })
      }
      peer.tunnelData += pending
      pending = ''
    })
  })
  server.on('tlsClientError', () => {})
  server.on('connection', socket => {
    attempts.push(true)
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  await wait(server.listen(0, local), 'listening')
  return { attempts, peers, port: server.address().port }
}

async function launchGuard(t, gateway, identity) {
  const guard = await startPrivateEgressGuard({ port: gateway.port, certificate: identity.cert,
    username: gatewayUser, password: gatewayPassword })
  t.after(() => guard.close())
  const endpoint = new URL(guard.url)
  return { port: Number(endpoint.port), authorization: basic(endpoint.username, endpoint.password) }
}

async function client(t, guard, headers, body = '') {
  const socket = connect({ host: local, port: guard.port, allowHalfOpen: true })
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  let received = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => { received += chunk })
  socket.once('end', () => { if (!socket.writableEnded) socket.end() })
  const closed = wait(socket, 'close')
  await wait(socket, 'connect')
  socket.write(headers + '\r\n\r\n' + body)
  return {
    socket, closed,
    get received() { return received },
    async until(text) {
      while (!received.includes(text) && !socket.destroyed && !socket.readableEnded) await wait(socket, 'data')
      assert.ok(received.includes(text), 'expected tunnel output was not received')
    },
  }
}

function connectHeaders(authorization) {
  return 'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority +
    '\r\nProxy-Authorization: ' + authorization + '\r\nX-CordisS-Expected-IP: ' + expectedIp
}

function assertNoGatewayCredential(fixture) {
  assert.ok(fixture.peers.every(peer => !peer.raw.includes(gatewayBasic)), 'configured Basic reached an unverified gateway')
}

test('private egress guard verifies TLS identity and capability before forwarding configured Basic', { timeout: 20000 }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'cordiss-private-egress-guard-test-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const trusted = await certificate(work, 'trusted')
  const wrong = await certificate(work, 'wrong')

  await t.test('wrong certificate on the configured port gets no application bytes', async t => {
    const gateway = await makeGateway(t, wrong, ({ socket }) => socket.end())
    const guard = await launchGuard(t, gateway, trusted)
    const request = await client(t, guard, connectHeaders(guard.authorization))
    await request.closed
    assert.match(request.received, /^HTTP\/1\.1 502\b/)
    assert.equal(gateway.attempts.length, 1)
    assert.ok(gateway.peers.every(peer => peer.requests.length === 0))
    assertNoGatewayCredential(gateway)
  })

  for (const [label, response] of [
    ['missing capability header', preflightResponse('')],
    ['duplicate capability headers', preflightResponse(capability + 'x-cordiss-pinned-ip: 1\r\n')],
    ['malformed capability value', preflightResponse('X-CordisS-Pinned-IP: 1,1\r\n')],
    ['malformed capability response', 'HTTP/1.1 204 No Content\r\nX-CordisS-Pinned-IP: 1\r\nContent-Length: 0\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n'],
  ]) {
    await t.test(label + ' fails without forwarding configured Basic', async t => {
      const gateway = await makeGateway(t, trusted, ({ socket }) => socket.write(response))
      const guard = await launchGuard(t, gateway, trusted)
      const request = await client(t, guard, connectHeaders(guard.authorization))
      await request.closed
      assert.match(request.received, /^HTTP\/1\.1 502\b/)
      assert.equal(gateway.attempts.length, 1)
      assert.deepEqual(gateway.peers.flatMap(peer => peer.requests.map(({ method, target, authorizationHeader }) =>
        [method, target, authorizationHeader])), [['GET', capabilityPath, false]])
      assertNoGatewayCredential(gateway)
    })
  }

  await t.test('capability followed immediately by TLS close cannot forward configured Basic or reconnect', async t => {
    const gateway = await makeGateway(t, trusted, ({ socket }) => socket.end(preflightResponse(capability)))
    const guard = await launchGuard(t, gateway, trusted)
    const request = await client(t, guard, connectHeaders(guard.authorization))
    await request.closed
    assert.match(request.received, /^HTTP\/1\.1 502\b/)
    assert.equal(gateway.attempts.length, 1)
    assertNoGatewayCredential(gateway)
    assert.deepEqual(gateway.peers.flatMap(peer => peer.requests.map(request => request.method)), ['GET'])
  })

  await t.test('wrong temporary Basic cannot contact the gateway through either CONNECT or request forwarding', async t => {
    const gateway = await makeGateway(t, trusted, ({ socket }) => socket.end())
    const guard = await launchGuard(t, gateway, trusted)
    const invalid = basic('wrong-fixture', 'wrong-fixture')
    const connectRequest = await client(t, guard, connectHeaders(invalid))
    await connectRequest.closed
    assert.match(connectRequest.received, /^HTTP\/1\.1 407\b/)
    const request = await client(t, guard,
      'GET http://proxy-fixture.invalid/ HTTP/1.1\r\nHost: proxy-fixture.invalid\r\nProxy-Authorization: ' + invalid)
    await request.closed
    assert.match(request.received, /^HTTP\/1\.1 407\b/)
    assert.equal(gateway.attempts.length, 0)
    assert.equal(gateway.peers.length, 0)
  })

  await t.test('client EOF during the capability probe does not forward configured Basic', async t => {
    let seen
    const preflight = new Promise(resolve => { seen = resolve })
    const gateway = await makeGateway(t, trusted, ({ socket, request }) => {
      if (request.method === 'GET' && request.target === capabilityPath) seen(socket)
      else socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    const guard = await launchGuard(t, gateway, trusted)
    const request = await client(t, guard, connectHeaders(guard.authorization))
    const pendingGateway = await preflight
    request.socket.end()
    // Let the client's FIN propagate before the otherwise valid capability arrives.
    await new Promise(resolve => setTimeout(resolve, 80))
    if (!pendingGateway.destroyed) pendingGateway.write(preflightResponse(capability))
    await request.closed
    assertNoGatewayCredential(gateway)
    assert.deepEqual(gateway.peers.flatMap(peer => peer.requests.map(request => request.method)), ['GET'])
  })

  await t.test('valid capability uses the same TLS socket, forwards early bytes, and closes both sides on client EOF', async t => {
    let seen
    const preflight = new Promise(resolve => { seen = resolve })
    const gateway = await makeGateway(t, trusted, ({ peer, socket, request }) => {
      if (request.method === 'GET' && request.target === capabilityPath) {
        seen(socket)
        return
      }
      peer.established = true
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\nfixture-backend-head')
    })
    const guard = await launchGuard(t, gateway, trusted)
    const request = await client(t, guard, connectHeaders(guard.authorization), 'fixture-client-head')
    const pendingGateway = await preflight
    await new Promise((resolve, reject) => request.socket.write('fixture-client-inflight', error => {
      if (error) reject(error)
      else resolve()
    }))
    pendingGateway.write(preflightResponse(capability))
    await request.until('fixture-backend-head')
    assert.match(request.received, /^HTTP\/1\.1 200\b/)
    request.socket.end('fixture-client-tail')
    await request.closed
    assert.equal(gateway.attempts.length, 1)
    assert.equal(gateway.peers.length, 1)
    const [peer] = gateway.peers
    assert.deepEqual(peer.requests, [
      { method: 'GET', target: capabilityPath, authorizationHeader: false, gatewayBasic: false, pinnedIp: undefined },
      { method: 'CONNECT', target: authority, authorizationHeader: true, gatewayBasic: true, pinnedIp: expectedIp },
    ])
    assert.equal(peer.tunnelData, 'fixture-client-headfixture-client-inflightfixture-client-tail')
    assert.equal(peer.ended, true)
    assert.equal(peer.closed, true)
  })
})
