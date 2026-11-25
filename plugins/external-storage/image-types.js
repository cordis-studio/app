export const thumbnailByteLimit = 2 * 1024 * 1024
export const previewByteLimit = 32 * 1024 * 1024

const mimeByExtension = Object.freeze({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' })
const allowed = new Set(Object.values(mimeByExtension))

export function imageMimeByName(name) {
  const extension = typeof name === 'string' ? /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() : null
  return extension && Object.hasOwn(mimeByExtension, extension) ? mimeByExtension[extension] : null
}

export function rasterMime(value) {
  const mime = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : ''
  return allowed.has(mime) ? mime : null
}

export function rasterSignature(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (b.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp'
  if (b.subarray(4, 8).toString('ascii') === 'ftyp') {
    const length = b.readUInt32BE(0)
    if (length >= 16 && length <= Math.min(b.length, 512)) {
      for (let i = 8; i + 4 <= length; i += 4) {
        if (['avif', 'avis'].includes(b.subarray(i, i + 4).toString('ascii'))) return 'image/avif'
      }
    }
  }
  return null
}
