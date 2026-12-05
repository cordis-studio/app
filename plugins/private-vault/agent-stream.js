import { CHUNK_BYTES } from './index-tree.js'

function mismatch() {
  return Object.assign(new Error('size_mismatch'), { status: 400, code: 'size_mismatch' })
}

// Bound the plaintext held in memory and wipe it when each consumer finishes.
export async function* blocks(stream, size, signal) {
  let total = 0, offset = 0
  let block = Buffer.alloc(Math.min(CHUNK_BYTES, size))
  try {
    for await (const input of stream) {
      try {
        signal.throwIfAborted()
        if (!(input instanceof Uint8Array) || input.byteLength > size - total) throw mismatch()
        let pos = 0
        while (pos < input.byteLength) {
          const count = Math.min(input.byteLength - pos, block.length - offset)
          block.set(input.subarray(pos, pos + count), offset)
          pos += count
          offset += count
          total += count
          if (offset === block.length) {
            yield block
            block.fill(0)
            offset = 0
            block = Buffer.alloc(Math.min(CHUNK_BYTES, size - total))
          }
        }
      } finally {
        input?.fill?.(0)
      }
    }
    if (total !== size) throw mismatch()
  } finally {
    block.fill(0)
  }
}
