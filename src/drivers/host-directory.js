import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const helperSource = fileURLToPath(new URL('./host-directory.c', import.meta.url))
const listingLimit = 2 * 1024 * 1024
export const HOST_FILE_TRANSFER_LIMIT = 16 * 1024 * 1024
const maxActiveOperations = 4
const listingTimeoutMs = 5_000
const fileTimeoutMs = 15_000
const killGraceMs = 1_000
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const helperErrors = {
  1: 'not_found',
  2: 'invalid_input',
  3: 'too_many_entries',
  4: 'forbidden',
  5: 'conflict',
  6: 'too_large',
}

export class HostDirectoryError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function parseEntries(output) {
  const metadataEnd = output.indexOf(0)
  const heading = output.subarray(0, metadataEnd).toString('ascii')
  if (metadataEnd === -1 || !/^c\t[01]$/.test(heading)) throw new HostDirectoryError('unavailable')
  const canWrite = heading.endsWith('1')
  const entries = []

  for (let offset = metadataEnd + 1; offset < output.length;) {
    const end = output.indexOf(0, offset)
    if (end === -1) throw new HostDirectoryError('unavailable')
    const record = output.subarray(offset, end)
    offset = end + 1
    let value
    try { value = utf8.decode(record) } catch { continue }
    const match = /^([df])\t(-?\d+)\t(\d+)\t([0-3])\t([\s\S]+)$/.exec(value)
    if (!match) throw new HostDirectoryError('unavailable')
    const [, type, modified, bytes, bits, name] = match
    const updated = new Date(Number(modified) * 1000)
    const size = Number(bytes)
    if (!Number.isFinite(updated.valueOf()) || !Number.isSafeInteger(size)) continue
    const download = bits === '1' || bits === '3'
    const mutate = bits === '2' || bits === '3'
    entries.push({
      name,
      kind: type === 'd' ? 'directory' : 'file',
      size,
      updatedAt: updated.toISOString(),
      capabilities: { download, rename: mutate, delete: mutate },
    })
  }
  return { entries, capabilities: { mkdir: canWrite, upload: canWrite } }
}

function runHelper(binary, root, args, { signal, input, outputLimit, outputError }) {
  return new Promise((resolve, reject) => {
    let child
    const uploads = input !== undefined
    try {
      child = spawn(binary, args, {
        env: {},
        stdio: [uploads ? 'pipe' : 'ignore', 'pipe', 'ignore', root.fd],
        signal,
        killSignal: uploads ? 'SIGTERM' : 'SIGKILL',
      })
    } catch {
      reject(new HostDirectoryError('unavailable'))
      return
    }

    let killTimer
    if (uploads) {
      function forceCancel() {
        killTimer = setTimeout(() => child.kill('SIGKILL'), killGraceMs)
        killTimer.unref()
      }
      if (signal.aborted) forceCancel()
      else signal.addEventListener('abort', forceCancel, { once: true })
      child.once('close', () => {
        clearTimeout(killTimer)
        signal.removeEventListener('abort', forceCancel)
      })
      // The native process may reject a destination before consuming stdin.
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }

    const chunks = []
    let length = 0
    let failure
    const failed = () => { failure ??= new HostDirectoryError('unavailable') }
    child.once('error', failed)
    child.stdout.once('error', failed)
    child.stdout.on('data', chunk => {
      if (failure) return
      length += chunk.length
      if (length > outputLimit) {
        failure = new HostDirectoryError(outputError)
        child.kill(uploads ? 'SIGTERM' : 'SIGKILL')
      } else {
        chunks.push(chunk)
      }
    })
    child.once('close', code => {
      if (failure) return reject(failure)
      if (code !== 0) return reject(new HostDirectoryError(helperErrors[code] ?? 'unavailable'))
      resolve(Buffer.concat(chunks, length))
    })
  })
}

// Only trusted startup configuration supplies absolute paths. Browser
// operations use an inherited root descriptor and walk components one at a
// time, excluding symbolic links and other mounts.
export async function openHostDirectories(locations) {
  const handles = new Map()
  const active = new Set()
  const closing = new AbortController()
  let directory
  let binary
  let cleanup

  function close() {
    cleanup ??= (async () => {
      closing.abort()
      await Promise.allSettled(active)
      try {
        await Promise.all([...handles.values()].map(handle => handle.close()))
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    })()
    return cleanup
  }

  try {
    if (locations.length) {
      if (process.platform !== 'darwin' && process.platform !== 'linux') {
        throw new Error('Host file browsing requires macOS or Linux')
      }
      for (const { id, root } of locations) {
        try {
          handles.set(id, await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW))
        } catch {
          throw new Error('Cannot open configured host files location: ' + id)
        }
      }
      directory = await mkdtemp(join(tmpdir(), 'cordiss-host-files-'))
      binary = join(directory, 'host-directory')
      try {
        await execute('/usr/bin/cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', binary, helperSource], {
          timeout: 30_000, maxBuffer: 128 * 1024,
        })
      } catch {
        throw new Error('Host file browsing requires a working C compiler at /usr/bin/cc')
      }
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }

  async function operate(locationId, args, signal, { input, outputLimit = 0, outputError = 'unavailable', timeout = fileTimeoutMs } = {}) {
    const root = handles.get(locationId)
    if (!root) throw new HostDirectoryError('not_found')
    if (closing.signal.aborted || signal?.aborted || active.size >= maxActiveOperations) {
      throw new HostDirectoryError('unavailable')
    }
    const signals = [closing.signal, AbortSignal.timeout(timeout)]
    if (signal) signals.push(signal)
    const operation = runHelper(binary, root, args, { signal: AbortSignal.any(signals), input, outputLimit, outputError })
    active.add(operation)
    try {
      return await operation
    } finally {
      active.delete(operation)
    }
  }

  async function inspect(locationId, path, signal) {
    return parseEntries(await operate(locationId, ['list', ...path], signal, {
      outputLimit: listingLimit, outputError: 'too_many_entries', timeout: listingTimeoutMs,
    }))
  }

  return {
    async list(locationId, path, signal) {
      const { entries } = await inspect(locationId, path, signal)
      return entries.map(({ capabilities, ...entry }) => entry)
    },
    inspect,
    download(locationId, path, signal) {
      return operate(locationId, ['download', ...path], signal, {
        outputLimit: HOST_FILE_TRANSFER_LIMIT, outputError: 'too_large',
      })
    },
    async mkdir(locationId, parentPath, name, signal) {
      await operate(locationId, ['mkdir', ...parentPath, name], signal)
    },
    async move(locationId, fromPath, toParentPath, name, signal) {
      await operate(locationId, ['move', String(fromPath.length), ...fromPath, ...toParentPath, name], signal)
    },
    async remove(locationId, path, signal) {
      await operate(locationId, ['remove', ...path], signal)
    },
    async upload(locationId, parentPath, name, bytes, signal) {
      if (!Buffer.isBuffer(bytes)) throw new HostDirectoryError('invalid_input')
      if (bytes.length > HOST_FILE_TRANSFER_LIMIT) throw new HostDirectoryError('too_large')
      const staging = '.cordiss-upload-' + randomBytes(16).toString('hex')
      await operate(locationId, ['upload', staging, String(bytes.length), ...parentPath, name], signal, { input: bytes })
    },
    close,
  }
}
