import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants, renameSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ServiceError } from './access.js'

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const privateMode = 0o700

export async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: privateMode })
  const info = await lstat(path)
  if (!info.isDirectory() ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
      (info.mode & 0o077) !== 0) {
    throw new ServiceError('unavailable')
  }
}

export async function unlinkIfExists(path) {
  try {
    await unlink(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const writerLockName = '.cordiss-writer.lock'
const markerMagic = 'CordisS kernel writer lease v2 '
const writerMarker = /^writer-([1-9][0-9]*)-([0-9a-f-]+)\.lease$/
// Retain the open file description even if a caller loses its lease reference
// after a failed shutdown. Only successful explicit close removes the entry.
const activeStores = new Map()

// The child and parent share one open file description. A successful flock on
// child fd 3 remains held by the parent after the short-lived child exits and
// is automatically released when the parent's last duplicate closes. Unlike
// POSIX record locks, opening and closing another fd in this process cannot
// silently release this lock. Never unlink or replace the fixed lock file.
async function flockExclusive(fd) {
  let command, args
  if (process.platform === 'linux') {
    command = '/usr/bin/flock'
    args = ['--nonblock', '3']
  } else if (process.platform === 'darwin') {
    command = '/usr/bin/python3'
    args = ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)']
  } else {
    throw new ServiceError('unavailable')
  }
  await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'ignore', fd] })
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolvePromise()
      else reject(new ServiceError('unavailable'))
    })
  })
}

async function openKernelWriterLock(root) {
  const path = join(root, writerLockName)
  const handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const info = await handle.stat({ bigint: true })
    const entry = await lstat(path, { bigint: true })
    if (!info.isFile() || !entry.isFile() || info.nlink !== 1n || entry.nlink !== 1n ||
        info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n ||
        info.dev !== entry.dev || info.ino !== entry.ino) throw new ServiceError('unavailable')
    await flockExclusive(handle.fd)
    const lockedEntry = await lstat(path, { bigint: true })
    if (!lockedEntry.isFile() || lockedEntry.nlink !== 1n ||
        lockedEntry.dev !== info.dev || lockedEntry.ino !== info.ino) throw new ServiceError('unavailable')
    return { handle, identity: `${info.dev}:${info.ino}` }
  } catch (error) {
    try { await handle.close() } catch { activeStores.set(root, { handle }) }
    throw error
  }
}

async function markerKind(path, identity) {
  let handle
  try { handle = await open(path, fileFlags) } catch (error) {
    if (error.code === 'ENOENT') return 'gone'
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) return 'invalid'
    if (info.size === 0) return 'legacy'
    if (info.size > 160) return 'invalid'
    const text = await handle.readFile('utf8')
    const match = /^CordisS kernel writer lease v2 ([0-9]+:[0-9]+)\n$/.exec(text)
    if (!match) return 'invalid'
    return match[1] === identity ? 'v2' : 'foreign-v2'
  } finally {
    await handle.close()
  }
}

async function publishMarker(root, identity) {
  const id = randomUUID()
  const target = join(root, `writer-${process.pid}-${id}.lease`)
  const temporary = join(root, `.writer-${id}.tmp`)
  let handle
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(`${markerMagic}${identity}\n`)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, target)
    return target
  } catch (error) {
    await handle?.close().catch(() => {})
    await unlinkIfExists(temporary).catch(() => {})
    throw error
  }
}

async function claimWriter(directory, { archiveLegacy = false } = {}) {
  let root, lock, lease, reserved = false
  try {
    if (typeof directory !== 'string' || directory.length === 0 ||
        typeof process.getuid !== 'function') {
      throw new ServiceError('invalid_input')
    }
    const path = resolve(directory)
    await ensureDirectory(path)
    root = await realpath(path)
    if (activeStores.has(root)) throw new ServiceError('unavailable')
    activeStores.set(root, null)
    reserved = true
    lock = await openKernelWriterLock(root)
    activeStores.set(root, lock)
    // This legacy-shaped marker discourages an old same-namespace process.
    // Old releases do not know flock and cannot safely coexist across PID
    // namespaces: all old instances and restart managers must be stopped.
    lease = await publishMarker(root, lock.identity)
    const old = []
    for (const name of await readdir(root)) {
      if (!name.startsWith('writer-') || !name.endsWith('.lease') || join(root, name) === lease) continue
      const match = writerMarker.exec(name)
      if (!match || !uuidPattern.test(match[2])) throw new ServiceError('unavailable')
      const entry = join(root, name)
      const kind = await markerKind(entry, lock.identity)
      if (kind === 'gone') continue
      if (kind === 'v2') {
        // A v2 owner cannot still hold this same kernel lock.
        await unlinkIfExists(entry)
      } else if ((kind === 'legacy' || kind === 'foreign-v2') && archiveLegacy) {
        old.push(entry)
      } else {
        // A legacy marker has no PID-namespace identity. Never infer death.
        throw new ServiceError('unavailable')
      }
    }
    if (await markerKind(lease, lock.identity) !== 'v2') throw new ServiceError('unavailable')
    let archived = 0
    if (old.length) {
      const archive = join(root, '.cordiss-legacy-writer-leases')
      await ensureDirectory(archive)
      for (const entry of old) {
        await rename(entry, join(archive, `${randomUUID()}-${entry.slice(root.length + 1)}`))
        archived++
      }
      await syncDirectory(archive)
      await syncDirectory(root)
    }
    let closing
    return {
      root,
      archived,
      close() {
        closing ??= (async () => {
          try { await unlinkIfExists(lease) } catch { throw new ServiceError('io_error') }
          finally {
            await lock.handle.close()
            activeStores.delete(root)
          }
        })()
        return closing
      },
    }
  } catch (error) {
    if (lease) await unlinkIfExists(lease).catch(() => {})
    if (lock) {
      try { await lock.handle.close(); activeStores.delete(root) } catch { /* Retain a possibly held lock. */ }
    } else if (reserved && activeStores.get(root) === null) activeStores.delete(root)
    if (error instanceof ServiceError) throw error
    throw new ServiceError('unavailable')
  }
}

// The fixed lock and directory must be controlled by the service account. No
// process may unlink/replace the lock while a writer is running. Network filesystems
// without proven local flock semantics are unsupported.
export function openStoreDirectory(directory) {
  return claimWriter(directory)
}

// This flag is an operator assertion, not a detector: old writers and every
// service manager which might restart them must already be stopped offline.
export async function archiveLegacyWriterLeases(directory, { allOldWritersStopped = false } = {}) {
  if (allOldWritersStopped !== true) throw new ServiceError('invalid_input')
  const entry = await lstat(directory)
  if (!entry.isDirectory()) throw new ServiceError('unavailable')
  const claim = await claimWriter(directory, { archiveLegacy: true })
  try { return { archived: claim.archived } } finally { await claim.close() }
}

export async function openRegularFile(path) {
  const handle = await open(path, fileFlags)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a private regular file')
    return { handle, info }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function readSnapshot(path) {
  let file
  try {
    file = await openRegularFile(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const snapshot = JSON.parse(await file.handle.readFile('utf8'))
    if (snapshot === null) throw new Error('Expected a non-null snapshot')
    return snapshot
  } finally {
    await file.handle.close()
  }
}

export async function syncDirectory(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function commitSnapshot(path, state, beforeCommit) {
  const parent = dirname(path)
  const temporary = join(parent, `snapshot-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(state))
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (beforeCommit) {
      let published = false
      let open = true
      try {
        await beforeCommit(() => {
          if (!open || published) throw new ServiceError('unavailable')
          // Conditional commits can validate a synchronous identity snapshot
          // and publish without yielding to another request in between.
          renameSync(temporary, path)
          published = true
        })
        if (!published) throw new ServiceError('unavailable')
      } catch (error) {
        // Once renamed, the state is visible even if a guard later fails.
        if (!published) throw error
      } finally {
        open = false
      }
    } else {
      await rename(temporary, path)
    }
  } catch (error) {
    await unlinkIfExists(temporary).catch(() => {})
    throw error
  }

  // At this point the rename is already visible. Callers must preserve its
  // dependencies even if durability cannot be confirmed.
  try {
    await syncDirectory(parent)
    return true
  } catch {
    return false
  }
}

export async function cleanupSnapshots(directory) {
  for (const name of await readdir(directory)) {
    const match = /^snapshot-(.+)\.tmp$/.exec(name)
    if (match && uuidPattern.test(match[1])) await unlinkIfExists(join(directory, name))
  }
}
