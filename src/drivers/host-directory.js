import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const helperSource = fileURLToPath(new URL('./host-directory.c', import.meta.url))
const listingLimit = 2 * 1024 * 1024
export const HOST_FILE_TRANSFER_LIMIT = 16 * 1024 * 1024
// The wire length is a JavaScript Number, so it must remain exactly representable.
export const HOST_FILE_STREAM_TRANSFER_LIMIT = Number.MAX_SAFE_INTEGER
export const HOST_FILE_STREAM_CONTRACT_VERSION = 1
export const HOST_FILE_MAX_STREAM_UPLOADS = 2
export const HOST_FILE_MAX_STREAM_DOWNLOADS = 2
export const HOST_FILE_MAX_STREAM_TRANSFERS = 3
const legacyTransferLimit = HOST_FILE_TRANSFER_LIMIT
const maxActiveOperations = 4
const listingTimeoutMs = 5_000
const fileTimeoutMs = 15_000
const killGraceMs = 1_000
const streamIdleMs = 60_000
const streamChunkBytes = 64 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const helperErrors = {
  1: 'not_found',
  2: 'invalid_input',
  3: 'too_many_entries',
  4: 'forbidden',
  5: 'conflict',
  6: 'too_large',
  8: 'insufficient_space',
  9: 'cleanup_unconfirmed',
  10: 'published_cleanup_unconfirmed',
}

export class HostDirectoryError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function waitForStatus(input, cancel) {
  let buffered = '', ended = false, failure
  const queue = [], waiters = []
  function flush() {
    while (waiters.length && (queue.length || ended || failure)) {
      const waiter = waiters.shift()
      if (failure) waiter.reject(failure)
      else if (queue.length) waiter.resolve(queue.shift())
      else waiter.resolve(undefined)
    }
  }
  input.on('data', bytes => {
    buffered += bytes.toString('ascii')
    if (buffered.length > 128) {
      failure = new HostDirectoryError('unavailable'); cancel(); flush(); return
    }
    let newline
    while ((newline = buffered.indexOf('\n')) !== -1) {
      queue.push(buffered.slice(0, newline)); buffered = buffered.slice(newline + 1)
      if (queue.length > 4) { failure = new HostDirectoryError('unavailable'); cancel(); break }
    }
    flush()
  })
  input.once('error', () => { failure = new HostDirectoryError('unavailable'); flush() })
  input.once('end', () => { ended = true; if (buffered) failure = new HostDirectoryError('unavailable'); flush() })
  return () => new Promise((resolve, reject) => { waiters.push({ resolve, reject }); flush() })
}

function validStreamInput(value) {
  return value && typeof value[Symbol.asyncIterator] === 'function'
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
export async function openHostDirectories(locations, { enableStreaming = false, sharedGroupMode = false, maxOperations = maxActiveOperations } = {}) {
  if (typeof enableStreaming !== 'boolean' || typeof sharedGroupMode !== 'boolean' ||
      !Number.isSafeInteger(maxOperations) || maxOperations < 1 || maxOperations > 32) throw new TypeError('Invalid host file options')
  const handles = new Map()
  const active = new Set()
  const closing = new AbortController()
  let directory
  let binary
  let cleanup
  let streamSupported = false
  let activeUploads = 0
  let activeDownloads = 0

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
      const helperTemp = process.env.CORDISS_HOST_FILES_HELPER_TMPDIR
      if (helperTemp !== undefined && (!isAbsolute(helperTemp) || /[\u0000-\u001f\u007f]/u.test(helperTemp))) {
        throw new Error('Invalid host file helper temporary directory')
      }
      directory = await mkdtemp(join(helperTemp ?? tmpdir(), 'cordiss-host-files-'))
      binary = join(directory, 'host-directory')
      try {
        await execute('/usr/bin/cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', binary, helperSource], {
          timeout: 30_000, maxBuffer: 128 * 1024,
        })
      } catch {
        throw new Error('Host file browsing requires a working C compiler and writable helper temporary directory')
      }
      if (enableStreaming) {
        try {
          const { stdout } = await execute(binary, ['stream-capabilities'], { env: {}, timeout: 5_000, maxBuffer: 64 })
          if (stdout !== '0\n' && stdout !== '1\n') throw new Error('invalid capability')
          streamSupported = stdout === '1\n'
        } catch { throw new Error('Host file helper capability unavailable') }
      }
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }

  async function operate(locationId, args, signal, { input, outputLimit = 0, outputError = 'unavailable', timeout = fileTimeoutMs } = {}) {
    const root = handles.get(locationId)
    if (!root) throw new HostDirectoryError('not_found')
    if (closing.signal.aborted || signal?.aborted || active.size >= maxOperations) {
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
    return parseEntries(await operate(locationId, [streamSupported ? 'list-stream' : 'list', ...path], signal, {
      outputLimit: listingLimit, outputError: 'too_many_entries', timeout: listingTimeoutMs,
    }))
  }

  function beginTransfer(locationId, kind, args, signal) {
    const root = handles.get(locationId)
    if (!root) throw new HostDirectoryError('not_found')
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new HostDirectoryError('invalid_input')
    if (closing.signal.aborted || signal?.aborted) throw new HostDirectoryError('aborted')
    if (!streamSupported || active.size >= maxOperations ||
        activeUploads + activeDownloads >= HOST_FILE_MAX_STREAM_TRANSFERS ||
        kind === 'upload' && activeUploads >= HOST_FILE_MAX_STREAM_UPLOADS ||
        kind === 'download' && activeDownloads >= HOST_FILE_MAX_STREAM_DOWNLOADS) {
      throw new HostDirectoryError('unavailable')
    }
    const lifetime = Promise.withResolvers(), cancellation = new AbortController()
    if (kind === 'upload') activeUploads++; else activeDownloads++
    active.add(lifetime.promise)
    let child
    try {
      child = spawn(binary, args, { env: {}, stdio: [kind === 'upload' ? 'pipe' : 'ignore',
        kind === 'download' ? 'pipe' : 'ignore', 'ignore', root.fd, 'pipe', kind === 'upload' ? 'pipe' : 'ignore'] })
    } catch {
      active.delete(lifetime.promise); if (kind === 'upload') activeUploads--; else activeDownloads--
      lifetime.resolve(); throw new HostDirectoryError('unavailable')
    }
    let released = false, stopReason, killTimer, idleTimer, exitedValue, committed = false
    let spawnError
    const exited = new Promise(resolve => {
      child.once('error', error => { spawnError = error })
      child.once('close', (code, termination) => {
        exitedValue = { code, termination, spawnError }
        clearTimeout(killTimer)
        resolve(exitedValue)
      })
    })
    child.stdin?.on('error', () => {})
    child.stdout?.on('error', () => {})
    child.stdio[5]?.on('error', () => {})
    function stop(reason = 'aborted') {
      if (stopReason) return
      stopReason = reason
      cancellation.abort(reason)
      if (exitedValue) return
      child.stdin?.destroy()
      if (!committed) child.stdio[5]?.end('A')
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), killGraceMs)
      killTimer.unref()
    }
    function touch() {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => stop('aborted'), streamIdleMs)
      idleTimer.unref()
    }
    const onAbort = () => stop('aborted')
    closing.signal.addEventListener('abort', onAbort, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (closing.signal.aborted || signal?.aborted) onAbort()
    touch()
    const nextStatus = waitForStatus(child.stdio[4], () => stop('unavailable'))
    async function wait(promise) {
      return new Promise((resolve, reject) => {
        let settled = false
        function finish(fn, value) {
          if (settled) return
          settled = true
          cancellation.signal.removeEventListener('abort', onStop)
          child.removeListener('close', onClose)
          fn(value)
        }
        function onStop() { finish(reject, new HostDirectoryError(cancellation.signal.reason ?? 'aborted')) }
        function onClose(code) { finish(reject, new HostDirectoryError(helperErrors[code] ?? 'unavailable')) }
        cancellation.signal.addEventListener('abort', onStop, { once: true })
        child.once('close', onClose)
        Promise.resolve(promise).then(value => finish(resolve, value), error => finish(reject, error))
        if (cancellation.signal.aborted) onStop()
        else if (exitedValue) queueMicrotask(() => onClose(exitedValue.code))
      })
    }
    function release() {
      if (released) return
      released = true
      clearTimeout(idleTimer); clearTimeout(killTimer)
      closing.signal.removeEventListener('abort', onAbort); signal?.removeEventListener('abort', onAbort)
      active.delete(lifetime.promise)
      if (kind === 'upload') activeUploads--; else activeDownloads--
      lifetime.resolve()
    }
    if (kind === 'upload') exited.then(release)
    function markCommit() { committed = true }
    return { child, exited, nextStatus, wait, stop, touch, release, markCommit,
      signal: cancellation.signal,
      get stopped() { return stopReason }, get exitedValue() { return exitedValue } }
  }

  async function cleanupStoppedUpload(operation) {
    operation.stop()
    const result = await operation.exited
    operation.release()
    // SIGTERM can terminate only before the helper installs its handler;
    // installation precedes staging creation. Other signals may leave staging.
    if (result.code === 9 || (result.termination && result.termination !== 'SIGTERM') || result.spawnError) {
      throw new HostDirectoryError('cleanup_unconfirmed')
    }
    if (result.code === 10) throw new HostDirectoryError('published_cleanup_unconfirmed')
    return result
  }

  async function stopUpload(operation, fallback) {
    const result = await cleanupStoppedUpload(operation)
    if (result.code === 8) throw new HostDirectoryError('insufficient_space')
    throw new HostDirectoryError(fallback)
  }

  async function stageUpload(locationId, parent, name, { size, body, signal } = {}) {
    if (!Array.isArray(parent) || typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0 ||
        !validStreamInput(body)) throw new HostDirectoryError('invalid_input')
    if (size > HOST_FILE_STREAM_TRANSFER_LIMIT) throw new HostDirectoryError('too_large')
    const staging = '.cordiss-upload-' + randomBytes(16).toString('hex')
    const operation = beginTransfer(locationId, 'upload', [sharedGroupMode ? 'upload-stream-shared' : 'upload-stream', staging, String(size), ...parent, name], signal)
    let iterator
    let total = 0, ready = false, decision = 'pending'
    let abortPromise
    try {
      iterator = body[Symbol.asyncIterator]()
      if (!iterator || typeof iterator.next !== 'function') throw new HostDirectoryError('invalid_input')
      while (true) {
        const part = await operation.wait(iterator.next())
        if (!part || typeof part !== 'object') throw new HostDirectoryError('invalid_input')
        if (part.done) break
        if (!(part.value instanceof Uint8Array) || part.value.byteLength > size - total) throw new HostDirectoryError('invalid_input')
        total += part.value.byteLength
        for (let offset = 0; offset < part.value.byteLength; offset += streamChunkBytes) {
          const chunk = part.value.subarray(offset, offset + streamChunkBytes)
          await operation.wait(new Promise((resolve, reject) => operation.child.stdin.write(chunk, error => error ? reject(error) : resolve())))
          operation.touch()
        }
      }
      if (total !== size) throw new HostDirectoryError('invalid_input')
      await operation.wait(new Promise((resolve, reject) => operation.child.stdin.end(error => error ? reject(error) : resolve())))
      const status = await operation.wait(operation.nextStatus())
      if (status !== 'R') throw new HostDirectoryError('unavailable')
      ready = true
    } catch (error) {
      try { const returned = iterator?.return?.(); Promise.resolve(returned).catch(() => {}) } catch {}
      return stopUpload(operation, error instanceof HostDirectoryError ? error.code : 'unavailable')
    }
    if (!ready) return stopUpload(operation, 'unavailable')
    return Object.freeze({
      async commit(authorize) {
        if (decision !== 'pending' || typeof authorize !== 'function') throw new HostDirectoryError('invalid_input')
        decision = 'authorizing'
        let allowed = false
        try { allowed = await operation.wait(Promise.resolve().then(authorize)) === true } catch {}
        if (decision !== 'authorizing') {
          if (abortPromise) await abortPromise
          throw new HostDirectoryError('aborted')
        }
        if (!allowed || operation.stopped) {
          const reason = operation.stopped ? 'aborted' : 'forbidden'
          decision = 'aborting'
          abortPromise = (async () => { await cleanupStoppedUpload(operation); decision = 'aborted' })()
          await abortPromise
          throw new HostDirectoryError(reason)
        }
        decision = 'sent'; operation.markCommit(); operation.touch()
        try {
          operation.child.stdio[5].end('C')
          const status = await operation.wait(operation.nextStatus())
          const result = await operation.exited
          operation.release()
          if (status !== 'D' || result.code !== 0) {
            if (result.code === 5) throw new HostDirectoryError('conflict')
            if (result.code === 10) throw new HostDirectoryError('published_cleanup_unconfirmed')
            throw new HostDirectoryError('outcome_uncertain')
          }
          decision = 'committed'
        } catch (error) {
          operation.stop('unavailable')
          const result = await operation.exited
          operation.release()
          // Helper code 4 or 5 is returned only before publication and after
          // verified staging cleanup; other post-commit failures stay uncertain.
          if (result.code === 4 || result.code === 5) {
            decision = 'aborted'; abortPromise = Promise.resolve()
            throw new HostDirectoryError(result.code === 4 ? 'forbidden' : 'conflict')
          }
          if (result.code === 10) {
            decision = 'published-uncertain'
            throw new HostDirectoryError('published_cleanup_unconfirmed')
          }
          decision = 'uncertain'
          throw new HostDirectoryError('outcome_uncertain')
        }
      },
      async abort() {
        if (decision === 'committed') return
        if (abortPromise) return abortPromise
        if (decision === 'aborted') return
        if (decision === 'uncertain') throw new HostDirectoryError('outcome_uncertain')
        if (decision === 'published-uncertain') throw new HostDirectoryError('published_cleanup_unconfirmed')
        const sent = decision === 'sent'
        decision = 'aborting'
        abortPromise = (async () => {
          if (sent) {
            operation.stop()
            const result = await operation.exited
            operation.release()
            if (result.code === 10) { decision = 'published-uncertain'; throw new HostDirectoryError('published_cleanup_unconfirmed') }
            decision = 'uncertain'
            throw new HostDirectoryError('outcome_uncertain')
          }
          await cleanupStoppedUpload(operation)
          decision = 'aborted'
        })()
        return abortPromise
      },
    })
  }

  async function openDownload(locationId, path, { signal } = {}) {
    if (!Array.isArray(path) || !path.length) throw new HostDirectoryError('invalid_input')
    const operation = beginTransfer(locationId, 'download', ['download-stream', ...path], signal)
    let size
    try {
      const status = await operation.wait(operation.nextStatus())
      if (!/^S(?:0|[1-9]\d{0,15})$/.test(status ?? '')) throw new HostDirectoryError('unavailable')
      size = Number(status.slice(1))
      if (!Number.isSafeInteger(size) || size > HOST_FILE_STREAM_TRANSFER_LIMIT) throw new HostDirectoryError('unavailable')
      if (size === 0) {
        const result = await operation.exited
        if (result.code !== 0) throw new HostDirectoryError(helperErrors[result.code] ?? 'unavailable')
      }
    } catch (error) {
      operation.stop('unavailable')
      const result = await operation.exited
      operation.release()
      if (operation.stopped === 'aborted') throw new HostDirectoryError('aborted')
      throw error instanceof HostDirectoryError ? error : new HostDirectoryError(helperErrors[result.code] ?? 'unavailable')
    }
    let delivered = false
    const completion = Promise.withResolvers()
    // Consumers can attach later; avoid an unhandled rejection on cancellation.
    completion.promise.catch(() => {})
    async function* chunks() {
      let previous, count = 0
      try {
        for await (const value of operation.child.stdout) {
          const chunk = Buffer.from(value)
          count += chunk.length
          if (count > size) throw new HostDirectoryError('unavailable')
          operation.touch()
          if (previous) yield previous
          previous = chunk
        }
        const result = await operation.exited
        if (operation.stopped) throw new HostDirectoryError('aborted')
        if (result.code !== 0 || count !== size) throw new HostDirectoryError(helperErrors[result.code] ?? 'unavailable')
        if (previous) yield previous
        delivered = true
      } finally {
        if (!delivered && !operation.exitedValue) operation.stop()
      }
    }
    const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: streamChunkBytes })
    let settled = false, cancelPromise
    const abortStream = () => { if (!settled) stream.destroy(new HostDirectoryError('aborted')) }
    operation.signal.addEventListener('abort', abortStream, { once: true })
    function removeAbort() { operation.signal.removeEventListener('abort', abortStream) }
    stream.once('end', () => { settled = true; removeAbort(); operation.release(); completion.resolve() })
    stream.once('error', error => {
      settled = true; removeAbort(); operation.stop()
      operation.exited.then(operation.release)
      completion.reject(error instanceof HostDirectoryError ? error : new HostDirectoryError('unavailable'))
    })
    stream.once('close', () => {
      if (settled) return
      settled = true; removeAbort(); operation.stop()
      operation.exited.then(operation.release)
      completion.reject(new HostDirectoryError('aborted'))
    })
    async function cancel() {
      if (!cancelPromise) cancelPromise = (async () => {
        if (!settled) { operation.stop(); stream.destroy(new HostDirectoryError('aborted')) }
        await operation.exited
        operation.release()
      })()
      return cancelPromise
    }
    if (operation.signal.aborted) abortStream()
    if (size === 0) stream.resume()
    return Object.freeze({ size, stream, completed: completion.promise, cancel })
  }

  return {
    streamCapabilities: Object.freeze({ supported: streamSupported,
      maxFileBytes: streamSupported ? HOST_FILE_STREAM_TRANSFER_LIMIT : legacyTransferLimit,
      sizeLimitKind: streamSupported ? 'protocol' : 'legacy',
      maxUploads: streamSupported ? HOST_FILE_MAX_STREAM_UPLOADS : 0,
      maxDownloads: streamSupported ? HOST_FILE_MAX_STREAM_DOWNLOADS : 0,
      maxTransfers: streamSupported ? HOST_FILE_MAX_STREAM_TRANSFERS : 0 }),
    stageUpload,
    openDownload,
    async photoList(locationId, path, cursor = 0, signal) {
      if (!Array.isArray(path) || !Number.isSafeInteger(cursor) || cursor < 0) throw new HostDirectoryError('invalid_input')
      const output = await operate(locationId, ['photo-list', String(cursor), ...path], signal, {
        outputLimit: listingLimit, outputError: 'too_many_entries', timeout: listingTimeoutMs,
      })
      if (output.at(-1) !== 0) throw new HostDirectoryError('unavailable')
      const start = output.lastIndexOf(0, output.length - 2) + 1
      const meta = output.subarray(start, -1).toString('ascii').split('\t')
      if (meta.length !== 11 || meta[0] !== 'v' || !['0', '1'].includes(meta[1]) ||
          !/^\d+$/.test(meta[2]) || !Number.isSafeInteger(Number(meta[2])) || !['0', '1'].includes(meta[3]) ||
          meta.slice(4).some(value => !/^-?\d+$/.test(value))) throw new HostDirectoryError('unavailable')
      const { entries } = parseEntries(output.subarray(0, start))
      return { entries: entries.map(({ capabilities, ...entry }) => entry),
        nextCursor: meta[1] === '1' ? String(Number(meta[2])) : null,
        ...(meta[3] === '1' && { directoryVersion: JSON.stringify(meta.slice(4)) }) }
    },
    async photoInfo(locationId, path, signal) {
      if (!Array.isArray(path) || !path.length) throw new HostDirectoryError('invalid_input')
      const output = (await operate(locationId, ['photo-info', ...path], signal, { outputLimit: 512 })).toString('ascii')
      const match = /^(\d+)\t(-?\d+)\t([0-9_-]+)\n$/.exec(output)
      if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isFinite(new Date(Number(match[2]) * 1000).valueOf())) {
        throw new HostDirectoryError('unavailable')
      }
      return { size: Number(match[1]), updatedAt: new Date(Number(match[2]) * 1000).toISOString(), fingerprint: match[3] }
    },
    async photoRead(locationId, path, fingerprint, offset, length, signal) {
      if (!Array.isArray(path) || !path.length || typeof fingerprint !== 'string' || !/^[0-9_-]{1,255}$/.test(fingerprint) ||
          !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > 65536) {
        throw new HostDirectoryError('invalid_input')
      }
      const result = await operate(locationId, ['photo-read', fingerprint, String(offset), String(length), ...path], signal, {
        outputLimit: length, outputError: 'unavailable',
      })
      if (result.length !== length) throw new HostDirectoryError('unavailable')
      return result
    },
    async list(locationId, path, signal) {
      const { entries } = await inspect(locationId, path, signal)
      return entries.map(({ capabilities, ...entry }) => entry)
    },
    inspect,
    download(locationId, path, signal) {
      return operate(locationId, ['download', ...path], signal, {
        outputLimit: legacyTransferLimit, outputError: 'too_large',
      })
    },
    async mkdir(locationId, parentPath, name, signal) {
      await operate(locationId, [sharedGroupMode ? 'mkdir-shared' : 'mkdir', ...parentPath, name], signal)
    },
    async move(locationId, fromPath, toParentPath, name, signal) {
      await operate(locationId, ['move', String(fromPath.length), ...fromPath, ...toParentPath, name], signal)
    },
    async remove(locationId, path, signal) {
      await operate(locationId, ['remove', ...path], signal)
    },
    async upload(locationId, parentPath, name, bytes, signal) {
      if (!Buffer.isBuffer(bytes)) throw new HostDirectoryError('invalid_input')
      if (bytes.length > legacyTransferLimit) throw new HostDirectoryError('too_large')
      const staging = '.cordiss-upload-' + randomBytes(16).toString('hex')
      await operate(locationId, [sharedGroupMode ? 'upload-shared' : 'upload', staging, String(bytes.length), ...parentPath, name], signal, { input: bytes })
    },
    close,
  }
}
