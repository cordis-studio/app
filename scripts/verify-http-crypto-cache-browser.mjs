import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

// Only a loopback fixture server is used. The synthetic hostname resolves to it
// but is not a potentially trustworthy browser origin, like an ordinary LAN URL.
test('persistent cloud cache fails closed when browser crypto is unavailable', { timeout: 45_000 }, async t => {
  const source = await readFile(new URL('../plugins/external-storage/thumbnail-cache.js', import.meta.url), 'utf8')
  const fixture = (request, response) => {
    response.writeHead(200, { 'Content-Type': request.url === '/cache.js' ? 'application/javascript' : 'text/html', 'Cache-Control': 'no-store' })
    response.end(request.url === '/cache.js' ? source : '<!doctype html><title>synthetic cache test</title>')
  }
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-http-crypto-tls-'))
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=nas-fixture.test',
    '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const server = createServer(fixture), secureServer = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, fixture)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => secureServer.listen(0, '127.0.0.1', resolve))
  const port = server.address().port, securePort = secureServer.address().port
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true,
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP nas-fixture.test 127.0.0.1, EXCLUDE localhost'] })
  t.after(async () => { await browser.close(); await Promise.all([server, secureServer].map(item => new Promise(resolve => item.close(resolve))))
    await rm(directory, { recursive: true, force: true }) })
  const context = await browser.newContext({ serviceWorkers: 'block', ignoreHTTPSErrors: true })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    return url.hostname === 'nas-fixture.test' && (url.protocol === 'http:' && url.port === String(port) ||
      url.protocol === 'https:' && url.port === String(securePort))
      ? route.continue() : route.abort('blockedbyclient')
  })
  const insecure = await context.newPage()
  await insecure.goto(`http://nas-fixture.test:${port}/`)
  assert.deepEqual(await insecure.evaluate(() => ({ secure: isSecureContext, subtle: Boolean(crypto.subtle), idb: Boolean(indexedDB) })),
    { secure: false, subtle: false, idb: true })
  const unavailable = await insecure.evaluate(async () => {
    const cache = await import('/cache.js')
    const fixture = { namespace: 'synthetic-http', key: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) }
    let opens = 0
    const original = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (...args) { opens++; return original.apply(this, args) }
    const lease = await cache.thumbnailCacheLease(fixture.namespace)
    const has = await cache.hasThumbnailCache(fixture, 'synthetic-file', 'v1')
    const image = await cache.readThumbnailCache(fixture, 'synthetic-file', 'v1')
    const directory = await cache.readDirectoryCache(fixture, '')
    await cache.writeThumbnailCache(fixture, 'synthetic-file', 'v1', new Blob(['image'], { type: 'image/png' }))
    await cache.writeDirectoryCache(fixture, '', { entries: [{ id: 'f', name: 'synthetic secret', kind: 'file' }] })
    let fakeCalls = 0
    Object.defineProperty(window, 'crypto', { configurable: true, value: {
      getRandomValues() { fakeCalls++; throw new Error('must not use insecure-context crypto') },
      subtle: Object.fromEntries(['digest', 'importKey', 'encrypt', 'decrypt'].map(name => [name, () => { fakeCalls++; throw new Error('must not use insecure-context crypto') }])),
    } })
    const exposedLease = await cache.thumbnailCacheLease(fixture.namespace)
    const exposedHas = await cache.hasThumbnailCache(fixture, 'synthetic-file', 'v1')
    const exposedImage = await cache.readThumbnailCache(fixture, 'synthetic-file', 'v1')
    await cache.writeThumbnailCache(fixture, 'synthetic-file', 'v1', new Blob(['image'], { type: 'image/png' }))
    await cache.writeDirectoryCache(fixture, '', { entries: [{ id: 'f', name: 'synthetic secret', kind: 'file' }] })
    IDBFactory.prototype.open = original
    return { lease: lease ?? null, has, image, directory, opens, exposedLease: exposedLease ?? null, exposedHas, exposedImage, fakeCalls }
  })
  assert.deepEqual(unavailable, { lease: null, has: false, image: null, directory: null, opens: 0,
    exposedLease: null, exposedHas: false, exposedImage: null, fakeCalls: 0 })
  const secure = await context.newPage()
  await secure.goto(`https://nas-fixture.test:${securePort}/`)
  assert.equal(await secure.evaluate(() => isSecureContext && Boolean(crypto.subtle)), true)
  const result = await secure.evaluate(async () => {
    const cache = await import('/cache.js')
    const fixture = { namespace: 'synthetic-https', key: btoa(String.fromCharCode(...new Uint8Array(32).fill(3))) }
    const blob = new Blob(['synthetic private image'], { type: 'image/png' })
    const listing = { entries: [{ id: 'f', name: 'synthetic private name', kind: 'file' }] }
    await cache.writeThumbnailCache(fixture, 'file', 'v1', blob)
    await cache.writeDirectoryCache(fixture, '', listing)
    const db = await new Promise((resolve, reject) => { const req = indexedDB.open('cordiss.remote-thumbnails.v1'); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error) })
    const before = await new Promise((resolve, reject) => { const req = db.transaction('images').objectStore('images').getAll(); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error) })
    db.close()
    const beforeRows = before.map(row => ({ kind: row.kind, data: btoa(String.fromCharCode(...new Uint8Array(row.data))), iv: [...row.iv] }))
    const genuine = window.crypto, originalOpen = IDBFactory.prototype.open
    let opens = 0
    IDBFactory.prototype.open = function (...args) { opens++; return originalOpen.apply(this, args) }
    const variants = [
      { subtle: undefined, getRandomValues: genuine.getRandomValues.bind(genuine) },
      { subtle: genuine.subtle },
      { subtle: genuine.subtle, getRandomValues() { throw new Error('synthetic randomness failure') } },
      undefined,
    ]
    const observations = []
    for (const value of variants) {
      Object.defineProperty(window, 'crypto', { configurable: true, value })
      const lease = await cache.thumbnailCacheLease(fixture.namespace)
      const has = await cache.hasThumbnailCache(fixture, 'file', 'v1')
      const image = await cache.readThumbnailCache(fixture, 'file', 'v1')
      const directory = await cache.readDirectoryCache(fixture, '')
      await cache.writeThumbnailCache(fixture, 'other', 'v1', blob)
      await cache.writeDirectoryCache(fixture, 'other', listing)
      const controller = new AbortController(); controller.abort()
      const aborted = await cache.writeThumbnailCache(fixture, 'aborted', 'v1', blob, controller.signal).then(() => false, () => true)
      observations.push({ lease: lease ?? null, has, image, directory, aborted })
    }
    let release
    const gate = new Promise(resolve => { release = resolve }), starts = []
    const jobs = Array.from({ length: 4 }, (_, index) => cache.limitThumbnailWork(() => { starts.push(index); return gate }, new AbortController().signal))
    const controller = new AbortController(), cancelled = cache.limitThumbnailWork(() => { starts.push(4) }, controller.signal).then(() => false, () => true)
    controller.abort(); const cancelResult = await cancelled
    release(); await Promise.all(jobs)
    IDBFactory.prototype.open = originalOpen
    Object.defineProperty(window, 'crypto', { configurable: true, value: genuine })
    const restoredImage = await cache.readThumbnailCache(fixture, 'file', 'v1')
    const restoredDirectory = await cache.readDirectoryCache(fixture, '')
    const database = await new Promise((resolve, reject) => { const req = indexedDB.open('cordiss.remote-thumbnails.v1'); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error) })
    const after = await new Promise((resolve, reject) => { const req = database.transaction('images').objectStore('images').getAll(); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error) })
    database.close()
    const afterRows = after.map(row => ({ kind: row.kind, data: btoa(String.fromCharCode(...new Uint8Array(row.data))), iv: [...row.iv] }))
    return { beforeRows, afterRows, observations, opens, cancelResult, starts, image: await restoredImage.text(), entries: restoredDirectory.entries }
  })
  assert.equal(result.beforeRows.length, 2)
  assert.ok(result.beforeRows.every(row => row.iv.length === 12 && !atob(row.data).includes('synthetic private')))
  assert.deepEqual(result.afterRows, result.beforeRows, 'Old ciphertext remains intact and no new cache rows are stored')
  assert.deepEqual(result.observations, Array.from({ length: 4 }, () => ({ lease: null, has: false, image: null, directory: null, aborted: true })))
  assert.equal(result.opens, 0, 'Unavailable crypto must not open the persistent cache')
  assert.equal(result.cancelResult, true); assert.deepEqual(result.starts, [0, 1, 2, 3])
  assert.equal(result.image, 'synthetic private image'); assert.equal(result.entries[0].name, 'synthetic private name')
})

test('online files and progressive previews work on ordinary LAN HTTP without persistent cache', { timeout: 45_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-http-cache-ui-'))
  const admin = { username: 'http-cache-fixture', password: 'fixture-password' }
  const db = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await db.bootstrapAdministrator({ ...admin, permissions: administratorPermissions }); db.close()
  const probe = createServer(); await new Promise(resolvePort => probe.listen(0, '127.0.0.1', resolvePort))
  const port = probe.address().port; await new Promise(resolveClose => probe.close(resolveClose))
  const origin = `http://nas-fixture.test:${port}`
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port, origin: `http://127.0.0.1:${port}`, bindHost: '127.0.0.1', dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true,
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP nas-fixture.test 127.0.0.1, EXCLUDE localhost'] })
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block', viewport: { width: 1280, height: 850 } })
  await context.addInitScript(() => {
    window.cacheFixtureOpens = 0
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (name, ...args) {
      if (name === 'cordiss.remote-thumbnails.v1') window.cacheFixtureOpens++
      return open.call(this, name, ...args)
    }
  })
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'))
  await context.route('**/v1/plugins/identity/me', route => route.fulfill({ json: { principal: {
    id: 'fixture-user', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'], groupIds: [],
  }, profile: null } }))
  const source = { id: 'dav-fixture', label: '合成云盘', type: 'webdav', editable: false }
  const key = Buffer.alloc(32, 7).toString('base64url'), cache = { namespace: 'http-fixture-namespace', key }
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg==', 'base64')
  const entries = ['A.png', 'B.png'].map(name => ({ name, kind: 'file', size: image.length, cacheVersion: 'fixture-etag' }))
  await context.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: [source] }))
  await context.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries, truncated: false, thumbnailCache: cache } }))
  await context.route('**/v1/plugins/external-storage/thumbnail-cache-context?*', route => route.fulfill({ json: { thumbnailCache: cache } }))
  await context.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: { quota: { kind: 'unknown' } } }))
  await context.route('**/v1/plugins/external-storage/preview?*', route => route.fulfill({ status: 200, body: image, contentType: 'image/png' }))
  let releaseA, denied = false, denialRequests = 0
  let gateA = new Promise(resolveGate => { releaseA = resolveGate })
  await context.route('**/v1/plugins/external-storage/thumbnail?*', async route => {
    const path = new URL(route.request().url()).searchParams.get('path')
    if (denied) { denialRequests++; return route.fulfill({ status: 403, json: { error: 'forbidden' } }).catch(() => {}) }
    if (path === 'A.png') await gateA
    return route.fulfill({ status: 200, body: image, contentType: 'image/png' }).catch(() => {})
  })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/app/plugins/storage/remote/dav-fixture')
  assert.equal(await page.evaluate(() => isSecureContext), false)
  const canvas = page.locator('.storage-canvas')
  const item = name => canvas.getByRole('button', { name, exact: true })
  await item('B.png').locator('img.storage-file-thumbnail').waitFor()
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 0, 'A slow preview must not block a fast one')
  releaseA(); await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await item('A.png').dblclick()
  const viewer = page.getByRole('dialog', { name: 'A.png' }); await viewer.locator('img.media-image-preview').waitFor()
  await viewer.getByRole('button', { name: '关闭' }).click()
  assert.equal(await page.evaluate(() => window.cacheFixtureOpens), 0)
  denied = true
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.storage-canvas') && !document.querySelector('.storage-file-thumbnail'))
  for (let i = 0; i < 100 && !denialRequests; i++) await page.waitForTimeout(50)
  assert.ok(denialRequests > 0)
  await page.waitForTimeout(250)
  assert.equal(await page.locator('.storage-file-thumbnail').count(), 0, 'A denied source must not redisplay an old image')
  assert.equal(await page.evaluate(() => window.cacheFixtureOpens), 0)
  assert.deepEqual(errors, [])
})
