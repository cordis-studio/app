import { chooseSelect, selectValue } from './browser-select.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { chromium } from 'playwright-core'
import { startApplication } from '../src/application.js'

const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const endpoint = '/v1/plugins/host-metrics/snapshot'

test('Overview shows CPU trends and local status, retains stale readings and adapts to narrow screens', { timeout: 40_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-overview-'))
  let application
  let browser
  t.after(async () => {
    try {
      await browser?.close()
      await application?.close()
    } finally {
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })

  const credentials = { username: 'overview-admin', password: 'overview-chromium-fixture' }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator(credentials) } finally { identity.close() }
  application = await startApplication({ port: 0, dataDirectory }, { webRoot })
  const origin = `http://127.0.0.1:${application.address.port}`
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1300, height: 850 } })
  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  let failStatus = 0
  let inspectFixture = false
  await page.route(`**${endpoint}`, async route => {
    if (failStatus) return route.fulfill({ status: failStatus, json: { error: failStatus === 401 ? 'unauthorized' : 'unavailable' } })
    if (!inspectFixture) return route.continue()
    const response = await route.fetch()
    const snapshot = await response.json()
    const end = snapshot.sampledAt
    snapshot.cpu = { cores: 8, usage: 0.18, history: [
      { at: end - 12_000, usage: 0.1 }, { at: end - 10_000, usage: 0.81 },
      { at: end - 2_000, usage: 0.26 }, { at: end, usage: 0.18 },
    ] }
    return route.fulfill({ response, json: snapshot })
  })

  await page.goto(`${origin}/#overview`)
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const resources = page.locator('[data-dashboard-id="resources"]')
  const chart = resources.getByRole('img', { name: '近 2 分钟 CPU 使用率' })
  await chart.waitFor()
  await page.getByRole('banner').getByRole('status', { name: '平台状态' }).waitFor()
  await resources.getByRole('meter', { name: 'CPU 使用率' }).waitFor()
  const memory = page.locator('[data-dashboard-id="memory"]').getByRole('meter', { name: '内存用量' })
  const storage = page.locator('[data-dashboard-id="storage"]').getByRole('meter', { name: '数据卷用量' })
  await memory.waitFor()
  await storage.waitFor()
  for (const metric of [memory, storage]) {
    const usage = Number(await metric.getAttribute('aria-valuenow'))
    assert.ok(usage >= 0 && usage <= 100)
    assert.match(await metric.getAttribute('aria-valuetext'), /^已用 /)
  }
  const system = page.getByRole('region', { name: '主机信息' })
  await system.getByText('本机运行时间', { exact: true }).waitFor()
  await system.getByText('CordisS 运行时间', { exact: true }).waitFor()
  assert.ok(Date.parse(await system.locator('time').getAttribute('datetime')))
  const network = page.getByRole('region', { name: '网络状态' })
  for (const label of ['网络接口', '下载速率', '上传速率', '响应耗时', '浏览器到 CordisS']) {
    await network.getByText(label, { exact: true }).waitFor()
  }
  assert.match(await network.locator('.overview-detail:last-child dd').textContent(), /\d/)
  const sampled = resources.locator('.overview-meta time')
  assert.ok(Date.parse(await sampled.getAttribute('datetime')))
  const readOnFocus = status => Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.status() === status),
    page.evaluate(() => window.dispatchEvent(new Event('focus'))),
  ])

  failStatus = 503
  await readOnFocus(failStatus)
  await resources.getByText('数据可能已过期', { exact: true }).waitFor()
  await memory.waitFor()
  assert.ok(Date.parse(await sampled.getAttribute('datetime')))
  failStatus = 0
  await readOnFocus(200)
  await resources.getByText('数据可能已过期', { exact: true }).waitFor({ state: 'hidden' })

  inspectFixture = true
  await readOnFocus(200)
  const line = chart.locator('path.overview-chart-line')
  await page.waitForFunction(() => document.querySelector('path.overview-chart-line')?.getAttribute('d').match(/M/g)?.length === 2)
  const paths = (await line.getAttribute('d')).split('M').filter(Boolean)
  assert.equal(paths.length, 2, 'Missing samples break the line')
  const [peakX, peakY] = paths[0].split('L')[1].split(' ').map(Number)
  assert.ok(Math.abs(peakX - 91.6667) < 0.001 && Math.abs(peakY - 19) < 0.001,
    'The line preserves a measured spike at its sampled time')
  const inspection = resources.getByRole('slider', { name: '查看 CPU 采样' })
  await inspection.press('Home')
  assert.match(await inspection.getAttribute('aria-valuetext'), /10%$/)
  await inspection.press('ArrowRight')
  assert.match(await inspection.getAttribute('aria-valuetext'), /81%$/)

  async function assertInlineValues() {
    assert.ok(await page.locator('.overview-card-metric .overview-metric').evaluateAll(metrics => metrics.length === 2 && metrics.every(metric => {
      const label = metric.querySelector('dt').getBoundingClientRect()
      const value = metric.querySelector('.overview-metric-value').getBoundingClientRect()
      return label.right < value.left && Math.abs((label.top + label.bottom - value.top - value.bottom) / 2) < 2
    })), 'Every metric value is aligned to the right of its own label')
  }
  await assertInlineValues()

  if (process.env.CORDISS_OVERVIEW_SCREENSHOTS) {
    await page.screenshot({ path: resolve(process.env.CORDISS_OVERVIEW_SCREENSHOTS, 'overview-desktop.png') })
  }
  await page.setViewportSize({ width: 320, height: 650 })
  await storage.waitFor()
  assert.equal(await page.evaluate(() => document.querySelector('.app-main').scrollWidth), 320)
  await page.waitForFunction(() => document.querySelector('.dashboard-grid')?.dataset.gridMode === 'mobile')
  assert.equal(await page.locator('.dashboard-grid').getAttribute('data-grid-mode'), 'mobile')
  assert.equal(await resources.locator('.overview-cpu-card').getAttribute('data-expanded'), null)
  await assertInlineValues()
  if (process.env.CORDISS_OVERVIEW_SCREENSHOTS) {
    await page.screenshot({ path: resolve(process.env.CORDISS_OVERVIEW_SCREENSHOTS, 'overview-mobile.png') })
  }

  await page.getByRole('navigation', { name: 'CordisS', exact: true })
    .getByRole('button', { name: '我的', exact: true }).click()
  const accountDrawer = page.getByRole('dialog', { name: '我的', exact: true })
  await accountDrawer.getByRole('link', { name: '设置', exact: true }).click()
  await accountDrawer.waitFor({ state: 'hidden' })
  await chooseSelect(page.getByRole('combobox', { name: '语言', exact: true }), 'en')
  await page.getByRole('link', { name: 'Overview', exact: true }).click()
  const english = page.locator('[data-dashboard-id="memory"]')
  await english.getByRole('meter', { name: 'Memory usage' }).waitFor()

  failStatus = 401
  await readOnFocus(failStatus)
  await english.getByRole('meter', { name: 'Memory usage' }).waitFor({ state: 'hidden' })
  assert.equal(await english.locator('time').count(), 0, 'An authorization failure discards previously visible metrics')
  assert.deepEqual(pageErrors, [])
})
