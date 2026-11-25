import { X509Certificate, createHash, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, extname, isAbsolute, resolve } from 'node:path'

const certificatePath = '/v1/system/https-certificate'
const infoPath = certificatePath + '/info'
const maxCertificateBytes = 32 * 1024
const maxConfigBytes = 1024 * 1024
const maxCertificateReaders = 64
const headers = Object.freeze({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer' })

function validName(path) {
  return typeof path === 'string' && isAbsolute(path) && resolve(path) === path && !/[\p{Cc}]/u.test(path)
}

function trustedOwner(stat) {
  const uid = process.getuid?.()
  return Number.isSafeInteger(uid) && (stat.uid === 0n || stat.uid === BigInt(uid))
}

function directoryAllowed(stat) {
  const writable = (stat.mode & 0o022n) !== 0n
  return stat.isDirectory() && !stat.isSymbolicLink() && trustedOwner(stat) &&
    (!writable || (stat.uid === 0n && (stat.mode & 0o1000n) !== 0n))
}

function fileAllowed(stat, max) {
  return stat.isFile() && !stat.isSymbolicLink() && trustedOwner(stat) && (stat.mode & 0o022n) === 0n &&
    stat.nlink === 1n && stat.size > 0n && stat.size <= BigInt(max)
}

function identity(stat, file = false) {
  return [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, ...(file ? [stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs] : [])]
}

function same(first, second) {
  return first.length === second.length && first.every((value, index) => value === second[index])
}

// Parent directories must also be protected against path replacement. A
// root-owned sticky temporary directory is safe when its child is protected.
async function inspect(path, max) {
  if (!validName(path)) throw new Error('unavailable')
  const directories = []
  let parent = dirname(path)
  while (true) {
    const stat = await lstat(parent, { bigint: true })
    // A writable sticky directory can protect a child directory, but it is
    // not itself a protected direct parent for the configured file.
    if (!directoryAllowed(stat) || (directories.length === 0 && (stat.mode & 0o022n) !== 0n)) throw new Error('unavailable')
    directories.push([parent, identity(stat)])
    const next = dirname(parent)
    if (next === parent) break
    parent = next
  }
  const stat = await lstat(path, { bigint: true })
  if (!fileAllowed(stat, max)) throw new Error('unavailable')
  return { directories, file: identity(stat, true), size: Number(stat.size) }
}

function sameInspection(first, second) {
  return same(first.file, second.file) && first.directories.length === second.directories.length &&
    first.directories.every(([path, value], i) => path === second.directories[i][0] && same(value, second.directories[i][1]))
}

async function withProtectedFile(path, maximum, read, expected) {
  const before = await inspect(path, maximum)
  if (expected && !sameInspection(before, expected)) throw new Error('unavailable')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!fileAllowed(opened, maximum) || !same(identity(opened, true), before.file)) throw new Error('unavailable')
    const value = await read(handle, before.size)
    const closedOver = await handle.stat({ bigint: true })
    const after = await inspect(path, maximum)
    if (!same(identity(closedOver, true), before.file) || !sameInspection(before, after)) throw new Error('unavailable')
    return { value, inspection: before }
  } finally { await handle.close() }
}

// readConfiguration already reads the file for the application. Re-read it
// through the protected descriptor and compare, so untrusted config never
// supplies a CA path or pin. The bytes are never placed in diagnostics.
export async function protectedConfigurationMatches(path, expected) {
  try {
    if (typeof expected !== 'string' || Buffer.byteLength(expected) > maxConfigBytes) return false
    const result = await withProtectedFile(path, maxConfigBytes, async (handle, size) => {
      const value = Buffer.alloc(size)
      let offset = 0
      while (offset < size) {
        const { bytesRead } = await handle.read(value, offset, size - offset, offset)
        if (!bytesRead) throw new Error('unavailable')
        offset += bytesRead
      }
      return value.toString('utf8')
    })
    return result.value === expected
  } catch { return false }
}

// Read only certificate PEM lines. Stop at the footer and reject any trailing
// byte without reading it: a concatenated private key is never loaded.
async function readCertificatePem(handle, size) {
  let offset = 0
  const byte = Buffer.alloc(1)
  async function line() {
    let value = ''
    while (offset < size) {
      const { bytesRead } = await handle.read(byte, 0, 1, offset)
      if (bytesRead !== 1) throw new Error('unavailable')
      offset++
      if (byte[0] === 10) return value.endsWith('\r') ? value.slice(0, -1) : value
      if (byte[0] > 127 || value.length >= 128) throw new Error('unavailable')
      value += String.fromCharCode(byte[0])
      // A private key in DER form starts with an ASN.1 sequence, not '-'.
      if (offset === 1 && value !== '-') throw new Error('unavailable')
    }
    return value
  }
  if (await line() !== '-----BEGIN CERTIFICATE-----') throw new Error('unavailable')
  let base64 = ''
  while (offset < size) {
    const value = await line()
    if (value === '-----END CERTIFICATE-----') {
      if (offset !== size || !base64) throw new Error('unavailable')
      const der = Buffer.from(base64, 'base64')
      if (der.toString('base64') !== base64) throw new Error('unavailable')
      return der
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('unavailable')
    base64 += value
  }
  throw new Error('unavailable')
}

function validateCertificate(der, expectedSha256, now) {
  const certificate = new X509Certificate(der)
  const validFrom = Date.parse(certificate.validFrom), validTo = Date.parse(certificate.validTo)
  if (!Number.isFinite(now) || !certificate.raw.equals(der) || !certificate.ca || !certificate.checkIssued(certificate) ||
      !certificate.verify(certificate.publicKey) || !Number.isFinite(validFrom) || !Number.isFinite(validTo) ||
      now < validFrom || now >= validTo) throw new Error('unavailable')
  const digest = createHash('sha256').update(der).digest()
  if (!timingSafeEqual(digest, Buffer.from(expectedSha256, 'hex'))) throw new Error('unavailable')
  return { der, fingerprint: digest.toString('hex').toUpperCase().match(/../g).join(':'), validFrom, validTo }
}

export async function createPublicCertificate(config, trustedListeners, { now = Date.now } = {}) {
  if (config === undefined) return { status: 404 }
  try {
    if (!config || typeof config !== 'object' || Array.isArray(config) ||
        Object.keys(config).sort().join(',') !== 'certificatePath,expectedSha256,httpsUrl' ||
        !validName(config.certificatePath) || !['.pem', '.crt', '.cer'].includes(extname(config.certificatePath).toLowerCase()) ||
        typeof config.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(config.expectedSha256) ||
        typeof config.httpsUrl !== 'string' || typeof now !== 'function') throw new Error('unavailable')
    const url = new URL(config.httpsUrl)
    if (url.protocol !== 'https:' || url.origin !== config.httpsUrl || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash ||
        !Array.isArray(trustedListeners) || !trustedListeners.some(listener =>
          listener.protocol === 'https' && listener.origins.includes(config.httpsUrl))) throw new Error('unavailable')
    const allowed = new Set(trustedListeners.flatMap(listener => listener.origins))
    const { certificatePath: path, expectedSha256, httpsUrl } = config
    const first = await withProtectedFile(path, maxCertificateBytes, readCertificatePem)
    validateCertificate(first.value, expectedSha256, now())
    let invalidated = false
    let pending
    let readers = 0
    return {
      status: 200,
      allowed: origin => allowed.has(origin),
      async read() {
        if (invalidated || readers >= maxCertificateReaders) throw new Error('unavailable')
        readers++
        try {
          // A batch is shared only while it is being read and validated; once
          // settled the next request repeats all file and certificate checks.
          if (!pending) {
            const batch = (async () => {
              try {
                const current = await withProtectedFile(path, maxCertificateBytes, readCertificatePem, first.inspection)
                return validateCertificate(current.value, expectedSha256, now())
              } catch { invalidated = true; throw new Error('unavailable') }
            })()
            pending = batch
            void batch.then(() => { if (pending === batch) pending = undefined },
              () => { if (pending === batch) pending = undefined })
          }
          const { der, fingerprint, validFrom, validTo } = await pending
          const time = now()
          if (invalidated || !Number.isFinite(time) || time < validFrom || time >= validTo) throw new Error('unavailable')
          return { der: Buffer.from(der), fingerprint, httpsUrl }
        } catch { invalidated = true; throw new Error('unavailable') }
        finally { readers-- }
      },
    }
  } catch { return { status: 503 } }
}

export async function installPublicCertificateRoutes(host, config, trustedListeners, respond, options) {
  const source = await createPublicCertificate(config, trustedListeners, options)
  const remove = []
  const add = (path, method, handler) => remove.push(host.registerSystemRoute(path, { method, public: true }, handler))
  const fail = status => respond(status, { error: status === 404 ? 'not_found' : 'https_certificate_unavailable' }, headers)
  const handle = path => async (request, { trustedOrigin }) => {
    if (request.url !== path || !trustedOrigin) return fail(404)
    if (source.status !== 200) return fail(source.status)
    if (!source.allowed(trustedOrigin)) return fail(404)
    try {
      const { der, fingerprint, httpsUrl } = await source.read()
      return path === infoPath
        ? respond(200, { downloadUrl: certificatePath, fingerprint, httpsUrl }, headers)
        : respond(200, der, { ...headers, 'Content-Type': 'application/pkix-cert',
          'Content-Length': String(der.byteLength), 'Content-Disposition': 'attachment; filename="cordiss-root-ca.cer"' })
    } catch { return fail(503) }
  }
  try {
    add(infoPath, 'GET', handle(infoPath))
    for (const method of ['GET', 'HEAD']) add(certificatePath, method, handle(certificatePath))
  } catch (error) { for (const undo of remove.reverse()) undo(); throw error }
  return () => { for (const undo of remove.reverse()) undo() }
}
