import { constants } from 'node:fs'
import { access, open, readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { createGatewayEngine } from './gateway-engine.js'
import { dialDirect, dialSocks, pinnedAddress, withoutBrackets } from './gateway-network.js'
import { createImageResolutionCoordinator, resolveGatewayAddress } from './gateway-resolver-v2.js'
import { createGoogleDnsTcpResolver } from './google-dns-tcp.js'
import { resolvePublicAddresses } from './proxy-source.js'
import { normalizeRoutingRules, prepareRoutingPolicy, routingTargets } from './routing-policy.js'

const loopback = new Set(['127.0.0.1', '::1', 'localhost'])
const authentication = 'Basic realm="CordisS Proxy"'
const maxPerGrant = 24
const sessionTimeout = 10 * 60_000
const expectedIpHeader = 'x-cordiss-expected-ip'
const gatewayResolveHeader = 'x-cordiss-gateway-resolve'
const gatewayImageResolveHeader = 'x-cordiss-gateway-image-resolve'
const gatewayImageNonceHeader = 'x-cordiss-gateway-image-nonce'
const gatewayResolvedIpHeader = 'x-cordiss-resolved-ip'
const gatewayResolveHosts = new Set(['oauth2.googleapis.com', 'www.googleapis.com'])
const gatewayImageHosts = new Set(['lh3.googleusercontent.com', 'lh4.googleusercontent.com',
  'lh5.googleusercontent.com', 'lh6.googleusercontent.com'])
const googleDnsTimeout = 8_000
const maxExpectedIpResolutions = 5
const expectedIpRetryBudgetMs = 2_000
const internalCapabilitiesPath = '/_cordiss_internal/capabilities'
const internalCertificateLimit = 256 * 1024
const internalPrivateKeyLimit = 64 * 1024
const internalFileTimeout = 3_000
const imageCapabilityLimit = 16
const imageCapabilityTimeout = 5_000
const carryHeaders = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate',
  'transfer-encoding', 'upgrade', 'te', 'trailer', 'expect', expectedIpHeader, gatewayResolveHeader,
  gatewayImageResolveHeader, gatewayImageNonceHeader, gatewayResolvedIpHeader,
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
  const internalPort = environment.CORDISS_INTERNAL_PROXY_TLS_PORT
  const internalCert = environment.CORDISS_INTERNAL_PROXY_TLS_CERT_FILE
  const internalKey = environment.CORDISS_INTERNAL_PROXY_TLS_KEY_FILE
  const internalGrant = environment.CORDISS_INTERNAL_PROXY_GRANT_ID
  const internalNode = environment.CORDISS_INTERNAL_PROXY_NODE_ID
  const hasInternalListener = [internalPort, internalCert, internalKey, internalGrant, internalNode].some(value => value !== undefined)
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
      internalListener: hasInternalListener ? {
        port: internalPort === undefined ? undefined : Number(internalPort),
        certFile: internalCert,
        keyFile: internalKey,
        grantId: internalGrant,
        nodeId: internalNode,
      } : undefined,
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
  const internalListener = config.internalListener
  const internalConfigured = internalListener !== undefined
  const internalValid = internalConfigured && internalListener && typeof internalListener === 'object' &&
    Number.isInteger(internalListener.port) && internalListener.port >= 1 && internalListener.port <= 65535 &&
    internalListener.port !== port && typeof internalListener.certFile === 'string' && isAbsolute(internalListener.certFile) &&
    typeof internalListener.keyFile === 'string' && isAbsolute(internalListener.keyFile) &&
    typeof internalListener.grantId === 'string' && /^g-[a-z0-9]{24}$/.test(internalListener.grantId) &&
    typeof internalListener.nodeId === 'string' && /^n-[a-z0-9]{32}$/.test(internalListener.nodeId)
  if (!isAbsolute(config.binary ?? '') || !isIP(bindHost) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      (!secure && !loopback.has(bindHost)) ||
      (tls && (!secure || !isAbsolute(config.certFile ?? '') || !isAbsolute(config.keyFile ?? ''))) ||
      (!tls && !loopback.has(bindHost)) || typeof internalCapability !== 'boolean' ||
      (internalCapability && (!tls || bindHost !== '127.0.0.1'))) {
    throw new Error('invalid_proxy_gateway')
  }
  return { endpoint, bindHost, port, secure, tls, internalCapability, internalConfigured,
    internalListener: internalValid ? internalListener : undefined }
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

function validImageNonce(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === 32 && bytes.toString('base64url') === value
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

async function readInternalFile(path, { privateKey, lifetime }) {
  if (!Number.isInteger(constants.O_NONBLOCK) || !Number.isInteger(constants.O_NOFOLLOW)) {
    throw new Error('internal_tls_file_controls_unavailable')
  }
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(internalFileTimeout)])
  // An opened descriptor is never redirected if the pathname is later replaced.
  // All parent directories must be trusted; O_NOFOLLOW applies to the final component.
  const reading = (async () => {
    signal.throwIfAborted()
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      signal.throwIfAborted()
      const before = await file.stat({ bigint: true })
      signal.throwIfAborted()
      const limit = privateKey ? internalPrivateKeyLimit : internalCertificateLimit
      if (!before.isFile() || before.size < 1n || before.size > BigInt(limit) ||
          (privateKey && (typeof process.getuid !== 'function' || before.uid !== BigInt(process.getuid()) ||
            (before.mode & 0o077n) !== 0n || (before.mode & 0o400n) === 0n))) {
        throw new Error('invalid_internal_tls_file')
      }
      const length = Number(before.size)
      const bytes = Buffer.alloc(length + 1)
      let offset = 0
      while (offset < bytes.length) {
        signal.throwIfAborted()
        const result = await file.read(bytes, offset, bytes.length - offset, offset)
        signal.throwIfAborted()
        if (!result.bytesRead) break
        offset += result.bytesRead
      }
      const after = await file.stat({ bigint: true })
      signal.throwIfAborted()
      if (offset !== length || ['dev', 'ino', 'size', 'mode', 'uid', 'mtimeNs', 'ctimeNs']
        .some(field => before[field] !== after[field])) throw new Error('internal_tls_file_changed')
      return bytes.subarray(0, length)
    } finally { await file.close() }
  })()
  let abort
  const canceled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([reading, canceled]) }
  finally { signal.removeEventListener('abort', abort) }
}

export function createProxyGateway(config, { lookupHost, rawLookupGatewayHost } = {}) {
  const { endpoint, bindHost, port, secure, tls, internalCapability, internalConfigured, internalListener } = gatewaySettings(config)
  let googleDnsTcp
  const fishMcpResolveEnabled = config.fishMcpResolveEnabled === true
  if (config.fishMcpResolveEnabled !== undefined && typeof config.fishMcpResolveEnabled !== 'boolean') throw new Error('invalid_fish_mcp_resolution')
  const googleDnsTcpSelected = config.googleGatewayDnsTcp !== undefined
  if (googleDnsTcpSelected && internalListener) {
    try { googleDnsTcp = createGoogleDnsTcpResolver(config.googleGatewayDnsTcp) } catch { /* The guarded resolve path remains unavailable. */ }
  }
  const googleResolveAvailable = !googleDnsTcpSelected || Boolean(googleDnsTcp)
  const lifetime = new AbortController()
  const resolveImage = createImageResolutionCoordinator()
  const allowLoopback = config.allowPrivateHosts === true
  const engine = createGatewayEngine({ binary: config.binary, lifetime: lifetime.signal, allowLoopback })
  const sessions = new Map()
  const rotation = new Map()
  const clients = new Set()
  const internalClients = new Set()
  const imageCapabilities = new Map()
  let server, internalServer, processing, pending, registry
  let state = 'starting'
  let internalFailed = internalConfigured
  let internalFailureReported = false
  function releaseImageCapability(socket) {
    const entry = imageCapabilities.get(socket)
    if (!entry) return
    imageCapabilities.delete(socket)
    clearTimeout(entry.timer)
  }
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

  function internalReady(nodeIds = []) {
    if (internalServer?.listening !== true || internalFailed || lifetime.signal.aborted) return false
    try {
      return registry.internalGrantMatches(internalListener.grantId, internalListener.nodeId) === true &&
        Boolean(engine.forNode(internalListener.nodeId)) && nodeIds.every(id => engine.forNode(id))
    } catch { return false }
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

  function allowedInternal(access) {
    try {
      return Boolean(internalListener && access?.id === internalListener.grantId && access.routes.length === 1 &&
        access.routes[0] === internalListener.nodeId &&
        registry.internalGrantMatches(internalListener.grantId, internalListener.nodeId) === true)
    } catch { return false }
  }

  function checkSessions() {
    const policy = policySnapshot()
    for (const [id, entries] of sessions) {
      for (const entry of entries) {
        if (!sameRoutes(entry.access, authorize(entry.auth)) || entry.strict && !allowedInternal(entry.access) || !policy ||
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

  function reserve(auth, client, strict = false) {
    let access = authorize(auth, !strict)
    if (!access?.routes.length || strict && !allowedInternal(access)) return null
    if (strict) {
      const audited = authorize(auth, true)
      if (!sameRoutes(access, audited) || !allowedInternal(audited)) return null
      access = audited
    }
    const entries = sessions.get(access.id) ?? new Set()
    if (entries.size >= maxPerGrant) return false
    sessions.set(access.id, entries)
    const abort = new AbortController()
    const entry = { auth, access, abort, strict }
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
      access, strict, rotationKey: auth.username, signal: abort.signal, release, bind(socket) {
        tunnel = socket
        if (abort.signal.aborted) socket.destroy()
      },
      internalGrantCurrent() {
        const current = authorize(auth)
        return sameRoutes(access, current) && allowedInternal(current)
      },
      setPolicy(signature) { entry.policySignature = signature },
    }
  }

  async function resolveExpectedAddress(hostname, expected, signal) {
    signal.throwIfAborted()
    let cancel
    const canceled = new Promise((_, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      const answers = await Promise.race([
        resolvePublicAddresses(hostname, signal, { allowLoopback, lookupHost }), canceled,
      ])
      signal.throwIfAborted()
      return answers.find(answer => canonicalIp(answer.address) === expected)?.address
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  async function resolveTarget(host, expected, signal) {
    if (expected === undefined) return pinnedAddress(host, signal, allowLoopback)
    const hostname = withoutBrackets(host)
    // Preserve the existing deadline for the first resolution.
    const initial = await resolveExpectedAddress(hostname, expected, signal)
    if (initial !== undefined) return initial
    // A literal cannot gain another answer. Only a valid mismatch is retried.
    if (isIP(hostname)) throw new Error('expected_ip_mismatch')
    const retrySignal = AbortSignal.any([signal, AbortSignal.timeout(expectedIpRetryBudgetMs)])
    for (let attempt = 1; attempt < maxExpectedIpResolutions; attempt++) {
      const match = await resolveExpectedAddress(hostname, expected, retrySignal)
      if (match !== undefined) return match
    }
    throw new Error('expected_ip_mismatch')
  }

  async function outbound(session, target, expected, gatewayResolve = false, imageResolve = false) {
    const { routes } = session.access
    const signal = AbortSignal.any([session.signal, AbortSignal.timeout(18_000)])
    let address
    try {
      address = gatewayResolve
        ? canonicalIp(imageResolve ? await resolveImage(target.host, signal, rawLookupGatewayHost)
          : await (googleDnsTcp && target.host !== 'api.fish.audio' ? googleDnsTcp(target.host, signal) :
            resolveGatewayAddress(target.host, signal, rawLookupGatewayHost, { timeoutMs: googleDnsTimeout })))
        : await resolveTarget(target.host, expected, signal)
    } catch { throw Object.assign(new Error('destination_denied'), { status: 403 }) }
    if (gatewayResolve && !session.internalGrantCurrent()) {
      throw Object.assign(new Error('internal_grant_denied'), { status: 407 })
    }
    const snapshot = policySnapshot()
    if (!snapshot) throw Object.assign(new Error('policy_unavailable'), { status: 503 })
    session.setPolicy(snapshot.signature)
    const decision = snapshot.decide(target.host, address)
    if (decision === 'reject') throw Object.assign(new Error('policy_rejected'), { status: 403 })
    if (decision === 'direct') {
      if (session.strict) throw Object.assign(new Error('internal_direct_denied'), { status: 403 })
      const socket = await dialDirect({ address, port: target.port, signal })
      session.bind(socket)
      if (policySnapshot()?.signature !== snapshot.signature || session.signal.aborted) {
        socket.destroy()
        throw new Error('policy_changed')
      }
      return { socket, address }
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
        if (gatewayResolve && signal.aborted) {
          socket.destroy()
          signal.throwIfAborted()
        }
        session.signal.throwIfAborted()
        if (policySnapshot()?.signature !== snapshot.signature) { socket.destroy(); throw new Error('policy_changed') }
        if (gatewayResolve && !session.internalGrantCurrent()) {
          socket.destroy()
          throw Object.assign(new Error('internal_grant_denied'), { status: 407 })
        }
        return { socket, address }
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

  async function handleConnect(incoming, client, head, requireExpected = false) {
    const headers = incoming.headersDistinct
    const requested = headers[gatewayResolveHeader]
    const requestedImage = headers[gatewayImageResolveHeader]
    const imageNonce = headers[gatewayImageNonceHeader]
    if (requestedImage === undefined && imageNonce !== undefined) return endConnect(client, 400)
    if (requestedImage !== undefined && internalListener?.imageResolveEnabled !== true) return endConnect(client, 400)
    const imageCapability = imageCapabilities.get(client)
    if (requestedImage !== undefined || imageCapability) {
      if (!imageCapability || imageCapability.state !== 'ready' || requestedImage === undefined) {
        releaseImageCapability(client)
        return endConnect(client, 400)
      }
      releaseImageCapability(client)
    }
    if ((requested !== undefined || requestedImage !== undefined) && (headers[gatewayResolvedIpHeader] !== undefined ||
        headers.authorization !== undefined || (headers['proxy-authorization']?.length ?? 0) > 1)) return endConnect(client, 400)
    const session = reserve(credentials(incoming.headers['proxy-authorization']), client, requireExpected)
    if (session === null) return endConnect(client, 407)
    if (session === false) return endConnect(client, 429)
    const revoked = () => client.destroy()
    const disconnected = () => {
      session.release()
      client.destroy()
    }
    let rejectEarly
    try {
      let target, expected, gatewayResolve = false, imageResolve = false
      try {
        target = authority(incoming.url)
        expected = expectedIp(incoming)
        if (requested !== undefined) {
          if (!requireExpected || !session.strict || requested.length !== 1 || requested[0] !== '1' ||
              requestedImage !== undefined || expected !== undefined || target.port !== 443 ||
              !(gatewayResolveHosts.has(target.host) || fishMcpResolveEnabled && target.host === 'api.fish.audio') ||
              incoming.httpVersion !== '1.1' || head.length || headers['content-length'] !== undefined ||
              headers['transfer-encoding'] !== undefined || headers.expect !== undefined || headers['x-cordiss-pinned-ip'] !== undefined) {
            throw new Error('invalid_gateway_resolve')
          }
          if (!googleResolveAvailable) return endConnect(client, 403)
          gatewayResolve = true
        }
        if (requestedImage !== undefined) {
          if (!requireExpected || !session.strict || requestedImage.length !== 1 || requestedImage[0] !== '1' ||
              requested !== undefined || expected !== undefined || target.port !== 443 || !gatewayImageHosts.has(target.host) ||
              imageNonce?.length !== 1 || !validImageNonce(imageNonce[0]) ||
              incoming.httpVersion !== '1.1' || incoming.url !== target.host + ':443' || head.length !== 0 ||
              headers.host?.length !== 1 || headers.host[0] !== incoming.url ||
              headers['proxy-authorization']?.length !== 1 || headers['content-length'] !== undefined ||
              headers['transfer-encoding'] !== undefined || headers.expect !== undefined || headers.upgrade !== undefined ||
              headers.cookie !== undefined || headers.connection &&
                (headers.connection.length !== 1 || headers.connection[0].toLowerCase() !== 'keep-alive')) {
            throw new Error('invalid_gateway_image_resolve')
          }
          gatewayResolve = true
          imageResolve = true
        }
        if (requireExpected && !gatewayResolve && expected === undefined) throw new Error('missing_expected_ip')
      } catch { return endConnect(client, 400) }
      // Observe EOF while the detached CONNECT socket has no tunnel reader.
      client.once('end', disconnected)
      // API v1 retains .15's early-data cancellation. Image v1 uses its
      // separate readable watcher on the same pinned socket.
      if (gatewayResolve && !imageResolve) client.once('data', disconnected)
      if (imageResolve) {
        rejectEarly = () => { if (client.readableLength > 0) disconnected() }
        client.on('readable', rejectEarly)
      }
      client.read(0)
      const { socket: tunnel, address } = await outbound(session, target, expected, gatewayResolve, imageResolve)
      session.signal.throwIfAborted()
      if (imageResolve && client.readableLength !== 0) throw new Error('early_image_data')
      if (rejectEarly) client.off('readable', rejectEarly)
      if (gatewayResolve && !imageResolve) client.off('data', disconnected)
      session.signal.addEventListener('abort', revoked, { once: true })
      tunnel.setTimeout(sessionTimeout, revoked)
      client.setTimeout(sessionTimeout, revoked)
      tunnel.once('error', revoked)
      tunnel.once('close', revoked)
      client.write('HTTP/1.1 200 Connection Established\r\n' +
        (imageResolve ? 'X-CordisS-Gateway-Image-Resolve: 1\r\n' : '') +
        (imageResolve ? 'X-CordisS-Gateway-Image-Nonce: ' + imageNonce[0] + '\r\n' : '') +
        (gatewayResolve ? 'X-CordisS-Resolved-IP: ' + address + '\r\n' : '') + '\r\n')
      if (head.length) tunnel.write(head)
      client.pipe(tunnel).pipe(client)
    } catch (error) {
      if (!session.signal.aborted) endConnect(client, error.status ?? 502)
      else client.destroy()
    } finally {
      client.off('end', disconnected)
      if (rejectEarly) client.off('readable', rejectEarly)
      client.off('data', disconnected)
    }
  }

  async function handleRequest(incoming, response, capability, internal = false) {
    const imageCapability = incoming.headersDistinct[gatewayImageResolveHeader]
    if (imageCapability === undefined && incoming.headersDistinct[gatewayImageNonceHeader] !== undefined) {
      return response.writeHead(400, { Connection: 'close' }).end()
    }
    if (imageCapabilities.has(incoming.socket)) {
      releaseImageCapability(incoming.socket)
      return response.writeHead(400, { Connection: 'close' }).end()
    }
    if (imageCapability !== undefined) {
      if (!internal || !capability || internalListener?.imageResolveEnabled !== true ||
          !isInternalCapabilityRequest(incoming) || imageCapability.length !== 1 ||
          imageCapability[0] !== '1' || incoming.headersDistinct[gatewayResolveHeader] !== undefined ||
          incoming.headersDistinct[gatewayResolvedIpHeader] !== undefined || incoming.headersDistinct[expectedIpHeader] !== undefined ||
          incoming.headersDistinct[gatewayImageNonceHeader] !== undefined || incoming.headersDistinct['content-length'] !== undefined ||
          incoming.headersDistinct.cookie !== undefined) {
        return response.writeHead(400, { Connection: 'close' }).end()
      }
      if (imageCapabilities.size >= imageCapabilityLimit) return response.writeHead(503, { Connection: 'close' }).end()
      const socket = incoming.socket
      const pending = { state: 'responding' }
      imageCapabilities.set(socket, pending)
      pending.timer = setTimeout(() => { releaseImageCapability(socket); socket.destroy() }, imageCapabilityTimeout)
      pending.timer.unref()
      socket.once('close', () => releaseImageCapability(socket))
      response.once('close', () => { if (!response.writableFinished) releaseImageCapability(socket) })
      response.once('finish', () => { if (imageCapabilities.get(socket) === pending) pending.state = 'ready' })
      return response.writeHead(204, {
        'X-CordisS-Pinned-IP': '1', 'X-CordisS-Gateway-Image-Resolve': '1',
        Connection: 'keep-alive', 'Cache-Control': 'no-store',
      }).end()
    }
    if (incoming.headersDistinct[gatewayResolveHeader] !== undefined) {
      return response.writeHead(400, { Connection: 'close' }).end()
    }
    if (capability && isInternalCapabilityRequest(incoming)) {
      return response.writeHead(204, {
        'X-CordisS-Pinned-IP': '1', 'Content-Length': '0', Connection: 'keep-alive', 'Cache-Control': 'no-store',
        ...(internal && googleResolveAvailable && { 'X-CordisS-Gateway-Resolve': '1' }),
      }).end()
    }
    if (internal) return response.writeHead(405, { Connection: 'close' }).end()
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
      const { socket: tunnel } = await outbound(session, { host: target.hostname, port: Number(target.port || 80) })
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

  function installHandlers(listener, localClients, requireExpected = false) {
    listener.maxConnections = 256
    listener.on('connect', (incoming, client, head) => handleConnect(incoming, client, head, requireExpected))
    listener.on('connection', socket => {
      clients.add(socket)
      localClients?.add(socket)
      socket.once('error', () => socket.destroy())
      socket.once('close', () => { clients.delete(socket); localClients?.delete(socket) })
    })
    listener.on('upgrade', (_request, socket) => socket.destroy())
  }

  async function listen(listener, host, listenerPort) {
    await new Promise((resolve, reject) => {
      const failed = error => { listener.off('listening', started); reject(error) }
      const started = () => { listener.off('error', failed); resolve() }
      listener.once('error', failed)
      listener.once('listening', started)
      listener.listen({ host, port: listenerPort, signal: lifetime.signal })
    })
  }

  async function close(listener) {
    if (listener?.listening) await new Promise(resolve => listener.close(() => resolve()))
  }

  function failInternal() {
    if (!lifetime.signal.aborted) {
      internalFailed = true
      if (!internalFailureReported) {
        internalFailureReported = true
        console.warn('CordisS internal proxy TLS listener unavailable')
      }
    }
    for (const socket of internalClients) socket.destroy()
    if (internalServer?.listening) internalServer.close()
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
      for (const socket of imageCapabilities.keys()) releaseImageCapability(socket)
      await Promise.all([close(server), close(internalServer)])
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
        server = createTlsServer({ ...options, cert, key, minVersion: 'TLSv1.2' },
          (incoming, response) => handleRequest(incoming, response, internalCapability))
      } else server = createServer(options, (incoming, response) => handleRequest(incoming, response, internalCapability))
      installHandlers(server)
      server.on('error', () => { state = 'degraded' })
      await listen(server, bindHost, port)
      lifetime.signal.throwIfAborted()
      unsubscribe = subscriptions.subscribe(synchronize)
      identity = setInterval(checkSessions, 2_000)
      health = setInterval(synchronize, 15_000)
      identity.unref()
      health.unref()
      synchronize()
    } catch {
      state = 'degraded'
      for (const socket of clients) socket.destroy()
      await close(server)
      return
    }
    if (internalConfigured && !internalListener) failInternal()
    if (internalListener) {
      try {
        const [cert, key] = await Promise.all([
          readInternalFile(internalListener.certFile, { lifetime: lifetime.signal }),
          readInternalFile(internalListener.keyFile, { privateKey: true, lifetime: lifetime.signal }),
        ])
        lifetime.signal.throwIfAborted()
        internalServer = createTlsServer({
          maxHeaderSize: 16_384, headersTimeout: 12_000, requestTimeout: 60_000,
          keepAliveTimeout: 3_000, cert, key, minVersion: 'TLSv1.2',
        }, (incoming, response) => handleRequest(incoming, response, true, true))
        installHandlers(internalServer, internalClients, true)
        internalServer.on('error', failInternal)
        internalServer.on('close', failInternal)
        await listen(internalServer, '127.0.0.1', internalListener.port)
        lifetime.signal.throwIfAborted()
        internalFailed = false
      } catch {
        failInternal()
        await close(internalServer)
      }
    }
  }

  return { attach, describe, ready, internalReady, policyChanged: checkSessions,
    state: () => internalFailed || internalConfigured && !internalReady() ? 'degraded' : state }
}
