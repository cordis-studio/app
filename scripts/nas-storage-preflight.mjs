import { constants } from 'node:fs'
import { access, lstat, open, readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const storagePath = '/data/storage'
const mountInfoPath = '/proc/self/mountinfo'
const timeoutMs = 5_000
const mountEscapes = { '040': ' ', '011': '\t', '012': '\n', '134': '\\' }
const messages = {
  identity: 'The container must run as UID 1000.',
  mount_info: 'Cannot inspect the container storage mount.',
  mount_missing: 'The storage path is not a unique, writable fuse.cfs mount.',
  mount_changed: 'The storage mount changed during the startup check.',
  directory: 'The storage directory must belong to UID 1000 with mode 0700.',
  inaccessible: 'The storage directory cannot be safely opened for reading and writing.',
  timeout: 'The storage startup check timed out.',
}

export class PreflightError extends Error {
  constructor(code) {
    super(messages[code])
    this.name = 'PreflightError'
    this.code = code
  }
}

function mountRecord(text) {
  if (typeof text !== 'string') throw new PreflightError('mount_info')
  const matches = []
  for (const line of text.split('\n')) {
    if (!line) continue
    const separator = line.indexOf(' - ')
    if (separator < 0) throw new PreflightError('mount_info')
    const left = line.slice(0, separator).split(' ')
    const right = line.slice(separator + 3).split(' ')
    if (left.length < 6 || right.length < 3 || !/^[0-9]+$/.test(left[0])) {
      throw new PreflightError('mount_info')
    }
    const path = left[4].replace(/\\(040|011|012|134)/g, (_, code) => mountEscapes[code])
    if (path === storagePath) matches.push({ line, id: left[0], mount: left[5], type: right[0], superblock: right[2] })
  }
  if (matches.length !== 1 || matches[0].type !== 'fuse.cfs' ||
      !matches[0].mount.split(',').includes('rw') ||
      !matches[0].superblock.split(',').includes('rw')) {
    throw new PreflightError('mount_missing')
  }
  return matches[0]
}

async function inspect({
  read = readFile, openDirectory = open, statPath = lstat, checkAccess = access,
  uid = process.getuid?.(), effectiveUid = process.geteuid?.(),
} = {}) {
  if (uid !== 1000 || effectiveUid !== 1000) throw new PreflightError('identity')

  let first
  try {
    first = mountRecord(await read(mountInfoPath, 'utf8'))
  } catch (error) {
    throw error instanceof PreflightError ? error : new PreflightError('mount_info')
  }

  let handle
  try {
    handle = await openDirectory(storagePath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const opened = await handle.stat({ bigint: true })
    const path = await statPath(storagePath, { bigint: true })
    if (!opened.isDirectory() || !path.isDirectory() ||
        opened.dev !== path.dev || opened.ino !== path.ino) throw new PreflightError('mount_changed')
    if (opened.uid !== 1000n || path.uid !== 1000n ||
        (opened.mode & 0o7777n) !== 0o700n || (path.mode & 0o7777n) !== 0o700n) {
      throw new PreflightError('directory')
    }
    await checkAccess(storagePath, constants.R_OK | constants.W_OK | constants.X_OK)
    const fdinfo = await read(`/proc/self/fdinfo/${handle.fd}`, 'utf8')
    const id = /^mnt_id:[ \t]+([0-9]+)[ \t]*$/m.exec(fdinfo)?.[1]
    if (!id || id !== first.id) throw new PreflightError('mount_changed')
    const last = mountRecord(await read(mountInfoPath, 'utf8'))
    const current = await statPath(storagePath, { bigint: true })
    if (last.line !== first.line || !current.isDirectory() ||
        current.dev !== opened.dev || current.ino !== opened.ino) throw new PreflightError('mount_changed')
  } catch (error) {
    throw error instanceof PreflightError ? error : new PreflightError('inaccessible')
  } finally {
    try {
      await handle?.close()
    } catch {
      throw new PreflightError('inaccessible')
    }
  }
}

export async function checkStorage(options = {}, deadlineMs = timeoutMs) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2_147_483_647) {
    throw new TypeError('Invalid preflight deadline')
  }
  let timer
  try {
    await Promise.race([
      inspect(options),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new PreflightError('timeout')), deadlineMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function bootstrap({
  check = checkStorage,
  load = () => import('/app/src/main.js'),
} = {}) {
  await check()
  return load()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await bootstrap()
  } catch (error) {
    if (!(error instanceof PreflightError)) throw error
    console.error(`CordisS storage preflight failed (${error.code}): ${error.message}`)
    process.exit(1)
  }
}
