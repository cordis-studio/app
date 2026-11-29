import { lookup } from 'node:dns/promises'
import { request as requestHttps } from 'node:https'
import { request as requestHttp } from 'node:http'
import { BlockList, isIP } from 'node:net'

const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const reservedHostname = /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|home\.arpa)$/i

const reservedIPv4 = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) reservedIPv4.addSubnet(address, bits)

const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')
const reservedIPv6 = new BlockList()
for (const [address, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3ffe::', 16], ['3fff::', 20],
]) reservedIPv6.addSubnet(address, bits, 'ipv6')

export function isPublicAddress(address, family) {
  if (isIP(address) !== family || address.includes('%')) return false
  if (family === 4) return !reservedIPv4.check(address)
  return family === 6 && globalIPv6.check(address, 'ipv6') && !reservedIPv6.check(address, 'ipv6')
}

export function parseDownloadUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) ||
      /[\u0000-\u0020\u007f\\]/u.test(value)) throw new TypeError('Invalid download URL')
  const url = new URL(value)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(hostname)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || hostname.length > 253 ||
      (family ? !isPublicAddress(hostname, family) : !hostnamePattern.test(hostname) || reservedHostname.test(hostname))) {
    throw new TypeError('Invalid download URL')
  }
  url.hash = ''
  return url
}

export function normalizeDownloadOrigins(values = []) {
  if (!Array.isArray(values) || values.length > 32) throw new TypeError('Invalid download origins')
  return Object.freeze([...new Set(values.map(value => {
    const url = parseDownloadUrl(value)
    if (url.href !== url.origin + '/') throw new TypeError('Download sources require exact HTTP or HTTPS origins')
    return url.origin
  }))])
}

function waitFor(pending, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function createPublicHttpsRequest({ resolve = lookup, connect, connectHttp = requestHttp, connectHttps = requestHttps } = {}) {
  return async function openPublicHttps(url, signal) {
    signal.throwIfAborted()
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const literalFamily = isIP(hostname)
    const addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await waitFor(resolve(hostname, { all: true }), signal)
    if (!Array.isArray(addresses) || !addresses.length || !addresses.every(item => isPublicAddress(item.address, item.family))) {
      throw new Error('Invalid download address')
    }
    const { address, family } = addresses[0]
    signal.throwIfAborted()
    return new Promise((resolveResponse, reject) => {
      const outgoing = (connect ?? (url.protocol === 'http:' ? connectHttp : connectHttps))(url, {
        method: 'GET', agent: false, autoSelectFamily: false, family,
        rejectUnauthorized: true, signal,
        headers: { 'Accept-Encoding': 'identity' },
        lookup(hostname, options, callback) {
          if (hostname !== url.hostname) return callback(new Error('Invalid download host'))
          if (options.all) return callback(null, [{ address, family }])
          callback(null, address, family)
        },
      }, response => {
        // The task rechecks access before handing the stream to storage.
        response.on('error', () => {})
        resolveResponse(response)
      })
      outgoing.once('error', reject)
      outgoing.end()
    })
  }
}

export function createDownloadTransport(options) {
  const open = createPublicHttpsRequest(options)
  return async function openDownload(url, signal, { allowedOrigins = [] } = {}) {
    const deadline = signal
    let current = parseDownloadUrl(url.href)
    let response
    for (let redirects = 0; ; redirects++) {
      if (allowedOrigins.length && !allowedOrigins.includes(current.origin)) throw new Error('Download source is not allowed')
      response = await open(current, deadline)
      if (![301, 302, 303, 307, 308].includes(response.statusCode)) break
      const location = response.headers.location
      response.destroy()
      if (redirects >= 5 || typeof location !== 'string') throw new Error('Invalid download redirect')
      current = parseDownloadUrl(new URL(location, current).href)
    }
    const { headers } = response
    const length = headers['content-length']
    const encoding = headers['content-encoding']
    const size = typeof length === 'string' && /^\d+$/.test(length) ? Number(length) : undefined
    const invalidLength = length !== undefined && (!Number.isSafeInteger(size) || size < 0)
    const transfer = headers['transfer-encoding']
    if (deadline.aborted || response.statusCode !== 200 || invalidLength ||
        (transfer !== undefined && (typeof transfer !== 'string' || transfer.toLowerCase() !== 'chunked' || length !== undefined)) ||
        (encoding !== undefined && (typeof encoding !== 'string' || encoding.toLowerCase() !== 'identity'))) {
      response.destroy()
      deadline.throwIfAborted()
      throw new Error('Download source did not return a supported file')
    }
    return { stream: response, size, signal: deadline }
  }
}
