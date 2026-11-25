import { constants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { createGatewayEngine } from './gateway-engine.js'
import { dialDirect, dialSocks, pinnedAddress, withoutBrackets } from './gateway-network.js'
import { resolvePublicAddresses } from './proxy-source.js'
import { normalizeRoutingRules, prepareRoutingPolicy, routingTargets } from './routing-policy.js'

const loopback = new Set(['127.0.0.1', '::1', 'localhost'])
const authentication = 'Basic realm="CordisS Proxy"'
const maxPerGrant = 24
const sessionTimeout = 10 * 60_000
const expectedIpHeader = 'x-cordiss-expected-ip'
const internalCapabilitiesPath = '/_cordiss_internal/capabilities'
const carryHeaders = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate',
  'transfer-encoding', 'upgrade', 'te', 'trailer', 'expect', expectedIpHeader,
])

function origin(value) {
  const url = new URL(value)
  const local = loopback.has(withoutBrackets(url.hostname))
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('invalid_proxy_origin')
  }
  return url
}

export function proxyDeploymentFromEnv(environment) {
  const publicOrigin = environment.CORDISS_PROXY_SUBSCRIPTION_ORIGIN
  const endpoint = environment.CORDISS_PROXY_GATEWAY_URL
  const bootstrapFile = environment.CORDISS_PROXY_BOOTSTRAP_FILE
  return {
    publicOrigin: publicOrigin && origin(publicOrigin).origin,
    gatewayConfig: endpoint ? {
      endpoint,
      binary: environment.CORDISS_PROXY_ENGINE,
      bindHost: environment.CORDISS_PROXY_BIND_HOST,
      bindPort: environment.CORDISS_PROXY_BIND_PORT === undefined ? undefined : Number(environment.CORDISS_PROXY_BIND_PORT),
      certFile: environment.CORDISS_PROXY_TLS_CERT_FILE,
      keyFile: environment.CORDISS_PROXY_TLS_KEY_FILE,
      internalCapability: environment.CORDISS_INTERNAL_PROXY_CAPABILITY === '1',
    } : undefined,
    bootstrapFiles: bootstrapFile ? [{ label: 'Local inventory', path: bootstrapFile }] : [],
  }
}

function gatewaySettings(config) {
  const endpoint = origin(config.endpoint)
  const bindHost = config.bindHost ?? '127.0.0.1'
  const secure = endpoint.protocol === 'https:'
  const port = config.bindPort ?? Number(endpoint.port || (secure ? 443 : 80))
  const tls = config.certFile !== undefined || config.keyFile !== undefined
  const { internalCapability = false } = config
  if (!isAbsolute(config.binary ?? '') || !isIP(bindHost) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      (!secure && !loopback.has(bindHost)) ||
      (tls && (!secure || !isAbsolute(config.certFile ?? '') || !isAbsolute(config.keyFile ?? ''))) ||
      (!tls && !loopback.has(bindHost)) || typeof internalCapability !== 'boolean' ||
      (internalCapability && (!tls || bindHost !== '127.0.0.1'))) {
    throw new Error('invalid_proxy_gateway')
  }
  return { endpoint, bindHost, port, secure, tls, internalCapability }
}

function credentials(value) {
  if (typeof value !== 'string') return null
  const match = /^Basic ([A-Za-z0-9+/]{1,480}={0,2})$/i.exec(value)
  if (!match) return null
  const decoded = Buffer.from(match[1], 'base64').toString('utf8')
  const parts = /^([a-zA-Z0-9_.-]{1,192}):([a-zA-Z0-9_-]{20,128})$/.exec(decoded)
  return parts && { username: parts[1], password: parts[2] }
}

function authority(url) {
  // Require an explicit decimal port for CONNECT and reject userinfo, paths and whitespace.
  const fields = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):([1-9][0-9]{0,4})$/.exec(url)
  if (!fields || Number(fields[2]) > 65535) throw new Error('invalid_destination')
  const host = new URL('http://' + fields[1]).hostname
  return { host, port: Number(fields[2]) }
}

function canonicalIp(value) {
  const family = isIP(value)
  if (family === 4) return value
  if (family !== 6 || value.includes('%')) return null
  return withoutBrackets(new URL('http://[' + value + ']').hostname)
}

function expectedIp(request) {
  const fields = request.headersDistinct[expectedIpHeader]
  if (fields === undefined) return undefined
  const address = fields.length === 1 && canonicalIp(fields[0])
  if (!address) throw new Error('invalid_expected_ip')
  return address
}

function isInternalCapabilityRequest(incoming) {
  const headers = incoming.headersDistinct
  const length = headers['content-length']
  const connection = headers.connection
  return incoming.method === 'GET' && incoming.url === internalCapabilitiesPath && incoming.httpVersion === '1.1' &&
    incoming.socket.encrypted === true && incoming.socket.remoteAddress === '127.0.0.1' &&
    !headers['transfer-encoding'] && !headers.expect && !headers.authorization && !headers['proxy-authorization'] &&
    (!length || length.length === 1 && length[0] === '0') &&
    (!connection || connection.length === 1 && connection[0].toLowerCase() === 'keep-alive')
}

function headersForForwarding(headers) {
  const nominated = new Set(String(headers.connection ?? '').toLowerCase().split(',').map(name => name.trim()))
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !carryHeaders.has(name) && !nominated.has(name)))
}

function sameRoutes(first, second) {
  return second && first.id === second.id && first.routes.length === second.routes.length &&
    first.routes.every((id, index) => id === second.routes[index])
}

export function createProxyGateway(config, { lookupHost } = {}) {
  const { endpoint, bindHost, port, secure, tls, internalCapability } = gatewaySettings(config)
  const lifetime = new AbortController()
  const allowLoopback = config.allowPrivateHosts === true
  const engine = createGatewayEngine({ binary: config.binary, lifetime: lifetime.signal, allowLoopback })
  const sessions = new Map()
  const rotation = new Map()
  const clients = new Set()
  let server, processing, pending, registry
  let state = 'starting'
  let cachedPolicy
  function policySnapshot() {
    try {
      const source = config.readPolicy ? config.readPolicy() : { mode: 'rule', rules: [], fallback: 'proxy' }
      if (!source || !['rule', 'global', 'direct'].includes(source.mode) || !routingTargets.includes(source.fallback)) return null
      if (cachedPolicy?.sourceRules === source.rules && cachedPolicy.policy.mode === source.mode && cachedPolicy.policy.fallback === source.fallback) return cachedPolicy
      const policy = { mode: source.mode, rules: normalizeRoutingRules(source.rules), fallback: source.fallback }
      const signature = JSON.stringify(policy)
      if (cachedPolicy?.signature !== signature) cachedPolicy = { policy, signature, sourceRules: source.rules, decide: prepareRoutingPolicy(policy, config.lookupCountry) }
      else cachedPolicy.sourceRules = source.rules
      return cachedPolicy
    } catch { return null }
  }

  function ready(nodeIds = []) {
    return server?.listening === true && !lifetime.signal.aborted && nodeIds.every(id => engine.forNode(id))
  }

  function describe({ label, username, password }) {
    return {
      name: label,
      type: 'http',
      server: withoutBrackets(endpoint.hostname),
      port: Number(endpoint.port || (secure ? 443 : 80)),
      ...(secure && { tls: true }),
      username,
      password,
    }
  }

  function authorize(auth, audit = false) {
    if (!auth || lifetime.signal.aborted) return null
    try { return registry.authorize(auth.username, auth.password, { audit }) } catch { return null }
  }

  function checkSessions() {
    const policy = policySnapshot()
    for (const [id, entries] of sessions) {
      for (const entry of entries) {
        if (!sameRoutes(entry.access, authorize(entry.auth)) || !policy ||
            entry.policySignature && entry.policySignature !== policy.signature) entry.abort.abort()
      }
      if (!entries.size) sessions.delete(id)
    }
  }

  function synchronize() {
    if (lifetime.signal.aborted) return
    pending = true
    checkSessions()
    if (processing) return
    processing = (async () => {
      while (pending && !lifetime.signal.aborted) {
        pending = false
        try {
          const { nodes, pools } = registry.snapshot()
          const active = new Set(pools.map(pool => pool.id))
          for (const key of rotation.keys()) if (!active.has(key.slice(0, 26))) rotation.delete(key)
          const result = await engine.update(nodes)
          state = result.degraded ? 'degraded' : 'ready'
        } catch { state = 'degraded' }
      }
    })().finally(() => {
      processing = undefined
      if (pending) synchronize()
    })
  }

  function reserve(auth, client) {
    const access = authorize(auth, true)
    if (!access?.routes.length) return null
    const entries = sessions.get(access.id) ?? new Set()
    if (entries.size >= maxPerGrant) return false
    sessions.set(access.id, entries)
    const abort = new AbortController()
    const entry = { auth, access, abort }
    entries.add(entry)
    let tunnel
    const release = () => {
      entries.delete(entry)
      if (!entries.size && sessions.get(access.id) === entries) sessions.delete(access.id)
      abort.abort()
    }
    client.once('close', release)
    abort.signal.addEventListener('abort', () => {
      client.off('close', release)
      entries.delete(entry)
      if (!entries.size && sessions.get(access.id) === entries) sessions.delete(access.id)
      tunnel?.destroy()
    }, { once: true })
    return {
      access, rotationKey: auth.username, signal: abort.signal, release, bind(socket) {
        tunnel = socket
        if (abort.signal.aborted) socket.destroy()
      },
      setPolicy(signature) { entry.policySignature = signature },
    }
  }

  async function resolveTarget(host, expected, signal) {
    if (expected === undefined) return pinnedAddress(host, signal, allowLoopback)
    const answers = await resolvePublicAddresses(withoutBrackets(host), signal, { allowLoopback, lookupHost })
    signal.throwIfAborted()
    const match = answers.find(answer => canonicalIp(answer.address) === expected)
    if (!match) throw new Error('expected_ip_mismatch')
    return match.address
  }

  async function outbound(session, target, expected) {
    const { routes } = session.access
    const signal = AbortSignal.any([session.signal, AbortSignal.timeout(18_000)])
    let address
    try {
      address = await resolveTarget(target.host, expected, signal)
    } catch { throw Object.assign(new Error('destination_denied'), { status: 403 }) }
    const snapshot = policySnapshot()
    if (!snapshot) throw Object.assign(new Error('policy_unavailable'), { status: 503 })
    session.setPolicy(snapshot.signature)
    const decision = snapshot.decide(target.host, address)
    if (decision === 'reject') throw Object.assign(new Error('policy_rejected'), { status: 403 })
    if (decision === 'direct') {
      const socket = await dialDirect({ address, port: target.port, signal })
      session.bind(socket)
      if (policySnapshot()?.signature !== snapshot.signature || session.signal.aborted) {
        socket.destroy()
        throw new Error('policy_changed')
      }
      return socket
    }
    const index = routes.length > 1 ? (rotation.get(session.rotationKey) ?? 0) % routes.length : 0
    if (routes.length > 1) rotation.set(session.rotationKey, (index + 1) % routes.length)
    for (let offset = 0; offset < routes.length; offset++) {
      signal.throwIfAborted()
      const route = engine.forNode(routes[(index + offset) % routes.length])
      if (!route) continue
      const socket = await dialSocks({ ...route, destination: { address, port: target.port }, signal }).catch(() => null)
      if (!socket) continue
      session.bind(socket)
      if (await route.confirm(socket, signal)) {
        session.signal.throwIfAborted()
        if (policySnapshot()?.signature !== snapshot.signature) { socket.destroy(); throw new Error('policy_changed') }
        return socket
      }
      socket.destroy()
    }
    throw new Error('proxy_unavailable')
  }

  function endConnect(socket, status) {
    const messages = {
      400: 'Bad Request', 403: 'Forbidden', 407: 'Proxy Authentication Required',
      429: 'Too Many Requests', 502: 'Bad Gateway', 503: 'Service Unavailable',
    }
    if (!socket.destroyed) socket.end('HTTP/1.1 ' + status + ' ' + messages[status] + '\r\n' +
      (status === 407 ? 'Proxy-Authenticate: ' + authentication + '\r\n' : '') +
      'Connection: close\r\nContent-Length: 0\r\n\r\n')
  }

  async function handleConnect(incoming, client, head) {
    const session = reserve(credentials(incoming.headers['proxy-authorization']), client)
    if (session === null) return endConnect(client, 407)
    if (session === false) return endConnect(client, 429)
    const revoked = () => client.destroy()
    const disconnected = () => {
      session.release()
      client.destroy()
    }
    try {
      let target, expected
      try {
        target = authority(incoming.url)
        expected = expectedIp(incoming)
      } catch { return endConnect(client, 400) }
      // Observe EOF while the detached CONNECT socket has no tunnel reader.
      client.once('end', disconnected)
      client.read(0)
      const tunnel = await outbound(session, target, expected)
      session.signal.throwIfAborted()
      session.signal.addEventListener('abort', revoked, { once: true })
      tunnel.setTimeout(sessionTimeout, revoked)
      client.setTimeout(sessionTimeout, revoked)
      tunnel.once('error', revoked)
      tunnel.once('close', revoked)
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) tunnel.write(head)
      client.pipe(tunnel).pipe(client)
    } catch (error) {
      if (!session.signal.aborted) endConnect(client, error.status ?? 502)
      else client.destroy()
    } finally {
      client.off('end', disconnected)
    }
  }

  async function handleRequest(incoming, response) {
    if (internalCapability && isInternalCapabilityRequest(incoming)) {
      return response.writeHead(204, {
        'X-CordisS-Pinned-IP': '1', 'Content-Length': '0', Connection: 'keep-alive', 'Cache-Control': 'no-store',
      }).end()
    }
    const session = reserve(credentials(incoming.headers['proxy-authorization']), response)
    if (session === null) return response.writeHead(407, { 'Proxy-Authenticate': authentication, Connection: 'close' }).end()
    if (session === false) return response.writeHead(429, { Connection: 'close' }).end()
    try {
      let target
      try {
        target = new URL(incoming.url)
        if (incoming.headersDistinct[expectedIpHeader] !== undefined ||
            target.protocol !== 'http:' || target.username || target.password || target.hash ||
            !/^http:\/\//i.test(incoming.url)) throw new Error()
      } catch {
        response.writeHead(400, { Connection: 'close' }).end()
        return
      }
      const tunnel = await outbound(session, { host: target.hostname, port: Number(target.port || 80) })
      const headers = headersForForwarding(incoming.headers)
      headers.host = target.host
      const forwarded = request({
        method: incoming.method, path: target.pathname + target.search, hostname: target.hostname,
        port: Number(target.port || 80), headers, createConnection: () => tunnel, signal: session.signal,
      }, upstream => {
        response.writeHead(upstream.statusCode, headersForForwarding(upstream.headers))
        upstream.once('error', () => response.destroy())
        upstream.pipe(response)
      })
      forwarded.once('error', () => {
        if (response.headersSent || session.signal.aborted) response.destroy()
        else response.writeHead(502, { Connection: 'close' }).end()
      })
      forwarded.setTimeout(60_000, () => forwarded.destroy())
      incoming.once('error', () => forwarded.destroy())
      incoming.pipe(forwarded)
    } catch (error) {
      if (session.signal.aborted) response.destroy()
      else response.writeHead(error.status ?? 502, { Connection: 'close' }).end()
    }
  }

  async function attach(ctx, subscriptions) {
    if (registry) throw new Error('gateway_already_attached')
    registry = subscriptions
    let unsubscribe, health, identity
    ctx.effect(() => async () => {
      lifetime.abort()
      clearInterval(health)
      clearInterval(identity)
      unsubscribe?.()
      checkSessions()
      for (const socket of clients) socket.destroy()
      if (server?.listening) await new Promise(resolve => server.close(resolve))
      await processing
      await engine.stop()
    })
    try {
      await access(config.binary, constants.X_OK)
      const options = {
        maxHeaderSize: 16_384, headersTimeout: 12_000, requestTimeout: 60_000, keepAliveTimeout: 3_000,
      }
      if (tls) {
        const [cert, key] = await Promise.all([readFile(config.certFile), readFile(config.keyFile)])
        server = createTlsServer({ ...options, cert, key, minVersion: 'TLSv1.2' }, handleRequest)
      } else server = createServer(options, handleRequest)
      server.maxConnections = 256
      server.on('connect', handleConnect)
      server.on('connection', socket => {
        clients.add(socket)
        socket.once('error', () => socket.destroy())
        socket.once('close', () => clients.delete(socket))
      })
      server.on('upgrade', (_request, socket) => socket.destroy())
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: bindHost, port, signal: lifetime.signal }, resolve)
      })
      server.on('error', () => { state = 'degraded' })
      unsubscribe = subscriptions.subscribe(synchronize)
      identity = setInterval(checkSessions, 2_000)
      health = setInterval(synchronize, 15_000)
      identity.unref()
      health.unref()
      synchronize()
    } catch {
      state = 'degraded'
      if (server?.listening) await new Promise(resolve => server.close(resolve))
    }
  }

  return { attach, describe, ready, policyChanged: checkSessions, state: () => state }
}
