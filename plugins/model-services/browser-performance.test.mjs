import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'
import { fillToolbarSearch, testWebRootOption } from './test-toolbar-helpers.mjs'

test('model overview and upstream cards avoid the full catalog until it is needed', { timeout: 90_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-model-performance-'))
  const credentials = { username: 'performance-fixture', password: 'synthetic-performance-password' }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const app = await startApplication({ port: 0, dataDirectory }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(), origin = 'http://127.0.0.1:' + app.address.port
  page.setDefaultTimeout(10_000)
  const models = Array.from({ length: 10000 }, (_, index) => 'fixture-image-' + index)
  const source = { id: 'fixture-pixai', name: 'Synthetic PixAI', provider: 'pixai', baseUrl: 'https://api.pixai.art/v2/',
    enabled: true, hasCredential: true, models, modelCapabilities: Object.fromEntries(models.map(id => [id, ['images']])),
    modelNames: {}, modelDescriptions: {}, capabilities: ['images'], createdAt: '2026-01-01T00:00:00.000Z' }
  const { models: _models, modelCapabilities: _capabilities, modelNames: _names, modelDescriptions: _descriptions, ...summary } = source
  let fullRequests = 0, summaryRequests = 0, detailRequests = 0
  const gate = Promise.withResolvers(), fullStarted = Promise.withResolvers()
  let holdFull = false
  await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({ json: {
    available: true, canManage: true, upstreamSummaryVersion: 1, counts: { visibleUpstreams: 1, enabledVisibleUpstreams: 1,
      keys: 0, enabledKeys: 0, requests: 0 }, usage: {},
  } }))
  await page.route('**/v1/plugins/model-services/services', route => route.fulfill({ json: { services: [], canConfigure: false } }))
  await page.route('**/v1/plugins/model-services/gateway/upstreams-summary', route => {
    summaryRequests++
    return route.fulfill({ json: { canManage: true, upstreams: [{ ...summary, modelGroupCounts: [{ category: 'image', count: 10000 }] }] } })
  })
  await page.route('**/v1/plugins/model-services/gateway/upstreams', async route => {
    fullRequests++
    return route.fulfill({ json: { canManage: true, upstreams: [source] } }).catch(() => {})
  })
  await page.route('**/v1/plugins/model-services/gateway/upstreams/*/detail', async route => {
    detailRequests++
    if (holdFull) { fullStarted.resolve(); await gate.promise }
    return route.fulfill({ json: { canManage: true, upstreams: [source], duplicateModels: [] } }).catch(() => {})
  })
  const login = await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
  assert.equal(login.status(), 200)
  assert.equal((await context.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })).status(), 200)
  await page.goto(origin + '/app/plugins/model-services/overview')
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.gateway-metric')].find(element => element.textContent.includes('已启用的上游'))
    return /1\s*\/\s*1/.test(row?.textContent ?? '')
  })
  assert.equal(fullRequests, 0, 'the overview does not download model catalogs')
  await page.goto(origin + '/app/plugins/model-services/upstreams')
  const card = page.locator('.gateway-upstream-cards > li').filter({ hasText: 'Synthetic PixAI' })
  await card.waitFor()
  assert.ok(summaryRequests > 0)
  assert.equal(fullRequests, 0, 'the ordinary list uses summaries')
  assert.match(await card.innerText(), /10,000/)
  await card.getByRole('link', { name: /查看上游详情/ }).click()
  await page.locator('.gateway-model-catalog').getByText('fixture-image-0', { exact: true }).waitFor()
  assert.equal(fullRequests, 0, 'one detail loads only its own upstream')
  const back = page.getByRole('button', { name: '返回上游列表', exact: true }).or(page.getByRole('link', { name: '返回上游列表', exact: true }))
  await back.first().click()
  await card.waitFor()
  holdFull = true
  await card.hover()
  await card.getByRole('button', { name: '更多操作 · Synthetic PixAI' }).click()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  await fullStarted.promise
  assert.equal(await page.locator('.gateway-editor-page').count(), 0, 'an incomplete summary must not populate the editor')
  assert.equal(fullRequests, 0, 'editing one upstream does not fetch unrelated catalogs')
  assert.equal(detailRequests, 2)
  gate.resolve()
  await page.getByLabel('名称', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), 'Synthetic PixAI')
  assert.equal(await page.getByLabel('模型标识', { exact: true }).inputValue(), models.join('\n'))
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await card.waitFor()
  const beforeSearch = fullRequests
  await fillToolbarSearch(page, '搜索上游', 'fixture-image-9999')
  await card.waitFor()
  assert.ok(fullRequests > beforeSearch, 'searching by model still loads and searches the full data')
})
