import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { decodeGoogleSegment } from '../plugins/external-storage/google-drive.js'
import { openPluginState } from '../src/plugin-state.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

function crc32(bytes) {
  let value = 0xffffffff
  for (const byte of bytes) {
    value ^= byte
    for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const label = Buffer.from(type), length = Buffer.alloc(4), crc = Buffer.alloc(4)
  length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([label, data])))
  return Buffer.concat([length, label, data, crc])
}
function image(red, green, blue) {
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, red, green, blue, 255]))), chunk('IEND', Buffer.alloc(0))])
}

test('remote thumbnails load progressively and encrypted cache respects authorization changes', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-cloud-preview-'))
  const admin = { username: 'preview-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'preview-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Preview readers', permissions: ['storage:access', 'storage:read'] })
  const other = await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()
  const state = await openPluginState(dir)
  state.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, removed: [], overrides: [{
    id: 'gdrive-preview', type: 'google-drive', label: 'Google 示例', subjects: [owner.id, other.id], revision: 1,
    google: { clientId: 'synthetic-client', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access',
      expiresAt: Date.now() + 3_600_000, grantId: 'grant-one' },
  }] }))
  state.close()
  const images = { 'image-a': image(255, 0, 0), 'image-b': image(0, 255, 0), 'image-c': image(0, 0, 255) }
  const updated = image(255, 255, 0)
  const files = ['image-a', 'image-b', 'image-c'].map((id, index) => ({ id, name: `${String.fromCharCode(65 + index)}.png`,
    mimeType: 'image/png', size: String(images[id].length), version: '4', thumbnailVersion: '2',
    thumbnailLink: 'https://lh3.googleusercontent.com/synthetic-' + id, capabilities: { canDownload: true } }))
  const doc = { id: 'doc', name: '文档', mimeType: 'application/vnd.google-apps.document', version: '4', thumbnailVersion: '2',
    thumbnailLink: 'https://lh3.googleusercontent.com/synthetic-doc', capabilities: { canDownload: false } }
  const revoked = new Set(), originalFetch = globalThis.fetch
  let providerMode = 'online'
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname !== 'www.googleapis.com') {
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Unexpected external network request')
      return originalFetch(input, options)
    }
    assert.equal(options.method ?? 'GET', 'GET')
    if (providerMode === 'offline') throw new Error('synthetic upstream unavailable')
    if (providerMode === 'timeout') await new Promise((resolve, reject) => {
      if (options.signal.aborted) reject(options.signal.reason)
      else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
    if (providerMode === 'rate') return Response.json({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }, { status: 403 })
    if (providerMode === 'deny') return Response.json({ error: { errors: [{ reason: 'insufficientFilePermissions' }] } }, { status: 403 })
    if (url.pathname === '/drive/v3/about') return Response.json({ storageQuota: { usage: '10', limit: '100' } })
    if (url.pathname === '/drive/v3/files') return Response.json({ files: [...files, doc] })
    const id = url.pathname.split('/').at(-1)
    if (revoked.has(id)) return new Response(null, { status: 403 })
    const item = [...files, doc].find(file => file.id === id)
    if (!item) return new Response(null, { status: 404 })
    if (url.searchParams.get('alt') === 'media') return new Response(images[id], { headers: {
      'Content-Type': 'image/png', 'Content-Length': String(images[id].length),
    } })
    return Response.json(item)
  }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  let phase = 'first', release
  let freshGate = new Promise(resolveGate => { release = resolveGate })
  const calls = []
  await page.route('**/v1/plugins/external-storage/thumbnail?*', async route => {
    const params = new URL(route.request().url()).searchParams
    const id = decodeGoogleSegment(params.get('path').split('/').at(-1)).id
    calls.push([phase, id])
    if (providerMode === 'offline' || providerMode === 'rate') return route.fulfill({ status: 502, json: { error: 'upstream_unavailable' } })
    if (providerMode === 'deny') return route.fulfill({ status: 403, json: { error: 'forbidden' } })
    if (phase === 'thumbnail-deny') return route.fulfill({ status: 502, json: { error: 'upstream_unavailable' } })
    if (revoked.has(id)) return route.continue()
    if (phase === 'first') await new Promise(resolveDelay => setTimeout(resolveDelay, id === 'image-a' ? 1200 : id === 'image-b' ? 100 : 500))
    else if (phase === 'cached' || phase === 'other' || phase === 'regrant') await freshGate
    if (revoked.has(id)) return route.continue().catch(() => {})
    const body = phase === 'cached' && id === 'image-a' ? updated : images[id] ?? images['image-b']
    return route.fulfill({ status: 200, body, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }).catch(() => {})
  })
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  const canvas = page.locator('.storage-canvas')
  const item = name => canvas.getByRole('button', { name, exact: true })
  const cachedRetry = page.getByRole('button', { name: '无法更新，显示上次内容。点击重试。', exact: true })
  const headerProgress = page.locator('.app-header-progress-slot').getByRole('progressbar', { name: '正在读取' })
  await item('B.png').locator('img.storage-file-thumbnail').waitFor()
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 0, 'A slower thumbnail must not block a faster one')
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await item('C.png').locator('img.storage-file-thumbnail').waitFor()
  await item('文档').locator('img.storage-file-thumbnail').waitFor()
  let releaseListing, listingStarted
  const listingGate = new Promise(resolveGate => { releaseListing = resolveGate })
  const listingSeen = new Promise(resolveSeen => { listingStarted = resolveSeen })
  await page.route('**/v1/plugins/external-storage/listing?*', async route => {
    listingStarted(); await listingGate
    await route.continue().catch(() => {})
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await listingSeen
  await headerProgress.waitFor({ state: 'attached' })
  assert.equal(await item('A.png').isVisible(), true, 'A background refresh must keep the existing listing visible')
  if (process.env.CORDISS_TEST_CAPTURE_DIR) await page.screenshot({ path: join(process.env.CORDISS_TEST_CAPTURE_DIR, 'cache-progress-loading-desktop.png') })
  releaseListing(); await page.unroute('**/v1/plugins/external-storage/listing?*')
  await headerProgress.waitFor({ state: 'detached' })
  let releaseHidden, hiddenStarted
  const hiddenGate = new Promise(resolveGate => { releaseHidden = resolveGate })
  const hiddenSeen = new Promise(resolveSeen => { hiddenStarted = resolveSeen })
  await page.route('**/v1/plugins/external-storage/listing?*', async route => {
    hiddenStarted(); await hiddenGate
    await route.continue().catch(() => {})
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await hiddenSeen
  await headerProgress.waitFor({ state: 'attached' })
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await headerProgress.waitFor({ state: 'detached' })
  assert.equal(await item('A.png').isVisible(), true, 'Hiding a tab must not discard an authorized listing')
  releaseHidden(); await page.unroute('**/v1/plugins/external-storage/listing?*')
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')) })
  for (const route of ['listing', 'thumbnail-cache-context']) {
    const response = await page.request.get(origin + `/v1/plugins/external-storage/${route}?source=gdrive-preview`)
    assert.equal(response.status(), 200)
    assert.equal(response.headers()['cache-control'], 'no-store', 'Responses carrying an in-memory cache key must never be cached by HTTP intermediaries')
  }
  await page.waitForFunction(async () => {
    const db = await new Promise((resolve, reject) => { const request = indexedDB.open('cordiss.remote-thumbnails.v1'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    const count = await new Promise((resolve, reject) => { const request = db.transaction('metadata').objectStore('metadata').count(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    db.close(); return count >= 5
  })
  const stored = await page.evaluate(async () => {
    const db = await new Promise(resolve => { const request = indexedDB.open('cordiss.remote-thumbnails.v1'); request.onsuccess = () => resolve(request.result) })
    const rows = await new Promise(resolve => { const request = db.transaction('images').objectStore('images').getAll(); request.onsuccess = () => resolve(request.result) })
    db.close(); return rows.map(row => ({ namespace: row.namespace, mime: row.mime, bytes: Array.from(new Uint8Array(row.data).slice(0, 8)), keys: Object.keys(row) }))
  })
  assert.ok(stored.every(row => JSON.stringify(row.bytes) !== JSON.stringify([...images['image-a'].subarray(0, 8)])))
  assert.doesNotMatch(JSON.stringify(stored), /synthetic-access|synthetic-refresh|googleusercontent/)

  await item('A.png').dblclick()
  const detail = page.getByRole('dialog', { name: 'A.png' })
  await detail.locator('img.media-image-preview').waitFor()
  await detail.getByRole('button', { name: '关闭' }).click()
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  phase = 'cached'
  let releaseCheck, checkHit, checkCompleted = false
  const checkGate = new Promise(resolveGate => { releaseCheck = resolveGate })
  const checkStarted = new Promise(resolveStarted => { checkHit = resolveStarted })
  await page.route('**/v1/plugins/external-storage/thumbnail-check?*', async route => {
    checkHit(); await checkGate; checkCompleted = true
    return route.continue().catch(() => {})
  })
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor({ timeout: 5000 })
  await checkStarted
  assert.equal(checkCompleted, false, 'An authenticated cached thumbnail appears before slow revalidation completes')
  releaseCheck()
  await page.unroute('**/v1/plugins/external-storage/thumbnail-check?*')
  const bytesBefore = await item('A.png').locator('img').evaluate(async element => Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())))
  assert.deepEqual(bytesBefore, [...images['image-a']], 'The authenticated cache appears before the blocked refresh')
  const peer = await context.newPage(); peer.setDefaultTimeout(8000)
  await peer.route('**/v1/plugins/external-storage/thumbnail?*', route => route.fulfill({ status: 200, body: images['image-b'],
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }).catch(() => {}))
  await peer.goto(origin + '/app/plugins/storage')
  await peer.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await peer.locator('.storage-canvas').getByRole('button', { name: 'A.png', exact: true }).locator('img.storage-file-thumbnail').waitFor()
  await page.bringToFront()
  revoked.add('image-a')
  release()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor({ state: 'detached' })
  await peer.locator('.storage-canvas').getByRole('button', { name: 'A.png', exact: true }).waitFor({ state: 'detached' })
  await peer.close()
  revoked.clear()
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  phase = 'online'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await page.waitForTimeout(300)
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  phase = 'cached'; freshGate = new Promise(resolveGate => { release = resolveGate })
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  release()
  await page.waitForFunction(async () => {
    const element = document.querySelector('button[aria-label="A.png"] img')
    if (!element) return false
    const bytes = new Uint8Array(await (await fetch(element.src)).arrayBuffer())
    return bytes[45] !== undefined
  })
  await page.waitForFunction(async expected => {
    const element = document.querySelector('button[aria-label="A.png"] img')
    return element && JSON.stringify(Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer()))) === JSON.stringify(expected)
  }, [...updated])

  const beforeValidation = await page.evaluate(async () => {
    const db = await new Promise(resolve => { const request = indexedDB.open('cordiss.remote-thumbnails.v1'); request.onsuccess = () => resolve(request.result) })
    const rows = await new Promise(resolve => { const request = db.transaction('metadata').objectStore('metadata').getAll(); request.onsuccess = () => resolve(request.result) })
    db.close(); return Math.max(...rows.filter(row => row.kind === 'thumbnail').map(row => row.savedAt))
  })
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  phase = 'thumbnail-deny'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await page.waitForTimeout(400)
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 1,
    'A thumbnail endpoint failure must keep the authorized file and validated cached image')
  await page.waitForFunction(async previous => {
    const db = await new Promise(resolve => { const request = indexedDB.open('cordiss.remote-thumbnails.v1'); request.onsuccess = () => resolve(request.result) })
    const rows = await new Promise(resolve => { const request = db.transaction('metadata').objectStore('metadata').getAll(); request.onsuccess = () => resolve(request.result) })
    db.close(); return rows.some(row => row.kind === 'thumbnail' && row.savedAt > previous)
  }, beforeValidation)

  const extraFiles = Array.from({ length: 70 }, (_, index) => ({
    id: `extra-${index}`, name: `Extra ${String(index).padStart(2, '0')}.txt`, mimeType: 'text/plain', size: '1',
    version: '1', capabilities: { canDownload: true },
  }))
  files.push(...extraFiles); phase = 'online'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const lastExtra = item('Extra 69.txt')
  await lastExtra.waitFor({ state: 'attached' })
  await lastExtra.scrollIntoViewIfNeeded()
  assert.equal(await lastExtra.isVisible(), true, 'The last item remains reachable in a long listing')

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'offline'; phase = 'offline'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await cachedRetry.waitFor()
  assert.equal(await headerProgress.count(), 0, 'An unavailable upstream must not leave the header progress running')
  assert.equal(await canvas.getByText('正在显示上次读取的内容。', { exact: true }).count(), 0)
  await cachedRetry.hover()
  await page.getByRole('tooltip', { name: '无法更新，显示上次内容。点击重试。' }).waitFor()
  if (process.env.CORDISS_TEST_CAPTURE_DIR) await page.screenshot({ path: join(process.env.CORDISS_TEST_CAPTURE_DIR, 'cache-progress-offline-desktop.png') })
  const mobile = await context.newPage(); mobile.setDefaultTimeout(8000)
  await mobile.setViewportSize({ width: 390, height: 844 })
  await mobile.route('**/v1/plugins/external-storage/thumbnail?*', route => route.fulfill({ status: 200, body: images['image-b'],
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }).catch(() => {}))
  await mobile.goto(origin + '/app/plugins/storage/remote/gdrive-preview')
  const mobileRetry = mobile.getByRole('button', { name: '无法更新，显示上次内容。点击重试。', exact: true })
  await mobileRetry.waitFor()
  const mobileRetryBox = await mobileRetry.boundingBox()
  assert.ok(mobileRetryBox?.width >= 44 && mobileRetryBox.height >= 44, 'The retry icon must have a mobile touch target')
  if (process.env.CORDISS_TEST_CAPTURE_DIR) await mobile.screenshot({ path: join(process.env.CORDISS_TEST_CAPTURE_DIR, 'cache-progress-offline-mobile-before-check.png') })
  const mobileButtons = await mobile.locator('.app-header-inner button').evaluateAll(elements => elements.map(element => {
    const box = element.getBoundingClientRect(), style = getComputedStyle(element)
    let left = Math.max(0, box.left), right = Math.min(innerWidth, box.right), top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom)
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const parent = ancestor.getBoundingClientRect(), css = getComputedStyle(ancestor)
      if (/(auto|scroll|hidden|clip)/.test(css.overflowX)) { left = Math.max(left, parent.left); right = Math.min(right, parent.right) }
      if (/(auto|scroll|hidden|clip)/.test(css.overflowY)) { top = Math.max(top, parent.top); bottom = Math.min(bottom, parent.bottom) }
    }
    return { label: element.getAttribute('aria-label'), x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top),
      visible: style.display !== 'none' && style.visibility !== 'hidden' }
  }).filter(item => item.visible && item.width > 0 && item.height > 0))
  for (let left = 0; left < mobileButtons.length; left++) for (let right = left + 1; right < mobileButtons.length; right++) {
    const a = mobileButtons[left], b = mobileButtons[right]
    const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
    const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
    assert.ok(overlapX <= 1 || overlapY <= 1, `Mobile header buttons overlap: ${JSON.stringify(a)} / ${JSON.stringify(b)}`)
  }
  const mobileLast = mobile.locator('.storage-canvas').getByRole('button', { name: 'Extra 69.txt', exact: true })
  await mobileLast.scrollIntoViewIfNeeded()
  assert.equal(await mobileLast.isVisible(), true, 'The last cached item remains reachable on mobile')
  assert.equal(await mobile.locator('.app-header-progress-slot [role="progressbar"]').count(), 0)
  if (process.env.CORDISS_TEST_CAPTURE_DIR) await mobile.screenshot({ path: join(process.env.CORDISS_TEST_CAPTURE_DIR, 'cache-progress-offline-mobile.png') })
  await mobile.close(); await page.bringToFront()
  providerMode = 'online'; phase = 'online'
  await cachedRetry.focus()
  assert.equal(await cachedRetry.evaluate(element => document.activeElement === element), true, 'The retry action must be keyboard focusable')
  await page.keyboard.press('Enter')
  await cachedRetry.waitFor({ state: 'hidden' })
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  files.splice(3)

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'timeout'; phase = 'offline'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').waitFor()
  await headerProgress.waitFor({ state: 'attached' })
  await cachedRetry.waitFor({ timeout: 15_000 })
  await headerProgress.waitFor({ state: 'detached' })
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  providerMode = 'online'; phase = 'online'
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await cachedRetry.waitFor({ state: 'hidden' })

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'rate'; phase = 'offline'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await cachedRetry.waitFor()
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'offline'; phase = 'offline'
  await page.route('**/v1/plugins/external-storage/thumbnail-cache-context?*', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await page.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await item('A.png').count(), 0, 'Cache must remain hidden when local authorization cannot be confirmed')
  assert.equal(await cachedRetry.count(), 0, 'A failed local authorization must not offer a cached-view retry')
  assert.equal(await headerProgress.count(), 0)
  await page.unroute('**/v1/plugins/external-storage/thumbnail-cache-context?*')
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'deny'; phase = 'denied'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await page.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await item('A.png').count(), 0, 'An explicit upstream refusal must hide the cached directory')
  assert.equal(await cachedRetry.count(), 0)
  assert.equal(await headerProgress.count(), 0, 'Permission refusal must not leave a progress line')
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'offline'; phase = 'offline'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await page.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await item('A.png').count(), 0, 'An explicit refusal must not be undone by a later upstream outage')
  providerMode = 'online'; phase = 'online'
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()

  await context.setOffline(true)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await page.waitForFunction(() => document.querySelectorAll('img.storage-file-thumbnail').length === 0)
  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await item('B.png').locator('img.storage-file-thumbnail').waitFor()

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  files[0].thumbnailVersion = '3'
  phase = 'regrant'; freshGate = new Promise(resolveGate => { release = resolveGate })
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').waitFor()
  await page.waitForTimeout(500)
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 0, 'Changed thumbnail versions must not display an older cache entry')
  release(); await item('A.png').locator('img.storage-file-thumbnail').waitFor()

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  revoked.add('image-a'); phase = 'revoked'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('B.png').locator('img.storage-file-thumbnail').waitFor()
  await page.waitForTimeout(500)
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 0, 'A revoked file must not reveal its cached thumbnail')
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  providerMode = 'offline'; phase = 'offline'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await cachedRetry.waitFor()
  assert.equal(await item('A.png').count(), 0, 'A revoked file must stay hidden if the provider later goes offline')
  await item('B.png').locator('img.storage-file-thumbnail').waitFor()
  revoked.clear()
  providerMode = 'online'; phase = 'online'
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await item('A.png').waitFor()

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  const changedState = await openPluginState(dir)
  changedState.forPlugin('external-storage').update(root => { root.overrides.find(source => source.id === 'gdrive-preview').google.grantId = 'grant-two' })
  changedState.close()
  phase = 'regrant'; freshGate = new Promise(resolveGate => { release = resolveGate })
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').waitFor()
  await page.waitForTimeout(500)
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 0, 'Reauthorization must not reuse the former grant cache')
  release(); await item('A.png').locator('img.storage-file-thumbnail').waitFor()

  const sessionPeer = await context.newPage(); sessionPeer.setDefaultTimeout(8000)
  await sessionPeer.route('**/v1/plugins/external-storage/thumbnail?*', route => route.fulfill({ status: 200, body: images['image-b'],
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }).catch(() => {}))
  await sessionPeer.goto(origin + '/app/plugins/storage')
  await sessionPeer.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  const sessionPeerItem = sessionPeer.locator('.storage-canvas').getByRole('button', { name: 'A.png', exact: true })
  await sessionPeerItem.locator('img.storage-file-thumbnail').waitFor()
  await page.bringToFront()
  await page.goto(origin + '/app/plugins/identity/me')
  await page.getByRole('banner').getByRole('button', { name: '退出登录' }).click()
  await sessionPeerItem.waitFor({ state: 'detached' })
  await sessionPeer.getByLabel('用户名', { exact: true }).waitFor()
  await sessionPeer.close()
  await page.getByLabel('用户名', { exact: true }).fill(viewer.username)
  await page.getByLabel('密码', { exact: true }).fill(viewer.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'detached' })
  await page.goto(origin + '/app/plugins/storage')
  phase = 'other'; freshGate = new Promise(resolveGate => { release = resolveGate })
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await item('A.png').waitFor()
  await page.waitForTimeout(500)
  assert.equal(await item('A.png').locator('img.storage-file-thumbnail').count(), 0, 'A different account must not reuse the prior account cache')
  const currentNamespace = await page.evaluate(async () => (await (await fetch('/v1/plugins/external-storage/listing?source=gdrive-preview')).json()).thumbnailCache.namespace)
  await page.getByRole('banner').getByRole('button', { name: '文件夹操作' }).click()
  await page.getByRole('dialog', { name: '文件夹操作' }).getByRole('button', { name: '清除缩略图缓存' }).click()
  await page.getByText('缩略图缓存已清除。', { exact: true }).waitFor()
  release(); await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await page.waitForTimeout(300)
  const metadata = await page.evaluate(async () => {
    const db = await new Promise(resolve => { const request = indexedDB.open('cordiss.remote-thumbnails.v1'); request.onsuccess = () => resolve(request.result) })
    const rows = await new Promise(resolve => { const request = db.transaction('metadata').objectStore('metadata').getAll(); request.onsuccess = () => resolve(request.result) })
    db.close(); return rows.map(row => ({ namespace: row.namespace, kind: row.kind }))
  })
  assert.equal(metadata.filter(row => row.namespace === currentNamespace && row.kind === 'thumbnail').length, 0, 'In-flight work must not refill a cleared cache')
  assert.ok(metadata.some(row => row.namespace !== currentNamespace), 'Clearing one account and location must not erase another account cache')
  assert.ok(calls.some(([state]) => state === 'cached') && calls.some(([state]) => state === 'other'))

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  await page.evaluate(async namespace => {
    const db = await new Promise(resolve => { const request = indexedDB.open('cordiss.remote-thumbnails.v1'); request.onsuccess = () => resolve(request.result) })
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['images', 'metadata'], 'readwrite')
      for (const name of ['images', 'metadata']) {
        const cursor = tx.objectStore(name).openCursor()
        cursor.onsuccess = () => { const item = cursor.result; if (!item) return; if (item.value.namespace === namespace) item.update({ ...item.value, savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }); item.continue() }
      }
      tx.oncomplete = resolve; tx.onerror = tx.onabort = () => reject(tx.error)
    })
    db.close()
  }, currentNamespace)
  providerMode = 'offline'; phase = 'offline'
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await page.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await item('A.png').count(), 0, 'Expired directory cache must not be displayed offline')
  providerMode = 'online'; phase = 'online'
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await item('A.png').waitFor()

  const source = await readFile(new URL('../plugins/external-storage/thumbnail-cache.js', import.meta.url), 'utf8')
  await page.route('**/__cache_fixture.js', route => route.fulfill({ contentType: 'application/javascript', body: source }))
  const racePeer = await context.newPage()
  await racePeer.addInitScript(() => { window.BroadcastChannel = undefined })
  await racePeer.route('**/__cache_fixture.js', route => route.fulfill({ contentType: 'application/javascript', body: source }))
  await racePeer.goto(origin + '/app/plugins/storage')
  const held = await racePeer.evaluate(async () => {
    const cache = await import('/__cache_fixture.js')
    return { lease: await cache.thumbnailCacheLease('synthetic-race'), epoch: cache.thumbnailCacheEpoch('synthetic-race'),
      broadcast: typeof BroadcastChannel }
  })
  assert.equal(held.broadcast, 'undefined')
  await page.evaluate(async () => (await import('/__cache_fixture.js')).clearThumbnailCache('synthetic-race'))
  await racePeer.evaluate(async heldLease => {
    const cache = await import('/__cache_fixture.js')
    const context = { namespace: 'synthetic-race', key: btoa(String.fromCharCode(...new Uint8Array(32).fill(8))) }
    await cache.writeThumbnailCache(context, 'delayed-image', '1', new Blob(['x'], { type: 'image/png' }), undefined, heldLease.epoch, heldLease.lease)
  }, held)
  const lateWrite = await page.evaluate(async () => {
    const cache = await import('/__cache_fixture.js')
    const context = { namespace: 'synthetic-race', key: btoa(String.fromCharCode(...new Uint8Array(32).fill(8))) }
    const stale = await cache.hasThumbnailCache(context, 'delayed-image', '1')
    await cache.writeThumbnailCache(context, 'fresh-image', '1', new Blob(['x'], { type: 'image/png' }))
    const fresh = await cache.hasThumbnailCache(context, 'fresh-image', '1')
    return { stale, fresh }
  })
  assert.deepEqual(lateWrite, { stale: false, fresh: true }, 'A clear must block another tab’s old in-flight write even before broadcast delivery')
  await racePeer.close()
  await page.bringToFront()
  const bounded = await page.evaluate(async () => {
    const cache = await import('/__cache_fixture.js')
    const context = { namespace: 'synthetic-bounds', key: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) }
    for (let index = 0; index < 260; index++) await cache.writeThumbnailCache(context, `file-${index}`, '1', new Blob(['x'], { type: 'image/png' }))
    const first = await cache.hasThumbnailCache(context, 'file-0', '1'), last = await cache.hasThumbnailCache(context, 'file-259', '1')
    await cache.clearThumbnailCache(context.namespace)
    const bytesContext = { ...context, namespace: 'synthetic-bytes' }
    const large = new Blob([new Uint8Array(2 * 1024 * 1024)], { type: 'image/png' })
    for (let index = 0; index < 17; index++) await cache.writeThumbnailCache(bytesContext, `image-${index}`, '1', large)
    const bytesFirst = await cache.hasThumbnailCache(bytesContext, 'image-0', '1')
    const bytesLast = await cache.hasThumbnailCache(bytesContext, 'image-16', '1')
    await cache.writeThumbnailCache(bytesContext, 'too-large', '1', new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: 'image/png' }))
    const rejectedOversize = !await cache.hasThumbnailCache(bytesContext, 'too-large', '1')
    await cache.clearThumbnailCache(bytesContext.namespace)
    let releaseQueue, invoked = false
    const gate = new Promise(resolve => { releaseQueue = resolve })
    const running = Array.from({ length: 4 }, () => cache.limitThumbnailWork(() => gate, new AbortController().signal))
    const controller = new AbortController()
    const queued = cache.limitThumbnailWork(() => { invoked = true }, controller.signal).then(() => false, () => true)
    controller.abort(); const cancelled = await queued
    releaseQueue(); await Promise.all(running)
    return { first, last, cleared: !await cache.hasThumbnailCache(context, 'file-259', '1'), bytesFirst, bytesLast, rejectedOversize, cancelled, invoked }
  })
  assert.deepEqual(bounded, { first: false, last: true, cleared: true, bytesFirst: false, bytesLast: true, rejectedOversize: true, cancelled: true, invoked: false })

  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(...args) {
      if (this.name === 'images') throw new DOMException('Synthetic quota exceeded', 'QuotaExceededError')
      return put.apply(this, args)
    }
  })
  phase = 'quota'
  await page.reload()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await page.waitForTimeout(300)
  assert.deepEqual(pageErrors, [], 'Cache quota errors must not crash the file page')

  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true })
    Object.defineProperty(window.crypto, 'subtle', { value: undefined, configurable: true })
  })
  phase = 'fallback'
  await page.reload()
  await item('A.png').locator('img.storage-file-thumbnail').waitFor()
  await item('A.png').dblclick()
  await page.getByRole('dialog', { name: 'A.png' }).locator('img.media-image-preview').waitFor()
})
