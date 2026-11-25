import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'
import { testWebRootOption, toolbarSearchControl } from './test-toolbar-helpers.mjs'

test('long usage and local model tables scroll below fixed controls on desktop and mobile', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-scroll-'))
  const credentials = { username: 'model-scroll-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ??
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  const origin = `http://127.0.0.1:${app.address.port}`
  await page.goto(origin + '/#settings/plugins')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  const installed = await page.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })
  assert.equal(installed.status(), 200)
  await page.reload()
  await page.route(/\/v1\/plugins\/model-services\/gateway\/usage$/, route => route.fulfill({ json: {
    canManage: true, records: Array.from({ length: 40 }, (_, index) => ({ id: `record-${index}`, keyId: 'fixture-key',
      model: `fixture-model-${index}`, status: 'completed', promptTokens: 2, completionTokens: 1, totalTokens: 3,
      createdAt: '2026-11-20T00:00:00.000Z' })),
  } }))
  await page.route(/\/v1\/plugins\/model-services\/services$/, route => route.fulfill({ json: {
    services: [{ id: 'local', label: '测试模型服务', provider: 'openai-compatible' }], canConfigure: true,
  } }))
  await page.route(/\/v1\/plugins\/model-services\/inventory(?:\?.*)?$/, route => route.fulfill({ json: {
    runtimeAvailable: true, models: Array.from({ length: 40 }, (_, index) => ({ id: `local-model-${index}`,
      parameters: '7B', size: 123456789, runtime: null })),
  } }))
  async function verify(list, fixed) {
    await list.evaluate(element => { element.scrollTop = 0; element.scrollLeft = 0 })
    await page.waitForTimeout(400)
    const before = await Promise.all(fixed.map(item => item.boundingBox()))
    assert(before.every(Boolean))
    const dimensions = await list.evaluate(element => ({ height: element.clientHeight, total: element.scrollHeight }))
    assert(dimensions.height > 60 && dimensions.total > dimensions.height + 100)
    await list.focus()
    await page.keyboard.press('PageDown')
    await page.waitForFunction(element => element.scrollTop > 0, await list.elementHandle())
    await page.waitForTimeout(250)
    await list.evaluate(element => { element.scrollTop = 0 })
    await list.hover({ position: { x: 24, y: Math.min(80, dimensions.height - 5) } })
    await page.mouse.wheel(0, 550)
    await page.waitForFunction(element => element.scrollTop > 100, await list.elementHandle())
    assert.equal(await page.locator('main.app-main').evaluate(element => element.scrollTop), 0)
    const after = await Promise.all(fixed.map(item => item.boundingBox()))
    assert(after.every((box, index) => box && Math.abs(box.y - before[index].y) < 2))
  }
  for (const viewport of [{ width: 1280, height: 850 }, { width: 375, height: 760 }, { width: 320, height: 640, large: true }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto(origin + '/#/app/plugins/model-services/usage')
    await page.getByText('fixture-model-0', { exact: true }).waitFor()
    if (viewport.large) await page.evaluate(() => { document.documentElement.dataset.fontSize = 'extra-large' })
    await verify(page.locator('.gateway-table'), [page.locator('header.app-header'),
      await toolbarSearchControl(page, '使用记录'), page.locator('.gateway-table thead th').first()])
    if (viewport.width === 375) await page.screenshot({ path: join(process.cwd(), 'work/usage-scroll-mobile.png') })
    await page.goto(origin + '/#/app/plugins/model-services/local')
    await page.getByText('local-model-0', { exact: true }).waitFor()
    if (viewport.large) await page.evaluate(() => { document.documentElement.dataset.fontSize = 'extra-large' })
    await verify(page.locator('.model-services-table'), [page.locator('header.app-header'),
      page.locator('.model-services-toolbar'), page.getByRole('searchbox', { name: '搜索模型' }),
      page.locator('.model-services-table thead th').first()])
    assert.equal(await page.locator('.model-services-page').evaluate(element => element.scrollWidth <= element.clientWidth), true)
    if (viewport.width === 375) await page.screenshot({ path: join(process.cwd(), 'work/local-scroll-mobile.png') })
    if (viewport.large) await page.screenshot({ path: join(process.cwd(), 'work/local-scroll-large.png') })
  }
})
