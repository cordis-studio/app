import { lstat, realpath, unlink, chmod } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, isAbsolute, resolve } from 'node:path'
import { once } from 'node:events'
import { isPasskeyOrigin } from '../plugins/identity/src/origins.js'

const protocols = new Set(['http', 'https'])
export function canonicalOrigin(value) {
  if (typeof value !== 'string') throw new TypeError('Invalid trusted origin')
  let url
  try { url = new URL(value) } catch { throw new TypeError('Invalid trusted origin') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || url.origin !== value) throw new TypeError('Invalid trusted origin')
  return value
}

export function normalizeTrustedListeners(input) {
  if (!Array.isArray(input) || input.length !== 2) throw new TypeError('Exactly two trusted socket listeners are required')
  const paths = new Set(), origins = new Set(), schemes = new Set()
  const listeners = input.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['socketPath', 'protocol', 'origins', 'gid'].includes(key)) ||
        !protocols.has(item.protocol) || schemes.has(item.protocol) || !isAbsolute(item.socketPath ?? '') ||
        resolve(item.socketPath) !== item.socketPath || Buffer.byteLength(item.socketPath) > 100 || paths.has(item.socketPath) ||
        !Number.isSafeInteger(item.gid) || item.gid <= 0 || !Array.isArray(item.origins) || !item.origins.length || item.origins.length > 16) {
      throw new TypeError('Invalid trusted socket listener')
    }
    paths.add(item.socketPath); schemes.add(item.protocol)
    const allowed = item.origins.map(value => {
      const origin = canonicalOrigin(value)
      if (new URL(origin).protocol !== item.protocol + ':' || origins.has(origin)) throw new TypeError('Invalid listener origin')
      origins.add(origin)
      return origin
    })
    return Object.freeze({ socketPath: item.socketPath, protocol: item.protocol, gid: item.gid, origins: Object.freeze(allowed) })
  })
  if (dirname(listeners[0].socketPath) === dirname(listeners[1].socketPath) || listeners[0].gid === listeners[1].gid) {
    throw new TypeError('Socket listeners require separate directories and gateway groups')
  }
  return Object.freeze(listeners)
}

function sameInode(a, b) { return a.dev === b.dev && a.ino === b.ino }
async function directoryStat(listener) {
  const dir = dirname(listener.socketPath)
  const stat = await lstat(dir)
  // Every ancestor must prevent an untrusted directory writer from replacing
  // the protected entry; a root-owned sticky directory preserves child owners.
  let parent = dirname(dir)
  while (true) {
    const info = await lstat(parent)
    const owner = info.uid === 0 || info.uid === process.getuid?.()
    const writable = (info.mode & 0o022) !== 0
    if (!info.isDirectory() || info.isSymbolicLink() || !owner || (writable && !(info.uid === 0 && (info.mode & 0o1000)))) {
      throw new Error('Unsafe trusted socket ancestor')
    }
    const next = dirname(parent)
    if (next === parent) break
    parent = next
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o2710 ||
      stat.uid !== process.getuid?.() || stat.gid !== listener.gid || await realpath(dir) !== dir) {
    throw new Error('Unsafe trusted socket directory')
  }
  return stat
}
function ownedSocket(stat, listener) {
  return stat.isSocket() && stat.uid === process.getuid?.() && stat.gid === listener.gid
}
async function socketStat(path) {
  try { return await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
async function inactiveSocket(path) {
  return new Promise(resolveProbe => {
    const socket = createConnection({ path })
    let settled = false
    const finish = result => { if (settled) return; settled = true; socket.destroy(); resolveProbe(result) }
    socket.once('connect', () => finish(false))
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'))
    socket.setTimeout(1000, () => finish(false))
  })
}

export async function listenTrustedSocket(server, listener) {
  const dir = await directoryStat(listener)
  const existing = await socketStat(listener.socketPath)
  if (existing) {
    if (!ownedSocket(existing, listener) || ![0o700, 0o660].includes(existing.mode & 0o777) ||
        !(await inactiveSocket(listener.socketPath))) throw new Error('Trusted socket already in use or unsafe')
    const current = await socketStat(listener.socketPath)
    if (!current || !sameInode(existing, current) || !sameInode(dir, await directoryStat(listener))) throw new Error('Trusted socket changed')
    await unlink(listener.socketPath)
  }
  if (!sameInode(dir, await directoryStat(listener))) throw new Error('Trusted socket directory changed')
  // Bind with 0700 first. Only the owning Host can connect until all metadata is verified.
  const oldMask = process.umask(0o077)
  try { server.listen(listener.socketPath) } finally { process.umask(oldMask) }
  await once(server, 'listening')
  const created = await socketStat(listener.socketPath)
  if (!created || !ownedSocket(created, listener) || (created.mode & 0o777) !== 0o700 ||
      !sameInode(dir, await directoryStat(listener))) throw new Error('Unsafe created trusted socket')
  await chmod(listener.socketPath, 0o660)
  const verified = await socketStat(listener.socketPath)
  if (!verified || !sameInode(created, verified) || !ownedSocket(verified, listener) || (verified.mode & 0o777) !== 0o660) {
    throw new Error('Trusted socket permission changed')
  }
  return async () => {
    const current = await socketStat(listener.socketPath)
    if (!current) return
    if (!sameInode(created, current) || !ownedSocket(current, listener) || !sameInode(dir, await directoryStat(listener))) {
      throw new Error('Trusted socket changed before cleanup')
    }
    await unlink(listener.socketPath)
  }
}

export function bindRequestOrigin(request, listener) {
  if (!request || typeof request.url !== 'string' || !request.url.startsWith('/') || request.url.startsWith('//') ||
      /[\\#\u0000-\u001f\u007f]/.test(request.url) || request.headersDistinct?.host?.length !== 1) return { status: 421 }
  const host = request.headers.host
  const origin = listener.origins.find(value => new URL(value).host === host)
  if (!origin) return { status: 421 }
  if ((request.headersDistinct.origin?.length ?? 0) > 1 ||
      (request.headersDistinct.origin && request.headers.origin !== origin)) return { status: 403 }
  return { origin }
}

export function normalizeLoopbackOrigins(input, { origin, trustedListeners, allowLoopbackSecureContext = false } = {}) {
  if (input === undefined) return undefined
  if (trustedListeners || allowLoopbackSecureContext !== true || !Array.isArray(input) || !input.length || input.length > 8) {
    throw new TypeError('Loopback origins require the explicit loopback development policy')
  }
  const values = input.map(value => {
    const url = new URL(canonicalOrigin(value))
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new TypeError('Invalid loopback development origin')
    }
    return value
  })
  if (new Set(values).size !== values.length || new Set(values.map(value => new URL(value).port || '80')).size !== 1 ||
      (origin !== undefined && !values.includes(canonicalOrigin(origin)))) throw new TypeError('Invalid loopback development origins')
  return Object.freeze(values)
}

export function normalizeOriginSettings({ origin, trustedListeners, loopbackOrigins, passkeyOrigins = [], oidcOrigins = [], allowLoopbackSecureContext = false } = {}) {
  if (typeof allowLoopbackSecureContext !== 'boolean') throw new TypeError('Invalid loopback development policy')
  const listeners = trustedListeners === undefined ? undefined : normalizeTrustedListeners(trustedListeners)
  if (listeners && allowLoopbackSecureContext) throw new TypeError('Loopback development policy cannot be used with sockets')
  const loopbacks = normalizeLoopbackOrigins(loopbackOrigins, { origin, trustedListeners: listeners, allowLoopbackSecureContext })
  const origins = listeners?.flatMap(listener => listener.origins) ?? loopbacks ?? (origin === undefined ? [] : [canonicalOrigin(origin)])
  if (origin !== undefined && !origins.includes(canonicalOrigin(origin))) throw new TypeError('Origin is not configured on a listener')
  for (const [items, passkey] of [[passkeyOrigins, true], [oidcOrigins, false]]) {
    if (!Array.isArray(items) || new Set(items).size !== items.length || items.some(value => !origins.includes(value))) {
      throw new TypeError('Invalid authentication origin list')
    }
    if (passkey && items.some(value => !isPasskeyOrigin(value))) throw new TypeError('Passkey origins require valid HTTPS RP domains')
  }
  const preferred = origins.find(value => value.startsWith('https://') && new URL(value).hostname.endsWith('.local')) ??
    origins.find(value => value.startsWith('https://')) ?? origins[0]
  return { origin: origin ?? preferred, ...(listeners && { trustedListeners: listeners }), ...(loopbacks && { loopbackOrigins: loopbacks }), origins, passkeyOrigins, oidcOrigins, allowLoopbackSecureContext }
}
