import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export class FileChangedError extends Error {}

export function normalizeExpectedChecksum(input) {
  const value = input.trim().replace(/^sha-?256\s*:\s*/i, '').toLowerCase()
  return /^[a-f0-9]{64}$/.test(value) ? value : null
}

// Consume each chunk as it arrives. The complete file is never buffered by the UI.
export async function checksumStream(stream, { signal, expectedBytes, onProgress = () => {} } = {}) {
  signal?.throwIfAborted()
  if (!stream || typeof stream.getReader !== 'function') throw new TypeError('A readable stream is required')
  const hash = sha256.create()
  const reader = stream.getReader()
  let received = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      received += value.byteLength
      if (Number.isSafeInteger(expectedBytes) && received > expectedBytes) throw new FileChangedError()
      hash.update(value)
      onProgress(received)
    }
    if (Number.isSafeInteger(expectedBytes) && received !== expectedBytes) throw new FileChangedError()
    return bytesToHex(hash.digest())
  } finally {
    signal?.removeEventListener('abort', cancel)
    // A mismatch or failure can leave unread data in the response.
    await reader.cancel().catch(() => {})
    reader.releaseLock()
    hash.destroy()
  }
}
