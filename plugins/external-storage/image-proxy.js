import http from 'node:http'
import tls from 'node:tls'
import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { request as requestHttps } from 'node:https'
import { isPublicAddress } from '../downloads/transport.js'
import { rasterMime, rasterSignature } from './image-types.js'

const googleImageHosts = new Set(['lh3.googleusercontent.com', 'lh4.googleusercontent.com',
  'lh5.googleusercontent.com', 'lh6.googleusercontent.com'])

// Versioned capability marker for Hosts that inject the private egress object.
export const googleThumbnailInternalEgressContractVersion = 1
// A separate, opt-in contract: an authenticated guard and gateway perform
// the image lookup and validation before the original-host TLS connection.
export const googleThumbnailGatewayImageResolutionContractVersion = 1

export function googleThumbnailUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u0020\u007f\\]/u.test(value)) throw new Error('invalid_thumbnail')
  const url = new URL(value)
  if (url.protocol !== 'https:' || !googleImageHosts.has(url.hostname) || url.port || url.username || url.password || url.hash) {
    throw new Error('invalid_thumbnail')
  }
  return url
}

function waitFor(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function configuredGateway(env) {
  const upper = env.HTTPS_PROXY
  const lower = env.https_proxy
  if (upper && lower && upper !== lower) throw new Error('invalid_thumbnail_proxy')
  const value = upper || lower || ''
  const gateway = /^http:\/\/([A-Za-z0-9_.-]{1,192}):([A-Za-z0-9_-]{43})@(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?\/?$/.exec(value)
  const port = Number(gateway?.[4] ?? 80)
  if (!gateway || gateway[0] !== value || port < 1 || port > 65535 ||
      Buffer.from(gateway[2], 'base64url').toString('base64url') !== gateway[2]) throw new Error('invalid_thumbnail_proxy')
  return {
    hostname: gateway[3] === '[::1]' ? '::1' : '127.0.0.1',
    port,
    authorization: 'Basic ' + Buffer.from(gateway[1] + ':' + gateway[2]).toString('base64'),
    preserveHostname: true,
  }
}

function configuredProxy(env) {
  const mode = env.CORDISS_PROXY_SUBSCRIPTION_EGRESS
  if (mode === 'loopback') return configuredGateway(env)
  if (mode) throw new Error('invalid_thumbnail_proxy')
  const value = env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY || env.http_proxy || env.HTTP_PROXY
  if (!value) return null
  let url, username, password
  try {
    if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() || !/^http:\/\/[^/?#\\\s\p{Cc}]+\/?$/iu.test(value)) throw new Error()
    url = new URL(value)
    username = decodeURIComponent(url.username)
    password = decodeURIComponent(url.password)
  } catch { throw new Error('invalid_thumbnail_proxy') }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.port === '0' ||
      Boolean(username) !== Boolean(password) || /[:\p{Cc}]/u.test(username) || /\p{Cc}/u.test(password) ||
      Buffer.byteLength(username + password) > 512) throw new Error('invalid_thumbnail_proxy')
  return {
    hostname: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80),
    authorization: username ? 'Basic ' + Buffer.from(username + ':' + password).toString('base64') : undefined,
  }
}

function configuredInternalEgress(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'host,password,port,username,version' ||
      value.version !== 1 || value.host !== '127.0.0.1' ||
      !Number.isSafeInteger(value.port) || value.port < 1 || value.port > 65535 ||
      typeof value.username !== 'string' || !/^internal-[0-9a-f]{24}$/.test(value.username) ||
      typeof value.password !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.password) ||
      Buffer.from(value.password, 'base64url').toString('base64url') !== value.password) {
    throw new Error('invalid_thumbnail_proxy')
  }
  return { hostname: value.host, port: value.port,
    authorization: 'Basic ' + Buffer.from(value.username + ':' + value.password).toString('base64'),
    preserveHostname: true }
}

function lookupLocalhost(_name, options, callback) {
  const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
  if (options.all) return callback(null, addresses)
  const answer = options.family === 6 ? addresses[1] : addresses[0]
  callback(null, answer.address, answer.family)
}

// The private CordisS gateway revalidates the pin without losing hostname rules.
// Other proxies receive the literal IP. TLS always verifies the original hostname.
function viaProxy(url, address, proxy, signal, headers, { connectProxy = http.request, wrapTls = tls.connect } = {}) {
  return new Promise((resolve, reject) => {
    const target = address.family === 6 ? `[${address.address}]` : address.address
    const authority = `${proxy.preserveHostname ? url.hostname : target}:443`
    // This request is already addressed to the proxy. Bypass the environment HTTP agent.
    const connect = connectProxy({
      hostname: proxy.hostname, port: proxy.port, method: 'CONNECT', path: authority, signal, agent: false,
      ...(proxy.hostname === 'localhost' && { lookup: lookupLocalhost, autoSelectFamily: true }),
      headers: {
        host: authority,
        ...(proxy.authorization && { 'Proxy-Authorization': proxy.authorization }),
        ...(proxy.preserveHostname && { 'X-CordisS-Expected-IP': address.address }),
      },
    })
    connect.once('error', reject)
    connect.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) { socket.destroy(); reject(new Error('thumbnail_proxy_unavailable')); return }
      if (head.length) socket.unshift(head)
      const secure = wrapTls({ socket, servername: url.hostname, rejectUnauthorized: true })
      const abort = () => secure.destroy(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      secure.once('error', reject)
      secure.once('secureConnect', () => {
        const agent = new http.Agent({ keepAlive: false })
        agent.createConnection = () => secure
        const request = http.request({ hostname: url.hostname, port: 443, path: url.pathname + url.search,
          method: 'GET', agent, headers: { ...headers, host: url.host }, signal }, result => {
          result.once('close', () => { signal.removeEventListener('abort', abort); agent.destroy() })
          result.on('error', () => {})
          resolve(result)
        })
        request.once('error', error => { agent.destroy(); reject(error) })
        request.end()
      })
    })
    connect.end()
  })
}

const imageResolveHeader = 'x-cordiss-gateway-image-resolve'
const imageNonceHeader = 'x-cordiss-gateway-image-nonce'
const resolvedIpHeader = 'x-cordiss-resolved-ip'
const guardCapabilityPath = '/_cordiss_guard/capabilities'

// The capability check and CONNECT must use exactly the same local socket.
// The guard in turn negotiates the image capability over the same pinned TLS
// socket it uses for the authenticated CONNECT to the internal gateway.
function viaImageGateway(url, proxy, signal, headers, { connectProxy = http.request, wrapTls = tls.connect } = {}) {
  return new Promise((resolve, reject) => {
    const guardAgent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 })
    const createConnection = guardAgent.createConnection.bind(guardAgent)
    const keepSocketAlive = guardAgent.keepSocketAlive.bind(guardAgent)
    const reuseSocket = guardAgent.reuseSocket.bind(guardAgent)
    let created = false, localSocket, capability, connector, secure, originAgent, response, settled = false
    let capabilityEnded = false, socketFree = false, connecting = false
    guardAgent.createConnection = (...args) => {
      if (created) throw new Error('thumbnail_guard_reconnect_forbidden')
      created = true
      return createConnection(...args)
    }
    guardAgent.keepSocketAlive = socket => {
      if (socket !== localSocket || !keepSocketAlive(socket)) {
        queueMicrotask(() => fail())
        return false
      }
      // This documented hook runs just before the Agent persists the socket.
      // Check the documented, read-only freeSockets view after the current turn.
      queueMicrotask(() => {
        if (settled) return
        socketFree = Object.values(guardAgent.freeSockets).some(sockets => sockets.includes(socket))
        if (!socketFree) return fail()
        whenReady()
      })
      return true
    }
    guardAgent.reuseSocket = (socket, request) => {
      if (!connecting || socket !== localSocket) {
        socket.destroy()
        throw new Error('thumbnail_guard_reuse_forbidden')
      }
      return reuseSocket(socket, request)
    }
    function cleanup() {
      signal.removeEventListener('abort', aborted)
      localSocket?.off('close', onClose)
      capability?.destroy()
      connector?.destroy()
      originAgent?.destroy()
      guardAgent.destroy()
      secure?.destroy()
      localSocket?.destroy()
    }
    function fail(error = new Error('thumbnail_proxy_unavailable')) {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    function aborted() {
      if (!settled) fail(signal.reason)
      else { response?.destroy(signal.reason); cleanup() }
    }
    function onClose() { if (!settled) fail() }
    function whenReady() {
      if (!capabilityEnded || !socketFree || connecting || settled) return
      connecting = true
      connect()
    }
    const one = (message, name, expected) => message.headersDistinct[name]?.length === 1 &&
      (expected === undefined || message.headers[name] === expected)
    function connect() {
      if (signal.aborted) return fail(signal.reason)
      if (!localSocket || localSocket.destroyed || localSocket.readableEnded || localSocket.writableEnded || localSocket.readableLength !== 0) return fail()
      let nonce, random
      try {
        random = randomBytes(32)
        nonce = random.toString('base64url')
        if (random.length !== 32 || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw new Error('invalid_nonce')
      } catch { return fail() }
      finally { random?.fill(0) }
      try {
        connector = connectProxy({ hostname: proxy.hostname, port: proxy.port, method: 'CONNECT',
          path: `${url.hostname}:443`, signal, agent: guardAgent, headers: { host: `${url.hostname}:443`,
            'Proxy-Authorization': proxy.authorization, [imageResolveHeader]: '1', [imageNonceHeader]: nonce } })
      } catch { return fail() }
      connector.once('socket', socket => { if (settled || socket !== localSocket) { socket.destroy(); fail() } })
      connector.once('error', () => fail())
      connector.once('connect', (reply, socket, head) => {
        if (settled) { socket.destroy(); return }
        const selected = reply.headers[resolvedIpHeader]
        const family = typeof selected === 'string' ? isIP(selected) : 0
        if (socket !== localSocket || reply.statusCode !== 200 ||
            !one(reply, imageResolveHeader, '1') || !one(reply, resolvedIpHeader) ||
            !one(reply, imageNonceHeader, nonce) ||
            !family || !isPublicAddress(selected, family) || reply.headersDistinct['content-length'] ||
            reply.headersDistinct['transfer-encoding'] || reply.headersDistinct['x-cordiss-expected-ip'] || head.length) {
          socket.destroy(); return fail()
        }
        if (signal.aborted) { socket.destroy(); return fail(signal.reason) }
        try { secure = wrapTls({ socket, servername: url.hostname, rejectUnauthorized: true }) }
        catch { socket.destroy(); return fail() }
        secure.once('error', () => fail())
        secure.once('secureConnect', () => {
          if (settled) return
          if (signal.aborted) return fail(signal.reason)
          originAgent = new http.Agent({ keepAlive: false })
          originAgent.createConnection = () => secure
          try {
            const outgoing = http.request({ hostname: url.hostname, port: 443, path: url.pathname + url.search,
              method: 'GET', agent: originAgent, headers: { ...headers, host: url.host }, signal }, result => {
              if (settled) { result.destroy(); return }
              response = result
              result.once('close', cleanup)
              result.on('error', () => {})
              settled = true
              resolve(result)
            })
            outgoing.once('error', () => fail())
            outgoing.end()
          } catch { fail() }
        })
      })
      connector.end()
    }
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) return fail(signal.reason)
    try {
      capability = connectProxy({ hostname: proxy.hostname, port: proxy.port, method: 'GET', path: guardCapabilityPath,
        signal, agent: guardAgent, headers: { Connection: 'keep-alive', 'Proxy-Authorization': proxy.authorization,
          [imageResolveHeader]: '1' } }, result => {
        if (settled) { result.destroy(); return }
        if (result.statusCode !== 204 || !one(result, 'x-cordiss-pinned-ip', '1') ||
            !one(result, imageResolveHeader, '1') || !one(result, 'connection', 'keep-alive') ||
            result.headersDistinct['content-length'] || result.headersDistinct['transfer-encoding'] ||
            result.headersDistinct[resolvedIpHeader] || result.headersDistinct[imageNonceHeader] ||
            result.headersDistinct['x-cordiss-expected-ip']) {
          result.destroy(); return fail()
        }
        result.once('error', () => fail())
        result.once('end', () => { capabilityEnded = true; whenReady() })
        result.resume()
      })
    } catch { return fail() }
    capability.once('socket', socket => {
      if (settled) { socket.destroy(); return }
      localSocket = socket
      socket.once('close', onClose)
    })
    capability.once('error', () => fail())
    capability.end()
  })
}

function publicAddresses(addresses) {
  return Array.isArray(addresses) && addresses.length > 0 &&
    addresses.every(item => item && isPublicAddress(item.address, item.family))
}

async function publicDnsViaProxy(hostname, proxy, signal, { resolve, connectProxy, wrapTls }) {
  const resolver = 'https://cloudflare-dns.com/dns-query'
  let pinned = { address: '1.1.1.1', family: 4 }
  if (proxy.preserveHostname) {
    // An unverifiable resolver hostname must not turn into an IP-only request.
    let addresses
    try {
      addresses = await waitFor(resolve(new URL(resolver).hostname, { all: true }), signal)
    } catch {
      signal.throwIfAborted()
      throw new Error('invalid_thumbnail_dns')
    }
    if (!publicAddresses(addresses)) throw new Error('invalid_thumbnail_dns')
    pinned = addresses[0]
  }
  const answers = await Promise.all(['A', 'AAAA'].map(async type => {
    const url = new URL(resolver)
    url.search = new URLSearchParams({ name: hostname, type })
    const response = await viaProxy(url, pinned, proxy, signal,
      { Accept: 'application/dns-json', 'Accept-Encoding': 'identity' }, { connectProxy, wrapTls })
    try {
      if (response.statusCode !== 200 || ![undefined, 'identity'].includes(response.headers['content-encoding'])) throw new Error('invalid_thumbnail_dns')
      const chunks = []; let size = 0
      for await (const chunk of response) {
        size += chunk.length
        if (size > 64 * 1024) throw new Error('invalid_thumbnail_dns')
        chunks.push(chunk)
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (data.Status !== 0 || !Array.isArray(data.Answer ?? [])) throw new Error('invalid_thumbnail_dns')
      return (data.Answer ?? []).filter(item => item.type === (type === 'A' ? 1 : 28)).map(item => ({
        address: item.data, family: type === 'A' ? 4 : 6,
      }))
    } finally { response.destroy() }
  }))
  return answers.flat()
}

export function createGoogleThumbnailTransport({ resolve = lookup, connect = requestHttps, env = process.env, internalEgress,
  resolution = 'client-pinned',
  connectProxy = http.request, wrapTls = tls.connect, resolveProxy = publicDnsViaProxy } = {}) {
  if (!['client-pinned', 'gateway-image-v1'].includes(resolution)) throw new Error('invalid_thumbnail_resolution')
  const imageGateway = resolution === 'gateway-image-v1' ? configuredInternalEgress(internalEgress) : undefined
  return async function getThumbnail(value, credential, signal) {
    const url = googleThumbnailUrl(value)
    signal.throwIfAborted()
    if (imageGateway) return viaImageGateway(url, imageGateway, signal,
      { Authorization: 'Bearer ' + credential, 'Accept-Encoding': 'identity' }, { connectProxy, wrapTls })
    const proxy = internalEgress === undefined ? configuredProxy(env) : configuredInternalEgress(internalEgress)
    signal.throwIfAborted()
    let addresses
    try { addresses = await waitFor(resolve(url.hostname, { all: true }), signal) }
    catch (error) {
      signal.throwIfAborted()
      if (!proxy) throw error
      addresses = await resolveProxy(url.hostname, proxy, signal, { resolve, connectProxy, wrapTls })
    }
    const fakeIp = item => item?.family === 4 && /^198\.(?:18|19)\./.test(item.address)
    if (proxy && Array.isArray(addresses) && addresses.length && addresses.every(fakeIp)) {
      addresses = await resolveProxy(url.hostname, proxy, signal, { resolve, connectProxy, wrapTls })
    }
    if (!publicAddresses(addresses)) {
      throw new Error('invalid_thumbnail_address')
    }
    const { address, family } = addresses[0]
    signal.throwIfAborted()
    const headers = { Authorization: 'Bearer ' + credential, 'Accept-Encoding': 'identity' }
    if (proxy) return viaProxy(url, { address, family }, proxy, signal, headers, { connectProxy, wrapTls })
    return new Promise((resolveResponse, reject) => {
      const request = connect(url, { method: 'GET', agent: false, autoSelectFamily: false, family, rejectUnauthorized: true, signal,
        headers,
        lookup(hostname, options, callback) {
          if (hostname !== url.hostname) return callback(new Error('invalid_thumbnail_host'))
          if (options.all) return callback(null, [{ address, family }])
          callback(null, address, family)
        },
      }, response => {
        response.on('error', () => {})
        resolveResponse(response)
      })
      request.once('error', reject)
      request.end()
    })
  }
}

export async function readRaster(body, mime, limit, signal, authorize) {
  const expected = rasterMime(mime)
  if (!body || !expected) throw new Error('unsupported_image')
  const chunks = []; let length = 0, checked = 0
  for await (const chunk of body) {
    signal.throwIfAborted()
    length += chunk.byteLength
    if (length > limit) throw new Error('image_too_large')
    chunks.push(chunk)
    if (length - checked >= 512 * 1024) {
      if (!await authorize()) throw Object.assign(new Error('forbidden'), { code: 'forbidden' })
      checked = length
    }
  }
  signal.throwIfAborted()
  if (!await authorize()) throw Object.assign(new Error('forbidden'), { code: 'forbidden' })
  const bytes = Buffer.concat(chunks)
  if (rasterSignature(bytes) !== expected) throw new Error('invalid_image')
  return { bytes, mime: expected }
}
