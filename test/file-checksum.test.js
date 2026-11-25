import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { checksumFile, normalizeExpectedChecksum } from '../plugins/file-checksum/checksum.js'

test('calculate the same SHA-256 as Node for empty and chunked binary files', async () => {
  assert.equal(await checksumFile(new Blob([])), createHash('sha256').digest('hex'))
  const content = Buffer.from(Array.from({ length: 350_000 }, (_, index) => (index * 19) % 256))
  const progress = []
  const actual = await checksumFile(new Blob([content]), { onProgress: bytes => progress.push(bytes) })
  assert.equal(actual, createHash('sha256').update(content).digest('hex'))
  assert.ok(progress.length > 1)
  assert.equal(progress.at(-1), content.length)
  assert.ok(progress.every((value, index) => index === 0 || value > progress[index - 1]))
  assert.equal(normalizeExpectedChecksum('  SHA-256:' + actual.toUpperCase() + ' '), actual)
  assert.equal(normalizeExpectedChecksum('sha256:' + 'x'.repeat(64)), null)
})

test('stop reading the file when checksum calculation is cancelled', async () => {
  const controller = new AbortController()
  const file = new Blob([Buffer.alloc(350_000, 94)])
  let reads = 0
  await assert.rejects(checksumFile(file, {
    signal: controller.signal,
    onProgress() { reads++; controller.abort() },
  }), { name: 'AbortError' })
  assert.equal(reads, 1)
})
