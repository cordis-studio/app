import { Cr2PreviewError, sanitizeCr2Jpeg } from './cr2-preview.js'

// Read only a bounded JPEG header from the already-authorized SFTP handle.
// If no usable EXIF thumbnail is present, callers may fetch the original.
const chunkSize = 64 * 1024
const maxHeaderBytes = 256 * 1024
const maxEntries = 128
const invalid = () => { throw new Cr2PreviewError() }

function exifThumbnail(payload) {
  if (payload.length < 14 || !payload.subarray(0, 6).equals(Buffer.from('Exif\0\0', 'binary'))) invalid()
  const tiff = payload.subarray(6)
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) invalid()
  const within = (offset, length) => Number.isSafeInteger(offset) && offset >= 0 && length >= 0 &&
    length <= tiff.length && offset <= tiff.length - length
  const u16 = offset => { if (!within(offset, 2)) invalid(); return little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset) }
  const u32 = offset => { if (!within(offset, 4)) invalid(); return little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset) }
  if (u16(2) !== 42) invalid()
  function directory(offset) {
    if (offset < 8) invalid()
    const count = u16(offset)
    if (count > maxEntries || !within(offset + 2, count * 12 + 4)) invalid()
    const values = new Map()
    for (let i = 0; i < count; i++) {
      const entry = offset + 2 + i * 12, tag = u16(entry)
      if (![0x0112, 0x0201, 0x0202].includes(tag)) continue
      if (values.has(tag)) invalid()
      const type = u16(entry + 2), count = u32(entry + 4)
      if (count !== 1 || (tag === 0x0112 ? type !== 3 : type !== 4)) invalid()
      const value = type === 3 ? u16(entry + 8) : u32(entry + 8)
      if (tag === 0x0112 && (value < 1 || value > 8)) invalid()
      values.set(tag, value)
    }
    return { values, next: u32(offset + 2 + count * 12) }
  }
  const firstOffset = u32(4), first = directory(firstOffset)
  if (!first.next || first.next === firstOffset) invalid()
  const second = directory(first.next)
  if (second.next === first.next || second.next === firstOffset) invalid()
  const offset = second.values.get(0x0201), length = second.values.get(0x0202)
  if (offset === undefined || length === undefined || length < 12 || !within(offset, length)) invalid()
  return { jpeg: tiff.subarray(offset, offset + length), orientation: second.values.get(0x0112) ?? first.values.get(0x0112) }
}

export async function readJpegThumbnail(reader, { signal, recheck }) {
  if (!reader || !Number.isSafeInteger(reader.size) || reader.size < 4 || typeof reader.readAt !== 'function' ||
      typeof reader.verify !== 'function' || !(signal instanceof AbortSignal) || typeof recheck !== 'function') invalid()
  const parts = []
  let bytes = Buffer.alloc(0), checkedAt = Date.now()
  async function ensure(end) {
    if (!Number.isSafeInteger(end) || end < 0 || end > maxHeaderBytes || end > reader.size) invalid()
    while (bytes.length < end) {
      signal.throwIfAborted()
      const length = Math.min(chunkSize, reader.size - bytes.length, maxHeaderBytes - bytes.length)
      if (!length) invalid()
      const next = await reader.readAt(bytes.length, length)
      if (!(next instanceof Uint8Array) || next.byteLength !== length) invalid()
      parts.push(Buffer.from(next)); bytes = Buffer.concat(parts)
      if (Date.now() - checkedAt >= 2000) { await recheck(); checkedAt = Date.now() }
    }
  }
  try {
    await ensure(4)
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) invalid()
    let position = 2
    for (let count = 0; count < 128; count++) {
      await ensure(position + 2)
      if (bytes[position] !== 0xff) invalid()
      while (bytes[position] === 0xff) { position++; await ensure(position + 1) }
      const marker = bytes[position++]
      if (marker === 0xda || marker === 0xd9 || marker === 0x00 || marker === 0xd8) invalid()
      if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue
      await ensure(position + 2)
      const length = bytes.readUInt16BE(position), end = position + length
      if (length < 2) invalid()
      await ensure(end)
      const payload = bytes.subarray(position + 2, end)
      if (marker === 0xe1 && payload.subarray(0, 6).equals(Buffer.from('Exif\0\0', 'binary'))) {
        const thumbnail = exifThumbnail(payload)
        await reader.verify(); await recheck(); signal.throwIfAborted()
        return sanitizeCr2Jpeg(thumbnail.jpeg, thumbnail.orientation)
      }
      position = end
    }
    invalid()
  } finally {
    bytes.fill(0)
    for (const part of parts) part.fill(0)
  }
}
