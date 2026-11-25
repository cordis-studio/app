import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'

const upstreamSecret = 'synthetic-lan-upstream-secret'
const onceSecret = 'synthetic-once-model-key'
async function portFor(host) {
  const server = createServer(); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve) })
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port
}

test('LAN HTTP credential reveal, copy fallback and OAuth form retain access checks', { timeout: 60000 }, async t => {
  const lan = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address
  if (!lan) return t.skip('A non-loopback IPv4 interface is required')
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-lan-compat-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'lan-admin', password }, reader = { username: 'lan-reader', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const principal = (await identity.login(admin)).principal
  const group = await identity.createGroup(principal, { name: 'LAN readers', permissions: ['device:read'] })
  await identity.createSubject(principal, { ...reader, kind: 'user', groupIds: [group.id] }); identity.close()
  const port = await portFor(lan), origin = `http://${lan}:${port}`, authOrigin = `http://127.0.0.1:${port}`
  // Identity deliberately rejects LAN origins; rewrite only this synthetic
  // browser's Origin header to exercise the model UI with a mock trust bridge.
  const app = await startApplication({ port, origin: authOrigin, bindHost: lan, dataDirectory: directory })
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), args: ['--no-proxy-server'] })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  await context.addInitScript(() => {
    window.__copyCalls = []; window.__allowCopy = true
    document.execCommand = command => {
      if (command !== 'copy') return false
      window.__copyCalls.push({ value: document.activeElement?.value, tag: document.activeElement?.tagName })
      return window.__allowCopy
    }
  })
  const page = await context.newPage(), errors = []
  await page.route('**/v1/**', async route => {
    if (route.request().method() === 'GET') return route.continue()
    const headers = await route.request().allHeaders(); headers.origin = authOrigin
    const response = await route.fetch({ headers })
    await route.fulfill({ response })
  })
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  await page.goto(origin + '/#settings/plugins')
  assert.equal(await page.evaluate(() => window.isSecureContext), false)
  assert.equal(await page.evaluate(() => navigator.clipboard === undefined), true)
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  const [loginResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/identity/login' && response.request().method() === 'POST'),
    page.getByRole('button', { name: '登录', exact: true }).click(),
  ])
  assert.equal(loginResponse.status(), 200, `synthetic login failed: ${loginResponse.status()} ${(await loginResponse.json().catch(() => ({}))).error}`)
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', { headers: { Origin: authOrigin }, data: { id: 'model-services' } })).status(), 200)
  const created = await page.request.post(origin + '/v1/plugins/model-services/gateway/upstreams', { headers: { Origin: authOrigin }, data: {
    name: 'LAN fixture', baseUrl: 'https://fixture.invalid/v1/', credential: upstreamSecret,
    enabled: false, provider: 'openai-compatible', models: ['fixture-model'], capabilities: ['chat'] } })
  assert.equal(created.status(), 200)
  const source = (await created.json()).upstream
  assert(!JSON.stringify(source).includes(upstreamSecret))
  const revealPath = `/v1/plugins/model-services/gateway/upstreams/${source.id}/credential/reveal`
  const revealed = await page.request.post(origin + revealPath, { headers: { Origin: authOrigin }, data: {} })
  assert.equal(revealed.status(), 200); assert.equal((await revealed.json()).credential, upstreamSecret)
  assert.match(revealed.headers()['cache-control'], /no-store/)
  const readerContext = await browser.newContext()
  const readerPage = await readerContext.newPage()
  const login = await readerPage.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: authOrigin }, data: reader })
  assert.equal(login.status(), 200)
  const denied = await readerPage.request.post(origin + revealPath, { headers: { Origin: authOrigin }, data: {} })
  assert.equal(denied.status(), 403); assert(!JSON.stringify(await denied.json()).includes(upstreamSecret))
  await readerContext.close()
  await page.reload(); await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  const card = page.locator('.gateway-upstream-cards > li').filter({ hasText: 'LAN fixture' })
  await card.waitFor(); await card.hover()
  await card.getByRole('button', { name: '更多操作 · LAN fixture' }).click()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  const editor = page.locator('.gateway-editor-page')
  await editor.getByRole('button', { name: '查看已保存的上游 API 密钥' }).click()
  const saved = editor.getByRole('textbox', { name: '已保存的上游 API 密钥', exact: true })
  assert.equal(await saved.inputValue(), upstreamSecret)
  const copy = editor.getByRole('button', { name: '复制密钥', exact: true })
  await copy.click()
  await editor.getByText('已复制', { exact: true }).waitFor()
  assert.deepEqual((await page.evaluate(() => window.__copyCalls)).at(-1), { value: upstreamSecret, tag: 'TEXTAREA' })
  assert.equal(await page.evaluate(() => document.querySelectorAll('textarea[aria-hidden="true"]').length), 0)
  assert.equal(await copy.evaluate(node => document.activeElement === node), true)
  await page.evaluate(() => { window.__allowCopy = false })
  await copy.click(); await editor.getByText('复制失败，请手动选择。').waitFor()
  assert.equal(await saved.evaluate(node => { node.select(); return node.selectionStart === 0 && node.selectionEnd === node.value.length }), true)
  await editor.getByRole('button', { name: '隐藏已保存的上游 API 密钥' }).click()
  assert.equal(await saved.count(), 0)
  assert.equal(await page.evaluate(secret => location.href.includes(secret) || JSON.stringify(localStorage).includes(secret), upstreamSecret), false)

  // A synthetic one-time Key response exercises the real page without issuing a Key.
  await page.route('**/v1/plugins/model-services/gateway/keys', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { canManage: true, keys: [] } })
    : route.fulfill({ json: { key: { id: 'once' }, token: onceSecret } }))
  await page.route('**/v1/plugins/model-services/gateway/accounts', route => route.fulfill({ json: { accounts: [] } }))
  await page.route('**/v1/actions/identity.list-subjects', route => route.fulfill({ json: { result: { subjects: [{ id: 'fixture-user', username: 'fixture-user', kind: 'user' }] } } }))
  await page.goto(origin + '/#/app/plugins/model-services/keys')
  await page.getByRole('button', { name: '创建访问密钥', exact: true }).first().click()
  const keyEditor = page.locator('.gateway-editor-page')
  await keyEditor.getByLabel('名称').fill('Synthetic key')
  await keyEditor.getByLabel('用户', { exact: true }).click()
  await page.getByRole('option', { name: 'fixture-user', exact: true }).click()
  await page.getByRole('button', { name: '保存', exact: true }).first().click()
  const keyDialog = page.getByRole('dialog', { name: '访问密钥已创建' })
  const code = keyDialog.locator('.gateway-secret code'); await code.waitFor()
  await page.evaluate(() => { window.__allowCopy = false })
  await keyDialog.getByRole('button', { name: '复制密钥' }).click()
  await keyDialog.getByText('复制失败，请手动选择。').waitFor()
  assert.equal(await code.evaluate(node => { const range = document.createRange(); range.selectNodeContents(node); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); return sel.toString() }), onceSecret)
  await page.evaluate(() => { window.__allowCopy = true })
  await keyDialog.getByRole('button', { name: '复制密钥' }).click()
  await keyDialog.getByText('已复制', { exact: true }).waitFor()
  assert.equal((await page.evaluate(() => window.__copyCalls)).at(-1).value, onceSecret)
  await keyDialog.getByRole('button', { name: '完成', exact: true }).click()
  assert.equal(await code.count(), 0)
  assert.equal(await page.evaluate(secret => location.href.includes(secret) || JSON.stringify(localStorage).includes(secret), onceSecret), false)

  // Synthetic OAuth responses keep the browser on the real non-loopback HTTP origin.
  const managedSource = { id: 'managed-fixture', name: 'Managed fixture', provider: 'cli-proxy', managed: true, enabled: true,
    baseUrl: 'https://127.0.0.1:8443/v1/', managementUrl: 'https://127.0.0.1:8443/v8/management/',
    hasCredential: true, hasManagementCredential: true, models: [], capabilities: ['chat'], modelCapabilities: {} }
  const starts = [], callbacks = []
  await page.route('**/v1/plugins/model-services/gateway/upstreams', route => route.fulfill({ json: { canManage: true, upstreams: [managedSource] } }))
  await page.route('**/v1/plugins/model-services/gateway/subscriptions/managed-fixture/start', route => {
    starts.push(route.request().postDataJSON()); return route.fulfill({ json: { id: 'session', url: 'https://example.invalid/authorize' } })
  })
  await page.route('**/v1/plugins/model-services/gateway/subscriptions/managed-fixture/status/session', route => route.fulfill({ json: { status: 'wait' } }))
  await page.route('**/v1/plugins/model-services/gateway/subscriptions/managed-fixture/callback/session', route => {
    callbacks.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } })
  })
  await page.route('**/v1/plugins/model-services/gateway/subscriptions/managed-fixture/session/session', route => route.fulfill({ json: { ok: true } }))
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  const managedCard = page.locator('.gateway-upstream-cards > li').filter({ hasText: 'Managed fixture' })
  await managedCard.waitFor(); await managedCard.click({ button: 'right' })
  await page.getByRole('button', { name: '连接订阅' }).click()
  const oauth = page.getByRole('dialog', { name: '连接订阅' })
  await oauth.getByRole('button', { name: '连接订阅' }).click()
  await oauth.getByRole('link', { name: '前往授权' }).waitFor()
  assert.equal(starts[0].mode, 'manual')
  const callback = oauth.getByLabel('回调地址')
  assert.equal(await callback.getAttribute('autocomplete'), 'off')
  const callbackUrl = 'http://localhost:1455/auth/callback?state=synthetic&code=synthetic'
  await callback.fill(callbackUrl); await oauth.getByRole('button', { name: '提交回调' }).click()
  await page.waitForFunction(() => document.querySelector('input[autocomplete="off"][type="url"]')?.value === '')
  assert.equal(callbacks[0].redirectUrl, callbackUrl)
  assert.deepEqual(errors, [])
})
