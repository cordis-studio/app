import { rasterSignature } from './image-types.js'

const maxBytes = 128 * 1024
const maxDimension = 2048
const maxPixels = 4_194_304
const bounded = (width, height) => Number.isSafeInteger(width) && Number.isSafeInteger(height) &&
  width > 0 && height > 0 && width <= maxDimension && height <= maxDimension && width * height <= maxPixels

function pngDimensions(bytes) {
  let cursor = 8, dimensions, sawData = false
  while (cursor + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(cursor), end = cursor + 12 + length
    if (end > bytes.length) return null
    const kind = bytes.toString('ascii', cursor + 4, cursor + 8)
    if (kind === 'IHDR') {
      if (cursor !== 8 || length !== 13 || dimensions) return null
      dimensions = { width: bytes.readUInt32BE(cursor + 8), height: bytes.readUInt32BE(cursor + 12) }
      if (!bounded(dimensions.width, dimensions.height)) return null
    } else if (kind === 'IDAT') {
      if (!dimensions) return null
      sawData = true
    } else if (kind === 'IEND') {
      return dimensions && sawData && length === 0 && end === bytes.length ? dimensions : null
    } else if (kind === 'acTL' || kind === 'fcTL' || kind === 'fdAT') return null
    cursor = end
  }
  return null
}

// Follow scan markers too, so a second frame cannot change the dimensions
// used by a decoder after the initial frame header was checked.
function jpegDimensions(bytes) {
  let offset = 2, dimensions, components = 0, quantization = false, huffman = false
  let inScan = false, sawScanBytes = false, sawCompleteScan = false
  while (offset < bytes.length) {
    if (inScan) {
      const markerOffset = bytes.indexOf(0xff, offset)
      if (markerOffset < 0) return null
      if (markerOffset > offset) sawScanBytes = true
      offset = markerOffset
    }
    if (bytes[offset++] !== 0xff) return null
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) return null
    const marker = bytes[offset++]
    if (inScan && marker === 0) { sawScanBytes = true; continue }
    if (inScan && marker >= 0xd0 && marker <= 0xd7) continue
    if (inScan) { if (!sawScanBytes) return null; sawCompleteScan = true }
    if (marker === 0xd9) return sawCompleteScan && offset === bytes.length ? dimensions : null
    inScan = false
    if (marker < 0xc0 || marker === 0xd8 || marker >= 0xd0 && marker <= 0xd7 || offset + 2 > bytes.length) return null
    const length = bytes.readUInt16BE(offset), end = offset + length
    if (length < 2 || end > bytes.length) return null
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (components || marker > 0xc2 || length < 11 || bytes[offset + 2] !== 8) return null
      const height = bytes.readUInt16BE(offset + 3), width = bytes.readUInt16BE(offset + 5)
      components = bytes[offset + 7]
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components || !bounded(width, height)) return null
      dimensions = { width, height }
    } else if (marker === 0xdb) quantization ||= length >= 67
    else if (marker === 0xc4) huffman ||= length >= 20
    else if (marker === 0xda) {
      if (!components || !quantization || !huffman) return null
      const selected = bytes[offset + 2]
      if (selected < 1 || selected > components || length !== 6 + 2 * selected) return null
      sawScanBytes = false; inScan = true
    }
    offset = end
  }
  return null
}

function webpImageDimensions(kind, bytes, offset, length) {
  if (kind === 'VP8 ' && length >= 10 && bytes[offset + 3] === 0x9d && bytes[offset + 4] === 0x01 && bytes[offset + 5] === 0x2a) {
    return { width: bytes.readUInt16LE(offset + 6) & 0x3fff, height: bytes.readUInt16LE(offset + 8) & 0x3fff }
  }
  if (kind === 'VP8L' && length >= 5 && bytes[offset] === 0x2f) {
    const bits = bytes.readUInt32LE(offset + 1)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
  }
  return null
}

function webpDimensions(bytes) {
  if (bytes.length < 30 || bytes.readUInt32LE(4) + 8 !== bytes.length || bytes.toString('ascii', 8, 12) !== 'WEBP') return null
  let offset = 12, canvas, image
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4), length = bytes.readUInt32LE(offset + 4)
    const body = offset + 8, end = body + length, next = end + (length & 1)
    if (next > bytes.length || kind === 'ANIM' || kind === 'ANMF') return null
    if (kind === 'VP8X') {
      if (canvas || offset !== 12 || length !== 10 || (bytes[body] & 0x02)) return null
      canvas = { width: 1 + bytes.readUIntLE(body + 4, 3), height: 1 + bytes.readUIntLE(body + 7, 3) }
      if (!bounded(canvas.width, canvas.height)) return null
    } else if (kind === 'VP8 ' || kind === 'VP8L') {
      if (image) return null
      image = webpImageDimensions(kind, bytes, body, length)
      if (!image || !bounded(image.width, image.height)) return null
    }
    offset = next
  }
  if (offset !== bytes.length || !image || canvas && (canvas.width !== image.width || canvas.height !== image.height)) return null
  return image
}

// No remote decoder is invoked until byte size, container and pixel dimensions are bounded.
export function avatarImageDimensions(bytes, mime) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24 || bytes.length > maxBytes || rasterSignature(bytes) !== mime) return null
  if (mime === 'image/png') return pngDimensions(bytes)
  if (mime === 'image/jpeg') return jpegDimensions(bytes)
  if (mime === 'image/webp') return webpDimensions(bytes)
  return null
}
