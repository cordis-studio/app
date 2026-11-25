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
import { testWebRootOption } from './test-toolbar-helpers.mjs'

// The application, credentials, providers and responses are isolated fixtures.
test('quota resets, shared tabs, menus and overview stay consistent', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-quota-ui-'))
  const credentials = { username: 'quota-admin', password: randomBytes(24).toString('base64url') }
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
  const source = (id, name, baseUrl) => ({ id, name, provider: 'openai-compatible', baseUrl, hasCredential: true,
    models: [], enabled: true, capabilities: ['chat'], modelCapabilities: {} })
  const upstreams = [source('go', 'OpenCode Go', 'https://opencode.ai/zen/go/v1'),
    source('other', 'DeepSeek', 'https://api.deepseek.com/')]
  let rolling = new Date(Date.now() + 6000).toISOString()
  const windows = () => ({ rolling: { usedPercent: 20, resetsAt: rolling }, weekly: { usedPercent: 40, resetsAt: null },
    monthly: { usedPercent: 60, resetsAt: '2026-01-01T00:00:00.123Z' } })
  async function setup(page) {
    await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({ json: {
      available: true, canManage: true, endpoint: '/v1/plugins/model-services/v1', counts: { requests: 3 }, usage: { totalTokens: 10 },
    } }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams', route => route.fulfill({ json: { canManage: true, upstreams } }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams/*/balance', route => route.fulfill({ json: {
      status: 'available', kind: new URL(route.request().url()).pathname.includes('/go/') ? 'opencode-go' : 'deepseek',
      observedAt: new Date().toISOString(), windows: windows(),
    } }))
    const login = await page.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
    assert.equal(login.status(), 200)
  }
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } })
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await setup(page)
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })).status(), 200)
  await page.goto(origin + '/#/app/plugins/model-services')
  await page.locator('.gateway-metric').first().waitFor()
  assert.equal(await page.getByRole('heading', { name: '统一接口' }).count(), 0)
  await page.getByRole('button', { name: '使用帮助' }).click()
  await page.locator('.gateway-help-address code').waitFor()
  assert.match(await page.locator('.gateway-help-address code').innerText(), /\/v1\/plugins\/model-services\/v1$/)

  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.locator('[data-resource-id="go"] .gateway-upstream-link').click()
  const meters = page.locator('.gateway-quota-meter')
  await meters.nth(2).waitFor()
  assert.equal(await meters.count(), 3)
  assert.match(await meters.nth(1).innerText(), /重置时间未知/)
  assert.match(await meters.nth(2).innerText(), /重置时间已到/)
  assert.equal(await page.locator('.gateway-upstream-properties dt').filter({ hasText: '重置时间' }).count(), 0)
  const reset = meters.first().locator('button.gateway-quota-reset')
  const firstText = await reset.innerText()
  await page.waitForFunction(previous => document.querySelector('.gateway-quota-meter button.gateway-quota-reset')?.innerText !== previous, firstText)
  await reset.focus(); await page.keyboard.press('Enter')
  const exact = page.locator('.gateway-quota-reset-popover time')
  await exact.waitFor(); assert.equal(await exact.getAttribute('datetime'), new Date(rolling).toISOString())
  await page.keyboard.press('Escape')

  const tabs = page.locator('.gateway-upstream-detail-tabs [data-slot="tabs-trigger"]')
  const gaps = await tabs.evaluateAll(nodes => nodes.map(node => ({ gap: getComputedStyle(node).gap,
    width: node.querySelector('svg').getBoundingClientRect().width })))
  assert.equal(gaps.length, 2); assert.equal(gaps[0].gap, gaps[1].gap); assert.equal(gaps[0].width, gaps[1].width)
  await page.getByRole('button', { name: '更多操作 · OpenCode Go' }).click()
  const positions = await page.locator('.gateway-menu > :is(button, a)').evaluateAll(nodes => nodes.map(node => {
    const icon = node.querySelector('svg').getBoundingClientRect(), text = [...node.childNodes].find(child => child.nodeType === 3 && child.textContent.trim())
    const range = document.createRange(); range.selectNode(text)
    return { icon: icon.left, text: range.getBoundingClientRect().left, padding: getComputedStyle(node).paddingLeft }
  }))
  assert(positions.length >= 4)
  for (const position of positions) {
    assert(Math.abs(position.icon - positions[0].icon) < 1)
    assert(Math.abs(position.text - positions[0].text) < 1)
    assert.equal(position.padding, positions[0].padding)
  }
  await page.keyboard.press('Escape')

  rolling = new Date(Date.now() + 5 * 60 * 1000).toISOString()
  const mobile = await browser.newPage({ locale: 'zh-CN', viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true })
  await setup(mobile); await mobile.goto(origin + '/#/app/plugins/model-services/upstreams')
  await mobile.locator('[data-resource-id="go"] .gateway-upstream-link').click()
  const mobileReset = mobile.locator('.gateway-quota-meter button.gateway-quota-reset').first()
  await mobileReset.waitFor()
  assert((await mobileReset.boundingBox()).height >= 44)
  assert.equal(await mobile.locator('.gateway-page').evaluate(node => node.scrollWidth <= node.clientWidth), true)
  await mobileReset.tap(); await mobile.locator('.gateway-quota-reset-popover time').waitFor()

  const english = await browser.newPage({ locale: 'en', viewport: { width: 1280, height: 900 } })
  await setup(english); await english.goto(origin + '/#/app/plugins/model-services/upstreams')
  await english.locator('[data-resource-id="other"] .gateway-upstream-link').click()
  await english.getByText('Reset time unavailable').waitFor()
  assert.match(await english.locator('.gateway-quota-meter').first().innerText(), /Resets in/)
  assert.deepEqual(errors, [])
})
