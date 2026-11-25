import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('Drive avatars use locally authorized raster bytes, isolate grants and show real status', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-drive-avatar-'))
  const admin = { username: 'avatar-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'avatar-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const owner = await identity.login(admin)
  const group = identity.createGroup(owner.principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
  await identity.createSubject(owner.principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  const sources = [
    { id: 'drive-one', label: 'Google Drive · 账号甲', type: 'google-drive', editable: false },
    { id: 'drive-two', label: '账号乙', type: 'google-drive', editable: false },
    { id: 'dav-one', label: 'DAV', type: 'webdav', editable: false },
  ]
  const jpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z'
  async function login(account, namespacePrefix, color, mobile = false, shortExpiry = false) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
      ...(mobile && { isMobile: true, hasTouch: true }) })
    if (mobile) await context.addInitScript(() => { window.createImageBitmap = undefined })
    if (shortExpiry) await context.addInitScript(() => {
      const original = window.setTimeout.bind(window)
      window.setTimeout = (callback, delay, ...args) => original(callback, delay === 30_000 ? 1000 : delay, ...args)
    })
    await context.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: sources }))
    await context.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries: [], truncated: false } }))
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(account.username)
    await page.getByLabel('密码', { exact: true }).fill(account.password)
    let epoch = 'old', mode = 'connected', localBlocked = false, release, hold
    const images = await page.evaluate(fill => {
      const canvas = document.createElement('canvas'); canvas.width = 4; canvas.height = 4
      const context = canvas.getContext('2d'); context.fillStyle = fill; context.fillRect(0, 0, 4, 4)
      const png = canvas.toDataURL('image/png'), webp = canvas.toDataURL('image/webp')
      return { png: { mime: 'image/png', data: png.split(',')[1] }, webp: webp.startsWith('data:image/webp;') ?
        { mime: 'image/webp', data: webp.split(',')[1] } : { mime: 'image/png', data: png.split(',')[1] } }
    }, color)
    await context.route('**/v1/plugins/external-storage/thumbnail-cache-context?*', route => {
      const id = new URL(route.request().url()).searchParams.get('source')
      if (localBlocked) return route.fulfill({ status: 403, json: { error: 'forbidden' } })
      return route.fulfill({ json: { thumbnailCache: { namespace: `${namespacePrefix}-${id}-${epoch}`, key: 'fixture-key' } } })
    })
    await context.route('**/v1/plugins/external-storage/account-avatar?*', async route => {
      const id = new URL(route.request().url()).searchParams.get('source')
      if (hold) await hold
      if (mode === 'offline') return route.abort().catch(() => {})
      if (mode === 'failed' && id === 'drive-one') return route.fulfill({ json: { status: 'failed', image: null, validForMs: 0 } }).catch(() => {})
      const image = id === 'drive-two' ? images.webp : color === '#ff0000' ? { mime: 'image/jpeg', data: jpeg } : images.png
      return route.fulfill({ json: { status: 'connected', image, validForMs: shortExpiry ? 500 : 60_000 } }).catch(() => {})
    })
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    if (mobile) {
      const expand = page.getByRole('button', { name: '展开列表' })
      await expand.waitFor(); await expand.click()
    }
    await page.locator('#module-list').waitFor()
    return { page, context, setEpoch(value) { epoch = value }, setMode(value) { mode = value }, setLocalBlocked(value) { localBlocked = value },
      hold() { hold = new Promise(resolveHold => { release = resolveHold }) }, release() { release?.(); hold = null } }
  }
  const a = await login(admin, 'alice', '#ff0000')
  const sidebar = a.page.locator('#module-list')
  const row = sidebar.getByRole('link', { name: 'Google Drive · 账号甲', exact: true })
  const badge = row.locator('.drive-location-avatar')
  await badge.locator('.cordiss-ui-avatar__image').waitFor()
  assert.equal(await badge.getAttribute('data-avatar-status'), 'connected')
  assert.equal(await badge.getAttribute('title'), '连接正常')
  assert.equal(await badge.locator('.cordiss-ui-avatar__image').evaluate(element => element.naturalWidth), 96)
  assert.match(await badge.locator('.cordiss-ui-avatar__image').getAttribute('src'), /^data:image\/png;base64,/)
  assert.equal(await badge.locator('.drive-location-avatar-brand svg[data-cloud-provider="google-drive"]').count(), 1)
  const second = sidebar.getByRole('link', { name: '账号乙', exact: true }).locator('.drive-location-avatar img')
  await second.waitFor(); assert.match(await second.getAttribute('src'), /^data:image\/png;base64,/)
  if (process.env.CORDISS_AVATAR_CAPTURE_DIR) await a.page.screenshot({ path: join(process.env.CORDISS_AVATAR_CAPTURE_DIR, 'drive-avatar-desktop.png') })
  const geometry = await badge.evaluate(element => {
    const root = element.getBoundingClientRect(), state = element.querySelector('.cordiss-ui-avatar__status').getBoundingClientRect()
    const brand = element.querySelector('.drive-location-avatar-brand').getBoundingClientRect()
    return { top: state.top <= root.top + 2, bottom: brand.bottom >= root.bottom - 2 }
  })
  assert.deepEqual(geometry, { top: true, bottom: true })
  const description = await row.getAttribute('aria-describedby')
  assert.match(await a.page.locator(`[id="${description}"]`).textContent(), /Google Drive.*连接正常/)
  assert.equal(await sidebar.getByRole('link', { name: 'DAV', exact: true }).locator('.drive-location-avatar').count(), 0)
  const peer = await a.context.newPage(); peer.setDefaultTimeout(8000)
  await peer.goto(origin + '/app/plugins/storage')
  const peerBadge = peer.locator('#module-list').getByRole('link', { name: 'Google Drive · 账号甲', exact: true }).locator('.drive-location-avatar')
  await peerBadge.locator('img').waitFor()
  const aImage = await badge.locator('img').getAttribute('src')
  a.setMode('offline'); await a.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await a.page.waitForFunction(() => document.querySelector('.drive-location-avatar')?.dataset.avatarStatus === 'unknown')
  assert.equal(await badge.locator('img').getAttribute('src'), aImage, 'Locally authorized cached photo may survive transient upstream failure')
  assert.equal(await badge.getAttribute('title'), '状态未知')
  a.setLocalBlocked(true); await a.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await a.page.waitForFunction(() => document.querySelector('.drive-location-avatar')?.dataset.avatarStatus === 'unknown' &&
    !document.querySelector('.drive-location-avatar img'))
  assert.equal(await badge.locator('img').count(), 0, 'Failure of local authorization must hide the photo')
  a.setLocalBlocked(false); a.setMode('connected'); await a.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await badge.locator('img').waitFor()
  const b = await login(viewer, 'bob', '#0000ff')
  const bBadge = b.page.locator('#module-list').getByRole('link', { name: 'Google Drive · 账号甲', exact: true }).locator('.drive-location-avatar')
  await bBadge.locator('img').waitFor()
  assert.notEqual(await bBadge.locator('img').getAttribute('src'), aImage)
  a.hold(); a.setEpoch('new')
  await a.page.evaluate(() => new BroadcastChannel('cordiss.external-storage.changed.v1').postMessage({ changed: true, sender: 'fixture' }))
  await a.page.waitForFunction(() => document.querySelector('.drive-location-avatar')?.dataset.avatarStatus !== 'connected')
  assert.equal(await badge.locator('img').count(), 0, 'Old grant image must hide before a new result arrives')
  a.release(); await badge.locator('img').waitFor()
  a.setMode('failed')
  await a.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await a.page.waitForFunction(() => document.querySelector('.drive-location-avatar')?.dataset.avatarStatus === 'failed')
  assert.equal(await badge.locator('img').count(), 0)
  assert.match(await a.page.locator(`[id="${description}"]`).textContent(), /连接失败/)
  await peer.waitForFunction(() => document.querySelector('.drive-location-avatar')?.dataset.avatarStatus === 'failed')
  assert.equal(await peerBadge.locator('img').count(), 0, 'Observed refusal must hide same-grant photo in other tabs')
  const mobile = await login(admin, 'mobile', '#00ff00', true)
  const mobileBadge = mobile.page.locator('#module-list').getByRole('link', { name: 'Google Drive · 账号甲', exact: true }).locator('.drive-location-avatar')
  await mobileBadge.locator('img').waitFor()
  assert.equal(await mobileBadge.locator('img').evaluate(element => element.naturalWidth), 96)
  const box = await mobileBadge.boundingBox(); assert.ok(box.width >= 18 && box.height >= 18)
  if (process.env.CORDISS_AVATAR_CAPTURE_DIR) await mobile.page.screenshot({ path: join(process.env.CORDISS_AVATAR_CAPTURE_DIR, 'drive-avatar-mobile.png') })
  const expiry = await login(viewer, 'expiry', '#ff00ff', false, true)
  const expiring = expiry.page.locator('#module-list').getByRole('link', { name: 'Google Drive · 账号甲', exact: true }).locator('.drive-location-avatar')
  await expiring.locator('img').waitFor()
  await expiry.page.waitForTimeout(1500)
  assert.equal(await expiring.locator('img').count(), 0, 'A later status timer must not redisplay an expired avatar')
  assert.equal(await expiring.getAttribute('data-avatar-status'), 'unknown')
})
