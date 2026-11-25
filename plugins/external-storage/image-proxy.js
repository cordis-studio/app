import http from 'node:http'
import tls from 'node:tls'
import { lookup } from 'node:dns/promises'
import { request as requestHttps } from 'node:https'
import { isPublicAddress } from '../downloads/transport.js'
import { rasterMime, rasterSignature } from './image-types.js'

const googleImageHosts = new Set(['lh3.googleusercontent.com', 'lh4.googleusercontent.com',
  'lh5.googleusercontent.com', 'lh6.googleusercontent.com'])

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

export function createGoogleThumbnailTransport({ resolve = lookup, connect = requestHttps, env = process.env,
  connectProxy = http.request, wrapTls = tls.connect, resolveProxy = publicDnsViaProxy } = {}) {
  return async function getThumbnail(value, credential, signal) {
    const url = googleThumbnailUrl(value), proxy = configuredProxy(env)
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
