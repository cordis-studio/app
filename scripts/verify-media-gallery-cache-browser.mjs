// Targeted gallery cache check: build first, then run this file with node --test.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'
import { fixture } from '../test/fixtures/virtual-photo-sftp-fixture.mjs'
import { jpeg, photo } from '../test/fixtures/jpeg-thumbnail-fixture.mjs'

test('a large nested gallery builds a bounded whole-folder cache and recovers from changes', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-gallery-folder-cache-'))
  const credentials = { username: 'gallery-cache-fixture', password: 'synthetic-gallery-cache-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const sftp = await fixture(), exif = photo(), original = Buffer.concat([exif.subarray(0, -2), jpeg.subarray(2)])
  sftp.addTestPhoto('fixture-root.jpg', original)
  sftp.addTestDirectory('fixture-folder-remove')
  for (let i = 0; i < 382; i++) sftp.addNestedTestPhoto('fixture-nested-extra-' + String(i).padStart(3, '0') + '.jpg', original)
  sftp.addNestedTestPhoto('fixture-nested-keep.jpg', original)
  sftp.addNestedTestPhoto('fixture-nested-remove.jpg', original)
  let app, browser
  t.after(async () => {
    try { await browser?.close() } finally {
      try { await app?.close(); await new Promise(done => sftp.server.close(done)) } finally { await rm(dir, { recursive: true, force: true }) }
    }
  })
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', allowLoopbackSecureContext: true,
    dataDirectory: dir, pluginStore: [], hostFiles: [], externalStorage: [] },
    { verifySftpPolicy: async () => ({ allowed: true, stamp: 'a'.repeat(64) }),
      webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/') })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]; await login.arrayBuffer()
  async function action(name, input) {
    const response = await fetch(origin + '/v1/actions/external-storage.' + name, { method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
    assert.equal(response.status, 200, name)
    return (await response.json()).result
  }
  const source = await action('sftp-save-source', { label: 'Synthetic NAS', host: sftp.source.host, port: sftp.source.port,
    username: sftp.source.username, fingerprint: sftp.source.fingerprint })
  sftp.setPublicKey(source.publicKey)
  await action('sftp-activate', { id: source.id, revision: source.revision })
  const album = await action('photo-virtual-save', { source: source.id, label: 'Synthetic album', parts: ['data'], groupIds: [] })
  async function cacheContext(headers = {}) {
    return new Promise((resolve, reject) => {
      const request = httpRequest(origin + '/v1/actions/media.photo-cache-context', { method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', ...headers } }, response => {
        const chunks = []; response.on('data', value => chunks.push(value)); response.on('end', () => {
          try { assert.equal(response.statusCode, 200); resolve(JSON.parse(Buffer.concat(chunks)).result.thumbnailCache) } catch (error) { reject(error) }
        })
      })
      request.on('error', reject); request.end(JSON.stringify({ input: { source: album.id } }))
    })
  }
  assert.match((await cacheContext())?.key ?? '', /^[A-Za-z0-9_-]{43}$/)
  assert.equal(await cacheContext({ Host: 'untrusted.example', 'X-Forwarded-Proto': 'https' }), null,
    'unverified requests cannot obtain the photo cache key')
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(10_000)
  await page.goto(origin + '/app/plugins/storage/media?type=image&photo-source=' + encodeURIComponent('nas:' + album.id))
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const canvas = page.locator('.storage-canvas')
  const item = name => canvas.getByRole('button', { name, exact: true })
  await item('fixture-root.jpg').locator('img:not(.media-photo-loader)').waitFor()
  let injectedFailure = 0, retryRequests = 0
  const omitCombinedPhotos = async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.has('directory') && url.searchParams.get('withPhotos') === '1') {
      const response = await route.fetch(), value = await response.json()
      delete value.photos
      await route.fulfill({ response, json: value }); return
    }
    await route.continue()
  }
  const failFirstPhotoPage = async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.has('directory') && !url.searchParams.has('cursor')) {
      if (!injectedFailure++) { await route.fulfill({ status: 503, json: { error: 'unavailable' } }); return }
      retryRequests++
    }
    await route.continue()
  }
  await page.route('**/v1/plugins/media/photo-directories?*', omitCombinedPhotos)
  await page.route('**/v1/plugins/media/photos?*', failFirstPhotoPage)
  await item('nested').dblclick()
  await item('fixture-nested-extra-000.jpg').waitFor()
  assert.equal(injectedFailure >= 1, true); assert.equal(retryRequests >= 1, true)
  assert.equal(await page.getByText('暂时无法加载更多照片。').count(), 0, 'a transient error is retried automatically')
  await page.unroute('**/v1/plugins/media/photo-directories?*', omitCombinedPhotos)
  await page.unroute('**/v1/plugins/media/photos?*', failFirstPhotoPage)
  let indexInspection
  for (let attempt = 0; attempt < 120; attempt++) {
    indexInspection = await page.evaluate(async () => new Promise(resolve => {
      const request = indexedDB.open('cordiss.remote-thumbnails.v1', 1)
      request.onerror = () => resolve({ count: 0, maxBytes: 0, plaintext: false })
      request.onsuccess = () => {
        const db = request.result, get = db.transaction('images', 'readonly').objectStore('images').getAll()
        get.onerror = () => { db.close(); resolve({ count: 0, maxBytes: 0, plaintext: false }) }
        get.onsuccess = () => {
          const rows = get.result.filter(row => row.kind === 'photo-directory'); db.close()
          resolve({ count: rows.length, maxBytes: Math.max(0, ...rows.map(row => row.data.byteLength)),
            plaintext: rows.some(row => new TextDecoder().decode(row.data).includes('fixture-nested')) })
        }
      }
    }))
    if (indexInspection.maxBytes > 80_000) break
    await page.waitForTimeout(250)
  }
  assert(indexInspection.maxBytes > 80_000 && !indexInspection.plaintext,
    `whole-folder index must be encrypted and available without scrolling: ${JSON.stringify(indexInspection)}`)
  assert.equal(await item('fixture-nested-keep.jpg').count(), 0, 'background indexing does not render the whole folder')
  for (let attempt = 0; attempt < 20 && !(await item('fixture-nested-keep.jpg').count()); attempt++) {
    await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(250)
  }
  await item('fixture-nested-keep.jpg').scrollIntoViewIfNeeded()
  await item('fixture-nested-keep.jpg').locator('img:not(.media-photo-loader)').waitFor()
  await item('fixture-nested-remove.jpg').locator('img:not(.media-photo-loader)').waitFor()
  await page.waitForFunction(async () => {
    if (!(await indexedDB.databases()).some(row => row.name === 'cordiss.remote-thumbnails.v1')) return false
    return new Promise(resolve => {
      const request = indexedDB.open('cordiss.remote-thumbnails.v1', 1)
      request.onerror = () => resolve(false)
      request.onsuccess = () => {
        const db = request.result, get = db.transaction('images', 'readonly').objectStore('images').getAll()
        get.onerror = () => { db.close(); resolve(false) }
        get.onsuccess = () => { const rows = get.result; db.close(); resolve(rows.filter(row => row.kind === 'thumbnail').length >= 3 && rows.filter(row => row.kind === 'directory').length >= 2) }
      }
    })
  }, null, { timeout: 10_000 })
  await page.waitForTimeout(500)

  await page.locator('.app-main').evaluate(element => { element.scrollTop = 0 })
  await page.reload(); await item('nested').waitFor()
  let unchangedPageReads = 0
  const countUnchangedPages = request => {
    const url = new URL(request.url())
    if (url.pathname === '/v1/plugins/media/photos' && url.searchParams.has('directory') && url.searchParams.has('cursor')) unchangedPageReads++
  }
  page.on('request', countUnchangedPages)
  await item('nested').dblclick(); await item('fixture-nested-extra-000.jpg').waitFor()
  await page.waitForTimeout(1500)
  assert(unchangedPageReads <= 1, 'a recently indexed, unchanged folder is not fully scanned again')
  page.off('request', countUnchangedPages)
  let laterFailure = false, laterRetry = 0
  const failLaterPage = async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.has('directory') && url.searchParams.has('cursor')) {
      if (!laterFailure) { laterFailure = true; await route.fulfill({ status: 503, json: { error: 'unavailable' } }); return }
      laterRetry++
    }
    await route.continue()
  }
  await page.route('**/v1/plugins/media/photos?*', failLaterPage)
  await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
  for (let attempt = 0; attempt < 20 && !laterRetry; attempt++) {
    await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(150)
  }
  assert.equal(laterFailure, true); assert(laterRetry >= 1, 'later photo pages retry transient errors')
  assert.equal(await page.getByText('暂时无法加载更多照片。').count(), 0)
  await page.unroute('**/v1/plugins/media/photos?*', failLaterPage)

  await page.locator('.app-main').evaluate(element => { element.scrollTop = 0 })
  await page.reload(); await item('nested').waitFor()
  sftp.removeNestedTestPhoto('fixture-nested-remove.jpg')
  sftp.addNestedTestPhoto('fixture-nested-new.jpg', original)
  const liveKeep = Promise.withResolvers(), thumbnailRequests = new Set()
  const observeRequest = request => {
    if (new URL(request.url()).pathname.endsWith('/photo-thumbnail')) thumbnailRequests.add(request.url())
  }
  const observeResponse = async response => {
    const pathname = new URL(response.url()).pathname
    if (response.status() !== 200 || !['/v1/plugins/media/photos', '/v1/plugins/media/photo-directories'].includes(pathname)) return
    try {
      const value = await response.json(), rows = value.photos?.entries ?? value.entries
      const keep = rows?.find(row => row.name === 'fixture-nested-keep.jpg')
      if (keep?.thumbnailUrl) liveKeep.resolve(new URL(keep.thumbnailUrl, origin).href)
    } catch {}
  }
  page.on('request', observeRequest); page.on('response', observeResponse)
  const gate = Promise.withResolvers(); let blocked = 0
  const holdNested = async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.has('directory') || url.pathname === '/v1/actions/media.photo-cache-check') {
      blocked++; await gate.promise
    }
    await route.continue().catch(() => {})
  }
  await page.route('**/v1/plugins/media/photo-directories?*', holdNested)
  await page.route('**/v1/plugins/media/photos?*', holdNested)
  await page.route('**/v1/actions/media.photo-cache-check', holdNested)
  try {
    await item('nested').dblclick()
    await item('fixture-nested-extra-000.jpg').waitFor({ timeout: 6000 })
    for (let attempt = 0; attempt < 20 && !(await item('fixture-nested-keep.jpg').count()); attempt++) {
      await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
      await page.waitForTimeout(150)
    }
    await item('fixture-nested-extra-381.jpg').waitFor({ timeout: 6000 })
    await item('fixture-nested-keep.jpg').scrollIntoViewIfNeeded()
    await item('fixture-nested-keep.jpg').locator('img:not(.media-photo-loader)').waitFor({ timeout: 6000 })
    await item('fixture-nested-remove.jpg').locator('img:not(.media-photo-loader)').waitFor({ timeout: 6000 })
    assert.ok(blocked > 0, 'cached folder appears while live requests are still waiting')
  } finally { gate.resolve() }
  await item('fixture-nested-remove.jpg').waitFor({ state: 'detached', timeout: 15_000 })
  await item('fixture-nested-keep.jpg').waitFor()
  await item('fixture-nested-new.jpg').waitFor({ timeout: 15_000 })
  const keepThumbnail = await Promise.race([liveKeep.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('live cached photo was not revalidated')), 10_000))])
  await item('fixture-nested-keep.jpg').scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  assert.equal(thumbnailRequests.has(keepThumbnail), false, 'unchanged cached thumbnails do not download again')
  page.off('request', observeRequest); page.off('response', observeResponse)
  await page.unroute('**/v1/plugins/media/photo-directories?*', holdNested)
  await page.unroute('**/v1/plugins/media/photos?*', holdNested)
  await page.unroute('**/v1/actions/media.photo-cache-check', holdNested)

  const rootGate = Promise.withResolvers()
  sftp.removeTestDirectory('fixture-folder-remove')
  const holdRoot = async route => { await rootGate.promise; await route.continue().catch(() => {}) }
  await page.route('**/v1/plugins/media/photo-directories?*', holdRoot)
  await page.route('**/v1/plugins/media/photos?*', holdRoot)
  try {
    await page.reload()
    await item('fixture-root.jpg').waitFor({ timeout: 6000 })
    await item('nested').waitFor({ timeout: 6000 })
    await item('fixture-folder-remove').waitFor({ timeout: 6000 })
    assert.equal(await item('nested').count(), 1, 'cached subdirectories appear while the live listing is blocked')
    assert.equal(await item('fixture-nested-keep.jpg').count(), 0, 'nested cache must not replace the root cache')
  } finally { rootGate.resolve() }
  await item('fixture-folder-remove').waitFor({ state: 'detached', timeout: 15_000 })
  await page.unroute('**/v1/plugins/media/photo-directories?*', holdRoot)
  await page.unroute('**/v1/plugins/media/photos?*', holdRoot)

  // A server restart or an expired token must not strand a nested folder.
  const recovered = Promise.withResolvers()
  let staleDirectory = null
  const expireOnce = async route => {
    const url = new URL(route.request().url()), directory = url.searchParams.get('directory')
    if (directory && !staleDirectory) {
      staleDirectory = directory
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_cursor' }) })
      return
    }
    if (directory && directory !== staleDirectory) recovered.resolve(directory)
    await route.continue().catch(() => {})
  }
  await page.route('**/v1/plugins/media/photo-directories?*', expireOnce)
  await item('nested').dblclick()
  const renewedDirectory = await Promise.race([recovered.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('directory token was not renewed')), 10_000))])
  assert.notEqual(renewedDirectory, staleDirectory)
  for (let attempt = 0; attempt < 20 && !(await item('fixture-nested-keep.jpg').count()); attempt++) {
    await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(150)
  }
  await item('fixture-nested-keep.jpg').waitFor()
  await page.unroute('**/v1/plugins/media/photo-directories?*', expireOnce)

  const cacheModule = await readFile(new URL('../plugins/external-storage/thumbnail-cache.js', import.meta.url), 'utf8')
  const cacheChecks = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
    try {
      const cache = await import(url), key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const context = { namespace: 'synthetic-eviction', key }, signal = new AbortController().signal
      await cache.writePhotoDirectoryCache(context, 'visited-folder', { entries: [{ name: 'newest' }], complete: true, scannedAt: 200 }, signal)
      await cache.writePhotoDirectoryCache(context, 'visited-folder', { entries: [{ name: 'older' }], complete: true, scannedAt: 100 }, signal)
      const newest = (await cache.readPhotoDirectoryCache(context, 'visited-folder'))?.entries[0]?.name
      const isolated = await cache.readPhotoDirectoryCache({ ...context, namespace: 'synthetic-other' }, 'visited-folder')
      const largeEntries = Array.from({ length: 2651 }, (_, i) => ({ cacheId: 'synthetic-' + i, cacheVersion: 'v1', name: 'photo-' + i }))
      await cache.writePhotoDirectoryCache(context, 'large-folder', { entries: largeEntries, complete: true, scannedAt: 200 }, signal)
      const large = await cache.readPhotoDirectoryCache(context, 'large-folder')
      const largeCount = (await cache.filterDeniedThumbnailCacheEntries(context, large.entries)).length
      const image = new Blob([new Uint8Array(200)], { type: 'image/png' })
      for (let i = 0; i < 260; i++) await cache.writeThumbnailCache(context, 'thumbnail-' + i, 'v1', image, signal)
      const survives = (await cache.readPhotoDirectoryCache(context, 'visited-folder'))?.complete === true
      await cache.clearThumbnailCache(context.namespace, { includeDirectories: true })
      const cleared = (await cache.readPhotoDirectoryCache(context, 'visited-folder')) === null
      return { newest, isolated, largeCount, survives, cleared }
    } finally { URL.revokeObjectURL(url) }
  }, cacheModule)
  assert.deepEqual(cacheChecks, { newest: 'newest', isolated: null, largeCount: 2651, survives: true, cleared: true },
    'folder indexes are isolated, ordered, retained alongside thumbnails, and cleared on invalidation')

  // During an application restart a transient conflict can temporarily block
  // the selected source. It may return only after a new authorized source
  // listing confirms that the account can still access it.
  let conflictSent = false, denySource = false, deniedChecks = 0
  const transientConflict = async route => {
    const url = new URL(route.request().url())
    if (!conflictSent && !url.searchParams.has('directory')) {
      conflictSent = true; denySource = true
      await route.fulfill({ status: 409, json: { error: 'conflict' } }); return
    }
    await route.continue().catch(() => {})
  }
  const withholdSource = async route => {
    if (denySource) { deniedChecks++; await route.fulfill({ status: 200, json: { sources: [], canManageVirtual: true } }); return }
    await route.continue().catch(() => {})
  }
  await page.route('**/v1/plugins/media/photo-directories?*', transientConflict)
  await page.route('**/v1/plugins/media/photo-sources', withholdSource)
  try {
    await page.reload()
    const navigationStart = await page.evaluate(() => performance.timeOrigin)
    await page.getByText('暂时无法读取此位置。', { exact: true }).waitFor({ timeout: 10_000 })
    await page.waitForTimeout(3500)
    assert.ok(deniedChecks > 0, 'the source is rechecked after a transient failure')
    assert.equal(await item('nested').count(), 0, 'an unconfirmed source remains blocked')
    denySource = false
    await item('nested').waitFor({ timeout: 25_000 })
    assert.equal(await page.evaluate(() => performance.timeOrigin), navigationStart, 'the page recovers without a reload')
  } finally {
    await page.unroute('**/v1/plugins/media/photo-directories?*', transientConflict)
    await page.unroute('**/v1/plugins/media/photo-sources', withholdSource)
  }
})

test('the home gallery and gallery shortcut share one writable folder and its linked photo sources', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-gallery-unified-'))
  const credentials = { username: 'unified-gallery', password: 'unified-gallery-fixture-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const { id } = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  identity.close()
  const sftp = await fixture()
  let app, browser
  t.after(async () => {
    try { await browser?.close() } finally {
      try { await app?.close(); await new Promise(done => sftp.server.close(done)) } finally { await rm(dir, { recursive: true, force: true }) }
    }
  })
  sftp.addTestPhoto('fixture-source-photo.jpg', jpeg)
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', allowLoopbackSecureContext: true,
    dataDirectory: dir, pluginStore: [], hostFiles: [], externalStorage: [] },
  { verifySftpPolicy: async () => ({ allowed: true, stamp: 'a'.repeat(64) }),
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/') })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', hasTouch: true, viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(); page.setDefaultTimeout(10_000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  assert.equal((await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })).status(), 200)
  async function action(name, input) {
    const response = await context.request.post(origin + '/v1/actions/external-storage.' + name,
      { headers: { Origin: origin }, data: { input } })
    assert.equal(response.status(), 200, name)
    return (await response.json()).result
  }
  const source = await action('sftp-save-source', { label: 'Synthetic NAS', host: sftp.source.host, port: sftp.source.port,
    username: sftp.source.username, fingerprint: sftp.source.fingerprint })
  sftp.setPublicKey(source.publicKey)
  await action('sftp-activate', { id: source.id, revision: source.revision })
  await action('photo-virtual-save', { source: source.id, label: 'NAS 测试相册', parts: ['data'], groupIds: [] })
  const storage = origin + '/v1/plugins/storage/user/' + id
  const root = await (await context.request.get(storage + '/entries')).json()
  const gallery = root.find(entry => entry.name === '图库' && entry.kind === 'directory')
  assert.ok(gallery)
  assert.equal((await context.request.post(storage + '/entries', { headers: { Origin: origin },
    data: { name: '个人相册', parentId: gallery.id } })).status(), 201)
  const item = name => page.locator('.storage-canvas').getByRole('button', { name, exact: true })
  const shortcut = () => page.locator('#module-list').getByRole('link', { name: '图库', exact: true })
  async function assertContentFillsPage() {
    const layout = await page.evaluate(() => {
      const main = document.querySelector('.app-main'), canvas = document.querySelector('.storage-canvas')
      const footer = document.querySelector('.storage-capacity')
      const mainBox = main.getBoundingClientRect(), canvasBox = canvas.getBoundingClientRect(), footerBox = footer.getBoundingClientRect()
      return { availableBottom: mainBox.bottom - parseFloat(getComputedStyle(main).paddingBottom), footerBottom: footerBox.bottom,
        canvasHeight: canvasBox.height, mainHeight: mainBox.height }
    })
    assert.ok(Math.abs(layout.footerBottom - layout.availableBottom) <= 2,
      `Storage usage should stay at the bottom of the content area: ${JSON.stringify(layout)}`)
    assert.ok(layout.canvasHeight > layout.mainHeight / 2, 'The gallery should fill the available middle area')
  }
  await page.goto(origin + '/app/plugins/storage/users/' + id + '/' + encodeURIComponent('图库'))
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/media')
  await item('NAS 测试相册').waitFor(); await item('个人相册').waitFor()
  await assertContentFillsPage()
  await page.setViewportSize({ width: 1682, height: 1800 })
  await assertContentFillsPage()
  await page.setViewportSize({ width: 1280, height: 850 })
  await page.getByRole('button', { name: '新建虚拟目录', exact: true }).waitFor()
  const emptySources = route => route.fulfill({ json: { sources: [], canManageVirtual: false } })
  const emptyGallery = route => new URL(route.request().url()).searchParams.get('parentId') === gallery.id ?
    route.fulfill({ json: [] }) : route.continue()
  await page.route('**/v1/plugins/media/photo-sources', emptySources)
  await page.route('**/v1/plugins/storage/user/**/entries?*', emptyGallery)
  await page.reload()
  await page.getByText('暂无文件', { exact: true }).waitFor()
  await assertContentFillsPage()
  const emptyOffset = await page.locator('.storage-empty').evaluate(element => {
    const empty = element.getBoundingClientRect(), canvas = element.closest('.storage-canvas').getBoundingClientRect()
    return Math.abs(empty.top + empty.height / 2 - (canvas.top + canvas.height / 2))
  })
  assert.ok(emptyOffset <= 2, 'The empty gallery remains vertically centered')
  await page.unroute('**/v1/plugins/media/photo-sources', emptySources)
  await page.unroute('**/v1/plugins/storage/user/**/entries?*', emptyGallery)
  await page.reload()
  await item('NAS 测试相册').waitFor(); await item('个人相册').waitFor()
  assert.equal(await item('音乐').count(), 0)
  assert.equal(await item('视频').count(), 0)
  assert.equal(await item('图库').count(), 0)
  const first = await page.locator('.storage-canvas [data-file-entry]').evaluateAll(rows => rows.map(row => row.getAttribute('data-file-entry')).sort())
  await shortcut().click()
  await item('NAS 测试相册').waitFor(); await item('个人相册').waitFor()
  assert.deepEqual(await page.locator('.storage-canvas [data-file-entry]').evaluateAll(rows => rows.map(row => row.getAttribute('data-file-entry')).sort()), first)
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  await item('图库').dblclick()
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/media')
  await item('NAS 测试相册').waitFor(); await item('个人相册').waitFor()
  await page.locator('input[type=file]').setInputFiles({ name: '个人照片.jpg', mimeType: 'image/jpeg', buffer: jpeg })
  const upload = page.getByRole('dialog', { name: '上传文件' })
  await upload.getByText('已完成', { exact: true }).waitFor()
  await upload.getByRole('button', { name: '关闭', exact: true }).click()
  await item('个人照片.jpg').waitFor()
  await item('个人照片.jpg').locator('img').waitFor()
  await page.waitForFunction(() => [...document.querySelectorAll('.storage-file-name')]
    .some(button => button.getAttribute('aria-label') === '个人照片.jpg' && button.querySelector('img')?.naturalWidth > 0))
  assert.ok((await (await context.request.get(storage + '/entries?parentId=' + gallery.id)).json()).some(entry => entry.name === '个人照片.jpg'))
  await item('个人相册').click({ button: 'right' })
  await page.getByRole('button', { name: '重命名', exact: true }).click()
  const rename = page.getByRole('dialog', { name: '重命名' })
  await rename.getByLabel('名称', { exact: true }).fill('个人相册改名')
  await rename.getByRole('button', { name: '保存', exact: true }).click()
  await item('个人相册改名').waitFor()
  await item('个人相册改名').dblclick()
  await page.waitForURL(url => decodeURIComponent(url.pathname).endsWith('/图库/个人相册改名'))
  await shortcut().click(); await item('个人相册改名').waitFor()
  await item('个人相册改名').click()
  await item('NAS 测试相册').click({ modifiers: ['Meta'] })
  assert.equal(await page.locator('.storage-canvas [data-file-selected="true"]').count(), 2)
  assert.equal(await item('NAS 测试相册').getAttribute('draggable'), 'false')
  assert.equal(await page.getByRole('button', { name: '批量移到回收站' }).count(), 0,
    'a linked source cannot be included in a destructive file operation')
  await item('NAS 测试相册').dblclick()
  await item('fixture-source-photo.jpg').waitFor()
  await shortcut().click(); await item('个人照片.jpg').waitFor(); await item('NAS 测试相册').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await item('个人照片.jpg').waitFor(); await item('NAS 测试相册').waitFor()
  await assertContentFillsPage()
  await item('NAS 测试相册').tap()
  await item('fixture-source-photo.jpg').waitFor()
  assert.deepEqual(errors, [])
  await context.close()
})
