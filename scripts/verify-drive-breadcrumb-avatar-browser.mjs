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

const sources = [
  { id: 'drive-one', label: 'Google Drive · 账号甲', type: 'google-drive', editable: false },
  { id: 'drive-two', label: 'Google Drive · 账号乙', type: 'google-drive', editable: false },
  { id: 'dav-one', label: 'DAV', type: 'webdav', editable: false },
]
const segment = 'gd-' + Buffer.from(JSON.stringify(['synthetic-folder', '子目录'])).toString('base64url')

test('sidebar and remote breadcrumbs share a grant-isolated Drive avatar observation', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-breadcrumb-avatar-'))
  const admin = { username: 'breadcrumb-avatar-admin', password: 'fixture-password' }
  const viewer = { username: 'breadcrumb-avatar-viewer', password: 'fixture-password' }
  const db = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await db.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const owner = await db.login(admin)
  const group = db.createGroup(owner.principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
  await db.createSubject(owner.principal, { ...viewer, kind: 'user', groupIds: [group.id] }); db.close()
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })

  async function login(account, namespace, color, options = {}) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: options.mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
      ...(options.mobile && { isMobile: true, hasTouch: true }) })
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      return url.origin === origin || url.protocol === 'data:' ? route.continue() : route.abort('blockedbyclient')
    })
    if (options.shortStatus) await context.addInitScript(() => {
      const original = window.setTimeout.bind(window)
      window.setTimeout = (callback, delay, ...args) => original(callback, delay === 30_000 ? 1200 : delay, ...args)
    })
    let sourceReads = 0
    await context.route('**/v1/plugins/external-storage/sources', route => {
      sourceReads++
      const mismatched = options.mismatchTypes && sourceReads === 2
      return route.fulfill({ json: mismatched ? [{ ...sources[0], type: 'webdav', label: '替换后的 DAV' }] : sources })
    })
    await context.route('**/v1/plugins/external-storage/listing?*', route => {
      const path = new URL(route.request().url()).searchParams.get('path')
      return route.fulfill({ json: { entries: path ? [] : [{ name: '子目录', kind: 'directory', pathSegment: segment }], truncated: false } })
    })
    await context.route('**/v1/plugins/external-storage/backup-plans?*', route => route.fulfill({ json: { plans: [] } }))
    await context.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: {
      quota: { provider: 'google-drive', kind: 'unknown' }, account: null, cached: false, stale: false, refreshing: false, validForMs: 60_000,
    } }))
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage/remote/drive-one')
    await page.getByLabel('用户名', { exact: true }).fill(account.username)
    await page.getByLabel('密码', { exact: true }).fill(account.password)
    const images = await page.evaluate(fill => {
      const canvas = document.createElement('canvas'); canvas.width = 4; canvas.height = 4
      const ctx = canvas.getContext('2d'); ctx.fillStyle = fill; ctx.fillRect(0, 0, 4, 4)
      const first = canvas.toDataURL('image/png').split(',')[1]
      ctx.fillStyle = '#00ff00'; ctx.fillRect(0, 0, 4, 4)
      return { 'drive-one': { mime: 'image/png', data: first }, 'drive-two': { mime: 'image/png', data: canvas.toDataURL('image/png').split(',')[1] } }
    }, color)
    let epoch = 'initial', mode = 'connected', blocked = false
    let release, hold = options.hold ? new Promise(resolveHold => { release = resolveHold }) : null
    const counts = new Map(), inFlight = new Set(), last = new Map()
    await context.route('**/v1/plugins/external-storage/thumbnail-cache-context?*', route => {
      const id = new URL(route.request().url()).searchParams.get('source')
      if (blocked) return route.fulfill({ status: 403, json: { error: 'forbidden' } })
      return route.fulfill({ json: { thumbnailCache: { namespace: `${namespace}-${id}-${epoch}`, key: 'fixture-key' } } })
    })
    await context.route('**/v1/plugins/external-storage/account-avatar?*', async route => {
      const id = new URL(route.request().url()).searchParams.get('source')
      counts.set(id, (counts.get(id) ?? 0) + 1)
      if (inFlight.has(id) || Date.now() - (last.get(id) ?? 0) < 30_000) {
        return route.fulfill({ json: { status: 'unknown', image: null, retryAfterMs: 30_000 } }).catch(() => {})
      }
      inFlight.add(id)
      try {
        if (hold && id === 'drive-one') await hold
        if (mode === 'offline') return route.abort().catch(() => {})
        if (mode === 'failed') return route.fulfill({ json: { status: 'failed', image: null, validForMs: 0 } }).catch(() => {})
        last.set(id, Date.now())
        return route.fulfill({ json: { status: 'connected', image: mode === 'no-image' ? null : images[id], validForMs: 60_000 } }).catch(() => {})
      } finally { inFlight.delete(id) }
    })
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    return { page, context, counts, last, sourceReads: () => sourceReads, release() { release?.(); hold = null },
      setMode(value) { mode = value; last.clear() }, setBlocked(value) { blocked = value }, setEpoch(value) { epoch = value; last.clear() } }
  }
  const a = await login(admin, 'account-a', '#ff0000', { hold: true })
  const page = a.page, banner = page.getByRole('banner'), sidebar = page.locator('#module-list')
  const sideBadge = () => sidebar.getByRole('link', { name: 'Google Drive · 账号甲', exact: true }).locator('.drive-location-avatar')
  const fileRoot = () => banner.locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
  const pageRoot = () => banner.locator('.workspace-breadcrumbs li').first().locator('.workspace-breadcrumb-item')
  const badge = root => root.locator('.drive-location-avatar')
  async function until(predicate) {
    for (let i = 0; i < 100; i++) { if (await predicate()) return; await page.waitForTimeout(50) }
    console.log('synthetic-avatar-debug', await page.locator('.drive-location-avatar').evaluateAll(nodes => nodes.map(node => ({
      status: node.dataset.avatarStatus, visible: Boolean(node.getClientRects().length), parent: node.parentElement?.outerHTML.slice(0, 300),
    }))), [...a.counts])
    assert.fail('Timed out waiting for synthetic avatar state')
  }
  async function check(root, expectedStatus = 'connected', image = true) {
    await root.waitFor()
    await until(async () => await badge(root).getAttribute('data-avatar-status') === expectedStatus)
    assert.equal(await root.getAttribute('aria-label'), 'Google Drive · 账号甲')
    const description = await root.getAttribute('aria-describedby')
    assert.ok(description)
    const label = await page.locator(`[id="${description}"]`).textContent()
    assert.equal(label, { connected: '连接正常', unknown: '状态未知', failed: '连接失败' }[expectedStatus])
    await until(async () => await badge(root).locator('img').count() === (image ? 1 : 0))
  }
  await fileRoot().waitFor(); await sideBadge().waitFor()
  await until(() => a.counts.get('drive-one') === 1)
  await page.waitForTimeout(300)
  assert.equal(a.counts.get('drive-one'), 1, 'Simultaneous views must issue only one throttled avatar request')
  a.release()
  await check(fileRoot())
  await until(async () => await sideBadge().getAttribute('data-avatar-status') === 'connected')
  const imageA = await badge(fileRoot()).locator('img').getAttribute('src')
  assert.equal(await sideBadge().locator('img').getAttribute('src'), imageA)
  const geometry = await badge(fileRoot()).evaluate(element => {
    const icon = element.getBoundingClientRect(), parent = element.parentElement, brand = element.querySelector('.drive-location-avatar-brand'),
      dot = element.querySelector('.cordiss-ui-avatar__status'), symbol = brand.querySelector('svg')
    const b = brand.getBoundingClientRect(), d = dot.getBoundingClientRect(), s = symbol.getBoundingClientRect(), p = parent.getBoundingClientRect()
    return { icon: [icon.width, icon.height], symbol: [s.width, s.height], top: d.top < icon.top, bottom: b.bottom > icon.bottom,
      inside: d.top >= p.top && b.bottom <= p.bottom, overflow: getComputedStyle(parent).overflow }
  })
  assert.deepEqual(geometry, { icon: [20, 20], symbol: [10, 10], top: true, bottom: true, inside: true, overflow: 'visible' })
  await page.getByRole('button', { name: '收起列表' }).click()
  await check(fileRoot()); assert.equal(a.counts.get('drive-one'), 1)
  await page.getByRole('button', { name: '展开列表' }).click()
  await until(async () => await sideBadge().getAttribute('data-avatar-status') === 'connected')
  assert.equal(a.counts.get('drive-one'), 1, 'Changing one view visibility must not restart the shared observation')
  await page.getByRole('main').getByRole('button', { name: '子目录', exact: true }).dblclick()
  await page.waitForURL(url => url.pathname.endsWith(segment)); await check(fileRoot())
  const nested = page.url()
  await banner.getByRole('button', { name: '同步任务' }).click(); await check(pageRoot())
  await banner.locator('.workspace-breadcrumbs > button').click(); assert.equal(page.url(), nested); await check(fileRoot())
  await banner.getByRole('button', { name: '位置详情' }).click(); await check(pageRoot())
  await banner.locator('.workspace-breadcrumbs > button').click(); await check(fileRoot())
  assert.equal(a.counts.get('drive-one'), 1, 'Navigating between remote pages must not remount the active observation')
  a.setMode('offline'); await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await check(fileRoot(), 'unknown', true)
  assert.equal(await sideBadge().getAttribute('data-avatar-status'), 'unknown')
  a.setBlocked(true); await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await until(async () => await badge(fileRoot()).locator('img').count() === 0)
  await check(fileRoot(), 'unknown', false)
  a.setBlocked(false); a.setMode('connected'); await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await check(fileRoot())
  a.setMode('failed'); await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await check(fileRoot(), 'failed', false)
  await until(async () => await sideBadge().getAttribute('data-avatar-status') === 'failed')
  assert.equal(await sideBadge().locator('img').count(), 0)
  a.setMode('no-image'); await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await check(fileRoot(), 'connected', false)
  assert.equal(await badge(fileRoot()).locator('svg[data-cloud-provider="google-drive"]').count(), 1)
  assert.equal(await badge(fileRoot()).locator('.drive-location-avatar-status[data-tone="success"]').count(), 1)
  const mismatched = await login(viewer, 'account-metadata', '#112233', { mismatchTypes: true })
  const mismatchRoot = mismatched.page.getByRole('banner').locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
  await mismatchRoot.waitFor()
  for (let i = 0; i < 100 && mismatched.sourceReads() < 2; i++) await mismatched.page.waitForTimeout(50)
  assert.ok(mismatched.sourceReads() >= 2)
  const sideLabel = await mismatched.page.locator('#module-list .list-entry[aria-current="page"]').getAttribute('title')
  const rootLabel = await mismatchRoot.getAttribute('title')
  assert.notEqual(sideLabel, rootLabel, 'Fixture must observe different source types in host and plugin')
  assert.equal(await mismatchRoot.locator('.drive-location-avatar').count(), 0, 'A mismatched host icon must not represent another provider')
  assert.equal(await mismatchRoot.getAttribute('aria-describedby'), null, 'A mismatched provider must not inherit Drive status')
  assert.equal(await mismatchRoot.locator('svg[data-cloud-provider="google-drive"]').count(), rootLabel.includes('Google Drive') ? 1 : 0)
  const mobile = await login(admin, 'account-mobile', '#aaaa00', { mobile: true })
  const mobileRoot = mobile.page.getByRole('banner').locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
  await mobileRoot.locator('.drive-location-avatar img').waitFor()
  assert.equal(await mobileRoot.locator('.drive-location-avatar').getAttribute('data-avatar-status'), 'connected')
  assert.equal(await mobile.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const b = await login(viewer, 'account-b', '#0000ff')
  const bRoot = b.page.getByRole('banner').locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
  await bRoot.locator('.drive-location-avatar img').waitFor()
  assert.notEqual(await bRoot.locator('img').getAttribute('src'), imageA, 'Same source ID must not share an image across users')
  const expiry = await login(viewer, 'account-expiry', '#ee00ee', { shortStatus: true })
  const expiryRoot = expiry.page.getByRole('banner').locator('.storage-breadcrumbs li').first().locator('.drive-location-avatar')
  const expirySide = expiry.page.locator('#module-list').getByRole('link', { name: 'Google Drive · 账号甲', exact: true }).locator('.drive-location-avatar')
  await expiryRoot.locator('img').waitFor()
  await expiry.page.waitForFunction(() => document.querySelector('.storage-breadcrumbs .drive-location-avatar')?.dataset.avatarStatus === 'unknown')
  assert.equal(await expirySide.getAttribute('data-avatar-status'), 'unknown', 'The 30-second status expires for both views together')
  assert.equal(await expiryRoot.locator('img').count(), 1, 'The still-valid locally authorized image may remain while status is unknown')
})
