import { Client, ProxyAgent, fetch as undiciFetch } from 'undici'
import { Readable } from 'node:stream'
import { isPublicAddress } from '../downloads/transport.js'
import { resolveGooglePublicAddresses } from './google-proxy-dns.js'

const keys = ['version', 'host', 'port', 'username', 'password']
const redirectStatuses = new Set([301, 302, 303, 307, 308])
const forbiddenQuery = /^(?:access_token|refresh_token|id_token|client_secret|authorization|proxy-authorization|password)$/i
const gatewayRequestOptions = new Set(['method', 'headers', 'body', 'signal', 'duplex', 'redirect'])

// The Host may select this mode only after negotiating the matching guard.
export const googleApiGatewayResolutionContractVersion = 1

// Host normally validates this once at startup. Keep a separate defensive
// boundary here because the plugin can also be constructed directly.
export function validateGoogleProxy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).join(',') !== keys.join(',') || value.version !== 1 || value.host !== '127.0.0.1' ||
      !Number.isSafeInteger(value.port) || value.port < 1 || value.port > 65535 ||
      typeof value.username !== 'string' || !/^internal-[0-9a-f]{24}$/.test(value.username) ||
      typeof value.password !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.password)) throw new Error('invalid_google_proxy')
  const password = Buffer.from(value.password, 'base64url')
  if (password.length !== 32 || password.toString('base64url') !== value.password) throw new Error('invalid_google_proxy')
  return Object.freeze({ version: 1, host: value.host, port: value.port, username: value.username, password: value.password })
}

function googleTarget(value) {
  const raw = value instanceof URL ? value.href : value
  if (typeof raw !== 'string' || !raw || raw.length > 8192 || /[\u0000-\u0020\u007f\\]/u.test(raw)) throw new Error('invalid_google_target')
  let url
  try { url = new URL(raw) } catch { throw new Error('invalid_google_target') }
  const api = url.hostname === 'www.googleapis.com' &&
    (url.pathname.startsWith('/drive/v3/') || url.pathname === '/upload/drive/v3/files' || url.pathname.startsWith('/upload/drive/v3/files/'))
  const token = url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token'
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !(api || token) ||
      [...url.searchParams.keys()].some(key => forbiddenQuery.test(key))) throw new Error('invalid_google_target')
  return url
}

// Only the Fish MCP OAuth and transport endpoints may use this capability.
// Callers get a fetch function, never the underlying proxy credentials.
function fishMcpTarget(value) {
  const raw = value instanceof URL ? value.href : value
  if (typeof raw !== 'string' || !raw || raw.length > 8192 || /[\u0000-\u0020\u007f\\]/u.test(raw)) throw new Error('invalid_fish_target')
  let url
  try { url = new URL(raw) } catch { throw new Error('invalid_fish_target') }
  if (url.protocol !== 'https:' || url.hostname !== 'api.fish.audio' || url.port || url.username || url.password ||
      url.hash || url.search || !['/mcp', '/oauth/register', '/oauth/token'].includes(url.pathname)) throw new Error('invalid_fish_target')
  return url
}

function abortError(signal) {
  const timeout = signal?.reason?.name === 'TimeoutError'
  return new DOMException(timeout ? 'The request timed out' : 'The request was aborted', timeout ? 'TimeoutError' : 'AbortError')
}

// `resolve` and `tlsCa` are explicit dependency-injection seams for the local
// synthetic tests. Production callers pass neither; certificate checks remain on.
export function createGoogleProxyFetch(input, options = {}) {
  return createRestrictedProxyFetch(input, options, 'google')
}

export function createFishMcpProxyFetch(input, options = {}) {
  return createRestrictedProxyFetch(input, options, 'fish-mcp')
}

function createRestrictedProxyFetch(input, { resolve, tlsCa, unconsumedTimeoutMs = 300_000, resolution = 'client-pinned' } = {}, scope) {
  const proxy = validateGoogleProxy(input)
  if (!['client-pinned', 'gateway-v1'].includes(resolution) || resolution === 'gateway-v1' && resolve !== undefined) {
    throw new Error('invalid_google_resolution')
  }
  if (resolution === 'client-pinned') {
    const dnsConfig = { socketPath: process.env.CORDISS_PROXY_DNS_SOCKET, token: process.env.CORDISS_PROXY_DNS_TOKEN ?? '' }
    resolve ??= (host, signal) => resolveGooglePublicAddresses(host, signal, dnsConfig)
  }
  if (resolution === 'client-pinned' && typeof resolve !== 'function' || tlsCa !== undefined && !Buffer.isBuffer(tlsCa) && typeof tlsCa !== 'string' ||
      !Number.isSafeInteger(unconsumedTimeoutMs) || unconsumedTimeoutMs < 1 || unconsumedTimeoutMs > 300_000) {
    throw new Error('invalid_google_proxy')
  }
  const token = 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64')
  const uri = `http://${proxy.host}:${proxy.port}`
  const agents = new Set()
  const pendingClosures = new Set(), inFlight = new Set(), shutdown = new AbortController()
  let closed = false, closePromise

  function trackClose(agent) {
    let operation
    // Each agent belongs to one request, so there is no pool to reuse. Always
    // destroy, including after a fully consumed body, to avoid a close/destroy race.
    try { operation = agent.destroy() } catch { operation = Promise.resolve() }
    const pending = Promise.resolve(operation).catch(() => {})
    pendingClosures.add(pending)
    pending.then(() => { pendingClosures.delete(pending); agents.delete(agent) })
    return pending
  }

  function boundedClose(pending) {
    return new Promise(resolveClose => {
      const timer = setTimeout(resolveClose, 2_000)
      pending.then(() => { clearTimeout(timer); resolveClose() })
    })
  }

  function waitFor(pending, signal) {
    return new Promise((resolveValue, reject) => {
      if (signal.aborted) return reject(abortError(signal))
      const abort = () => reject(abortError(signal))
      signal.addEventListener('abort', abort, { once: true })
      Promise.resolve(pending).then(value => { signal.removeEventListener('abort', abort); resolveValue(value) },
        error => { signal.removeEventListener('abort', abort); reject(error) })
    })
  }

  async function perform(value, options = {}) {
    if (closed) throw new Error('google_proxy_unavailable')
    const url = scope === 'fish-mcp' ? fishMcpTarget(value) : googleTarget(value)
    if ((resolution === 'gateway-v1' || scope === 'fish-mcp') && (!options || typeof options !== 'object' || Array.isArray(options) ||
        Reflect.ownKeys(options).some(key => typeof key !== 'string' || !gatewayRequestOptions.has(key)) ||
        options.redirect !== undefined && options.redirect !== 'error')) throw new Error('invalid_google_request')
    const operationSignal = options.signal ? AbortSignal.any([options.signal, shutdown.signal]) : shutdown.signal
    const guardFailure = new AbortController()
    const signal = AbortSignal.any([operationSignal, guardFailure.signal])
    if (signal?.aborted) throw abortError(signal)
    let proxyHeaders
    if (resolution === 'gateway-v1') {
      proxyHeaders = { 'x-cordiss-gateway-resolve': '1' }
    } else {
      const dnsSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      let addresses
      try { addresses = await waitFor(resolve(url.hostname, dnsSignal), dnsSignal) }
      catch { if (signal?.aborted) throw abortError(signal); throw new Error('google_proxy_unavailable') }
      if (closed || signal?.aborted) { if (signal?.aborted) throw abortError(signal); throw new Error('google_proxy_unavailable') }
      if (!Array.isArray(addresses) || !addresses.length || !addresses.every(item => item && isPublicAddress(item.address, item.family))) {
        throw new Error('google_proxy_unavailable')
      }
      proxyHeaders = { 'x-cordiss-expected-ip': addresses[0].address }
    }
    const method = typeof options.method === 'string' ? options.method.toUpperCase() : options.method === undefined ? 'GET' : ''
    if (scope === 'fish-mcp'
      ? !(url.pathname === '/mcp' ? ['GET', 'POST', 'DELETE'].includes(method) : method === 'POST')
      : !['GET', 'POST', 'PUT'].includes(method) || url.hostname === 'oauth2.googleapis.com' && method !== 'POST') {
      throw new Error('invalid_google_request')
    }
    let headers
    try { headers = new Headers(options.headers) } catch { throw new Error('invalid_google_request') }
    if (headers.has('proxy-authorization') || headers.has('host') || headers.has('x-cordiss-expected-ip') ||
        headers.has('x-cordiss-gateway-resolve') || headers.has('x-cordiss-resolved-ip') ||
        (resolution === 'gateway-v1' || scope === 'fish-mcp') &&
          [...headers.keys()].some(name => name.startsWith('proxy-') || name.startsWith('x-cordiss-'))) {
      throw new Error('invalid_google_request')
    }
    if (resolution === 'gateway-v1' || scope === 'fish-mcp') {
      const encoding = headers.get('accept-encoding')
      if (encoding !== null && encoding.trim().toLowerCase() !== 'identity') throw new Error('invalid_google_request')
      if (encoding === null) headers.set('accept-encoding', 'identity')
    }
    const failGuard = () => { if (!guardFailure.signal.aborted) guardFailure.abort() }
    let proxyDialAttempted = false, tunnelAttempted = false
    const agent = new ProxyAgent({ uri, token, headers: proxyHeaders,
      requestTls: { rejectUnauthorized: true, servername: url.hostname, ...(tlsCa !== undefined && { ca: tlsCa }) },
      // Undici can otherwise reconnect indefinitely after a dropped CONNECT.
      // Each request owns its agent and may create at most one socket and one tunnel.
      clientFactory(origin, options) {
        const connect = options.connect
        const client = new Client(origin, { ...options, connect(connection, callback) {
          if (proxyDialAttempted) return callback(new Error('google_proxy_unavailable'))
          proxyDialAttempted = true
          return connect(connection, callback)
        } })
        client.on('connectionError', failGuard)
        client.on('disconnect', (_origin, _targets, error) => {
          if (error?.code !== 'UND_ERR_INFO' || error.message !== 'upgrade') failGuard()
        })
        return client
      },
      factory(origin, options) {
        const connect = options.connect
        const client = new Client(origin, { ...options, connect(connection, callback) {
          if (tunnelAttempted) return callback(new Error('google_proxy_unavailable'))
          tunnelAttempted = true
          return connect(connection, callback)
        } })
        client.on('connectionError', failGuard)
        return client
      },
    })
    agents.add(agent)
    let released = false, unconsumedTimer
    const release = async force => {
      if (released) return
      released = true; clearTimeout(unconsumedTimer); signal.removeEventListener('abort', onAbort)
      await boundedClose(trackClose(agent))
    }
    const onAbort = () => { void release(true) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // A separate agent and address pin for every request avoids stale DNS or
      // accidentally reusing an IP across hosts. Never use the global dispatcher.
      const response = await undiciFetch(url, { ...options, signal, method, headers: [...headers], redirect: 'error', dispatcher: agent })
      // A server may reject an upload before consuming its body. Stop the
      // caller's source rather than leaving it producing bytes after headers.
      if (options.body instanceof Readable && !options.body.readableEnded) options.body.destroy()
      if (redirectStatuses.has(response.status)) { await response.body?.cancel().catch(() => {}); throw new Error('google_proxy_unavailable') }
      const encoding = response.headers.get('content-encoding')
      if ((resolution === 'gateway-v1' || scope === 'fish-mcp') && encoding !== null && encoding.trim().toLowerCase() !== 'identity') {
        await response.body?.cancel().catch(() => {})
        throw new Error('google_proxy_unavailable')
      }
      if (!response.body) { await release(false); return response }
      const reader = response.body.getReader()
      function armIdleTimer(controller) {
        if (released) return
        clearTimeout(unconsumedTimer)
        unconsumedTimer = setTimeout(() => {
          if (released) return
          controller.error(new Error('google_proxy_unavailable'))
          void reader.cancel().catch(() => {})
          void release(true)
        }, unconsumedTimeoutMs)
        unconsumedTimer.unref?.()
      }
      const stream = new ReadableStream({
        start(controller) { armIdleTimer(controller) },
        async pull(controller) {
          armIdleTimer(controller)
          try {
            const item = await reader.read()
            if (item.done) { controller.close(); void release(false) }
            else { controller.enqueue(item.value); armIdleTimer(controller) }
          } catch {
            controller.error(operationSignal.aborted ? abortError(operationSignal) : new Error('google_proxy_unavailable'))
            void release(true)
          }
        },
        async cancel() {
          void reader.cancel().catch(() => {})
          await release(true)
        },
      }, { highWaterMark: 0 })
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
    } catch {
      await release(true)
      if (operationSignal.aborted) throw abortError(operationSignal)
      throw new Error('google_proxy_unavailable')
    }
  }
  function googleFetch(value, options = {}) {
    const upload = options.body instanceof Readable ? options.body : null
    const abortUpload = () => upload?.destroy()
    const detachUpload = () => {
      options.signal?.removeEventListener('abort', abortUpload); shutdown.signal.removeEventListener('abort', abortUpload)
      upload?.off('end', detachUpload); upload?.off('close', detachUpload)
    }
    if (upload) {
      options.signal?.addEventListener('abort', abortUpload, { once: true })
      shutdown.signal.addEventListener('abort', abortUpload, { once: true })
      upload.once('end', detachUpload); upload.once('close', detachUpload)
    }
    const pending = perform(value, options)
    inFlight.add(pending)
    pending.then(() => inFlight.delete(pending), () => { abortUpload(); detachUpload(); inFlight.delete(pending) })
    return pending
  }
  googleFetch.close = () => {
    if (closePromise) return closePromise
    closed = true; shutdown.abort()
    for (const agent of agents) void trackClose(agent)
    closePromise = new Promise(resolveClose => {
      const timer = setTimeout(resolveClose, 2_000)
      Promise.allSettled([...inFlight, ...pendingClosures]).then(() => { clearTimeout(timer); resolveClose() })
    })
    return closePromise
  }
  return googleFetch
}
