import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPublicAddress, parseDownloadUrl } from '../downloads/transport.js'

// Only fixed, certificate-checked providers may use the configured local proxy
// without local DNS validation. User-supplied hosts retain address checks.
const proxyHosts = new Set(['api.bilibili.com', 'api.audius.co', 'de1.api.radio-browser.info'])
const redirectCodes = new Set([301, 302, 303, 307, 308])

export function mediaUrl(value, { allowPrivate = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\]/u.test(value)) throw new TypeError('Invalid media source URL')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      (!allowPrivate && url.protocol !== 'https:')) throw new TypeError('Invalid media source URL')
  if (!allowPrivate) parseDownloadUrl(url.href)
  return url
}

function localProxy() {
  try {
    const value = process.env.https_proxy || process.env.HTTPS_PROXY
    if (!value) return null
    const url = new URL(value)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
    return url
  } catch { return null }
}

async function pinnedAddress(url, signal, allowPrivate) {
  signal.throwIfAborted()
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  let records = family ? [{ address: host, family }] : await new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    lookup(host, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
  signal.throwIfAborted()
  const proxy = localProxy()
  const fakeIp = record => record.family === 4 && /^198\.(?:18|19)\./.test(record.address)
  if (!allowPrivate && !family && url.protocol === 'https:' && proxy && records.length && records.every(fakeIp)) {
    records = await resolvePublicWithProxy(host, proxy, signal)
    return { ...records[0], viaProxy: proxy }
  }
  if (!records.length || (!allowPrivate && !records.every(record => isPublicAddress(record.address, record.family)))) {
    throw new Error('Media source address is not permitted')
  }
  return records[0]
}

function viaProxy(url, { signal, method, headers, body }, proxy, pinned) {
  return new Promise((resolve, reject) => {
    const target = pinned ? (pinned.family === 6 ? `[${pinned.address}]` : pinned.address) : url.hostname
    const authority = `${target}:${url.port || '443'}`
    const connect = http.request({ hostname: proxy.hostname.replace(/^\[|\]$/g, ''), port: proxy.port || 80,
      method: 'CONNECT', path: authority, headers: { host: authority }, signal })
    connect.once('error', reject)
    connect.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) { socket.destroy(); reject(new Error('Proxy connection failed')); return }
      if (head.length) socket.unshift(head)
      const secure = tls.connect({ socket, servername: url.hostname, rejectUnauthorized: true })
      const abort = () => secure.destroy(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      secure.once('error', reject)
      secure.once('secureConnect', () => {
        const agent = new http.Agent({ keepAlive: false })
        agent.createConnection = () => secure
        const request = http.request({ hostname: url.hostname, port: url.port || 443,
          path: url.pathname + url.search, method, agent, headers: { ...headers, host: url.host }, signal }, result => {
          result.once('close', () => { signal.removeEventListener('abort', abort); agent.destroy() })
          resolve(result)
        })
        request.once('error', error => { agent.destroy(); reject(error) })
        request.end(body)
      })
    })
    connect.end()
  })
}

async function resolvePublicWithProxy(hostname, proxy, signal) {
  const answers = await Promise.all(['A', 'AAAA'].map(async type => {
    const url = new URL('https://cloudflare-dns.com/dns-query')
    url.search = new URLSearchParams({ name: hostname, type })
    const response = await viaProxy(url, { signal, method: 'GET', headers: { accept: 'application/dns-json',
      'accept-encoding': 'identity' } }, proxy)
    const data = JSON.parse((await readMediaResponse(response, 64 * 1024)).toString('utf8'))
    if (data.Status !== 0) throw new Error('Public DNS lookup failed')
    return (data.Answer ?? []).filter(item => item.type === (type === 'A' ? 1 : 28)).map(item => ({
      address: item.data, family: type === 'A' ? 4 : 6,
    }))
  }))
  const records = answers.flat()
  if (!records.length || !records.every(record => isPublicAddress(record.address, record.family))) {
    throw new Error('Media source address is not permitted')
  }
  return records
}

async function direct(url, { signal, method, headers, body, allowPrivate }) {
  const address = await pinnedAddress(url, signal, allowPrivate)
  if (address.viaProxy) return viaProxy(url, { signal, method, headers, body }, address.viaProxy, address)
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, { method, headers, signal,
      agent: false, family: address.family, autoSelectFamily: false,
      lookup(hostname, options, callback) {
        if (hostname !== url.hostname) return callback(new Error('Unexpected media host'))
        if (options.all) return callback(null, [address])
        callback(null, address.address, address.family)
      },
    }, resolve)
    request.once('error', reject)
    request.end(body)
  })
}

export async function openMedia(value, options = {}) {
  const signal = options.signal ?? AbortSignal.timeout(12_000)
  let current = mediaUrl(String(value), { allowPrivate: options.allowPrivate === true })
  let method = options.method ?? 'GET'
  let body = options.body
  let headers = { 'accept-encoding': 'identity', ...options.headers }
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted()
    const proxy = current.protocol === 'https:' && proxyHosts.has(current.hostname) ? localProxy() : null
    const response = proxy
      ? await viaProxy(current, { signal, method, headers, body }, proxy)
      : await direct(current, { signal, method, headers, body, allowPrivate: options.allowPrivate === true })
    response.on('error', () => {})
    if (!redirectCodes.has(response.statusCode)) return { response, url: current }
    const location = response.headers.location
    response.destroy()
    if (redirects >= 4 || typeof location !== 'string') throw new Error('Invalid media redirect')
    const next = mediaUrl(new URL(location, current).href, { allowPrivate: options.allowPrivate === true })
    if (current.protocol === 'https:' && next.protocol !== 'https:') throw new Error('Insecure media redirect')
    if (next.origin !== current.origin) {
      // A body may contain credentials even when authentication headers do not.
      // No cross-origin target is authorized to receive it by this request.
      if (body !== undefined && body !== null) throw new Error('Cross-origin redirects with request bodies are not permitted')
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(authorization|cookie|x-emby-token|x-emby-authorization)$/i.test(name)))
    }
    if (response.statusCode === 303 || ([301, 302].includes(response.statusCode) && method === 'POST')) { method = 'GET'; body = undefined }
    current = next
  }
}

export async function readMediaResponse(response, maxBytes = 5 * 1024 * 1024) {
  if (response.statusCode !== 200 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    response.destroy()
    throw new Error('Media source request failed')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxBytes) { response.destroy(); throw new Error('Media source response too large') }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function readMediaJson(url, options) {
  const { response } = await openMedia(url, options)
  return JSON.parse((await readMediaResponse(response)).toString('utf8'))
}
