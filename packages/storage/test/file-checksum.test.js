import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { checksumStream, FileChangedError, normalizeExpectedChecksum } from '../file-checksum.js'

function streamOf(chunks, onCancel = () => {}) {
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset < chunks.length) controller.enqueue(chunks[offset++])
      else controller.close()
    },
    cancel: onCancel,
  })
}

test('calculates SHA-256 incrementally and reports bytes, including empty files', async () => {
  const chunks = [new Uint8Array([0, 1, 2]), new Uint8Array([255, 16])]
  const progress = []
  const actual = await checksumStream(streamOf(chunks), { expectedBytes: 5, onProgress: count => progress.push(count) })
  assert.equal(actual, createHash('sha256').update(Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))).digest('hex'))
  assert.deepEqual(progress, [3, 5])
  assert.equal(await checksumStream(streamOf([]), { expectedBytes: 0 }), createHash('sha256').digest('hex'))
})

test('rejects a changed file for both shorter and longer streams', async () => {
  await assert.rejects(checksumStream(streamOf([new Uint8Array(3)]), { expectedBytes: 5 }), FileChangedError)
  await assert.rejects(checksumStream(streamOf([new Uint8Array(5)]), { expectedBytes: 3 }), FileChangedError)
})

test('aborting while a read is pending cancels the source promptly', async () => {
  const controller = new AbortController()
  let cancelCount = 0
  const stream = new ReadableStream({ cancel() { cancelCount++ } })
  const task = checksumStream(stream, { signal: controller.signal })
  controller.abort()
  await assert.rejects(task, { name: 'AbortError' })
  assert.equal(cancelCount, 1)
})

test('compares normalized hexadecimal expected values', () => {
  const digest = 'ab'.repeat(32)
  assert.equal(normalizeExpectedChecksum(` SHA-256: ${digest.toUpperCase()} `), digest)
  assert.equal(normalizeExpectedChecksum('ab'), null)
  assert.equal(normalizeExpectedChecksum('zz'.repeat(32)), null)
})
