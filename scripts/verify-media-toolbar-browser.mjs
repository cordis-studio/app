import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const pluginDirectory = process.env.CORDISS_MEDIA_PLUGIN_DIR ?? fileURLToPath(new URL('../plugins/media-subscriptions/', import.meta.url))
const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const legacy = process.env.CORDISS_MEDIA_EXPECT_LEGACY === '1'

test('media toolbar search preserves results, paging and keyboard behavior', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-media-toolbar-'))
  const credentials = { username: 'media-toolbar', password: 'media-toolbar-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [], plugins: [{ directory: pluginDirectory,
    trusted: true, permissions: ['storage:access'], config: { feedUrl: '', refreshMinutes: 15 } }] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(dir, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
  assert.equal(login.status(), 200)
  const added = await context.request.post(origin + '/v1/actions/media-subscriptions.source-save', { headers: { Origin: origin },
    data: { input: { type: 'bilibili', label: '测试来源', shared: false, enabled: true, fields: [] } } })
  assert.equal(added.status(), 200)
  const requests = []
  await page.route('**/v1/plugins/media-subscriptions/search?*', async route => {
    const url = new URL(route.request().url()), query = url.searchParams.get('q'), number = Number(url.searchParams.get('page'))
    const sourceId = url.searchParams.get('source')
    requests.push({ query, page: number })
    if (query === '猫') await new Promise(resolve => setTimeout(resolve, 500))
    try { await route.fulfill({ json: { sources: [{ sourceId, label: '测试来源', more: number === 1,
      items: [{ id: 'video-1', sourceId, sourceLabel: '测试来源', title: `示例-${query || '全部'}-${number}`, kind: 'video' }] }] } }) } catch {}
  })
  await page.goto(origin + '/#/app/plugins/media-subscriptions')
  await page.getByText('示例-全部-1', { exact: true }).waitFor()
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await page.getByText('示例-全部-2', { exact: true }).waitFor()
  const button = page.getByRole('button', { name: '搜索影音', exact: true })
  const search = page.getByRole('searchbox', { name: '搜索影音', exact: true })
  let desktopMedia, mobileMedia
  if (legacy) {
    assert.equal(await button.count(), 0)
    assert.equal(await search.isVisible(), true)
  } else {
    await button.waitFor()
    assert.equal(await search.count(), 0)
    const bounds = await button.boundingBox(); assert.ok(Math.abs(bounds.width - 36) < 1 && Math.abs(bounds.height - 36) < 1)
    desktopMedia = { button: bounds, icon: await button.locator('svg').boundingBox() }
    await button.focus(); await page.keyboard.press('Enter')
    await search.waitFor(); assert.equal(await search.evaluate(element => document.activeElement === element), true)
    const primary = await page.locator('.app-header-inner').boundingBox()
    const searchRow = await page.locator('.app-header-search-slot').boundingBox()
    assert.ok(Math.abs(searchRow.y - primary.y - primary.height) < 1)
    assert.ok(Math.abs(searchRow.height - primary.height) < 1)
    assert.ok(searchRow.x >= 0 && searchRow.x + searchRow.width <= 1280)
  }
  await search.fill('猫')
  await page.getByText('示例-全部-2', { exact: true }).waitFor({ state: 'hidden' })
  await page.getByText('正在获取影音', { exact: true }).waitFor()
  await page.getByText('示例-猫-1', { exact: true }).waitFor()
  assert.ok(requests.some(item => item.query === '猫' && item.page === 1))
  assert.equal(await page.getByRole('button', { name: '上一页', exact: true }).isDisabled(), true)
  if (!legacy) {
    await search.press('Enter')
    await search.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索影音')
    assert.equal(await button.getAttribute('data-filter-active'), 'true')
    await button.press('Space'); await search.waitFor()
    assert.equal(await search.inputValue(), '猫')
    await page.getByRole('button', { name: '清除搜索', exact: true }).click()
    assert.equal(await search.inputValue(), '')
    assert.equal(await search.evaluate(element => document.activeElement === element), true)
    await page.getByText('示例-全部-1', { exact: true }).waitFor()
    assert.equal(await button.getAttribute('data-filter-active'), null)
    await search.press('Escape'); await search.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索影音')
  } else {
    await search.clear(); await page.getByText('示例-全部-1', { exact: true }).waitFor()
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  if (legacy) {
    assert.equal(await search.isVisible(), true)
  } else {
    await page.waitForFunction(() => {
      const element = document.querySelector('button[aria-label="搜索影音"]')
      const bounds = element?.getBoundingClientRect()
      return bounds && bounds.width >= 44 && bounds.height >= 44
    })
    const bounds = await button.boundingBox()
    assert.ok(bounds.width >= 44 && bounds.height >= 44)
    mobileMedia = { button: bounds, icon: await button.locator('svg').boundingBox() }
    assert.equal(await search.count(), 0)
    await button.click(); await search.waitFor(); await search.fill('音乐')
    const primary = await page.locator('.app-header-inner').boundingBox()
    const searchRow = await page.locator('.app-header-search-slot').boundingBox()
    assert.ok(Math.abs(searchRow.y - primary.y - primary.height) < 1)
    const oneLineHeight = await page.locator('.app-shell').evaluate(node => parseFloat(getComputedStyle(node).getPropertyValue('--toolbar-height')))
    assert.ok(Math.abs(searchRow.height - oneLineHeight) < 1)
    assert.ok(searchRow.x >= 0 && searchRow.x + searchRow.width <= 390)
    await page.getByText('示例-音乐-1', { exact: true }).waitFor()
    await search.press('Escape'); await search.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索影音')
    await page.goto(origin + '/#/app/plugins/storage')
    const fileSearch = page.getByRole('button', { name: '搜索文件', exact: true })
    await fileSearch.waitFor()
    await page.waitForFunction(() => {
      const bounds = document.querySelector('button[aria-label="搜索文件"]')?.getBoundingClientRect()
      return bounds && bounds.width >= 44 && bounds.height >= 44
    })
    const fileMobile = { button: await fileSearch.boundingBox(), icon: await fileSearch.locator('svg').boundingBox() }
    assert.ok(Math.abs(fileMobile.button.width - mobileMedia.button.width) < 1 && Math.abs(fileMobile.button.height - mobileMedia.button.height) < 1)
    assert.ok(Math.abs(fileMobile.icon.width - mobileMedia.icon.width) < 1 && Math.abs(fileMobile.icon.height - mobileMedia.icon.height) < 1)
    await page.setViewportSize({ width: 1280, height: 850 })
    await page.waitForFunction(() => {
      const bounds = document.querySelector('button[aria-label="搜索文件"]')?.getBoundingClientRect()
      return bounds && Math.abs(bounds.width - 36) < 0.1 && Math.abs(bounds.height - 36) < 0.1
    })
    const fileDesktop = { button: await fileSearch.boundingBox(), icon: await fileSearch.locator('svg').boundingBox() }
    assert.ok(Math.abs(fileDesktop.button.width - desktopMedia.button.width) < 1 && Math.abs(fileDesktop.button.height - desktopMedia.button.height) < 1)
    assert.ok(Math.abs(fileDesktop.icon.width - desktopMedia.icon.width) < 1 && Math.abs(fileDesktop.icon.height - desktopMedia.icon.height) < 1)
  }
  assert.deepEqual(errors, [])
  await context.close()
})
