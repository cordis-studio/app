import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'
import { Agent, createServer, request } from 'node:http'
import { BlockList, isIP } from 'node:net'
import { connect as connectTls, checkServerIdentity } from 'node:tls'

const host = '127.0.0.1'
const capabilityPath = '/_cordiss_internal/capabilities'
const guardCapabilityPath = '/_cordiss_guard/capabilities'
const resolveHeader = 'x-cordiss-gateway-resolve'
const imageResolveHeader = 'x-cordiss-gateway-image-resolve'
const imageNonceHeader = 'x-cordiss-gateway-image-nonce'
const selectedHeader = 'x-cordiss-resolved-ip'
const gatewayResolveHosts = new Set(['oauth2.googleapis.com', 'www.googleapis.com'])
const gatewayImageHosts = new Set(['lh3.googleusercontent.com', 'lh4.googleusercontent.com',
  'lh5.googleusercontent.com', 'lh6.googleusercontent.com'])
const imagePendingLimit = 16
const imagePendingTimeout = 5_000
export const googleGatewayResolutionGuardContractVersion = 1
export const googleGatewayImageResolutionGuardContractVersion = 1
export const fishMcpGatewayResolutionGuardContractVersion = 1

// Conservative intersection of the existing file and gateway address filters.
// The guard is a standalone launcher artifact and cannot import plugin sources.
const blockedV4 = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
]) blockedV4.addSubnet(address, bits, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
for (const [address, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3ffe::', 16], ['3fff::', 20],
]) blockedV6.addSubnet(address, bits, 'ipv6')

function conservativePublicAddress(address) {
  if (typeof address !== 'string' || address.includes('%')) return false
  const family = isIP(address)
  if (family === 4) return !blockedV4.check(address, 'ipv4')
  return family === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
}

function canonicalImageAddress(address) {
  if (!conservativePublicAddress(address)) return false
  if (isIP(address) === 4) return true
  try { return new URL('http://[' + address + ']').hostname.slice(1, -1) === address } catch { return false }
}

function validImageNonce(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === 32 && bytes.toString('base64url') === value
}

function sameSecret(first, second) {
  const a = Buffer.from(first ?? ''), b = Buffer.from(second)
  return a.length === b.length && timingSafeEqual(a, b)
}

function closed(response, status) {
  if (response.destroyed || response.writableEnded) return
  if (response.headersSent) return response.destroy()
  response.writeHead(status, { Connection: 'close' }).end()
}

function closeConnect(client, status) {
  if (!client.destroyed) client.end(`HTTP/1.1 ${status} ${status === 407 ? 'Proxy Authentication Required' : 'Bad Gateway'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => client.destroy())
}

function gatewayAgent({ port, certificate, track, requireGatewayResolve = false, requireImageResolve = false }, signal) {
  const fingerprint = createHash('sha256').update(new X509Certificate(certificate).raw).digest()
  return new Promise((resolve, reject) => {
    const socket = connectTls({ host, port, ca: certificate, rejectUnauthorized: true,
      checkServerIdentity(_name, peer) {
        if (checkServerIdentity(host, peer) || !sameSecret(createHash('sha256').update(peer.raw).digest(), fingerprint)) {
          return new Error('gateway_identity_invalid')
        }
      },
    })
    track(socket)
    socket.on('error', () => {})
    let agent, probe, finished = false, capabilityEnded = false, socketFree = false, valid = false
    let connectionCreated = false, reuseAllowed = false, reuseIssued = false
    const timer = setTimeout(() => fail(new Error('gateway_unavailable')), 5_000)
    const abort = () => fail(new Error('request_canceled'))
    const closed = () => fail(new Error('gateway_closed'))
    function cleanup() {
      clearTimeout(timer); signal.removeEventListener('abort', abort)
      socket.off('close', closed)
    }
    function fail(error) {
      if (finished) return
      finished = true; cleanup(); probe?.destroy(); agent?.destroy(); socket.destroy(); reject(error)
    }
    function ready() {
      if (finished || !capabilityEnded || !socketFree) return
      if (!valid || socket.destroyed || socket.readableEnded || socket.writableEnded || socket.readableLength !== 0 || signal.aborted) {
        return fail(new Error('gateway_capability_missing'))
      }
      finished = true; cleanup()
      resolve({ agent, socket, allowReuse() {
        if (reuseIssued || socket.destroyed || signal.aborted) throw new Error('gateway_reuse_forbidden')
        reuseIssued = true; reuseAllowed = true
      } })
    }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    socket.once('error', fail)
    socket.once('close', closed)
    socket.once('secureConnect', () => {
      agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 })
      const keep = agent.keepSocketAlive.bind(agent), reuse = agent.reuseSocket.bind(agent)
      agent.createConnection = () => {
        if (connectionCreated) throw new Error('gateway_reconnect_forbidden')
        connectionCreated = true
        return socket
      }
      agent.keepSocketAlive = candidate => {
        if (candidate !== socket || !keep(candidate)) {
          queueMicrotask(() => fail(new Error('gateway_reuse_forbidden')))
          return false
        }
        // The public hook runs just before the socket is placed in the
        // documented read-only freeSockets view.
        queueMicrotask(() => {
          if (finished) return
          socketFree = Object.values(agent.freeSockets).some(sockets => sockets.includes(socket))
          if (!socketFree) return fail(new Error('gateway_reuse_forbidden'))
          ready()
        })
        return true
      }
      agent.reuseSocket = (candidate, outgoing) => {
        if (!reuseAllowed || candidate !== socket) {
          candidate.destroy()
          throw new Error('gateway_reuse_forbidden')
        }
        reuseAllowed = false
        return reuse(candidate, outgoing)
      }
      try {
        probe = request({ host, port, method: 'GET', path: capabilityPath, agent, signal,
          headers: { Connection: 'keep-alive', ...(requireImageResolve && { [imageResolveHeader]: '1' }) } }, response => {
          valid = response.statusCode === 204 && response.headersDistinct['x-cordiss-pinned-ip']?.length === 1 &&
            response.headers['x-cordiss-pinned-ip'] === '1' && !response.headersDistinct['transfer-encoding'] &&
            (requireImageResolve ? response.headersDistinct['content-length'] === undefined &&
              response.headersDistinct[imageResolveHeader]?.length === 1 && response.headers[imageResolveHeader] === '1' &&
              response.headersDistinct[resolveHeader] === undefined && response.headersDistinct[imageNonceHeader] === undefined &&
              response.headersDistinct[selectedHeader] === undefined && response.headersDistinct['x-cordiss-expected-ip'] === undefined &&
              response.headersDistinct['x-cordiss-gateway-download'] === undefined
              : response.headersDistinct['content-length']?.length === 1 && response.headers['content-length'] === '0') &&
            response.headersDistinct.connection?.length === 1 && response.headers.connection?.toLowerCase() === 'keep-alive' &&
            (!requireGatewayResolve || response.headersDistinct[resolveHeader]?.length === 1 && response.headers[resolveHeader] === '1' &&
              response.headersDistinct['x-cordiss-expected-ip'] === undefined && response.headersDistinct[selectedHeader] === undefined &&
              response.headersDistinct['x-cordiss-gateway-download'] === undefined &&
              response.headersDistinct['x-cordiss-gateway-image-resolve'] === undefined)
          response.resume()
          response.once('end', () => { if (!valid) return fail(new Error('gateway_capability_missing')); capabilityEnded = true; ready() })
          response.once('error', fail)
        })
        probe.once('socket', assigned => { if (assigned !== socket) fail(new Error('gateway_identity_invalid')) })
        probe.once('error', fail)
        probe.end()
      } catch (error) { fail(error) }
    })
  })
}

export async function startPrivateEgressGuard({ port, certificate, username, password, gatewayResolveEnabled = false,
  gatewayImageResolveEnabled = false, fishMcpResolveEnabled = false }) {
  if (typeof gatewayResolveEnabled !== 'boolean' || typeof gatewayImageResolveEnabled !== 'boolean' ||
      typeof fishMcpResolveEnabled !== 'boolean' || fishMcpResolveEnabled && !gatewayResolveEnabled) throw new Error('invalid_google_guard_mode')
  const guardUser = 'internal-' + randomBytes(12).toString('hex')
  const guardPassword = randomBytes(32).toString('base64url')
  const expected = 'Basic ' + Buffer.from(guardUser + ':' + guardPassword).toString('base64')
  const gatewayAuthorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  const clients = new Set()
  const gatewaySockets = new Set()
  const pendingImages = new Map()
  const track = socket => { gatewaySockets.add(socket); socket.once('close', () => gatewaySockets.delete(socket)) }
  function releaseImage(client) {
    const pending = pendingImages.get(client)
    if (!pending) return
    pendingImages.delete(client)
    clearTimeout(pending.timer)
    pending.abort.abort()
    pending.connection?.agent.destroy()
  }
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
    const image = incoming.headersDistinct[imageResolveHeader]
    const nonce = incoming.headersDistinct[imageNonceHeader]
    if (image !== undefined || nonce !== undefined || pendingImages.has(client)) {
      const pending = pendingImages.get(client)
      const fields = incoming.headersDistinct
      const valid = gatewayImageResolveEnabled && pending?.state === 'ready' &&
        image?.length === 1 && image[0] === '1' && fields['proxy-authorization']?.length === 1 &&
        nonce?.length === 1 && validImageNonce(nonce[0]) &&
        sameSecret(incoming.headers['proxy-authorization'], expected) && incoming.httpVersion === '1.1' &&
        [...gatewayImageHosts].some(name => incoming.url === name + ':443') && fields.host?.length === 1 &&
        fields.host[0] === incoming.url && !head.length && fields['x-cordiss-expected-ip'] === undefined &&
        fields[resolveHeader] === undefined && fields[selectedHeader] === undefined && fields.authorization === undefined &&
        fields['content-length'] === undefined && fields['transfer-encoding'] === undefined && fields.expect === undefined &&
        fields.upgrade === undefined && fields.cookie === undefined && (!fields.connection || fields.connection.length === 1 &&
          fields.connection[0].toLowerCase() === 'keep-alive')
      if (!valid) { releaseImage(client); return closeConnect(client, 502) }
      pendingImages.delete(client)
      clearTimeout(pending.timer)
      const connection = pending.connection
      const abort = pending.abort
      const disconnected = () => { abort.abort(); connection.agent.destroy(); client.destroy() }
      const earlyData = () => { if (client.readableLength > 0) disconnected() }
      client.once('close', disconnected)
      client.once('end', disconnected)
      client.on('readable', earlyData)
      client.read(0)
      let gatewayNonce
      try {
        do { gatewayNonce = randomBytes(32).toString('base64url') } while (sameSecret(gatewayNonce, nonce[0]))
        connection.allowReuse()
        const upstream = request({ host, port, method: 'CONNECT', path: incoming.url, agent: connection.agent,
          headers: { host: incoming.url, 'proxy-authorization': gatewayAuthorization,
            [imageResolveHeader]: '1', [imageNonceHeader]: gatewayNonce }, signal: abort.signal })
        upstream.once('socket', socket => { if (socket !== connection.socket) disconnected() })
        upstream.once('error', () => { client.off('readable', earlyData); connection.agent.destroy(); closeConnect(client, 502) })
        upstream.once('connect', (response, socket, upstreamHead) => {
          client.off('readable', earlyData)
          socket.once('error', () => client.destroy())
          if (response.statusCode !== 200 || socket !== connection.socket || client.readableLength !== 0 || upstreamHead.length !== 0 ||
              response.headersDistinct[imageResolveHeader]?.length !== 1 || response.headers[imageResolveHeader] !== '1' ||
              response.headersDistinct[imageNonceHeader]?.length !== 1 || !sameSecret(response.headers[imageNonceHeader], gatewayNonce) ||
              response.headersDistinct[selectedHeader]?.length !== 1 || !canonicalImageAddress(response.headers[selectedHeader]) ||
              response.headersDistinct[resolveHeader] !== undefined || response.headersDistinct['x-cordiss-expected-ip'] !== undefined ||
              response.headersDistinct['content-length'] !== undefined || response.headersDistinct['transfer-encoding'] !== undefined) {
            socket.destroy(); connection.agent.destroy(); closeConnect(client, response.statusCode === 407 ? 407 : 502); return
          }
          client.off('end', disconnected)
          socket.once('close', () => client.destroy())
          client.write('HTTP/1.1 200 Connection Established\r\nX-CordisS-Gateway-Image-Resolve: 1\r\n' +
            'X-CordisS-Gateway-Image-Nonce: ' + nonce[0] + '\r\n' +
            'X-CordisS-Resolved-IP: ' + response.headers[selectedHeader] + '\r\n\r\n')
          client.pipe(socket).pipe(client)
        })
        upstream.end()
      } catch {
        client.off('readable', earlyData)
        connection.agent.destroy()
        closeConnect(client, 502)
      }
      return
    }
    if (!sameSecret(incoming.headers['proxy-authorization'], expected)) return closeConnect(client, 407)
    const destination = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):([1-9][0-9]{0,4})$/.exec(incoming.url)
    const pinned = incoming.headersDistinct['x-cordiss-expected-ip']
    const resolveMode = incoming.headersDistinct[resolveHeader]
    const gatewayResolve = resolveMode !== undefined
    if (!destination || Number(destination[2]) > 65535 || pinned?.length > 1 ||
        gatewayResolve && (!gatewayResolveEnabled || resolveMode.length !== 1 || resolveMode[0] !== '1' || pinned !== undefined ||
          incoming.httpVersion !== '1.1' || incoming.headersDistinct['content-length'] !== undefined ||
          incoming.headersDistinct['transfer-encoding'] !== undefined || incoming.headersDistinct.expect !== undefined ||
          incoming.headersDistinct['x-cordiss-pinned-ip'] !== undefined ||
          incoming.headersDistinct['proxy-authorization']?.length !== 1 || incoming.headersDistinct.authorization !== undefined ||
          incoming.headersDistinct[selectedHeader] !== undefined || incoming.headersDistinct['x-cordiss-gateway-download'] !== undefined ||
          incoming.headersDistinct['x-cordiss-gateway-image-resolve'] !== undefined || head.length ||
          Number(destination[2]) !== 443 || !(gatewayResolveHosts.has(destination[1]) ||
            fishMcpResolveEnabled && destination[1] === 'api.fish.audio'))) return closeConnect(client, 502)
    const abort = new AbortController()
    client.once('close', () => abort.abort())
    const disconnected = () => { abort.abort(); client.destroy() }
    client.once('end', disconnected)
    if (gatewayResolve) client.once('data', disconnected)
    const stopWatching = () => { client.off('end', disconnected); if (gatewayResolve) client.off('data', disconnected) }
    client.read(0)
    let connection
    try {
      connection = await gatewayAgent({ port, certificate, track, requireGatewayResolve: gatewayResolve }, abort.signal)
      if (abort.signal.aborted) throw new Error('request_canceled')
      connection.allowReuse()
      const upstream = request({ host, port, method: 'CONNECT', path: incoming.url,
        headers: { host: incoming.url, 'proxy-authorization': gatewayAuthorization,
          ...(pinned && { 'x-cordiss-expected-ip': pinned[0] }), ...(gatewayResolve && { [resolveHeader]: '1' }) },
        agent: connection.agent, signal: abort.signal })
      upstream.once('error', () => { stopWatching(); connection.agent.destroy(); closeConnect(client, 502) })
      upstream.once('connect', (response, socket, upstreamHead) => {
        stopWatching()
        socket.once('error', () => client.destroy())
        if (response.statusCode !== 200 || gatewayResolve &&
            (response.headersDistinct[selectedHeader]?.length !== 1 || !conservativePublicAddress(response.headers[selectedHeader]) ||
              response.headersDistinct['content-length'] || response.headersDistinct['transfer-encoding'] ||
              response.headersDistinct['x-cordiss-pinned-ip'] || response.headersDistinct[resolveHeader] ||
              response.headersDistinct['x-cordiss-expected-ip'] || response.headersDistinct['x-cordiss-gateway-download'] ||
              response.headersDistinct['x-cordiss-gateway-image-resolve'] || upstreamHead.length)) {
          socket.destroy(); connection.agent.destroy(); closeConnect(client, response.statusCode === 407 ? 407 : 502); return
        }
        client.once('close', () => socket.destroy())
        socket.once('close', () => client.destroy())
        client.once('end', () => socket.end())
        socket.once('end', () => client.end())
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (!gatewayResolve && upstreamHead.length) client.write(upstreamHead)
        if (!gatewayResolve && head.length) socket.write(head)
        client.pipe(socket).pipe(client)
      })
      upstream.end()
    } catch {
      stopWatching()
      connection?.agent.destroy()
      closeConnect(client, 502)
    }
  })

  server.on('request', async (incoming, response) => {
    const image = incoming.headersDistinct[imageResolveHeader]
    const nonce = incoming.headersDistinct[imageNonceHeader]
    if (pendingImages.has(incoming.socket)) {
      releaseImage(incoming.socket)
      return closed(response, 400)
    }
    if (image !== undefined || nonce !== undefined) {
      const fields = incoming.headersDistinct
      if (fields['proxy-authorization']?.length !== 1 || !sameSecret(incoming.headers['proxy-authorization'], expected)) return closed(response, 407)
      if (!gatewayImageResolveEnabled || incoming.url !== guardCapabilityPath || incoming.method !== 'GET' ||
          incoming.httpVersion !== '1.1' || image?.length !== 1 || image[0] !== '1' || nonce !== undefined || fields[resolveHeader] !== undefined ||
          fields[selectedHeader] !== undefined || fields['x-cordiss-expected-ip'] !== undefined || fields.authorization !== undefined ||
          fields['content-length'] !== undefined || fields['transfer-encoding'] !== undefined || fields.expect !== undefined ||
          fields.upgrade !== undefined || fields.cookie !== undefined || fields.connection?.length !== 1 ||
          fields.connection[0].toLowerCase() !== 'keep-alive') return closed(response, 400)
      if (pendingImages.size >= imagePendingLimit) return closed(response, 503)
      const client = incoming.socket
      const pending = { state: 'probing', abort: new AbortController() }
      pendingImages.set(client, pending)
      pending.timer = setTimeout(() => { releaseImage(client); client.destroy() }, imagePendingTimeout)
      pending.timer.unref()
      client.once('close', () => releaseImage(client))
      response.once('close', () => { if (!response.writableFinished) releaseImage(client) })
      try {
        const connection = await gatewayAgent({ port, certificate, track, requireImageResolve: true }, pending.abort.signal)
        if (pendingImages.get(client) !== pending || pending.abort.signal.aborted || client.destroyed || connection.socket.destroyed) {
          connection.agent.destroy(); return
        }
        pending.connection = connection
        connection.socket.once('close', () => {
          if (pendingImages.get(client) === pending) { releaseImage(client); client.destroy() }
        })
        pending.state = 'responding'
        response.once('finish', () => { if (pendingImages.get(client) === pending) pending.state = 'ready' })
        response.writeHead(204, { 'X-CordisS-Pinned-IP': '1', 'X-CordisS-Gateway-Image-Resolve': '1',
          'Cache-Control': 'no-store', Connection: 'keep-alive' }).end()
      } catch {
        releaseImage(client)
        closed(response, 502)
      }
      return
    }
    if (!sameSecret(incoming.headers['proxy-authorization'], expected)) return closed(response, 407)
    if (incoming.url === guardCapabilityPath) {
      const headers = incoming.headersDistinct
      const length = headers['content-length']
      if (!gatewayResolveEnabled || incoming.method !== 'GET' || incoming.httpVersion !== '1.1' || headers['proxy-authorization']?.length !== 1 ||
          headers['transfer-encoding'] || headers.expect || headers.authorization || headers[resolveHeader] ||
          headers[selectedHeader] || headers['x-cordiss-expected-ip'] ||
          length && (length.length !== 1 || length[0] !== '0')) return closed(response, 502)
      const abort = new AbortController()
      response.once('close', () => abort.abort())
      let connection
      try {
        // This is only a fresh pinned-channel capability check. The gateway and
        // grant can become unavailable before the next individual CONNECT.
        connection = await gatewayAgent({ port, certificate, track, requireGatewayResolve: true }, abort.signal)
        connection.agent.destroy()
        if (!abort.signal.aborted) response.writeHead(204, { 'X-CordisS-Pinned-IP': '1',
          'X-CordisS-Gateway-Resolve': '1', 'Content-Length': '0', 'Cache-Control': 'no-store', Connection: 'close' }).end()
      } catch { closed(response, 502) }
      return
    }
    if (incoming.headersDistinct[resolveHeader] || incoming.headersDistinct[selectedHeader]) return closed(response, 502)
    const abort = new AbortController()
    response.once('close', () => abort.abort())
    let connection
    try {
      connection = await gatewayAgent({ port, certificate, track }, abort.signal)
      if (abort.signal.aborted) throw new Error('request_canceled')
      connection.allowReuse()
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
    endpoint: Object.freeze({ version: 1, host, port: server.address().port, username: guardUser, password: guardPassword }),
    gatewayResolveContractVersion: gatewayResolveEnabled ? 1 : undefined,
    gatewayImageResolveContractVersion: gatewayImageResolveEnabled ? 1 : undefined,
    async close() {
      const stopped = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve()
      for (const client of pendingImages.keys()) releaseImage(client)
      for (const socket of clients) socket.destroy()
      for (const socket of gatewaySockets) socket.destroy()
      await stopped
    },
  }
}
