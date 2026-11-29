import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, resolve } from 'node:path'

const recordKeys = ['sourceId', 'host', 'port', 'username', 'fingerprint', 'publicKey', 'subjects',
  'serverVersion', 'serverGeneration', 'serverBinaryDigest', 'sftpServerPath', 'sftpServerDigest',
  'configDigest', 'rootIdentityDigest', 'hostRootVerified', 'issuedAt', 'expiresAt', 'readOnly', 'noShell', 'noForwarding']
const invalid = () => new Error('sftp_policy_unverified')
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

async function trustedParents(path, ownerUid) {
  for (let current = dirname(path);;) {
    const entry = await lstat(current)
    if (!entry.isDirectory() || entry.isSymbolicLink() || ![0, ownerUid].includes(entry.uid) || entry.mode & 0o022) throw invalid()
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

// Read an operator-controlled public attestation, not a browser assertion.
// A stale manifest cannot detect an unreported remote server change; the
// operator must replace/remove it when the independently checked policy changes.
export function createSftpPolicyFileVerifier(path, { ownerUid = 0, now = Date.now } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || !Number.isInteger(ownerUid) || ownerUid < 0 ||
      typeof constants.O_NOFOLLOW !== 'number' || typeof now !== 'function') throw invalid()
  return async (source, signal) => {
    signal?.throwIfAborted()
    await trustedParents(path, ownerUid)
    const named = await lstat(path)
    if (!named.isFile() || named.isSymbolicLink()) throw invalid()
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.nlink !== 1 || before.dev !== named.dev || before.ino !== named.ino || before.uid !== ownerUid ||
          before.mode & 0o022 || before.size < 2 || before.size > 256 * 1024) throw invalid()
      const data = await handle.readFile()
      const after = await handle.stat()
      const current = await lstat(path)
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino ||
          before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw invalid()
      signal?.throwIfAborted()
      const manifest = JSON.parse(data.toString('utf8'))
      if (!plain(manifest) || Object.keys(manifest).sort().join(',') !== 'records,version' || manifest.version !== 1 ||
          !Array.isArray(manifest.records) || manifest.records.length > 128) throw invalid()
      const matches = manifest.records.filter(record => record?.sourceId === source.id)
      if (matches.length !== 1) throw invalid()
      const row = matches[0]
      if (!plain(row) || Object.keys(row).sort().join(',') !== [...recordKeys].sort().join(',') ||
          row.host !== source.host || row.port !== source.port || row.username !== source.username ||
          row.fingerprint !== source.fingerprint || row.publicKey !== source.publicKey ||
          !Array.isArray(row.subjects) || JSON.stringify([...row.subjects].sort()) !== JSON.stringify([...source.subjects].sort()) ||
          typeof row.serverVersion !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.serverVersion) ||
          typeof row.serverGeneration !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(row.serverGeneration) ||
          typeof row.serverBinaryDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.serverBinaryDigest) ||
          typeof row.sftpServerPath !== 'string' || !row.sftpServerPath.startsWith('/') || row.sftpServerPath.length > 1024 ||
          /[\p{Cc}\p{Cs}]/u.test(row.sftpServerPath) ||
          typeof row.sftpServerDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.sftpServerDigest) ||
          typeof row.configDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.configDigest) ||
          typeof row.rootIdentityDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.rootIdentityDigest) || row.hostRootVerified !== true ||
          row.readOnly !== true || row.noShell !== true || row.noForwarding !== true) throw invalid()
      // A present, explicit null means no fixed expiry; missing or malformed
      // values still fail the strict record shape or date validation.
      const issued = Date.parse(row.issuedAt), expires = row.expiresAt === null ? null : Date.parse(row.expiresAt), currentTime = now()
      if (!Number.isFinite(issued) || !Number.isFinite(currentTime) || issued > currentTime ||
          (expires !== null && (!Number.isFinite(expires) || expires <= issued))) throw invalid()
      if (expires !== null && expires <= currentTime) throw Object.assign(new Error('sftp_policy_expired'), { code: 'sftp_policy_expired' })
      const canonical = Object.fromEntries(recordKeys.map(key => [key, key === 'subjects' ? [...row.subjects].sort() : row[key]]))
      return { allowed: true, stamp: createHash('sha256').update(JSON.stringify(canonical)).digest('hex') }
    } finally { await handle.close() }
  }
}
