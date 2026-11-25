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

test('download search, popover filter and unframed empty state', { timeout: 40_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-download-search-'))
  const credentials = { username: 'download-search', password: 'fixture-admin-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  const { id } = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(dir, { recursive: true, force: true }) })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } }); page.setDefaultTimeout(8000)
  const origin = 'http://127.0.0.1:' + app.address.port
  const time = new Date().toISOString()
  const task = (id, label, status) => ({ id, label, type: 'downloads.fetch', status, createdAt: time, updatedAt: time,
    ...(status === 'succeeded' && { result: { name: label, size: 4, fileId: '00000000-0000-4000-8000-000000000001' } }) })
  await page.route(`**/v1/plugins/tasks/user/${id}/items`, route => route.fulfill({ json: [
    task('00000000-0000-4000-8000-000000000002', 'report.pdf', 'succeeded'),
    task('00000000-0000-4000-8000-000000000003', 'photo.jpg', 'running'),
    task('00000000-0000-4000-8000-000000000004', 'broken.zip', 'failed'),
    ...Array.from({ length: 40 }, (_, index) => task(`00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      `fixture-${index}.zip`, 'succeeded')),
  ] }))
  await page.goto(origin + '/#/app/plugins/downloads')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const searchButton = page.getByRole('button', { name: '搜索下载任务' })
  await page.getByText('report.pdf', { exact: true }).waitFor()
  const list = page.locator('.download-jobs')
  const sizes = await list.evaluate(element => ({ client: element.clientHeight, scroll: element.scrollHeight }))
  assert(sizes.client > 0 && sizes.scroll > sizes.client)
  await list.hover(); await page.mouse.wheel(0, 900)
  await page.waitForFunction(() => document.querySelector('.download-jobs')?.scrollTop > 0)
  assert.equal(await page.locator('.app-main').evaluate(element => element.scrollTop), 0)
  assert.equal(await searchButton.isVisible(), true)
  for (const viewport of [{ width: 1280, height: 850 }, { width: 360, height: 780 }]) {
    await page.setViewportSize(viewport)
    await page.getByText('fixture-39.zip', { exact: true }).scrollIntoViewIfNeeded()
    assert.equal(await page.getByText('fixture-39.zip', { exact: true }).isVisible(), true)
    assert((await list.evaluate(element => element.scrollTop)) > 0)
    assert.equal(await page.locator('.app-main').evaluate(element => element.scrollTop), 0)
    assert.equal(await searchButton.isVisible(), true)
  }
  await page.setViewportSize({ width: 1280, height: 850 })
  await searchButton.click()
  const search = page.getByRole('searchbox', { name: '搜索下载任务' })
  await search.fill('BROKEN')
  await page.getByText('broken.zip', { exact: true }).waitFor()
  assert.equal(await page.getByText('report.pdf', { exact: true }).count(), 0)
  await search.fill('not present')
  const empty = page.locator('.download-empty'); await empty.getByText('没有符合条件的任务').waitFor()
  assert.equal(await empty.evaluate(node => getComputedStyle(node).borderTopWidth), '0px')
  await search.clear()
  await page.keyboard.press('Escape')
  const filter = page.getByRole('combobox', { name: '任务状态' })
  await filter.focus()
  await filter.press('Space')
  const option = page.getByRole('option', { name: '进行中' }); await option.waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'option')
  await page.keyboard.press('ArrowDown')
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('进行中'))
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelector('.download-filter [role="combobox"]')?.getAttribute('data-value') === 'active')
  await page.getByText('photo.jpg', { exact: true }).waitFor()
  assert.equal(await page.getByText('report.pdf', { exact: true }).count(), 0)
  await page.setViewportSize({ width: 360, height: 780 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const bounds = await filter.boundingBox(); assert.ok(bounds.width >= 44 && bounds.height >= 44)
})
