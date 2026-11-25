import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { CHUNK_BYTES, createVaultClient, MAX_FILE_BYTES } from '../client.js'
import { createMemoryVaultStorage } from '../demo-storage.js'
import { createVaultActionHandler } from '../server.js'
import { BrowserDownloadLimit, saveDownload } from '../vault-page.js'

const signal = () => new AbortController().signal
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

const pickerRestorers = new WeakSet()
function picker(t, open) {
  if (!pickerRestorers.has(t)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'showSaveFilePicker')
    pickerRestorers.add(t)
    t.after(() => previous ? Object.defineProperty(globalThis, 'showSaveFilePicker', previous) : delete globalThis.showSaveFilePicker)
  }
  Object.defineProperty(globalThis, 'showSaveFilePicker', { configurable: true, value: open })
}

function syntheticLayer(size, state = {}) {
  return {
    async download(id) {
      state.id = id
      let offset = 0
      return new ReadableStream({
        pull(controller) {
          if (offset === size) return controller.close()
          const bytes = new Uint8Array(Math.min(CHUNK_BYTES, size - offset)).fill((offset / CHUNK_BYTES) % 251 + 1)
          offset += bytes.length
          state.pulls = (state.pulls ?? 0) + 1
          state.outstanding = (state.outstanding ?? 0) + 1
          state.maxOutstanding = Math.max(state.maxOutstanding ?? 0, state.outstanding)
          controller.enqueue(bytes)
        },
        cancel() { state.cancelled = true },
      }, { highWaterMark: 0 })
    },
  }
}

function trackingSink(state, hooks = {}) {
  return new WritableStream({
    async write(chunk) {
      if (state.previous) assert.equal(state.previous[0], 0, 'the previous chunk was wiped after its write')
      state.previous = chunk
      state.bytes = (state.bytes ?? 0) + chunk.length
      state.outstanding--
      await hooks.write?.(chunk)
    },
    close() { state.closed = true; return hooks.close?.() },
    abort(reason) { state.aborted = true; return hooks.abort?.(reason) },
  })
}

function fakeFile(size) { return { id: 'synthetic-id', size, name: 'synthetic.bin' } }

test('native save streams a large synthetic file in bounded chunks and wipes each completed chunk', async t => {
  const size = 128 * 1024 ** 2 + 19
  const state = {}
  const hash = createHash('sha256')
  picker(t, async options => {
    assert.equal(options.suggestedName, 'synthetic.bin')
    return { async createWritable() { return trackingSink(state, { write(chunk) { hash.update(chunk) } }) } }
  })
  const expected = createHash('sha256')
  for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
    expected.update(new Uint8Array(Math.min(CHUNK_BYTES, size - offset)).fill((offset / CHUNK_BYTES) % 251 + 1))
  }
  await saveDownload(syntheticLayer(size, state), fakeFile(size), 'synthetic.bin', signal(), () => assert.fail('no Blob'))
  assert.equal(hash.digest('hex'), expected.digest('hex'))
  assert.equal(state.id, 'synthetic-id')
  assert.equal(state.bytes, size)
  assert.equal(state.maxOutstanding, 1)
  assert.equal(state.previous[0], 0)
  assert.equal(state.closed, true)
  assert.equal(state.aborted, undefined)
})

test('picker cancellation and invalid sizes do not start a vault read', async t => {
  let opened = 0
  let reads = 0
  picker(t, async () => { opened++; throw new DOMException('Canceled', 'AbortError') })
  const layer = { download() { reads++; assert.fail('must not read') } }
  await assert.rejects(saveDownload(layer, fakeFile(65 * 1024 ** 2), 'x', signal(), () => {}), { name: 'AbortError' })
  await assert.rejects(saveDownload(layer, fakeFile(MAX_FILE_BYTES), 'x', signal(), () => {}), { name: 'AbortError' })
  for (const size of [-1, 0.5, MAX_FILE_BYTES + 1, Number.NaN]) {
    await assert.rejects(saveDownload(layer, fakeFile(size), 'x', signal(), () => {}), { code: 'integrity' })
  }
  assert.equal(opened, 2)
  assert.equal(reads, 0)
})

test('native size mismatches and oversized chunks abort instead of committing partial files', async t => {
  for (const chunks of [[], [new Uint8Array(2)], [new Uint8Array(CHUNK_BYTES + 1)]]) {
    const state = { outstanding: 1 }
    picker(t, async () => ({ async createWritable() { return trackingSink(state) } }))
    const layer = { async download() { return new ReadableStream({ start(c) { for (const bytes of chunks) c.enqueue(bytes); c.close() } }) } }
    await assert.rejects(saveDownload(layer, fakeFile(1), 'x', signal(), () => {}), { code: 'integrity' })
    assert.equal(state.aborted, true)
    assert.notEqual(state.closed, true)
    for (const bytes of chunks) assert.equal(bytes[0], 0)
  }
})

test('cancel stops further pulls, aborts the destination and wipes the current chunk', async t => {
  const state = {}
  const entered = deferred()
  const unblock = deferred()
  picker(t, async () => ({ async createWritable() {
    return trackingSink(state, { async write() { entered.resolve(); await unblock.promise } })
  } }))
  const controller = new AbortController()
  const saving = saveDownload(syntheticLayer(CHUNK_BYTES * 4, state), fakeFile(CHUNK_BYTES * 4), 'x', controller.signal, () => {})
  await entered.promise
  controller.abort()
  unblock.resolve()
  await assert.rejects(saving, { name: 'AbortError' })
  assert.equal(state.pulls, 1)
  assert.equal(state.cancelled, true)
  assert.equal(state.aborted, true)
  assert.notEqual(state.closed, true)
  assert.equal(state.previous[0], 0)
})

test('resources that arrive after cancellation are disposed without reading plaintext', async t => {
  for (const waitingOn of ['picker', 'writable', 'stream']) {
    const gate = deferred()
    const entered = deferred()
    const state = {}
    const controller = new AbortController()
    const writable = trackingSink(state)
    const stream = new ReadableStream({ pull() { assert.fail('no plaintext should be read') }, cancel() { state.cancelled = true } }, { highWaterMark: 0 })
    picker(t, () => {
      if (waitingOn === 'picker') { entered.resolve(); return gate.promise }
      return Promise.resolve({ createWritable() {
        if (waitingOn === 'writable') { entered.resolve(); return gate.promise }
        return writable
      } })
    })
    const layer = { download() { entered.resolve(); return gate.promise } }
    const saving = saveDownload(layer, fakeFile(1), 'x', controller.signal, () => {})
    await entered.promise
    controller.abort()
    await assert.rejects(saving, { name: 'AbortError' })
    gate.resolve(waitingOn === 'picker' ? { createWritable() { assert.fail('late handle must not be used') } }
      : waitingOn === 'writable' ? writable : stream)
    await new Promise(resolve => setImmediate(resolve))
    if (waitingOn === 'writable') assert.equal(state.aborted, true)
    if (waitingOn === 'stream') { assert.equal(state.cancelled, true); assert.equal(state.aborted, true) }
  }
})

test('Blob fallback preserves bytes only after verification and rejects files over 64 MiB before reading', async t => {
  picker(t, undefined)
  const bytes = new Uint8Array([1, 7, 24, 255])
  let result
  await saveDownload({ async download() { return new ReadableStream({ start(c) { c.enqueue(bytes); c.close() } }) } },
    fakeFile(4), 'x', signal(), blob => { result = blob })
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), new Uint8Array([1, 7, 24, 255]))
  assert.deepEqual(bytes, new Uint8Array(4))
  await assert.rejects(saveDownload({ download() { assert.fail('oversized Blob must not be read') } },
    fakeFile(64 * 1024 ** 2 + 1), 'x', signal(), () => {}), BrowserDownloadLimit)
  let published = false
  await assert.rejects(saveDownload({ async download() { return new ReadableStream({ start(c) { c.close() } }) } },
    fakeFile(1), 'x', signal(), () => { published = true }), { code: 'integrity' })
  assert.equal(published, false)
})

test('the Blob fallback accepts the exact 64 MiB boundary and an empty file', async t => {
  picker(t, undefined)
  for (const size of [0, 64 * 1024 ** 2]) {
    let result
    await saveDownload(syntheticLayer(size), fakeFile(size), 'x', signal(), blob => { result = blob })
    assert.equal(result.size, size)
    if (size) {
      assert.deepEqual(new Uint8Array(await result.slice(0, 2).arrayBuffer()), new Uint8Array([1, 1]))
      assert.deepEqual(new Uint8Array(await result.slice(size - 2).arrayBuffer()), new Uint8Array([64, 64]))
    }
  }
})

test('a denied writable permission cannot start a vault read', async t => {
  picker(t, async () => ({ createWritable() { throw new DOMException('Denied', 'NotAllowedError') } }))
  await assert.rejects(saveDownload({ download() { assert.fail('must not read without permission') } },
    fakeFile(1), 'x', signal(), () => {}), { name: 'NotAllowedError' })
})

test('a file over 64 MiB travels from a real encrypted synthetic vault through the native save stream', { timeout: 60_000 }, async t => {
  const storage = createMemoryVaultStorage({ quotaBytes: 100 * 1024 ** 2 })
  t.after(() => storage.close())
  const handle = createVaultActionHandler(storage)
  const principal = { id: 'synthetic-large-owner', kind: 'user', credential: { kind: 'session' } }
  const marker = Buffer.from('synthetic-only-sensitive-marker')
  let downloads = false
  let getCount = 0
  const client = createVaultClient({ request(input, { signal }) {
    if (input.data) assert.equal(Buffer.from(input.data, 'base64url').includes(marker), false)
    if (downloads) {
      assert.equal(input.op, 'get')
      assert.equal(JSON.stringify(input).includes(marker.toString()), false)
      getCount++
    }
    return handle({ input, principal, signal })
  } })
  const { layer } = await client.createOuter('synthetic large passphrase')
  t.after(() => layer.lock())
  const chunks = Array.from({ length: 65 }, (_, index) => {
    const chunk = new Uint8Array(CHUNK_BYTES).fill(index + 1)
    chunk.set(marker)
    return chunk
  })
  const expectedHash = createHash('sha256')
  for (const chunk of chunks) expectedHash.update(chunk)
  const file = await layer.upload(new File(chunks, 'synthetic-large.bin', { lastModified: 0 }))
  chunks.length = 0
  const savedHash = createHash('sha256')
  const state = { outstanding: 0 }
  picker(t, async () => ({ async createWritable() { return trackingSink(state, { write(chunk) { savedHash.update(chunk) } }) } }))
  downloads = true
  await saveDownload(layer, file, 'synthetic-large.bin', signal(), () => assert.fail('no Blob'))
  assert.equal(savedHash.digest('hex'), expectedHash.digest('hex'))
  assert.equal(state.bytes, 65 * CHUNK_BYTES)
  assert.equal(state.closed, true)
  assert.equal(getCount, 66, 'one encrypted index and one request per encrypted chunk')
})

test('real vault data cannot be completed after lock, authorization loss or an account switch', async t => {
  const storage = createMemoryVaultStorage()
  t.after(() => storage.close())
  const handle = createVaultActionHandler(storage)
  let principal = { id: 'synthetic-a', kind: 'user', credential: { kind: 'session' } }
  const sent = []
  const client = createVaultClient({ request(input, { signal }) { sent.push(input); return handle({ input, principal, signal }) } })
  const { layer } = await client.createOuter('synthetic vault passphrase')
  const content = new Uint8Array(CHUNK_BYTES * 2 + 7).fill(73)
  const file = await layer.upload(new File([content], 'synthetic-video.bin', { lastModified: 0 }))
  for (const change of ['revoke', 'switch', 'lock']) {
    principal = { id: 'synthetic-a', kind: 'user', credential: { kind: 'session' } }
    const state = { outstanding: 0 }
    let first = true
    picker(t, async () => ({ async createWritable() { return trackingSink(state, { write() {
      if (first) {
        first = false
        if (change === 'revoke') principal = { id: 'synthetic-a', kind: 'anonymous' }
        else if (change === 'switch') principal = { id: 'synthetic-b', kind: 'user', credential: { kind: 'session' } }
        else layer.lock()
      }
    } }) } }))
    await assert.rejects(saveDownload(layer, file, 'x', signal(), () => {}))
    assert.equal(state.bytes, CHUNK_BYTES)
    assert.equal(state.aborted, true)
    assert.notEqual(state.closed, true)
  }
  assert.ok(sent.filter(input => input.op === 'get').every(input => !JSON.stringify(input).includes('synthetic-video')))
})
