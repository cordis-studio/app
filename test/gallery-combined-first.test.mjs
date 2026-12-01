import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createPhotoCatalog } from '../plugins/media/photo-catalog.js'
import { createGalleryInitialRequest } from '../plugins/media/gallery-initial-request.js'
import { buildPhotoFolderIndex } from '../plugins/media/photo-folder-index.js'

const principal = { id: 'synthetic-user', kind: 'user', credential: { kind: 'session' }, permissions: [], groupIds: ['synthetic-group'] }
const sourceId = 'photo-fixture'
const entries = [{ name: 'fixture-dir', kind: 'directory' }, { name: 'fixture.png', kind: 'file', size: 16, updatedAt: '2026-01-01T00:00:00.000Z' }]
function fixture({ listGate, cache } = {}) {
  let calls = 0, binding = 'v1', listAborted = false
  const provider = {
    async sources() { return [{ id: sourceId, label: 'fixture', kind: 'virtual' }] },
    async resolve({ sourceId: id }) { return { id, label: 'fixture', kind: 'virtual', binding } },
    async list({ signal }) {
      calls++
      if (listGate) await new Promise((resolve, reject) => {
        const abort = () => { listAborted = true; reject(signal.reason) }
        signal.addEventListener('abort', abort, { once: true })
        listGate.promise.then(() => { signal.removeEventListener('abort', abort); resolve() })
        if (signal.aborted) abort()
      })
      signal.throwIfAborted(); return { entries, nextCursor: null }
    },
    async open() { return { body: Readable.from([]) } },
    ...(cache && { cache }),
  }
  return { provider, calls: () => calls, change: () => { binding = 'v2' }, listAborted: () => listAborted }
}
const args = (signal, reauthorize = async () => true) => ({ principal, sourceId, signal, reauthorize, virtualOnly: true })

test('one authenticated first request projects folders and photos from one provider listing', async t => {
  const f = fixture(), catalog = createPhotoCatalog({ provider: f.provider }); t.after(() => catalog.close())
  let checks = 0
  const page = await catalog.firstPage(args(new AbortController().signal, async () => { checks++; return true }))
  assert.equal(f.calls(), 1)
  assert.deepEqual(page.entries.map(e => e.label), ['fixture-dir'])
  assert.deepEqual(page.photos.entries.map(e => e.name), ['fixture.png'])
  assert.ok(checks >= 5, 'both projections and final publication recheck authorization')
  await catalog.firstPage(args(new AbortController().signal))
  assert.equal(f.calls(), 2, 'completed requests do not share data')
})

test('larger pages are opt-in and preserve the default size for existing clients', async t => {
  const f = fixture()
  f.provider.list = async () => ({ entries: Array.from({ length: 130 }, (_, index) => ({
    name: `fixture-${index}.jpg`, kind: 'file', size: 16, updatedAt: '2026-01-01T00:00:00.000Z',
  })), nextCursor: null })
  const catalog = createPhotoCatalog({ provider: f.provider }); t.after(() => catalog.close())
  const request = args(new AbortController().signal)
  assert.equal((await catalog.page(request)).entries.length, 60)
  assert.equal((await catalog.page({ ...request, limit: 120 })).entries.length, 120)
  assert.equal((await catalog.firstPage(request)).photos.entries.length, 60)
  assert.equal((await catalog.firstPage({ ...request, photoLimit: 120 })).photos.entries.length, 120)
  await assert.rejects(catalog.page({ ...request, limit: 121 }), error => error.code === 'invalid_input')
})

test('concurrent requests do not share data across authenticated requests', async t => {
  const gate = Promise.withResolvers(), f = fixture({ listGate: gate }), catalog = createPhotoCatalog({ provider: f.provider })
  t.after(() => catalog.close())
  const first = catalog.firstPage(args(new AbortController().signal)), second = catalog.firstPage(args(new AbortController().signal))
  while (f.calls() < 2) await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(f.calls(), 2)
  gate.resolve()
  await Promise.all([first, second])
})

test('first photo projection never waits for a second provider window', async t => {
  let calls = 0
  const f = fixture()
  f.provider.list = async () => { calls++; return { entries: [{ name: 'fixture-dir', kind: 'directory' }], nextCursor: '500' } }
  const catalog = createPhotoCatalog({ provider: f.provider }); t.after(() => catalog.close())
  const page = await catalog.firstPage(args(new AbortController().signal))
  assert.equal(calls, 1); assert.equal(page.entries.length, 1)
  assert.equal(page.photos.entries.length, 0); assert.ok(page.photos.nextCursor)
})

test('revocation and source changes during listing do not publish either projection', async t => {
  for (const mode of ['session', 'source']) {
    const gate = Promise.withResolvers(), f = fixture({ listGate: gate }), catalog = createPhotoCatalog({ provider: f.provider })
    t.after(() => catalog.close())
    let allowed = true
    const pending = catalog.firstPage(args(new AbortController().signal, async () => allowed))
    while (f.calls() === 0) await new Promise(resolve => setTimeout(resolve, 1))
    if (mode === 'session') allowed = false; else f.change()
    gate.resolve()
    await assert.rejects(pending, error => mode === 'session' ? error.code === 'forbidden' : error.code === 'conflict')
  }
})

test('slow photo cache does not delay folders or force a second listing', async t => {
  let cacheAborted = false
  const f = fixture({ cache: ({ signal }) => new Promise((resolve, reject) => {
    const abort = () => { cacheAborted = true; reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
  }) })
  const catalog = createPhotoCatalog({ provider: f.provider }); t.after(() => catalog.close())
  const started = performance.now(), page = await catalog.firstPage(args(new AbortController().signal))
  assert.deepEqual(page.entries.map(e => e.label), ['fixture-dir'])
  assert.equal(page.photos, undefined); assert.equal(f.calls(), 1)
  assert.ok(performance.now() - started < 500, 'slow photo projection is bounded after folders are ready')
  assert.equal(cacheAborted, true)
})

test('deferred work keeps its concurrency slot until cancellation settles', async t => {
  const gate = Promise.withResolvers(), f = fixture({ cache: () => gate.promise }), catalog = createPhotoCatalog({ provider: f.provider })
  t.after(() => { gate.resolve(null); catalog.close() })
  await catalog.firstPage(args(new AbortController().signal))
  await catalog.firstPage(args(new AbortController().signal))
  let finished = false
  const waiting = catalog.firstPage(args(new AbortController().signal)).then(value => { finished = true; return value })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(finished, false, 'additional work waits instead of reporting an error')
  gate.resolve(null)
  assert.ok((await waiting).entries.length)
  assert.ok((await catalog.directories(args(new AbortController().signal))).entries.length)
})

test('an aborted queued request releases its place without blocking later listings', async t => {
  const gate = Promise.withResolvers(), f = fixture({ listGate: gate }), catalog = createPhotoCatalog({ provider: f.provider })
  t.after(() => { gate.resolve(); catalog.close() })
  const first = catalog.firstPage(args(new AbortController().signal)), second = catalog.firstPage(args(new AbortController().signal))
  while (f.calls() < 2) await new Promise(resolve => setTimeout(resolve, 1))
  const controller = new AbortController(), third = catalog.firstPage(args(controller.signal))
  controller.abort()
  await assert.rejects(third)
  gate.resolve(); await Promise.all([first, second])
  assert.ok((await catalog.directories(args(new AbortController().signal))).entries.length)
})

test('frontend consumers share one in-flight request and cancellation is independent', async () => {
  const gate = Promise.withResolvers(); let calls = 0, underlying
  const take = createGalleryInitialRequest(signal => { calls++; underlying = signal; return gate.promise })
  const a = new AbortController(), b = new AbortController()
  const folders = take('directories', a.signal), photos = take('photos', b.signal)
  await Promise.resolve(); a.abort()
  await assert.rejects(folders)
  assert.equal(underlying.aborted, false)
  gate.resolve({ entries: [], nextCursor: null, photos: { entries: [{ name: 'fixture.png' }], nextCursor: null } })
  assert.equal((await photos).entries.length, 1); assert.equal(calls, 1)
  assert.equal(take('photos', new AbortController().signal), null, 'retries use the ordinary endpoint')
})

test('a consumer arriving after completion uses its ordinary endpoint', async () => {
  const take = createGalleryInitialRequest(async () => ({ entries: [], photos: { entries: [] } }))
  assert.deepEqual(await take('photos', new AbortController().signal), { entries: [] })
  assert.equal(take('directories', new AbortController().signal), null)
})

test('aborting both frontend consumers cancels the underlying request', async () => {
  let underlying, calls = 0
  const take = createGalleryInitialRequest(signal => { calls++; underlying = signal; return new Promise(() => {}) })
  const a = new AbortController(), b = new AbortController()
  const folders = take('directories', a.signal), photos = take('photos', b.signal)
  await Promise.resolve(); a.abort(); b.abort()
  await Promise.all([assert.rejects(folders), assert.rejects(photos)])
  assert.equal(calls, 1); assert.equal(underlying.aborted, true)
})

const cachedEntry = n => ({ cacheId: `id-${n}`, cacheVersion: `v-${n}`, cacheRef: `ref-${n}`,
  name: `photo-${n}.jpg`, size: n, updatedAt: '2026-01-01T00:00:00Z' })
const cachedPage = (start, end, nextCursor, directoryVersion = 'v1') => ({
  entries: Array.from({ length: end - start }, (_, i) => cachedEntry(start + i)), nextCursor, directoryVersion,
})

test('a visited folder can cache all pages without fetching images', async () => {
  const requests = []
  const total = 2651
  const result = await buildPhotoFolderIndex({ firstPage: cachedPage(0, 120, '120'),
    readPage: async cursor => {
      requests.push(cursor)
      const start = Number(cursor), end = Math.min(start + 120, total)
      return cachedPage(start, end, end < total ? String(end) : null)
    }, waitForTurn: async () => true,
    signal: new AbortController().signal, budgetBytes: 1_000_000, scannedAt: 10 })
  assert.equal(result.entries.length, total); assert.equal(result.complete, true)
  assert.equal(result.directoryVersion, 'v1'); assert.equal(requests.length, Math.ceil(total / 120) - 1)
})

test('a folder that changes during a scan never replaces its last consistent snapshot', async () => {
  const result = await buildPhotoFolderIndex({ firstPage: cachedPage(0, 1, 'next', 'v1'),
    readPage: async () => cachedPage(1, 2, null, 'v2'), waitForTurn: async () => true,
    signal: new AbortController().signal, budgetBytes: 1_000_000 })
  assert.equal(result, null)
})

test('the byte budget and foreground policy stop work without claiming the folder is complete', async () => {
  const limited = await buildPhotoFolderIndex({ firstPage: cachedPage(0, 10, 'next'), readPage: async () => { throw new Error('must not fetch') },
    waitForTurn: async () => true, signal: new AbortController().signal, budgetBytes: 250 })
  assert(limited.entries.length > 0 && limited.entries.length < 10)
  assert.equal(limited.capacityLimited, true); assert.equal(limited.complete, false)
  const stopped = await buildPhotoFolderIndex({ firstPage: cachedPage(0, 1, 'next'), readPage: async () => { throw new Error('must not fetch') },
    waitForTurn: async () => false, signal: new AbortController().signal, budgetBytes: 1_000_000 })
  assert.equal(stopped, null)
})
