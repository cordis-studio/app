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

test('isolated host keeps the configuration editor usable when randomUUID is unavailable', { timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-random-host-fixture-'))
  const admin = { username: 'random-host-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions }) } finally { identity.close() }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(directory, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: directory })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(15_000)
  const origin = `http://127.0.0.1:${app.address.port}`, errors = [], writes = []
  page.on('pageerror', error => errors.push(error.message))
  let routing = { strategy: 'round-robin', retry: 1 }
  const source = { id: 'synthetic-proxy', name: 'Synthetic proxy', provider: 'cli-proxy', enabled: true,
    managed: false, hasManagementCredential: true, hasCredential: true, models: [], capabilities: ['chat'], createdAt: '2026-01-01T00:00:00Z' }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/v1/plugins/model-services/gateway/')) return route.continue()
    const path = url.pathname.split('/gateway/')[1]
    let payload
    if (path === 'overview') payload = { available: true, canManage: true, endpoint: '/v1/plugins/model-services/v1', counts: {}, usage: {} }
    else if (path === 'upstreams') payload = { canManage: true, upstreams: [source] }
    else if (path === 'management/synthetic-proxy/request') {
      const input = route.request().postDataJSON()
      if (input.method === 'GET' && input.path === 'config') payload = { status: 200, result: { routing } }
      else if (input.method === 'GET' && input.path === 'config/routing') payload = { status: 200, result: routing }
      else if (input.method === 'PUT' && input.path === 'config/routing') {
        writes.push(input.body); routing = input.body; payload = { status: 200, result: { status: 'ok' } }
      } else payload = { status: 200, result: {} }
    } else payload = {}
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) })
  })
  await page.goto(origin + '/#settings/plugins')
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  await page.goto(origin + '/#settings/plugins')
  await page.getByRole('tab', { name: '插件商店' }).click()
  const pluginCard = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '模型服务', exact: true }) })
  await pluginCard.getByRole('button', { name: '安装' }).click()
  await pluginCard.waitFor({ state: 'hidden' })
  await page.addInitScript(() => Object.defineProperty(Crypto.prototype, 'randomUUID', { configurable: true, value: undefined }))
  await page.goto(origin + '/#/app/plugins/model-services/proxy-config')
  assert.deepEqual(await page.evaluate(() => ({ uuid: typeof crypto.randomUUID, values: typeof crypto.getRandomValues })),
    { uuid: 'undefined', values: 'function' })
  const row = page.locator('.gateway-management-content .gateway-list > li').filter({ hasText: '路由' })
  await row.waitFor()
  const open = async () => { await row.click({ button: 'right' }); await page.getByRole('button', { name: '编辑', exact: true }).click() }
  await open()
  let dialog = page.getByRole('dialog', { name: '路由' }); await dialog.waitFor()
  await dialog.getByLabel('strategy').fill('fill-first')
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(writes.length, 1); assert.equal(writes[0].strategy, 'fill-first')
  await page.evaluate(() => { window.__originalCrypto = window.crypto; Object.defineProperty(window, 'crypto', { configurable: true, value: undefined }) })
  await open()
  await page.getByText('操作未完成，请检查结果后重试。').waitFor()
  assert.equal(await page.getByRole('dialog', { name: '路由' }).count(), 0); assert.equal(writes.length, 1)
  await page.evaluate(() => Object.defineProperty(window, 'crypto', { configurable: true, value: window.__originalCrypto }))
  await open(); dialog = page.getByRole('dialog', { name: '路由' }); await dialog.waitFor()
  await page.evaluate(() => Object.defineProperty(window, 'crypto', { configurable: true,
    value: { getRandomValues() { throw new Error('synthetic RNG failure') } } }))
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.getByText('操作未完成，请检查结果后重试。').waitFor()
  assert.equal(writes.length, 1)
  assert.deepEqual(errors, [])
})
