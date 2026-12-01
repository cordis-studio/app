export const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAABAEBAAAAAAAAAAAAAAAAAAAABhABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJQCMcf/2Q==', 'base64')

export function photo({ orientation = 6, ifdOrientation, offsetDelta = 0 } = {}) {
  const first = 8, firstSize = 18, second = first + firstSize
  const count = ifdOrientation === undefined ? 2 : 3
  const thumbnailOffset = second + 2 + count * 12 + 4
  const tiff = Buffer.alloc(thumbnailOffset + jpeg.length)
  tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(first, 4)
  tiff.writeUInt16LE(1, first); tiff.writeUInt16LE(0x0112, first + 2); tiff.writeUInt16LE(3, first + 4)
  tiff.writeUInt32LE(1, first + 6); tiff.writeUInt16LE(orientation, first + 10); tiff.writeUInt32LE(second, first + 14)
  tiff.writeUInt16LE(count, second)
  for (const [i, tag, value] of [[0, 0x0201, thumbnailOffset + offsetDelta], [1, 0x0202, jpeg.length]]) {
    const pos = second + 2 + i * 12
    tiff.writeUInt16LE(tag, pos); tiff.writeUInt16LE(4, pos + 2); tiff.writeUInt32LE(1, pos + 4); tiff.writeUInt32LE(value, pos + 8)
  }
  if (ifdOrientation !== undefined) {
    const pos = second + 26
    tiff.writeUInt16LE(0x0112, pos); tiff.writeUInt16LE(3, pos + 2); tiff.writeUInt32LE(1, pos + 4); tiff.writeUInt16LE(ifdOrientation, pos + 8)
  }
  jpeg.copy(tiff, thumbnailOffset)
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff])
  const header = Buffer.from([0xff, 0xe1, 0, 0]); header.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([Buffer.from([0xff, 0xd8]), header, payload, Buffer.from([0xff, 0xd9])])
}
