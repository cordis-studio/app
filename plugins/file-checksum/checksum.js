import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

const chunkSize = 256 * 1024

export function normalizeExpectedChecksum(input) {
  const value = input.trim().replace(/^sha-?256\s*:\s*/i, '').toLowerCase()
  return /^[a-f0-9]{64}$/.test(value) ? value : null
}

export async function checksumFile(file, { signal, onProgress = () => {} } = {}) {
  signal?.throwIfAborted()
  const hash = sha256.create()
  try {
    for (let start = 0; start < file.size; start += chunkSize) {
      signal?.throwIfAborted()
      const end = Math.min(start + chunkSize, file.size)
      const buffer = await file.slice(start, end).arrayBuffer()
      signal?.throwIfAborted()
      hash.update(new Uint8Array(buffer))
      onProgress(end)
    }
    signal?.throwIfAborted()
    return bytesToHex(hash.digest())
  } finally {
    hash.destroy()
  }
}
