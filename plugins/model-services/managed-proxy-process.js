import { constants } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { managedProxyError } from './managed-proxy-errors.js'

const problem = () => managedProxyError('managed_proxy_recovery_required', 'Managed proxy process requires inspection')

function leasePath(directory) { return join(directory, '.proxy-process') }
function processIsGone(pid) {
  try { process.kill(pid, 0); return false } catch (error) { return error?.code === 'ESRCH' }
}
async function syncDirectory(directory) {
  const handle = await open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
async function readLease(directory) {
  const path = leasePath(directory)
  let handle
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > 4096) throw new Error()
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const actual = await handle.stat()
    if (!actual.isFile() || actual.ino !== info.ino || actual.dev !== info.dev || actual.nlink !== 1) throw new Error()
    const value = JSON.parse(await handle.readFile('utf8'))
    if (value?.version !== 1 || !Number.isSafeInteger(value.pid) || value.pid < 1 ||
        typeof value.id !== 'string' || !/^[a-f0-9-]{36}$/.test(value.id) ||
        !/^[a-f0-9]{64}$/.test(value.binaryDigest ?? '')) throw new Error()
    return value
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw problem()
  } finally { await handle?.close().catch(() => {}) }
}

export async function inspectManagedProcess(directory, isGone = processIsGone) {
  const lease = await readLease(directory)
  if (!lease) return null
  return { ...lease, gone: isGone(lease.pid) }
}

// Never signal a PID recovered from disk: it may have been reused.
export async function recoverManagedProcess(directory, isGone = processIsGone) {
  const lease = await inspectManagedProcess(directory, isGone)
  if (!lease) return
  if (!lease.gone) throw problem()
  await rm(leasePath(directory))
  await syncDirectory(directory)
}

export async function recordManagedProcess(directory, value) {
  if (!Number.isSafeInteger(value.pid) || value.pid < 1 || !/^[a-f0-9-]{36}$/.test(value.id ?? '') ||
      !/^[a-f0-9]{64}$/.test(value.binaryDigest ?? '')) throw problem()
  const path = leasePath(directory)
  let handle
  try {
    handle = await open(path, 'wx', 0o600)
    await handle.writeFile(JSON.stringify({ version: 1, pid: value.pid, id: value.id, binaryDigest: value.binaryDigest }))
    await handle.sync()
  } finally { await handle?.close() }
  await syncDirectory(directory)
}

// Called only for the child object whose exit was observed in this process.
export async function releaseManagedProcess(directory, id) {
  const lease = await readLease(directory)
  if (!lease) { await syncDirectory(directory); return }
  if (lease.id !== id) throw problem()
  await rm(leasePath(directory))
  await syncDirectory(directory)
}
