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

const prefixSource = { id: 'gdrive-prefix', label: 'Google Drive · 账号甲', type: 'google-drive', editable: true, configured: true }
const longLabel = '超长位置名称'.repeat(30), longFolder = '超长目录名称'.repeat(30)
const longSegment = 'gd-' + Buffer.from(JSON.stringify(['long-synthetic-folder', longFolder])).toString('base64url')
const sources = [prefixSource,
  { id: 'gdrive-plain', label: '同名', type: 'google-drive', editable: true, configured: true },
  { id: 'dav-same', label: '同名', type: 'webdav', editable: true, configured: true },
  { id: 'dav-prefix', label: 'Google Drive · 账号甲', type: 'webdav', editable: true, configured: true },
  { id: 'gdrive-empty', label: 'Google Drive · ', type: 'google-drive', editable: true, configured: true },
  { id: 'future', label: 'Google Drive · 未知位置', type: 'future-provider', configured: true },
  { id: 'gdrive-long', label: 'Google Drive · ' + longLabel, type: 'google-drive', configured: true },
]
const viewerSource = { id: 'gdrive-other', label: 'Google Drive · 账号乙', type: 'google-drive', configured: true }
const folderSegment = 'gd-' + Buffer.from(JSON.stringify(['synthetic-folder', '子目录'])).toString('base64url')

test('remote breadcrumbs project labels and provider icons consistently for each account', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-breadcrumb-fixture-'))
  const admin = { username: 'breadcrumb-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'breadcrumb-viewer', password: 'fixture-viewer-password' }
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
  async function login(credentials, sourceList, viewport = { width: 1280, height: 850 }) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport })
    await context.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: sourceList }))
    await context.route('**/v1/plugins/external-storage/listing?*', route => {
      const query = new URL(route.request().url()).searchParams
      const item = sourceList.find(source => source.id === query.get('source'))
      if (!item) return route.fulfill({ status: 404, json: { error: 'not_found' } })
      const entries = query.get('path') ? [] : [{ name: item.id === 'gdrive-long' ? longFolder : '子目录', kind: 'directory',
        ...(item.type === 'google-drive' && { pathSegment: item.id === 'gdrive-long' ? longSegment : folderSegment }) }]
      return route.fulfill({ json: { entries, truncated: false } })
    })
    await context.route('**/v1/plugins/external-storage/backup-plans?*', route => route.fulfill({ json: { plans: [] } }))
    await context.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: {
      quota: { provider: 'google-drive', kind: 'unknown' }, account: null, cached: false, stale: false, refreshing: false, validForMs: 60_000,
    } }))
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    return page
  }
  const page = await login(admin, sources), banner = page.getByRole('banner'), main = page.getByRole('main')
  async function rootAt(id) {
    await page.goto(origin + `/app/plugins/storage/remote/${id}`)
    const root = banner.locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
    await root.waitFor(); return root
  }
  async function check(root, display, full, google) {
    for (let attempt = 0; attempt < 80 && await root.getAttribute('title') !== full; attempt++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await root.locator('span').last().textContent(), display)
    assert.equal(await root.getAttribute('title'), full)
    assert.equal(await root.getAttribute('aria-label'), full)
    let count = -1
    for (let attempt = 0; attempt < 80; attempt++) {
      count = await root.locator('svg[data-cloud-provider="google-drive"]').count()
      if (count === (google ? 1 : 0)) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(count, google ? 1 : 0)
    if (!google) {
      assert.equal(await root.locator('.drive-location-avatar').count(), 0)
      assert.equal(await root.getAttribute('aria-describedby'), null)
    }
  }
  await check(await rootAt('gdrive-prefix'), '账号甲', 'Google Drive · 账号甲', true)
  const cdp = await page.context().newCDPSession(page)
  const documentRoot = (await cdp.send('DOM.getDocument')).root
  const nodeId = (await cdp.send('DOM.querySelector', { nodeId: documentRoot.nodeId, selector: '.storage-breadcrumbs li:first-child .storage-breadcrumb-item' })).nodeId
  const ax = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })
  assert.ok(ax.nodes.some(node => !node.ignored && node.name?.value === 'Google Drive · 账号甲'))
  await cdp.detach()
  await check(await rootAt('gdrive-plain'), '同名', '同名 · Google Drive', true)
  await check(await rootAt('dav-same'), '同名', '同名 · WebDAV', false)
  await check(await rootAt('dav-prefix'), 'Google Drive · 账号甲', 'Google Drive · 账号甲 · WebDAV', false)
  await check(await rootAt('gdrive-empty'), 'Google Drive · ', 'Google Drive · ', true)
  await check(await rootAt('future'), 'Google Drive · 未知位置', 'Google Drive · 未知位置', false)

  await rootAt('gdrive-long')
  async function checkLongLayout() {
    const root = banner.locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
    const result = await root.evaluate(element => {
      const text = element.lastElementChild, box = element.getBoundingClientRect(), glyph = element.querySelector('.drive-location-avatar').getBoundingClientRect()
      return { truncated: text.scrollWidth > text.clientWidth, boxWidth: box.width, iconWidth: glyph.width,
        viewportFits: document.documentElement.scrollWidth <= innerWidth, textOverflow: getComputedStyle(text).textOverflow }
    })
    assert.equal(result.truncated, true); assert.equal(result.textOverflow, 'ellipsis')
    assert.ok(result.boxWidth <= 240); assert.equal(result.iconWidth, 20); assert.equal(result.viewportFits, true)
  }
  await checkLongLayout()
  await main.getByRole('button', { name: longFolder, exact: true }).dblclick()
  await page.waitForURL(url => url.pathname.endsWith(longSegment))
  await checkLongLayout()
  await page.setViewportSize({ width: 390, height: 844 })
  await checkLongLayout()
  await page.setViewportSize({ width: 1280, height: 850 })

  await rootAt('gdrive-prefix')
  await main.getByRole('button', { name: '子目录', exact: true }).dblclick()
  await page.waitForURL(url => url.pathname.includes('/remote/gdrive-prefix/') && url.pathname.endsWith(folderSegment))
  const nested = page.url()
  await check(banner.locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item'), '账号甲', 'Google Drive · 账号甲', true)
  await banner.getByRole('button', { name: '同步任务', exact: true }).click()
  await page.waitForURL(url => url.pathname.endsWith('/remote-tasks/gdrive-prefix'))
  const subpageRoot = () => banner.locator('.workspace-breadcrumbs li').first().locator('.workspace-breadcrumb-item')
  await subpageRoot().waitFor()
  await check(subpageRoot(), '账号甲', 'Google Drive · 账号甲', true)
  await banner.locator('.workspace-breadcrumbs > button').click()
  assert.equal(page.url(), nested)
  await banner.getByRole('button', { name: '位置详情', exact: true }).click()
  await page.waitForURL(url => url.pathname.endsWith('/remote-details/gdrive-prefix'))
  await subpageRoot().waitFor()
  await check(subpageRoot(), '账号甲', 'Google Drive · 账号甲', true)
  await page.reload(); await subpageRoot().waitFor()
  await check(subpageRoot(), '账号甲', 'Google Drive · 账号甲', true)
  await banner.locator('.workspace-breadcrumbs > button').click()
  assert.equal(page.url(), nested)
  await page.reload()
  await check(banner.locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item'), '账号甲', 'Google Drive · 账号甲', true)

  const other = await login(viewer, [viewerSource])
  await other.goto(origin + '/app/plugins/storage/remote/gdrive-other')
  const otherRoot = other.getByRole('banner').locator('.storage-breadcrumbs li').first().locator('.storage-breadcrumb-item')
  await otherRoot.waitFor(); await check(otherRoot, '账号乙', 'Google Drive · 账号乙', true)
  assert.equal(await other.locator('#module-list').getByRole('link', { name: 'Google Drive · 账号甲' }).count(), 0)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-prefix')
  await subpageRoot().waitFor()
  await check(subpageRoot(), '账号甲', 'Google Drive · 账号甲', true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.goto(origin + '/app/plugins/identity/me')
  await page.locator('.app-shell').waitFor()
  await page.getByText('登录与安全', { exact: true }).first().waitFor()
})
