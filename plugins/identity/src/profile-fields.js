import { IdentityError } from './errors.js'

const coverPrefix = 'data:image/jpeg;base64,'
const maxCoverBytes = 512 * 1024
const maxCoverWidth = 2048
const maxCoverHeight = 1024
const maxBioLength = 200

// Read marker boundaries without decoding image pixels. Follow every scan so
// another frame, truncated data, or trailing bytes cannot pass validation.
function validCoverJpeg(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false
  let offset = 2
  let components = 0
  let sawQuantization = false
  let sawHuffman = false
  let inScan = false
  let sawScanBytes = false
  let sawCompleteScan = false

  while (offset < bytes.length) {
    if (inScan) {
      const markerOffset = bytes.indexOf(0xff, offset)
      if (markerOffset < 0) return false
      if (markerOffset > offset) sawScanBytes = true
      offset = markerOffset
    }
    if (bytes[offset++] !== 0xff) return false
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (inScan && marker === 0) {
      sawScanBytes = true
      continue
    }
    if (inScan && marker >= 0xd0 && marker <= 0xd7) continue
    if (inScan) {
      if (!sawScanBytes) return false
      sawCompleteScan = true
    }
    if (marker === 0xd9) return sawCompleteScan && offset === bytes.length
    inScan = false
    if (marker < 0xc0 || marker === 0xd8 || marker >= 0xd0 && marker <= 0xd7 || offset + 2 > bytes.length) return false
    const length = bytes.readUInt16BE(offset)
    const end = offset + length
    if (length < 2 || end > bytes.length) return false

    // Accept the common baseline, extended sequential and progressive JPEG frames.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (components || marker > 0xc2 || length < 11 || bytes[offset + 2] !== 8) return false
      const height = bytes.readUInt16BE(offset + 3)
      const width = bytes.readUInt16BE(offset + 5)
      components = bytes[offset + 7]
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components ||
          width < 1 || width > maxCoverWidth || height < 1 || height > maxCoverHeight) return false
    } else if (marker === 0xdb) {
      sawQuantization ||= length >= 67
    } else if (marker === 0xc4) {
      sawHuffman ||= length >= 20
    } else if (marker === 0xda) {
      if (!components || !sawQuantization || !sawHuffman) return false
      const selected = bytes[offset + 2]
      if (selected < 1 || selected > components || length !== 6 + 2 * selected) return false
      sawScanBytes = false
      inScan = true
    }
    offset = end
  }
  return false
}

export function getCover(value) {
  if (value === null) return null
  if (typeof value !== 'string' || !value.startsWith(coverPrefix) ||
      value.length > coverPrefix.length + Math.ceil(maxCoverBytes / 3) * 4) throw new IdentityError('invalid_cover', 400)
  const content = value.slice(coverPrefix.length)
  const bytes = Buffer.from(content, 'base64')
  if (bytes.length > maxCoverBytes || bytes.toString('base64') !== content || !validCoverJpeg(bytes)) {
    throw new IdentityError('invalid_cover', 400)
  }
  return value
}

export function getBio(value) {
  if (value === null) return null
  if (typeof value !== 'string' || value.length > maxBioLength * 2) throw new IdentityError('invalid_bio', 400)
  const normalized = value.replace(/\r\n?/g, '\n').normalize('NFC')
  if (/[\p{Cc}\p{Cs}]/u.test(normalized.replaceAll('\n', '')) || Array.from(normalized).length > maxBioLength) {
    throw new IdentityError('invalid_bio', 400)
  }
  return normalized.trim() || null
}
