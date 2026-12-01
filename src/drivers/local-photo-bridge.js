import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HostDirectoryError, HOST_FILE_STREAM_TRANSFER_LIMIT } from './host-directory.js'

const knownErrors = new Set(['invalid_input', 'not_found', 'forbidden', 'conflict', 'too_many_entries', 'too_large',
  'insufficient_space', 'cleanup_unconfirmed', 'published_cleanup_unconfirmed', 'aborted', 'outcome_uncertain', 'unavailable'])
const fault = code => { throw new HostDirectoryError(code) }
function send(socketPath, path, { value, body, signal, headers = {} }) {
  const encoded = value === undefined ? null : Buffer.from(JSON.stringify(value))
  const req = httpRequest({ socketPath, path, method: 'POST', signal,
    headers: { ...headers, ...(encoded && { 'content-type': 'application/json', 'content-length': encoded.length }) } })
  req.setTimeout(60_000, () => req.destroy(new Error('Local photo socket timed out')))
  const response = new Promise((resolve, reject) => { req.once('response', resolve); req.once('error', reject) })
  if (body) {
    const stream = body instanceof Readable ? body : Readable.from(body, { objectMode: false })
    pipeline(stream, req).catch(error => req.destroy(error))
  } else req.end(encoded ?? undefined)
  return response.catch(() => { fault(signal?.aborted ? 'aborted' : 'unavailable') })
}

async function consume(response, limit = 2 * 1024 * 1024) {
  const chunks = []; let size = 0
  try {
    for await (const chunk of response) {
      size += chunk.length
      if (size > limit) { response.destroy(); fault('unavailable') }
      chunks.push(chunk)
    }
  } catch (error) { if (error instanceof HostDirectoryError) throw error; fault('unavailable') }
  let value
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { fault('unavailable') }
  if (response.statusCode !== 200) fault(knownErrors.has(value?.error) ? value.error : 'unavailable')
  return value
}

export function createLocalPhotoBridge(socketPath) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || Buffer.byteLength(socketPath) > 100) throw new TypeError('Invalid local photo socket')
  async function rpc(operation, fields, signal) {
    const response = await send(socketPath, '/rpc', { value: { operation, ...fields }, signal })
    const value = await consume(response)
    if (!Object.hasOwn(value, 'result')) fault('unavailable')
    return value.result
  }
  async function openDownload(location, path, { signal } = {}) {
    const response = await send(socketPath, '/download', { value: { location, path }, signal })
    if (response.statusCode !== 200) { await consume(response); fault('unavailable') }
    const length = response.headers['content-length']
    if (typeof length !== 'string' || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
      response.destroy(); fault('unavailable')
    }
    const size = Number(length), completion = Promise.withResolvers()
    completion.promise.catch(() => {})
    let received = 0, finished = false
    const stream = Readable.from((async function* () {
      try {
        for await (const chunk of response) {
          received += chunk.length
          if (received > size) fault('unavailable')
          yield chunk
        }
        if (received !== size) fault('unavailable')
        finished = true; completion.resolve()
      } catch (error) {
        completion.reject(error instanceof HostDirectoryError ? error : new HostDirectoryError('unavailable'))
        throw error
      } finally { if (!finished) response.destroy() }
    })(), { objectMode: false })
    stream.on('error', () => {})
    stream.once('close', () => { if (!finished) { response.destroy(); completion.reject(new HostDirectoryError('aborted')) } })
    async function cancel() { if (!finished) { response.destroy(); stream.destroy(); completion.reject(new HostDirectoryError('aborted')) } }
    return { size, stream, completed: completion.promise, cancel }
  }
  async function stageUpload(location, parent, name, { size, body, signal } = {}) {
    if (!Number.isSafeInteger(size) || size < 0 || !body || typeof body[Symbol.asyncIterator] !== 'function') fault('invalid_input')
    const metadata = Buffer.from(JSON.stringify({ location, parent, name, size })).toString('base64url')
    const response = await send(socketPath, '/upload', { body, signal, headers: { 'x-cordiss-meta': metadata, 'content-length': String(size) } })
    const value = await consume(response)
    if (typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) fault('unavailable')
    let state = 'pending', abortPromise
    return Object.freeze({
      async commit(authorize) {
        if (state !== 'pending' || typeof authorize !== 'function') fault('invalid_input')
        state = 'authorizing'
        let allowed = false
        try { allowed = await authorize() === true } catch {}
        if (state !== 'authorizing') {
          if (abortPromise) await abortPromise
          fault('aborted')
        }
        if (!allowed || signal?.aborted) {
          state = 'aborting'
          abortPromise = (async () => { try { await rpc('abort', { token: value.token }) } finally { state = 'aborted' } })()
          await abortPromise
          fault(signal?.aborted ? 'aborted' : 'forbidden')
        }
        state = 'sent'
        try { await rpc('commit', { token: value.token }, signal); state = 'committed' }
        catch (error) {
          state = 'uncertain'
          if (['conflict', 'forbidden', 'published_cleanup_unconfirmed'].includes(error?.code)) throw error
          fault('outcome_uncertain')
        }
      },
      async abort() {
        if (state === 'committed' || state === 'aborted') return
        if (abortPromise) return abortPromise
        if (state === 'sent' || state === 'uncertain') fault('outcome_uncertain')
        state = 'aborting'
        abortPromise = (async () => { try { await rpc('abort', { token: value.token }) } finally { state = 'aborted' } })()
        return abortPromise
      },
    })
  }
  const bridge = {
    streamCapabilities: Object.freeze({ supported: true, maxFileBytes: HOST_FILE_STREAM_TRANSFER_LIMIT,
      sizeLimitKind: 'protocol', maxUploads: 2, maxDownloads: 2, maxTransfers: 3 }),
    inspect: (location, path, signal) => rpc('inspect', { location, path }, signal),
    async list(location, path, signal) { return (await bridge.inspect(location, path, signal)).entries },
    photoList: (location, path, cursor, signal) => rpc('photoList', { location, path, cursor }, signal),
    photoInfo: (location, path, signal) => rpc('photoInfo', { location, path }, signal),
    async photoRead(location, path, fingerprint, offset, length, signal) {
      const encoded = await rpc('photoRead', { location, path, fingerprint, offset, length }, signal)
      if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) fault('unavailable')
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.length !== length) fault('unavailable')
      return bytes
    },
    mkdir: (location, parent, name, signal) => rpc('mkdir', { location, parent, name }, signal),
    move: (location, from, parent, name, signal) => rpc('move', { location, from, parent, name }, signal),
    remove: (location, path, signal) => rpc('remove', { location, path }, signal),
    openDownload, stageUpload,
    async download(location, path, signal) {
      const transfer = await openDownload(location, path, { signal }), chunks = []; let length = 0
      try {
        for await (const chunk of transfer.stream) { length += chunk.length; if (length > 16 * 1024 * 1024) fault('too_large'); chunks.push(chunk) }
        await transfer.completed
        return Buffer.concat(chunks, length)
      } finally { await transfer.cancel() }
    },
    async upload(location, parent, name, bytes, signal) {
      const stage = await stageUpload(location, parent, name, { size: bytes.length, body: Readable.from([bytes]), signal })
      await stage.commit(async () => true)
    },
    async close() {},
  }
  return Object.freeze(bridge)
}
