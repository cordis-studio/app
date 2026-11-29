import { Readable } from 'node:stream'
import { rasterMime, rasterSignature } from './image-types.js'

const prefixBytes = 512
const authorizationStep = 512 * 1024
const decimal = value => value.replace(/^0+/, '') || '0'
const tooLong = (actual, expected) => actual.length > expected.length || actual.length === expected.length && actual > expected

// Validate only the bounded prefix before returning a backpressured stream.
// A single provider chunk may be larger than the prefix; its remainder is
// forwarded without copying. The last chunk stays pending until EOF and the
// final authorization/length checks have succeeded.
export async function openRasterStream(body, mime, { signal, authorize, length, expectedSize } = {}) {
  const expectedMime = rasterMime(mime)
  if (!body || typeof body.getReader !== 'function' || !expectedMime || !(signal instanceof AbortSignal) || typeof authorize !== 'function') {
    throw new Error('unsupported_image')
  }
  const expected = length ?? expectedSize
  if (expected !== undefined && (typeof expected !== 'string' || !/^\d+$/.test(expected))) throw new Error('invalid_image')
  const expectedDecimal = expected === undefined ? undefined : decimal(expected)
  const reader = body.getReader()
  let closed = false, rejectAbort
  const cancelled = new Promise((_, reject) => { rejectAbort = reject })
  cancelled.catch(() => {})
  const abort = () => { rejectAbort(signal.reason ?? new Error('aborted')); void reader.cancel().catch(() => {}) }
  const close = () => {
    if (closed) return
    closed = true; signal.removeEventListener('abort', abort)
    void reader.cancel().catch(() => {}).finally(() => { try { reader.releaseLock() } catch {} })
  }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const read = () => Promise.race([reader.read(), cancelled])
  async function check() {
    signal.throwIfAborted()
    if (await Promise.race([Promise.resolve().then(authorize), cancelled]) !== true) {
      throw Object.assign(new Error('forbidden'), { code: 'forbidden' })
    }
    signal.throwIfAborted()
  }
  try {
    const prefix = Buffer.alloc(prefixBytes)
    let used = 0, remainder, ended = false
    while (used < prefixBytes) {
      const part = await read()
      if (part.done) { ended = true; break }
      if (!(part.value instanceof Uint8Array)) throw new Error('invalid_image')
      const chunk = Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength)
      const amount = Math.min(chunk.length, prefixBytes - used)
      chunk.copy(prefix, used, 0, amount); used += amount
      if (amount < chunk.length) { remainder = chunk.subarray(amount); break }
    }
    const prefetched = String(used + (remainder?.length ?? 0))
    if (rasterSignature(prefix.subarray(0, used)) !== expectedMime ||
        expectedDecimal !== undefined && (tooLong(prefetched, expectedDecimal) || ended && prefetched !== expectedDecimal)) throw new Error('invalid_image')
    await check()
    const stream = Readable.from((async function* () {
      let total = 0n, checked = 0, pending
      async function* parts() {
        yield prefix.subarray(0, used)
        if (remainder?.length) yield remainder
        for (;;) {
          const part = await read()
          if (part.done) return
          if (!(part.value instanceof Uint8Array)) throw new Error('invalid_image')
          yield part.value
        }
      }
      try {
        for await (const chunk of parts()) {
          signal.throwIfAborted()
          total += BigInt(chunk.byteLength); checked += chunk.byteLength
          if (expectedDecimal !== undefined && tooLong(total.toString(), expectedDecimal)) throw new Error('invalid_image_length')
          if (checked >= authorizationStep) { await check(); checked = 0 }
          if (pending) yield pending
          pending = chunk
        }
        if (expectedDecimal !== undefined && total.toString() !== expectedDecimal) throw new Error('invalid_image_length')
        await check()
        if (pending) yield pending
      } finally { close() }
    })(), { objectMode: false })
    // The request may be canceled before Host attaches pipeline listeners.
    stream.on('error', () => {})
    const stop = () => stream.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    signal.addEventListener('abort', stop, { once: true })
    stream.once('close', () => { signal.removeEventListener('abort', stop); close() })
    if (signal.aborted) stop()
    return { stream, mime: expectedMime, length }
  } catch (error) { close(); throw error }
}
