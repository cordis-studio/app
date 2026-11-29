import { lookup } from 'node:dns/promises'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { request as requestHttp } from 'node:http'
import { Agent, request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { connect as connectTls } from 'node:tls'
import { domainToASCII } from 'node:url'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { decodeProxyLink, subscriptionLinks } from './subscription-links.js'
import { queryRealDns } from './real-dns.js'

export const maxSourceBytes = 1024 * 1024
export const maxSourceNodes = 240
const maxParsedNodes = 1024
const timeoutMs = 10_000
const badKeys = new Set(['__proto__', 'constructor', 'prototype'])

export function proxyError(code, status) {
  return Object.assign(new Error(code), { code, status })
}

export function safeProxyText(value, limit = 160) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit &&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

const blockedV4 = new BlockList()
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
]) blockedV4.addSubnet(ip, prefix, 'ipv4')

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
for (const [ip, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedV6.addSubnet(ip, prefix, 'ipv6')
}

export function isPublicProxyAddress(address) {
  const family = isIP(address)
  if (family === 4) return !blockedV4.check(address, 'ipv4')
  return family === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
}

export function normalizeProxyHost(value, allowPrivate = false) {
  if (!safeProxyText(value, 253) || value !== value.trim() || /[\s%/\\:@?#\[\]]/.test(value) && !isIP(value)) return null
  if (isIP(value)) return allowPrivate || isPublicProxyAddress(value) ? value.toLowerCase() : null
  const ascii = domainToASCII(value).replace(/\.$/, '')
  if (isIP(ascii) || !ascii.includes('.') ||
      !ascii.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      /\.(?:local|localhost|internal|home|lan|onion|arpa)$/i.test(ascii)) return null
  return ascii.toLowerCase()
}

export function normalizeSourceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() ||
      !value.startsWith('https://') || /[\p{Cc}\\]/u.test(value)) throw proxyError('invalid_input', 400)
  let url
  try { url = new URL(value) } catch { throw proxyError('invalid_input', 400) }
  if (!normalizeProxyHost(url.hostname.replace(/^\[|\]$/g, '')) || url.username || url.password || url.hash) {
    throw proxyError('invalid_input', 400)
  }
  return url
}

function resolvedAddresses(host, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    lookup(host, { all: true }).then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort)
    })
  })
}

// Never route to a synthetic or private answer. When explicitly configured by
// the host operator, a local DNS controller can resolve fake-IP responses to
// real public addresses; ordinary Linux/macOS DNS needs no special setting.
export async function resolvePublicAddresses(host, signal, { allowLoopback = false,
  socketPath = process.env.CORDISS_PROXY_DNS_SOCKET, token = process.env.CORDISS_PROXY_DNS_TOKEN ?? '',
  lookupHost = resolvedAddresses, queryDns = queryRealDns } = {}) {
  signal.throwIfAborted()
  const allowed = address => isPublicProxyAddress(address) || allowLoopback && ['127.0.0.1', '::1'].includes(address)
  let answers
  try { answers = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookupHost(host, signal) }
  catch (error) { if (signal.aborted) throw error }
  signal.throwIfAborted()
  if (answers?.length && answers.every(answer => allowed(answer.address))) return answers
  const fakeOnly = answers?.length && answers.every(answer => /^198\.(?:18|19)\./.test(answer.address))
  if (!isIP(host) && socketPath && (!answers?.length || fakeOnly)) {
    answers = await queryDns(socketPath, host, signal, token)
    signal.throwIfAborted()
    if (answers.length && answers.every(answer => allowed(answer.address))) return answers
  }
  throw new Error('address_denied')
}

function subscriptionGateway() {
  const mode = process.env.CORDISS_PROXY_SUBSCRIPTION_EGRESS
  if (!mode) return null
  if (mode !== 'loopback') throw new Error('invalid_subscription_egress')
  const upper = process.env.HTTPS_PROXY
  const lower = process.env.https_proxy
  if (upper && lower && upper !== lower) throw new Error('invalid_subscription_egress')
  const proxy = /^http:\/\/([A-Za-z0-9_.-]{1,192}):([A-Za-z0-9_-]{43})@(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?\/?$/.exec(upper || lower || '')
  const port = Number(proxy?.[4] ?? 80)
  if (!proxy || port < 1 || port > 65535 || Buffer.from(proxy[2], 'base64url').toString('base64url') !== proxy[2]) {
    throw new Error('invalid_subscription_egress')
  }
  return {
    hostname: proxy[3] === '[::1]' ? '::1' : '127.0.0.1',
    port,
    authorization: 'Basic ' + Buffer.from(proxy[1] + ':' + proxy[2]).toString('base64'),
  }
}

function connectSubscriptionGateway(gateway, url, expectedAddress, signal) {
  const authority = url.hostname + ':' + (url.port || 443)
  return new Promise((resolve, reject) => {
    const connector = requestHttp({
      hostname: gateway.hostname,
      port: gateway.port,
      method: 'CONNECT',
      path: authority,
      agent: false,
      signal,
      headers: {
        Host: authority,
        'Proxy-Authorization': gateway.authorization,
        'X-CordisS-Expected-IP': expectedAddress,
      },
    })
    connector.once('connect', (response, socket, head) => {
      // After CONNECT, the HTTPS request owns the tunnel and its errors.
      socket.on('error', () => {})
      if (response.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy()
        reject(new Error('subscription_tunnel_unavailable'))
      } else resolve(socket)
    })
    connector.once('error', reject)
    connector.end()
  })
}

export async function fetchSourceBody(value, signal) {
  let agent = false
  let tunnel
  try {
    const url = normalizeSourceUrl(value)
    const gateway = subscriptionGateway()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = await resolvePublicAddresses(host, deadline)
    const pinned = addresses[0]
    if (gateway) {
      tunnel = await connectSubscriptionGateway(gateway, url, pinned.address, deadline)
      deadline.throwIfAborted()
      agent = new Agent()
      agent.createConnection = () => connectTls({
        socket: tunnel, host, ...(!isIP(host) && { servername: host }), rejectUnauthorized: true,
      })
    }
    const bytes = await new Promise((resolve, reject) => {
      const outbound = request(url, {
        agent,
        signal: deadline,
        headers: { Accept: 'application/yaml, application/json, text/plain', 'Accept-Encoding': 'identity' },
        ...(!gateway && {
          lookup: (_hostname, options, callback) => {
            if (options?.all) callback(null, [pinned])
            else callback(null, pinned.address, pinned.family)
          },
        }),
      }, async response => {
        if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxSourceBytes ||
            ![undefined, 'identity'].includes(response.headers['content-encoding'])) {
          response.destroy()
          reject(new Error())
          return
        }
        const chunks = []
        let size = 0
        try {
          for await (const chunk of response) {
            size += chunk.length
            if (size > maxSourceBytes) throw new Error()
            chunks.push(chunk)
          }
          resolve(Buffer.concat(chunks, size))
        } catch (error) {
          reject(error)
        }
      })
      outbound.once('error', reject)
      outbound.end()
    })
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw proxyError('source_unavailable', 502)
  } finally {
    if (agent) agent.destroy()
    tunnel?.destroy()
  }
}

export async function readPrivateProfile(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw proxyError('source_invalid', 400)
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > maxSourceBytes) throw new Error()
    const contents = Buffer.alloc(info.size)
    const { bytesRead } = await file.read(contents, 0, contents.length, 0)
    if (bytesRead !== info.size || (await file.stat()).size !== info.size) throw new Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(contents)
  } catch {
    throw proxyError('source_unavailable', 502)
  } finally {
    await file?.close().catch(() => {})
  }
}

function allowedString(value, limit = 1024) {
  return safeProxyText(value, limit)
}

const oneOf = (...values) => value => values.includes(value)
const eitherEmptyOr = check => value => value === '' || check(value)
const bool = value => typeof value === 'boolean'
const int = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max
const matches = regex => value => typeof value === 'string' && regex.test(value)
const host = value => normalizeProxyHost(value) !== null
const uuid = matches(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
const tls = {
  tls: bool, sni: host, servername: host, 'skip-cert-verify': value => value === false,
  'client-fingerprint': oneOf('chrome', 'firefox', 'safari', 'iOS', 'ios', 'android', 'edge', '360', 'qq', 'random'),
  alpn: value => Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(oneOf('h2', 'h3', 'http/1.1')),
  fingerprint: matches(/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i),
}

function fieldMap(value, validators, required = []) {
  if (!value || Object.getPrototypeOf(value) !== null || !required.every(key => Object.hasOwn(value, key))) return false
  return Object.entries(value).every(([key, setting]) => Object.hasOwn(validators, key) && validators[key](setting))
}

const transport = {
  network: oneOf('tcp', 'ws', 'grpc'),
  'ws-opts': value => fieldMap(value, {
    path: matches(/^\/[!-~]{0,511}$/),
    headers: value => fieldMap(value, { Host: host, host }),
    'max-early-data': int(0, 8192),
    'early-data-header-name': matches(/^[a-zA-Z0-9-]{1,60}$/),
  }),
  'grpc-opts': value => fieldMap(value, { 'grpc-service-name': matches(/^[A-Za-z0-9_./-]{1,120}$/) }),
}
tls['reality-opts'] = value => fieldMap(value, {
  'public-key': matches(/^[A-Za-z0-9_-]{43}=?$/),
  'short-id': matches(/^(?:[a-f0-9]{2}){0,8}$/i),
}, ['public-key'])

const credentials = { username: allowedString, password: allowedString }
function portRanges(value) {
  if (typeof value !== 'string' || value.length > 128 || !/^\d{1,5}(?:-\d{1,5})?(?:,\d{1,5}(?:-\d{1,5})?)*$/.test(value)) return false
  const ranges = value.split(',')
  return ranges.length <= 16 && ranges.every(range => {
    const [start, end = start] = range.split('-').map(Number)
    return start >= 1 && end >= start && end <= 65535
  })
}
const protocols = {
  http: { properties: { ...credentials, tls: bool, sni: host, 'skip-cert-verify': tls['skip-cert-verify'] } },
  socks5: { properties: { ...credentials, tls: bool, sni: host, 'skip-cert-verify': tls['skip-cert-verify'] } },
  ss: { required: ['cipher', 'password'], properties: {
    cipher: oneOf('aes-128-gcm', 'aes-192-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305', 'xchacha20-ietf-poly1305',
      '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305'),
    password: allowedString,
  } },
  trojan: { required: ['password'], properties: { password: allowedString, ...tls, ...transport } },
  vless: { required: ['uuid'], properties: {
    uuid, ...tls, ...transport, flow: oneOf('', 'xtls-rprx-vision'), 'packet-encoding': oneOf('', 'packetaddr', 'xudp'),
  } },
  vmess: { required: ['uuid', 'cipher', 'alterId'], properties: {
    uuid, ...tls, ...transport, alterId: int(0, 64),
    cipher: oneOf('auto', 'aes-128-gcm', 'chacha20-poly1305', 'none', 'zero'),
    'packet-encoding': oneOf('', 'packetaddr', 'xudp'),
  } },
  hysteria2: { required: ['password'], properties: {
    password: allowedString, sni: host, 'skip-cert-verify': tls['skip-cert-verify'], fingerprint: tls.fingerprint,
    alpn: tls.alpn, up: matches(/^\d{1,5}(?: Mbps)?$/), down: matches(/^\d{1,5}(?: Mbps)?$/),
    obfs: oneOf('', 'salamander'), 'obfs-password': eitherEmptyOr(allowedString), ports: portRanges, mport: portRanges,
  } },
}

function decoded(node, depth = 0) {
  if (depth > 5 || !node || node.tag || node.anchor) throw new Error()
  if (isScalar(node) && ['string', 'number', 'boolean'].includes(typeof node.value)) return node.value
  if (isSeq(node) && node.items.length <= 32) return node.items.map(item => decoded(item, depth + 1))
  if (!isMap(node) || node.items.length > 30) throw new Error()
  const fields = Object.create(null)
  for (const { key, value } of node.items) {
    if (!isScalar(key) || key.tag || key.anchor || typeof key.value !== 'string' ||
        badKeys.has(key.value) || Object.hasOwn(fields, key.value)) throw new Error()
    fields[key.value] = decoded(value, depth + 1)
  }
  return fields
}

function metadata(node) {
  if (!isMap(node) || node.tag || node.anchor || node.items.length > 30) return undefined
  const name = node.get('name')
  const type = node.get('type')
  return safeProxyText(name) && safeProxyText(type, 24) && /^[a-z0-9-]+$/.test(type) ? { name, type } : undefined
}

export function parseProxySource(content, { previewOnly = false, allowPrivateNodes = false, allowEmpty = false,
  allowInsecureTls = false } = {}) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > maxSourceBytes) throw proxyError('source_invalid', 400)
  try {
    const links = subscriptionLinks(content, maxParsedNodes)
    if (links) {
      const decodedLinks = links.map(decodeProxyLink).filter(Boolean)
      const result = parseProxySource(JSON.stringify({ proxies: decodedLinks }), {
        previewOnly, allowPrivateNodes, allowEmpty: true, allowInsecureTls,
      })
      if (!result.nodes.length && !allowEmpty && !result.insecureSkipped) throw new Error()
      return { ...result, skipped: links.length - result.nodes.length }
    }
    const document = parseDocument(content, { version: '1.2', schema: 'core', stringKeys: true, strict: true, uniqueKeys: true })
    if (document.errors.length || document.warnings.length || !isMap(document.contents) || document.contents.tag ||
        document.contents.anchor || document.directives.yaml.explicit) throw new Error()
    const items = document.get('proxies', true)
    if (!isSeq(items) || items.tag || items.anchor || items.items.length > maxParsedNodes) throw new Error()
    const nodes = []
    const names = new Set()
    let insecureSkipped = 0
    for (const item of items.items) {
      const display = metadata(item)
      if (!display) continue
      const { name, type } = display
      if (names.has(name)) throw new Error()
      names.add(name)
      if (previewOnly) { nodes.push(display); continue }
      if (!Object.hasOwn(protocols, type)) continue
      const { properties, required = [] } = protocols[type]
      let proxy
      try { proxy = decoded(item) } catch { continue }
      if (proxy['skip-cert-verify'] === true && !allowInsecureTls) insecureSkipped++
      const server = normalizeProxyHost(proxy.server, allowPrivateNodes)
      const validators = { ...properties }
      if (Object.hasOwn(validators, 'skip-cert-verify')) {
        validators['skip-cert-verify'] = value => value === false || allowInsecureTls && value === true
      }
      if (!server || !fieldMap(proxy, {
        name: safeProxyText, type: oneOf(type), server: oneOf(proxy.server), port: int(1, 65535), udp: bool, ...validators,
      }, ['name', 'type', 'server', 'port', ...required])) continue
      nodes.push({ ...display, proxy: { ...proxy, server, udp: false } })
    }
    if (nodes.length > maxSourceNodes || !nodes.length && !(allowEmpty && !items.items.length) && !insecureSkipped) throw new Error()
    return { nodes, skipped: items.items.length - nodes.length, insecureSkipped }
  } catch {
    throw proxyError('source_invalid', 400)
  }
}
