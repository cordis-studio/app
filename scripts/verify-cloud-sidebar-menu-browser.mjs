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

const google = { id: 'gdrive-fixture', label: 'Google Drive · 账号甲', type: 'google-drive', editable: true, configured: true }
const dav = { id: 'dav-fixture', label: 'DAV 位置', type: 'webdav', editable: true, configured: true }
const folder = 'gd-' + Buffer.from(JSON.stringify(['synthetic-folder', '子目录'])).toString('base64url')

async function eventually(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 50)) }
  assert.fail('Expected browser or synthetic request did not arrive')
}

test('location menu integrates into the row and performs only permitted real refreshes', { timeout: 70_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-sidebar-fixture-'))
  const admin = { username: 'sidebar-admin', password: 'fixture-admin-password' }, viewer = { username: 'sidebar-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const session = await identity.login(admin)
  const readers = identity.createGroup(session.principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
  await identity.createSubject(session.principal, { ...viewer, kind: 'user', groupIds: [readers.id] }); identity.close()
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  async function login(credentials, options = {}) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, ...options })
    const counts = { sources: 0, listing: {}, quota: {}, plans: {}, details: 0, writes: 0 }
    const permitted = credentials.username === admin.username
    await context.addInitScript(() => {
      window.__sourceChanges = 0; window.__refreshIds = []
      window.addEventListener('cordiss:webdav-changed', () => window.__sourceChanges++)
      window.addEventListener('cordiss:remote-location-refresh', event => window.__refreshIds.push(event.detail?.id))
    })
    await context.route('**/v1/plugins/external-storage/sources', route => {
      counts.sources++; return route.fulfill({ json: [google, dav].map(source => ({ ...source, editable: permitted })) })
    })
    await context.route('**/v1/plugins/external-storage/listing?*', route => {
      const query = new URL(route.request().url()).searchParams, id = query.get('source')
      counts.listing[id] = (counts.listing[id] ?? 0) + 1
      const entry = { name: '子目录', kind: 'directory', ...(id === google.id && { pathSegment: folder }) }
      return route.fulfill({ json: { entries: query.get('path') ? [] : [entry], truncated: false } })
    })
    await context.route('**/v1/plugins/external-storage/quota?*', route => {
      const id = new URL(route.request().url()).searchParams.get('source'); counts.quota[id] = (counts.quota[id] ?? 0) + 1
      return route.fulfill({ json: { quota: { provider: id === google.id ? 'google-drive' : 'webdav', kind: 'unknown' }, account: null,
        refreshing: false, cached: false, stale: false, validForMs: 60000 } })
    })
    await context.route('**/v1/plugins/external-storage/backup-plans?*', route => {
      const id = new URL(route.request().url()).searchParams.get('sourceId'); counts.plans[id] = (counts.plans[id] ?? 0) + 1
      return route.fulfill({ json: { plans: [] } })
    })
    await context.route('**/v1/actions/external-storage.google-details', route => route.fulfill({ json: { result: { id: google.id,
      label: google.label, type: 'google-drive', clientId: 'synthetic.apps.googleusercontent.com', hasClientSecret: false, connected: true, revision: 1 } } }))
    await context.route('**/v1/actions/external-storage.source-details', route => { counts.details++; return route.fulfill({ json: { result: {
      id: dav.id, label: dav.label, url: 'https://synthetic.invalid/root/', username: '', hasPassword: false, revision: 1,
    } } }) })
    await context.route('**/v1/actions/external-storage.remove-source', route => { counts.writes++; return route.abort() })
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username); await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click(); await page.locator('.app-shell').waitFor()
    return { page, counts }
  }
  const { page, counts } = await login(admin), sidebar = page.locator('#module-list'), main = page.getByRole('main')
  const row = name => sidebar.locator('.webdav-location-entry').filter({ has: page.getByRole('link', { name, exact: true }) })
  const gRow = row(google.label), dRow = row(dav.label)
  await sidebar.getByRole('link', { name: google.label, exact: true }).click()
  await main.getByRole('button', { name: '子目录', exact: true }).waitFor()
  const more = gRow.getByRole('button', { name: `管理 ${google.label}` })
  await more.waitFor()
  const beforeHover = await more.evaluate(el => ({ color: getComputedStyle(el).color, background: getComputedStyle(el).backgroundColor }))
  await more.hover()
  await page.waitForTimeout(200)
  const hovered = await more.evaluate(el => ({ color: getComputedStyle(el).color, background: getComputedStyle(el).backgroundColor,
    border: getComputedStyle(el).borderColor, row: getComputedStyle(el.closest('.webdav-location-entry')).backgroundColor,
    link: getComputedStyle(el.closest('.webdav-location-entry').querySelector('.list-entry')).backgroundColor }))
  assert.equal(beforeHover.background, 'rgba(0, 0, 0, 0)'); assert.equal(hovered.background, 'rgba(0, 0, 0, 0)')
  assert.equal(hovered.border, 'rgba(0, 0, 0, 0)'); assert.notEqual(hovered.color, beforeHover.color)
  assert.notEqual(hovered.row, 'rgba(0, 0, 0, 0)'); assert.equal(hovered.link, 'rgba(0, 0, 0, 0)')
  await page.screenshot({ path: resolve(process.env.CORDISS_SIDEBAR_SCREENSHOT ?? '../cloud-sidebar-desktop.png') })
  await gRow.getByRole('link', { name: google.label, exact: true }).focus(); await page.keyboard.press('Tab')
  assert.equal(await more.evaluate(el => document.activeElement === el), true)
  assert.ok(await more.evaluate(el => parseFloat(getComputedStyle(el).outlineWidth) >= 2))
  await page.keyboard.press('Enter')
  const menu = page.locator('.webdav-location-menu')
  for (const label of ['位置详情', '同步任务', '刷新', '编辑位置', '移除位置']) await menu.getByRole('button', { name: label, exact: true }).waitFor()
  await page.screenshot({ path: resolve(process.env.CORDISS_SIDEBAR_MENU_SCREENSHOT ?? '../cloud-sidebar-menu.png') })
  const listingBefore = counts.listing[google.id], quotaBefore = counts.quota[google.id] ?? 0
  await menu.getByRole('button', { name: '刷新', exact: true }).click()
  await menu.waitFor({ state: 'hidden' })
  await eventually(() => counts.listing[google.id] > listingBefore && counts.quota[google.id] > quotaBefore)
  assert.deepEqual(await page.evaluate(() => window.__refreshIds), [google.id])
  assert.equal(await page.evaluate(() => window.__sourceChanges), 0)
  await dRow.getByRole('button', { name: `管理 ${dav.label}` }).click()
  assert.equal(await menu.getByRole('button', { name: '刷新', exact: true }).count(), 0)
  await menu.getByRole('button', { name: '同步任务', exact: true }).click()
  await page.waitForURL(url => url.pathname.endsWith('/remote-tasks/dav-fixture'))
  await eventually(() => counts.plans[dav.id] >= 1)
  const plansBefore = counts.plans[dav.id]
  await dRow.getByRole('button', { name: `管理 ${dav.label}` }).click()
  await menu.getByRole('button', { name: '刷新', exact: true }).click()
  await eventually(() => counts.plans[dav.id] > plansBefore)
  await dRow.getByRole('button', { name: `管理 ${dav.label}` }).click()
  await menu.getByRole('button', { name: '位置详情', exact: true }).click()
  await page.waitForURL(url => url.pathname.endsWith('/remote-details/dav-fixture'))
  await eventually(() => counts.details > 0)
  const detailsBefore = counts.details
  await dRow.getByRole('button', { name: `管理 ${dav.label}` }).click()
  await menu.getByRole('button', { name: '刷新', exact: true }).click()
  await eventually(() => counts.details > detailsBefore)
  await sidebar.getByRole('link', { name: google.label, exact: true }).click()
  await main.getByRole('button', { name: '子目录', exact: true }).dblclick()
  const nested = page.url()
  const priorDetailQuota = counts.quota[google.id] ?? 0
  await gRow.getByRole('button', { name: `管理 ${google.label}` }).click()
  await menu.getByRole('button', { name: '位置详情', exact: true }).click()
  await page.waitForURL(url => url.pathname.endsWith('/remote-details/gdrive-fixture'))
  await eventually(() => counts.quota[google.id] > priorDetailQuota)
  const beforeDetailQuota = counts.quota[google.id]
  await gRow.getByRole('button', { name: `管理 ${google.label}` }).click()
  await menu.getByRole('button', { name: '刷新', exact: true }).click()
  await eventually(() => counts.quota[google.id] > beforeDetailQuota)
  await page.getByRole('banner').locator('.workspace-breadcrumbs > button').click()
  assert.equal(page.url(), nested)
  await page.reload(); await main.getByText('暂无文件', { exact: true }).waitFor()
  await gRow.getByRole('button', { name: `管理 ${google.label}` }).click()
  await menu.getByRole('button', { name: '移除位置', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '移除位置' }); await dialog.waitFor()
  assert.equal(await dialog.getByRole('button', { name: '移除', exact: true }).count(), 1)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(counts.writes, 0)
  const mobile = await login(viewer, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  // A reload can finish before the identity/source requests. Wait for the
  // mobile list control rather than treating an early count of zero as open.
  await mobile.page.route('**/v1/plugins/identity/me', async route => {
    await new Promise(resolve => setTimeout(resolve, 700)); await route.continue()
  })
  await mobile.page.goto(origin + `/app/plugins/storage/remote/${google.id}`)
  await mobile.page.getByRole('button', { name: '展开列表' }).click()
  const mobileMore = mobile.page.getByRole('button', { name: `管理 ${google.label}` })
  await mobileMore.waitFor()
  await mobile.page.waitForTimeout(300)
  const bounds = await mobileMore.boundingBox(); assert.ok(bounds.width >= 44 && bounds.height >= 44)
  await mobile.page.screenshot({ path: resolve(process.env.CORDISS_SIDEBAR_MOBILE_SCREENSHOT ?? '../cloud-sidebar-mobile.png') })
  await mobileMore.tap()
  const mobileMenu = mobile.page.locator('.webdav-location-menu')
  await mobileMenu.getByRole('button', { name: '位置详情', exact: true }).waitFor()
  await mobileMenu.getByRole('button', { name: '同步任务', exact: true }).waitFor()
  await mobileMenu.getByRole('button', { name: '刷新', exact: true }).waitFor()
  await mobile.page.screenshot({ path: resolve(process.env.CORDISS_SIDEBAR_MOBILE_MENU_SCREENSHOT ?? '../cloud-sidebar-mobile-menu.png') })
  assert.equal(await mobileMenu.getByRole('button', { name: '编辑位置', exact: true }).count(), 0)
  assert.equal(await mobileMenu.getByRole('button', { name: '移除位置', exact: true }).count(), 0)
  assert.equal(await mobile.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
})
