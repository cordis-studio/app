import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'
import { usagePage } from './usage-history.js'
import { testWebRootOption } from './test-toolbar-helpers.mjs'

test('usage table filters, sorts and pages isolated records', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-usage-ui-'))
  const credentials = { username: 'usage-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const pluginDirectory = process.env.CORDISS_MODEL_TEST_PACKAGE ?? fileURLToPath(new URL('./', import.meta.url))
  const app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [{
    directory: pluginDirectory, trusted: true, label: { 'zh-CN': '模型服务', en: 'Model services' }, permissions: ['device:read'],
  }] }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  const root = { upstreams: [{ id: 'provider', name: 'Fixture provider' }], keys: [{ id: 'key', name: 'Fixture key' }], jobs: [],
    records: Array.from({ length: 75 }, (_, index) => ({ id: `id-${String(index).padStart(3, '0')}`, keyId: 'key',
      model: index % 2 ? 'model-a' : 'model-b', sourceId: index === 74 ? 'deleted' : 'provider',
      createdAt: new Date(Date.UTC(2026, 10, 1) + index * 86400000).toISOString(),
      status: index === 74 ? 'pending' : 'completed', totalTokens: index === 74 ? null : index,
      reservedTokens: index === 74 ? 9999 : 0, promptTokens: index === 74 ? null : index, completionTokens: index === 74 ? null : 0 })) }
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  async function setup(target) {
    await target.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({ json: { available: true, canManage: true, counts: {}, usage: {} } }))
    await target.route('**/v1/plugins/model-services/gateway/keys', route => route.fulfill({ json: { keys: root.keys } }))
    await target.route('**/v1/plugins/model-services/gateway/usage?*', route => {
      const value = usagePage(root, new URL(route.request().url()).searchParams, { canManage: true,
        sanitizeRecord: record => ({ ...record }) })
      return route.fulfill({ json: value })
    })
    assert.equal((await target.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })).status(), 200)
  }
  await setup(page)
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', { headers: { Origin: origin }, data: { id: 'model-services' } })).status(), 200)
  await page.goto(origin + '/#/app/plugins/model-services/usage')
  const rows = page.locator('.gateway-usage-table tbody tr')
  await rows.first().waitFor()
  const sortPosition = await page.getByRole('button', { name: '时间倒序' }).boundingBox()
  const filterPosition = await page.getByRole('button', { name: '筛选记录' }).boundingBox()
  const searchPosition = await page.getByRole('button', { name: '使用记录', exact: true }).boundingBox()
  assert(searchPosition.x > sortPosition.x && searchPosition.x > filterPosition.x)
  assert.equal(await rows.count(), 50)
  const latest = await rows.first().innerText()
  assert.match(latest, /未知/); assert.doesNotMatch(latest, /9,999|9999/)
  assert.match(await rows.nth(1).innerText(), /Fixture provider/)
  assert.match(await rows.nth(1).innerText(), /73 Token/)
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll('.gateway-usage-table tbody tr').length === 25)
  await page.getByRole('button', { name: '上一页', exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll('.gateway-usage-table tbody tr').length === 50)
  await page.getByRole('button', { name: '时间倒序' }).click()
  await page.waitForFunction(() => document.querySelector('.gateway-usage-table tbody tr')?.textContent?.includes('model-b') &&
    document.querySelector('.gateway-usage-table tbody tr')?.textContent?.includes('0 Token'))
  await page.getByRole('button', { name: '筛选记录' }).click()
  await page.getByPlaceholder('筛选模型').fill('model-a')
  await page.waitForFunction(() => document.querySelectorAll('.gateway-usage-table tbody tr').length === 37)
  assert((await rows.allInnerTexts()).every(text => text.includes('model-a')))
  await page.getByLabel('开始日期').fill('2026-11-10')
  await page.getByLabel('结束日期').fill('2026-11-20')
  await page.waitForFunction(() => document.querySelectorAll('.gateway-usage-table tbody tr').length < 37)
  assert.match(new URL(page.url()).search, /usage-model=model-a/)
  const mobile = await browser.newPage({ locale: 'en', viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true })
  await setup(mobile); await mobile.goto(origin + '/#/app/plugins/model-services/usage')
  await mobile.getByRole('columnheader', { name: 'Provider' }).waitFor()
  await mobile.getByRole('columnheader', { name: 'Usage' }).waitFor()
  assert.equal(await mobile.locator('.gateway-page').evaluate(node => node.scrollWidth <= node.clientWidth), true)
  await mobile.getByRole('button', { name: 'Filter records' }).tap()
  assert((await mobile.getByLabel('Start date').boundingBox()).height >= 44)
  assert.deepEqual(errors, [])
})
