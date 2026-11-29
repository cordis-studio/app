import { createWriteStream } from 'node:fs'
import { readdir, realpath, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { ServiceError } from './access.js'
import {
  cleanupSnapshots, commitSnapshot, ensureDirectory, openRegularFile, openStoreDirectory,
  readSnapshot, syncDirectory, unlinkIfExists, uuidPattern,
} from './disk.js'

export function isObjectId(id) {
  return typeof id === 'string' && id.length === 36 && uuidPattern.test(id)
}

function sizedStream(size) {
  let bytes = 0
  const stream = new Transform({
    writableObjectMode: true,
    transform(value, encoding, done) {
      const chunk = typeof value === 'string' ? Buffer.from(value) : value
      if (!(chunk instanceof Uint8Array)) return done(new ServiceError('invalid_input'))
      if (chunk.length > Number.MAX_SAFE_INTEGER - bytes ||
          size !== undefined && chunk.length > size - bytes) return done(new ServiceError('size_mismatch'))
      bytes += chunk.length
      done(null, chunk)
    },
    flush(done) {
      done(size === undefined || bytes === size ? undefined : new ServiceError('size_mismatch'))
    },
  })
  return { stream, bytes: () => bytes }
}

async function writeStaged(body, path, size, signal) {
  const source = body instanceof Readable ? body : Readable.from(body)
  const measured = sizedStream(size)
  const input = measured.stream
  const fail = () => input.destroy(new ServiceError('io_error'))
  const onClose = () => {
    source.removeListener('error', fail)
    if (!source.readableEnded) fail()
  }
  source.on('error', fail)
  source.once('close', onClose)
  try {
    const writer = createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true })
    const writing = pipeline(input, writer, { signal })
    if (source.readableEnded) input.end()
    else if (source.destroyed) fail()
    else source.pipe(input)
    await writing
    return measured.bytes()
  } finally {
    // A caller-owned iterator can remain blocked in next() after its stream is
    // destroyed. Detach it without keeping any destination file open.
    source.unpipe(input)
    source.destroy()
  }
}

function wrapDownload(source) {
  const iterator = source[Symbol.asyncIterator]()
  const stream = new Readable({
    read() {
      iterator.next().then(
        ({ done, value }) => { this.push(done ? null : value) },
        () => { this.destroy(new ServiceError('io_error')) },
      )
    },
    destroy(error, done) {
      source.destroy()
      done(error)
    },
  })
  source.once('error', () => stream.destroy(new ServiceError('io_error')))
  return stream
}

export async function openLocalStorage(directory, preparedLease) {
  const lease = preparedLease ?? await openStoreDirectory(directory)
  if (preparedLease && lease.root !== await realpath(directory)) throw new ServiceError('unavailable')
  const { root } = lease
  const blobs = join(root, 'blobs')
  const staging = join(root, 'staging')
  const snapshotPath = join(root, 'inventory.json')

  try {
    await ensureDirectory(blobs)
    await ensureDirectory(staging)
    const { dev } = await stat(root)
    if ((await stat(blobs)).dev !== dev || (await stat(staging)).dev !== dev) {
      throw new ServiceError('unavailable')
    }
    await syncDirectory(root)
    await syncDirectory(blobs)
    await syncDirectory(staging)
  } catch {
    await lease.close().catch(() => {})
    throw new ServiceError('unavailable')
  }

  async function openBlob(id, size) {
    const { handle, info } = await openRegularFile(join(blobs, id))
    if (info.size === size) return handle
    await handle.close()
    throw new ServiceError('io_error')
  }

  return {
    rangeReadContractVersion: 1,
    async readInventory() {
      const snapshot = await readSnapshot(snapshotPath)
      if (snapshot === null && (await readdir(blobs)).some(isObjectId)) {
        throw new ServiceError('unavailable')
      }
      return snapshot
    },

    commitInventory(state, beforeCommit) {
      return commitSnapshot(snapshotPath, state, beforeCommit)
    },

    async verifyBlob(id, size) {
      await (await openBlob(id, size)).close()
    },

    async recover(references) {
      await cleanupSnapshots(root)
      for (const name of await readdir(staging)) {
        if (isObjectId(name)) await unlinkIfExists(join(staging, name))
      }
      for (const name of await readdir(blobs)) {
        if (isObjectId(name) && !references.has(name)) await unlinkIfExists(join(blobs, name))
      }
    },

    stage(id, body, size, signal) {
      return writeStaged(body, join(staging, id), size, signal)
    },

    async copy(sourceId, id, size, signal) {
      const input = await openBlob(sourceId, size)
      try {
        await writeStaged(input.createReadStream(), join(staging, id), size, signal)
      } finally {
        await input.close()
      }
    },

    async publish(id) {
      await rename(join(staging, id), join(blobs, id))
      await syncDirectory(blobs)
    },

    async discardUncommitted(id) {
      // A failure can happen before rename or while syncing a published blob.
      await Promise.allSettled([unlinkIfExists(join(staging, id)), unlinkIfExists(join(blobs, id))])
    },

    async discardBlob(id) {
      // An orphan is harmless and will be collected on a later startup.
      await unlinkIfExists(join(blobs, id)).catch(() => {})
    },

    async discardBlobsStrict(ids) {
      let failure
      for (const id of ids) {
        try { await unlinkIfExists(join(blobs, id)) } catch (error) { failure ??= error }
      }
      try { await syncDirectory(blobs) } catch (error) { failure ??= error }
      if (failure) throw failure
    },

    async readBlob(id, size, range) {
      const handle = await openBlob(id, size)
      let source
      try { source = handle.createReadStream(range ? { start: range.start, end: range.end } : undefined) }
      catch (error) { await handle.close(); throw error }
      const stream = wrapDownload(source)
      const done = Promise.allSettled([finished(source), finished(stream)])
      return { stream, done, ...(range && { range: { start: range.start, end: range.end } }) }
    },

    close: lease.close,
  }
}
