// Targeted gallery cache check: build first, then run this file with node --test.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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

test('a nested gallery shows its own cached photos before refreshing and removes deleted photos', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-gallery-folder-cache-'))
  const credentials = { username: 'gallery-cache-fixture', password: 'synthetic-gallery-cache-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const sftp = await fixture(), exif = photo(), original = Buffer.concat([exif.subarray(0, -2), jpeg.subarray(2)])
  sftp.addTestPhoto('fixture-root.jpg', original)
  for (let i = 0; i < 123; i++) sftp.addNestedTestPhoto('fixture-nested-extra-' + String(i).padStart(3, '0') + '.jpg', original)
  sftp.addNestedTestPhoto('fixture-nested-keep.jpg', original)
  sftp.addNestedTestPhoto('fixture-nested-remove.jpg', original)
  let app, browser
  t.after(async () => {
    try { await browser?.close() } finally {
      try { await app?.close(); await new Promise(done => sftp.server.close(done)) } finally { await rm(dir, { recursive: true, force: true }) }
    }
  })
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory: dir, pluginStore: [], hostFiles: [], externalStorage: [] },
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
  await item('nested').dblclick()
  await item('fixture-nested-extra-000.jpg').waitFor()
  for (let attempt = 0; attempt < 12 && !(await item('fixture-nested-keep.jpg').count()); attempt++) {
    await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(250)
  }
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

  await page.reload(); await item('nested').waitFor()
  sftp.removeNestedTestPhoto('fixture-nested-remove.jpg')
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
    await item('fixture-nested-extra-122.jpg').waitFor({ timeout: 6000 })
    await page.locator('.app-main').evaluate(element => { element.scrollTop = element.scrollHeight })
    await item('fixture-nested-keep.jpg').locator('img:not(.media-photo-loader)').waitFor({ timeout: 6000 })
    await item('fixture-nested-remove.jpg').locator('img:not(.media-photo-loader)').waitFor({ timeout: 6000 })
    assert.ok(blocked > 0, 'cached folder appears while live requests are still waiting')
  } finally { gate.resolve() }
  await item('fixture-nested-remove.jpg').waitFor({ state: 'detached', timeout: 15_000 })
  await item('fixture-nested-keep.jpg').waitFor()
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
  const holdRoot = async route => { await rootGate.promise; await route.continue().catch(() => {}) }
  await page.route('**/v1/plugins/media/photo-directories?*', holdRoot)
  await page.route('**/v1/plugins/media/photos?*', holdRoot)
  try {
    await page.reload()
    await item('fixture-root.jpg').waitFor({ timeout: 6000 })
    assert.equal(await item('fixture-nested-keep.jpg').count(), 0, 'nested cache must not replace the root cache')
  } finally { rootGate.resolve() }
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
  await item('fixture-nested-keep.jpg').waitFor()
  await page.unroute('**/v1/plugins/media/photo-directories?*', expireOnce)
})
