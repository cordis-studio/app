import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { Readable } from 'node:stream'
import { posix } from 'node:path'
import { loadSsh2 } from './sftp-dependencies.js'

// This transport never creates a shell, executes a command or forwards a port.
// Server-side restrictions must be verified independently by a trusted policy
// provider before its caller makes any connection.
export class SftpReadError extends Error {
  constructor(code = 'unavailable', status = 502) {
    super(code)
    this.code = code
    this.status = status
  }
}

export function normalizeSftpHost(value) {
  if (typeof value !== 'string' || !value || value.length > 253 || /[\s\\/@\[\]#?]/u.test(value)) throw new SftpReadError('invalid_input', 400)
  const ip = isIP(value)
  if (ip) return value.toLowerCase()
  if (value.includes(':')) throw new SftpReadError('invalid_input', 400)
  const host = domainToASCII(value.toLowerCase())
  if (!host || host.length > 253 || !host.split('.').every(label =>
    label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) throw new SftpReadError('invalid_input', 400)
  return host
}

export function normalizeSftpFingerprint(value) {
  if (typeof value !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(value)) throw new SftpReadError('invalid_input', 400)
  const raw = value.slice(7).replace(/=$/, '')
  if (Buffer.from(raw, 'base64').length !== 32 || Buffer.from(raw, 'base64').toString('base64').replace(/=+$/, '') !== raw) {
    throw new SftpReadError('invalid_input', 400)
  }
  return 'SHA256:' + raw
}

export function sftpSegments(parts) {
  if (!Array.isArray(parts) || parts.some(part => typeof part !== 'string' || !part || part === '.' || part === '..' ||
      /[\0/\p{Cs}]/u.test(part) || Buffer.byteLength(part) > 255)) throw new SftpReadError('invalid_input', 400)
  return parts
}

function remotePath(parts) { return '/' + sftpSegments(parts).join('/') }

function fail(error) {
  if (error instanceof SftpReadError) return error
  if (error?.code === 2) return new SftpReadError('not_found', 404)
  if (error?.code === 3) return new SftpReadError('forbidden', 403)
  if (error?.name === 'AbortError') return error
  return new SftpReadError()
}

const operationIdleMs = 30_000

function invoke(session, method, ...args) {
  const { sftp, client, signal } = session
  if (session.closed) return Promise.reject(new SftpReadError())
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let finished = false
    const end = (error, value) => {
      if (finished) return
      finished = true; clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      client.removeListener('close', onClose)
      sftp.removeListener('close', onClose)
      return error ? reject(fail(error)) : resolve(value)
    }
    const onAbort = () => end(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const onClose = () => end(signal.aborted ? signal.reason : new SftpReadError())
    const timer = setTimeout(() => { session.close(); end(new SftpReadError()) }, operationIdleMs)
    signal.addEventListener('abort', onAbort, { once: true })
    client.once('close', onClose); sftp.once('close', onClose)
    if (signal.aborted) return onAbort()
    if (session.closed) return onClose()
    try {
      sftp[method](...args, (error, value) => {
        if (error && method === 'readdir' && error.code === 1) return end(undefined, false)
        end(error, value)
      })
    } catch (error) { end(error) }
  })
}

function nextChunk(iterator, session) {
  const { signal, client, sftp } = session
  if (session.closed) return Promise.reject(new SftpReadError())
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let finished = false
    const end = (error, value) => {
      if (finished) return
      finished = true; clearTimeout(timer)
      signal.removeEventListener('abort', onAbort); client.removeListener('close', onClose); sftp.removeListener('close', onClose)
      return error ? reject(fail(error)) : resolve(value)
    }
    const onAbort = () => end(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const onClose = () => end(signal.aborted ? signal.reason : new SftpReadError())
    const timer = setTimeout(() => { session.close(); end(new SftpReadError()) }, operationIdleMs)
    signal.addEventListener('abort', onAbort, { once: true }); client.once('close', onClose); sftp.once('close', onClose)
    if (signal.aborted) return onAbort()
    if (session.closed) return onClose()
    Promise.resolve().then(() => iterator.next()).then(value => end(undefined, value), error => end(error))
  })
}

async function connect(source, signal) {
  signal.throwIfAborted()
  const ssh2 = loadSsh2()
  signal.throwIfAborted()
  const expected = normalizeSftpFingerprint(source.fingerprint).slice(7)
  const expectedBytes = Buffer.from(expected, 'base64')
  const client = new ssh2.Client()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    client.end()
    client.destroy()
  }
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted) { close(); signal.throwIfAborted() }
  // ssh2 emits errors asynchronously even after a caller has cancelled.
  client.on('error', () => {})
  try {
    await new Promise((resolve, reject) => {
      const error = () => reject(new SftpReadError())
      const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      client.once('error', error)
      signal.addEventListener('abort', abort, { once: true })
      client.once('ready', () => {
        client.removeListener('error', error)
        signal.removeEventListener('abort', abort)
        resolve()
      })
      client.once('close', () => {
        signal.removeEventListener('abort', abort)
        reject(signal.aborted ? signal.reason : new SftpReadError())
      })
      client.connect({ host: normalizeSftpHost(source.host), port: source.port, username: source.username,
        privateKey: source.privateKey, authHandler: ['publickey'], readyTimeout: 10_000,
        keepaliveInterval: 15_000, keepaliveCountMax: 3,
        hostVerifier(key) {
          const actual = createHash('sha256').update(key).digest()
          return actual.length === expectedBytes.length && timingSafeEqual(actual, expectedBytes)
        } })
      // SFTP makes many small request/response exchanges. Avoid delaying each
      // operation behind TCP's packet coalescing on interactive listings.
      client.setNoDelay(true)
    })
    signal.throwIfAborted()
    const sftp = await new Promise((resolve, reject) => {
      let finished = false
      const end = (error, channel) => {
        if (finished) return
        finished = true; clearTimeout(timer)
        signal.removeEventListener('abort', onAbort); client.removeListener('close', onClose)
        return error ? reject(fail(error)) : resolve(channel)
      }
      const onAbort = () => end(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      const onClose = () => end(signal.aborted ? signal.reason : new SftpReadError())
      const timer = setTimeout(() => { close(); end(new SftpReadError()) }, operationIdleMs)
      signal.addEventListener('abort', onAbort, { once: true }); client.once('close', onClose)
      if (signal.aborted) return onAbort()
      if (closed) return onClose()
      client.sftp((error, channel) => end(error, channel))
    })
    signal.throwIfAborted()
    return { sftp, client, signal, close, get closed() { return closed } }
  } catch (error) {
    close()
    if (signal.aborted) signal.throwIfAborted()
    throw fail(error)
  }
}

function validName(name) {
  return typeof name === 'string' && name !== '.' && name !== '..' && name.length > 0 &&
    !/[\0/\p{Cs}]/u.test(name) && Buffer.byteLength(name) <= 255
}

function entryOf(item, info = item.attrs) {
  if (!validName(item.filename)) return null
  if (!info || typeof info.isDirectory !== 'function' || typeof info.isFile !== 'function') return null
  const directory = info.isDirectory(), regular = info.isFile()
  const size = regular && Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : null
  let updatedAt = null
  if (Number.isFinite(info.mtime) && info.mtime >= 0) {
    try { updatedAt = new Date(info.mtime * 1000).toISOString() } catch { /* Unknown timestamps are allowed. */ }
  }
  return { name: item.filename, kind: directory ? 'directory' : 'file', size, updatedAt,
    capabilities: { download: regular, preview: false, thumbnail: false },
    ...(item.attrs?.isSymbolicLink?.() && { link: true }),
    ...(!directory && !regular && { special: item.attrs?.isSymbolicLink?.() ? 'symlink' : 'special' }) }
}

function directoryStamp(attributes) {
  if (!attributes?.isDirectory?.() || !Number.isSafeInteger(attributes.mtime) || attributes.mtime < 0) return null
  return JSON.stringify([attributes.mtime, Number.isSafeInteger(attributes.size) && attributes.size >= 0 ? attributes.size : null])
}

function canonicalPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 8192 || /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw new SftpReadError('invalid_response', 502)
  }
  const normalized = posix.normalize(value)
  if (normalized !== value && normalized + '/' !== value) throw new SftpReadError('invalid_response', 502)
  return normalized
}

async function verifyPhotoScope(session, parts, scope) {
  if (!scope || !Array.isArray(scope.rootParts) || !scope.rootParts.length ||
      typeof scope.canonicalRoot !== 'string' || scope.canonicalRoot === '/' ||
      parts.length < scope.rootParts.length || !scope.rootParts.every((part, index) => part === parts[index])) {
    throw new SftpReadError('forbidden', 403)
  }
  const root = canonicalPath(await invoke(session, 'realpath', remotePath(scope.rootParts)))
  if (root !== scope.canonicalRoot) throw new SftpReadError('conflict', 409)
  const target = canonicalPath(await invoke(session, 'realpath', remotePath(parts)))
  if (target !== root && !target.startsWith(root + '/')) throw new SftpReadError('forbidden', 403)
  if (parts.length > scope.rootParts.length) {
    const entry = await invoke(session, 'lstat', remotePath(parts))
    if (entry.isSymbolicLink()) throw new SftpReadError('forbidden', 403)
  }
}

export async function resolveSftpPhotoRoot(source, parts, signal) {
  if (!Array.isArray(parts) || !parts.length) throw new SftpReadError('invalid_input', 400)
  const session = await connect(source, signal)
  try {
    const path = remotePath(parts)
    const root = canonicalPath(await invoke(session, 'realpath', path))
    if (root === '/' || !(await invoke(session, 'stat', path)).isDirectory()) throw new SftpReadError('invalid_input', 400)
    signal.throwIfAborted()
    return root
  } finally { session.close() }
}

export async function listSftpDirectory(source, parts, signal, cursor = 0, photoScope) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new SftpReadError('invalid_input', 400)
  const session = await connect(source, signal)
  let handle
  try {
    const path = remotePath(parts)
    if (photoScope) await verifyPhotoScope(session, parts, photoScope)
    // The configured scope is the SFTP server's entire `/`; following an
    // existing directory link does not widen that scope to another root.
    const attributes = await invoke(session, 'stat', path)
    if (!attributes.isDirectory()) throw new SftpReadError('not_found', 404)
    handle = await invoke(session, 'opendir', path)
    if (photoScope) await verifyPhotoScope(session, parts, photoScope)
    const entries = []
    let position = 0, nextCursor = null
    outer: for (;;) {
      signal.throwIfAborted()
      const page = await invoke(session, 'readdir', handle)
      if (page === false) break
      if (!Array.isArray(page)) throw new SftpReadError()
      for (const item of page) {
        if (position < cursor) { position++; continue }
        if (entries.length >= 500 || position - cursor >= 5_000) { nextCursor = position; break outer }
        position++
        let info = item.attrs
        if (validName(item.filename) && item.attrs?.isSymbolicLink?.()) {
          try { info = await invoke(session, 'stat', path.replace(/\/$/, '') + '/' + item.filename) }
          catch { signal.throwIfAborted() }
        }
        const entry = entryOf(item, info)
        if (entry) entries.push(entry)
      }
    }
    let directoryVersion = null
    if (photoScope) {
      await verifyPhotoScope(session, parts, photoScope)
      const before = directoryStamp(attributes), after = directoryStamp(await invoke(session, 'stat', path))
      if (before && before === after) directoryVersion = before
    }
    signal.throwIfAborted()
    entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
    return { entries, truncated: false, ...(directoryVersion && { directoryVersion }), ...(nextCursor !== null && { nextCursor }) }
  } catch (error) { if (signal.aborted) signal.throwIfAborted(); throw fail(error) }
  finally {
    if (handle && !signal.aborted && !session.closed) await invoke(session, 'close', handle).catch(() => {})
    session.close()
  }
}

export async function openSftpFile(source, parts, signal, photoScope) {
  if (!parts.length) throw new SftpReadError('invalid_input', 400)
  const session = await connect(source, signal)
  let handle, handedOff = false
  try {
    const path = remotePath(parts)
    if (photoScope) await verifyPhotoScope(session, parts, photoScope)
    // Follow ordinary links within the authorised server root, but never
    // knowingly open a special file. Standard SFTP lacks atomic O_NOFOLLOW;
    // a concurrent server-side replacement remains a documented limitation.
    const before = await invoke(session, 'stat', path)
    if (!before.isFile()) throw new SftpReadError('unsupported_file_type', 415)
    handle = await invoke(session, 'open', path, 'r')
    const opened = await invoke(session, 'fstat', handle)
    if (!opened.isFile()) throw new SftpReadError('unsupported_file_type', 415)
    if (photoScope) await verifyPhotoScope(session, parts, photoScope)
    signal.throwIfAborted()
    const sourceStream = session.sftp.createReadStream(path, { handle, autoClose: true, highWaterMark: 64 * 1024 })
    sourceStream.on('error', () => {})
    const body = Readable.from((async function* () {
      let bytes = 0; const iterator = sourceStream[Symbol.asyncIterator]()
      try { for (;;) {
        const step = await nextChunk(iterator, session)
        if (step.done) break
        const chunk = step.value
        signal.throwIfAborted()
        if (chunk.byteLength > Number.MAX_SAFE_INTEGER - bytes) throw new SftpReadError('invalid_response', 502)
        bytes += chunk.byteLength
        yield chunk
      } }
      finally { sourceStream.destroy(); session.close() }
    })(), { objectMode: false, highWaterMark: 64 * 1024 })
    body.once('close', () => { sourceStream.destroy(); session.close() })
    handedOff = true
    // Length is advisory in SFTP and e.g. procfs files may report zero while
    // containing data. Do not assert a Content-Length or a snapshot guarantee.
    let updatedAt
    if (Number.isFinite(opened.mtime) && opened.mtime >= 0) {
      try { updatedAt = new Date(opened.mtime * 1000).toISOString() } catch { /* unavailable metadata */ }
    }
    return { body, name: parts.at(-1), size: Number.isSafeInteger(opened.size) && opened.size >= 0 ? opened.size : undefined,
      ...(updatedAt && { updatedAt }) }
  } catch (error) { if (signal.aborted) signal.throwIfAborted(); throw fail(error) }
  finally {
    if (!handedOff) {
      if (handle && !signal.aborted && !session.closed) await invoke(session, 'close', handle).catch(() => {})
      session.close()
    }
  }
}

// Bounded, position-based reads share one pinned SFTP file handle. SFTP does
// not provide an atomic no-follow open or a content snapshot; scope and fstat
// checks reduce but cannot eliminate a concurrent server-side replacement.
export async function openSftpRangeFile(source, parts, signal, photoScope) {
  if (!parts.length || !photoScope) throw new SftpReadError('invalid_input', 400)
  const session = await connect(source, signal)
  let handle, handedOff = false, closed = false
  const path = remotePath(parts)
  async function close() {
    if (closed) return
    closed = true
    try { if (handle && !signal.aborted && !session.closed) await invoke(session, 'close', handle) }
    finally { session.close() }
  }
  try {
    await verifyPhotoScope(session, parts, photoScope)
    const before = await invoke(session, 'stat', path)
    if (!before.isFile()) throw new SftpReadError('unsupported_file_type', 415)
    handle = await invoke(session, 'open', path, 'r')
    const opened = await invoke(session, 'fstat', handle)
    if (!opened.isFile() || !Number.isSafeInteger(opened.size) || opened.size < 16) throw new SftpReadError('unsupported_file_type', 415)
    await verifyPhotoScope(session, parts, photoScope)
    signal.throwIfAborted()
    async function verify() {
      if (closed) throw new SftpReadError()
      signal.throwIfAborted()
      const current = await invoke(session, 'fstat', handle)
      if (!current.isFile() || current.size !== opened.size || current.mtime !== opened.mtime) throw new SftpReadError('conflict', 409)
      await verifyPhotoScope(session, parts, photoScope)
      signal.throwIfAborted()
    }
    async function readAt(offset, length) {
      if (closed) throw new SftpReadError()
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > 64*1024 ||
          length > opened.size || offset > opened.size-length) throw new SftpReadError('invalid_input', 400)
      const bytes=Buffer.alloc(length)
      let done=0
      while(done<length){
        signal.throwIfAborted()
        const n=await invoke(session,'read',handle,bytes,done,length-done,offset+done)
        if(!Number.isSafeInteger(n) || n<=0 || n>length-done)throw new SftpReadError('invalid_response', 502)
        done+=n
      }
      signal.throwIfAborted()
      return bytes
    }
    handedOff=true
    return Object.freeze({ size:opened.size, readAt, verify, close })
  } catch (error) { if (signal.aborted) signal.throwIfAborted(); throw fail(error) }
  finally { if (!handedOff) await close().catch(() => {}) }
}
