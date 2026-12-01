import test from 'node:test'
import assert from 'node:assert/strict'
import { readJpegThumbnail } from '../plugins/media/jpeg-thumbnail.js'
import { jpeg, photo } from './fixtures/jpeg-thumbnail-fixture.mjs'

const signal = () => new AbortController().signal

function readerFor(bytes) {
  let readBytes = 0, verifies = 0
  return {
    size: bytes.length,
    async readAt(offset, length) { assert.ok(length <= 64 * 1024); readBytes += length; return Buffer.from(bytes.subarray(offset, offset + length)) },
    async verify() { verifies++ },
    get readBytes() { return readBytes },
    get verifies() { return verifies },
  }
}

test('reads and sanitizes an EXIF thumbnail while retaining its orientation', async () => {
  const source = readerFor(photo())
  let checks = 0
  const result = await readJpegThumbnail(source, { signal: signal(), recheck: async () => { checks++ } })
  assert.ok(result.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])))
  assert.ok(result.subarray(-2).equals(Buffer.from([0xff, 0xd9])))
  assert.equal(result.includes(Buffer.from('Lavc')), false, 'embedded comment metadata is removed')
  assert.ok(result.includes(Buffer.from([0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0])), 'orientation is preserved')
  assert.equal(source.verifies, 1)
  assert.ok(checks >= 1)
})

test('prefers a thumbnail-specific orientation when one is present', async () => {
  const result = await readJpegThumbnail(readerFor(photo({ orientation: 1, ifdOrientation: 6 })), { signal: signal(), recheck: async () => {} })
  assert.ok(result.includes(Buffer.from([0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0])))
})

test('does not read a large original when its thumbnail is in the header', async () => {
  const original = Buffer.concat([photo(), Buffer.alloc(5 * 1024 * 1024)])
  const source = readerFor(original)
  await readJpegThumbnail(source, { signal: signal(), recheck: async () => {} })
  assert.equal(source.readBytes, 64 * 1024)
  assert.ok(source.readBytes < original.length)
})

test('rejects missing or malformed thumbnails and propagates authorization failures', async () => {
  await assert.rejects(readJpegThumbnail(readerFor(jpeg), { signal: signal(), recheck: async () => {} }), { code: 'unsupported_media_type' })
  await assert.rejects(readJpegThumbnail(readerFor(photo({ offsetDelta: 50000 })), { signal: signal(), recheck: async () => {} }), { code: 'unsupported_media_type' })
  await assert.rejects(readJpegThumbnail(readerFor(photo()), { signal: signal(), recheck: async () => { throw new Error('revoked') } }), /revoked/)
})
