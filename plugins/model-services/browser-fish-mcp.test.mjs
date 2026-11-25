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
import { selectValue } from '../../scripts/browser-select.mjs'
import { testWebRootOption } from './test-toolbar-helpers.mjs'

test('Fish OAuth entry and recovery work on desktop and mobile', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-fish-browser-'))
  const credentials = { username: 'fish-ui-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:' + app.address.port
  let upstreams = [], automaticAvailable = false
  const starts = []
  const errors = []
  async function setupPage(viewport, mobile = false) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport, hasTouch: mobile, isMobile: mobile })
    page.on('pageerror', error => errors.push(error.message))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({
      json: { available: true, canManage: true, managedAvailable: false, fishMcpAutomaticAvailable: automaticAvailable, counts: {}, usage: {} },
    }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams', route => route.fulfill({ json: { canManage: true, upstreams } }))
    await page.route(/\/v1\/plugins\/model-services\/gateway\/fish-mcp\/authorize\/(?:manual|start)$/, async route => {
      const body = route.request().postDataJSON()
      starts.push({ path: new URL(route.request().url()).pathname, mode: body.mode })
      await route.fulfill({ json: { flowId: 'fixture-flow', authorizationUrl: 'https://fish.example/authorize', mode: body.mode } })
    })
    await page.route(/\/v1\/plugins\/model-services\/gateway\/fish-mcp\/authorize\/finish(?:-manual)?$/, async route => {
      const body = route.request().postDataJSON()
      if (!body.callbackUrl) return route.fulfill({ json: { status: 'waiting' } })
      upstreams = [{ id: 'fish', name: 'Fish Audio · 网页套餐', provider: 'fish-mcp', baseUrl: 'https://api.fish.audio/mcp/',
        enabled: true, hasCredential: true, hasLocalAuthorization: true, authStatus: 'connected', models: ['fish-mcp-tts'], capabilities: ['audio'] }]
      await route.fulfill({ json: { status: 'connected', sourceId: 'fish' } })
    })
    await page.goto(origin + '/#settings/plugins')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
    return page
  }
  const page = await setupPage({ width: 1280, height: 850 })
  const install = await page.request.post(origin + '/v1/plugins/plugin-manager/install', { headers: { Origin: origin }, data: { id: 'model-services' } })
  assert.equal(install.status(), 200)
  await page.reload(); await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.getByRole('button', { name: '连接 Fish Audio', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '连接 Fish Audio' })
  await dialog.getByText('使用网页套餐积分，授权范围以 Fish Audio 页面为准。').waitFor()
  assert.equal(await selectValue(dialog.getByLabel('授权方式')), 'manual')
  await dialog.getByRole('button', { name: '连接 Fish Audio', exact: true }).click()
  await dialog.getByRole('link', { name: '打开 Fish Audio 授权' }).waitFor()
  assert.equal(starts.at(-1).path.endsWith('/manual'), true)
  assert.equal(starts.at(-1).mode, 'manual')
  await dialog.getByLabel('回调地址').fill('http://127.0.0.1:14573/fish-mcp/callback?code=fixture&state=fixture')
  await dialog.getByRole('button', { name: '提交回调' }).click()
  await dialog.getByText('已连接', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '关闭' }).click()
  const card = page.locator('.gateway-card').filter({ hasText: 'Fish Audio · 网页套餐' })
  await card.waitFor(); await card.hover()
  await card.getByRole('button', { name: '重新授权 · Fish Audio · 网页套餐' }).click()
  await page.getByRole('dialog', { name: '重新授权' }).waitFor()
  await page.getByRole('dialog', { name: '重新授权' }).getByRole('button', { name: '关闭' }).click()
  upstreams = []
  automaticAvailable = true
  const autoPage = await setupPage({ width: 1280, height: 850 })
  await autoPage.goto(origin + '/#/app/plugins/model-services/upstreams')
  await autoPage.getByRole('button', { name: '连接 Fish Audio', exact: true }).click()
  const autoDialog = autoPage.getByRole('dialog', { name: '连接 Fish Audio' })
  assert.equal(await selectValue(autoDialog.getByLabel('授权方式')), 'automatic')
  await autoDialog.getByRole('button', { name: '连接 Fish Audio', exact: true }).click()
  await autoDialog.getByRole('link', { name: '打开 Fish Audio 授权' }).waitFor()
  assert.equal(starts.at(-1).path.endsWith('/start'), true)
  assert.equal(starts.at(-1).mode, 'automatic')
  await autoDialog.getByRole('button', { name: '关闭' }).click()
  automaticAvailable = false
  const mobile = await setupPage({ width: 390, height: 844 }, true)
  await mobile.goto(origin + '/#/app/plugins/model-services/upstreams')
  const connect = mobile.getByRole('button', { name: '连接 Fish Audio', exact: true })
  await connect.waitFor()
  const rect = await connect.boundingBox()
  assert(rect.width >= 44 && rect.height >= 44)
  await connect.click()
  const mobileDialog = mobile.getByRole('dialog', { name: '连接 Fish Audio' })
  await mobileDialog.getByText('使用网页套餐积分，授权范围以 Fish Audio 页面为准。').waitFor()
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false)
  await mobile.screenshot({ path: new URL('../../work/fish-mcp-mobile.png', import.meta.url).pathname })
  assert.deepEqual(errors, [])
})
