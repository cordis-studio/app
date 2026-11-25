import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'
import { Agent, createServer, request } from 'node:http'
import { connect as connectTls, checkServerIdentity } from 'node:tls'

const host = '127.0.0.1'
const capabilityPath = '/_cordiss_internal/capabilities'

function sameSecret(first, second) {
  const a = Buffer.from(first ?? ''), b = Buffer.from(second)
  return a.length === b.length && timingSafeEqual(a, b)
}

function closed(response, status) {
  if (!response.destroyed && !response.writableEnded) response.writeHead(status, { Connection: 'close' }).end()
}

function closeConnect(client, status) {
  if (!client.destroyed) client.end(`HTTP/1.1 ${status} ${status === 407 ? 'Proxy Authentication Required' : 'Bad Gateway'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => client.destroy())
}

function gatewayAgent({ port, certificate, track }, signal) {
  return new Promise((resolve, reject) => {
    const expected = createHash('sha256').update(new X509Certificate(certificate).raw).digest()
    const socket = connectTls({
      host, port, ca: certificate, rejectUnauthorized: true,
      checkServerIdentity(_name, peer) {
        const error = checkServerIdentity(host, peer)
        const fingerprint = createHash('sha256').update(peer.raw).digest()
        if (error || !sameSecret(fingerprint, expected)) return new Error('gateway_identity_invalid')
      },
    })
    track(socket)
    socket.on('error', () => {})
    const timeout = setTimeout(() => socket.destroy(new Error('gateway_unavailable')), 5_000)
    const abort = () => socket.destroy(new Error('request_canceled'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    const finish = () => { clearTimeout(timeout); signal.removeEventListener('abort', abort) }
    socket.once('error', error => { finish(); reject(error) })
    socket.once('secureConnect', () => {
      const agent = new Agent({ keepAlive: true, maxSockets: 1 })
      agent.createConnection = () => socket
      const capability = request({ host, port, method: 'GET', path: capabilityPath, agent,
        headers: { Connection: 'keep-alive' }, signal }, response => {
        const valid = response.statusCode === 204 && response.headersDistinct['x-cordiss-pinned-ip']?.length === 1 &&
          response.headers['x-cordiss-pinned-ip'] === '1' && response.headersDistinct['content-length']?.length === 1 &&
          response.headers['content-length'] === '0' && !response.headers['transfer-encoding'] &&
          response.headersDistinct.connection?.length === 1 && response.headers.connection?.toLowerCase() === 'keep-alive'
        response.resume()
        response.once('end', () => {
          // Allow a queued TLS close notification to be observed before reuse.
          setTimeout(() => {
            finish()
            if (!valid || socket.destroyed || socket.readableEnded || socket.writableEnded ||
                socket.readableLength !== 0 || signal.aborted) {
              agent.destroy(); reject(new Error('gateway_capability_missing')); return
            }
            // The real credential may only use the exact TLS connection that was
            // authenticated and checked above. Never silently reconnect.
            agent.createConnection = () => { throw new Error('gateway_reconnect_forbidden') }
            resolve({ agent, socket })
          }, 10)
        })
        response.once('error', error => { finish(); agent.destroy(); reject(error) })
      })
      capability.once('error', error => { finish(); agent.destroy(); reject(error) })
      capability.end()
    })
  })
}

export async function startPrivateEgressGuard({ port, certificate, username, password }) {
  const guardUser = 'internal-' + randomBytes(12).toString('hex')
  const guardPassword = randomBytes(32).toString('base64url')
  const expected = 'Basic ' + Buffer.from(guardUser + ':' + guardPassword).toString('base64')
  const gatewayAuthorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  const clients = new Set()
  const gatewaySockets = new Set()
  const track = socket => { gatewaySockets.add(socket); socket.once('close', () => gatewaySockets.delete(socket)) }
  const server = createServer({ maxHeaderSize: 16_384, headersTimeout: 12_000, requestTimeout: 60_000 })
  server.maxConnections = 128
  server.on('connection', socket => {
    clients.add(socket)
    socket.once('error', () => socket.destroy())
    socket.once('close', () => clients.delete(socket))
  })
  server.on('upgrade', (_request, socket) => socket.destroy())

  function headers(incoming) {
    const forwarded = { ...incoming.headers }
    delete forwarded['proxy-authorization']
    delete forwarded['proxy-connection']
    return { ...forwarded, 'proxy-authorization': gatewayAuthorization }
  }

  server.on('connect', async (incoming, client, head) => {
    if (!sameSecret(incoming.headers['proxy-authorization'], expected)) return closeConnect(client, 407)
    const destination = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):([1-9][0-9]{0,4})$/.exec(incoming.url)
    const pinned = incoming.headersDistinct['x-cordiss-expected-ip']
    if (!destination || Number(destination[2]) > 65535 || pinned?.length > 1) return closeConnect(client, 502)
    const abort = new AbortController()
    client.once('close', () => abort.abort())
    const disconnected = () => { abort.abort(); client.destroy() }
    client.once('end', disconnected)
    client.read(0)
    let connection
    try {
      connection = await gatewayAgent({ port, certificate, track }, abort.signal)
      if (abort.signal.aborted) throw new Error('request_canceled')
      const upstream = request({ host, port, method: 'CONNECT', path: incoming.url,
        headers: { host: incoming.url, 'proxy-authorization': gatewayAuthorization,
          ...(pinned && { 'x-cordiss-expected-ip': pinned[0] }) }, agent: connection.agent, signal: abort.signal })
      upstream.once('error', () => { client.off('end', disconnected); connection.agent.destroy(); closeConnect(client, 502) })
      upstream.once('connect', (response, socket, upstreamHead) => {
        client.off('end', disconnected)
        socket.once('error', () => client.destroy())
        if (response.statusCode !== 200) {
          socket.destroy(); connection.agent.destroy(); closeConnect(client, response.statusCode === 407 ? 407 : 502); return
        }
        client.once('close', () => socket.destroy())
        socket.once('close', () => client.destroy())
        client.once('end', () => socket.end())
        socket.once('end', () => client.end())
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (upstreamHead.length) client.write(upstreamHead)
        if (head.length) socket.write(head)
        client.pipe(socket).pipe(client)
      })
      upstream.end()
    } catch {
      client.off('end', disconnected)
      connection?.agent.destroy()
      closeConnect(client, 502)
    }
  })

  server.on('request', async (incoming, response) => {
    if (!sameSecret(incoming.headers['proxy-authorization'], expected)) return closed(response, 407)
    const abort = new AbortController()
    response.once('close', () => abort.abort())
    let connection
    try {
      connection = await gatewayAgent({ port, certificate, track }, abort.signal)
      if (abort.signal.aborted) throw new Error('request_canceled')
      const upstream = request({ host, port, method: incoming.method, path: incoming.url,
        headers: headers(incoming), agent: connection.agent, signal: abort.signal }, result => {
        response.writeHead(result.statusCode, result.headers)
        result.once('error', () => response.destroy())
        result.once('close', () => connection.agent.destroy())
        result.pipe(response)
      })
      upstream.once('error', () => { connection.agent.destroy(); closed(response, 502) })
      incoming.once('error', () => upstream.destroy())
      incoming.pipe(upstream)
    } catch {
      connection?.agent.destroy()
      closed(response, 502)
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  server.on('error', () => { for (const socket of clients) socket.destroy() })
  return {
    url: `http://${guardUser}:${guardPassword}@${host}:${server.address().port}`,
    async close() {
      const stopped = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve()
      for (const socket of clients) socket.destroy()
      for (const socket of gatewaySockets) socket.destroy()
      await stopped
    },
  }
}
