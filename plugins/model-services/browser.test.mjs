import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'

// Uses only a temporary CordisS instance and synthetic gateway responses. No
// upstream is contacted and no real account, credential, or key is used.
test('model gateway supports editable upstreams, quotas, one-time keys and usage on desktop and mobile', { timeout: 60_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-gateway-browser-'))
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  const credentials = { username: 'gateway-test-admin', password: 'isolated-browser-test-password' }
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const app = await startApplication({ port: 0, dataDirectory })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let available = true
  let manager = true
  let requestCount = 1
  let showRecord = false
  const upstreams = []
  const keys = []
  const writes = []
  const now = '2026-11-19T00:00:00Z'
  const record = { id: 'request-fixture', keyId: 'key-fixture', model: 'fixture-model', status: 'unknown',
    promptTokens: null, completionTokens: null, totalTokens: null, reservedTokens: 200, createdAt: now }
  const overview = () => ({
    available, canManage: manager, endpoint: '/v1/plugins/model-services/v1',
    counts: { upstreams: upstreams.length, enabledUpstreams: upstreams.filter(item => item.enabled).length,
      keys: keys.length, enabledKeys: keys.filter(item => item.enabled).length, requests: requestCount },
    usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20, uncertainRequests: 0, reservedTokens: 0 },
  })
  await page.route('**/v1/plugins/model-services/gateway/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname.split('/gateway/')[1]
    const method = route.request().method()
    const body = method === 'POST' || method === 'PUT' ? route.request().postDataJSON() : null
    if (method !== 'GET') writes.push({ path, method, body })
    let response
    if (path === 'overview') response = overview()
    else if (path === 'upstreams' && method === 'GET') response = { canManage: true, upstreams }
    else if (path === 'upstreams' && method === 'POST') {
      const item = { id: 'upstream-fixture', ...body, hasCredential: Boolean(body.credential), provider: 'openai-compatible', createdAt: now }
      delete item.credential
      upstreams.push(item); response = { upstream: item }
    } else if (path === 'upstreams/upstream-fixture' && method === 'PUT') {
      Object.assign(upstreams[0], { ...body, hasCredential: body.credential === undefined ? upstreams[0].hasCredential : Boolean(body.credential) })
      delete upstreams[0].credential; response = { upstream: upstreams[0] }
    } else if (path === 'upstreams/upstream-fixture' && method === 'DELETE') {
      upstreams.splice(0); response = { ok: true }
    } else if (path === 'keys' && method === 'GET') response = { canManage: true, keys }
    else if (path === 'keys' && method === 'POST') {
      const item = { id: 'key-fixture', ...body, enabled: true, usedTokens: 0, reservedTokens: 0, createdAt: now }
      keys.push(item); response = { key: item, token: 'fixture-one-time-secret' }
    } else if (path === 'keys/key-fixture' && method === 'PUT') {
      Object.assign(keys[0], body); response = { key: keys[0] }
    } else if (path === 'keys/key-fixture' && method === 'DELETE') {
      keys.splice(0); response = { ok: true }
    } else if (path === 'usage') response = { canManage: true, records: showRecord ? [record] : [] }
    else if (path === 'usage/request-fixture/reconcile' && method === 'POST') {
      Object.assign(record, body, { status: 'reconciled', reservedTokens: 0 }); response = { record }
    }
    else return route.fulfill({ status: 404, json: { error: 'not_found' } })
    return route.fulfill({ status: 200, json: response })
  })
  const origin = 'http://127.0.0.1:' + app.address.port
  await page.goto(origin + '/#settings/plugins')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  const [login] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/identity/login' && response.request().method() === 'POST'),
    page.getByRole('button', { name: '登录', exact: true }).click(),
  ])
  assert.equal(login.status(), 200)
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  await page.goto(origin + '/#settings/plugins')
  try { await page.getByRole('tab', { name: '插件商店' }).click() }
  catch (error) { throw new Error('Could not open plugin store at ' + page.url() + ': ' + (await page.locator('body').innerText()).slice(0, 1600), { cause: error }) }
  const plugin = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '模型服务', exact: true }) })
  await plugin.getByRole('button', { name: '安装' }).click()
  await page.goto(origin + '/#/app/plugins/model-services')
  await page.locator('.gateway-metric').first().waitFor()
  assert.equal(await page.getByRole('heading', { name: '统一接口' }).count(), 0)
  await page.getByText('20', { exact: true }).first().waitFor()
  assert.equal(await page.getByRole('button', { name: '刷新', exact: true }).count(), 0)
  requestCount = 2
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.locator('.gateway-metric').filter({ hasText: '请求数' }).getByText('2', { exact: true }).waitFor()
  await page.goto(origin + '/#/app/plugins/model-services/usage')
  await page.getByRole('heading', { name: '还没有请求记录' }).waitFor()
  assert.equal(await page.getByRole('button', { name: '刷新', exact: true }).count(), 0)
  assert.equal(await page.locator('.gateway-subscription-note').count(), 0)
  const emptyGeometry = await page.locator('.gateway-empty').evaluate(element => {
    const empty = element.getBoundingClientRect(), main = element.closest('main').getBoundingClientRect()
    return { height: empty.height, available: main.height }
  })
  assert.ok(emptyGeometry.height > emptyGeometry.available * 0.7, 'Empty state fills the available workspace')
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.getByRole('heading', { name: '还没有上游服务' }).waitFor()
  await page.getByRole('button', { name: '添加上游' }).first().click()
  let dialog = page.locator('.gateway-editor-page')
  await dialog.getByLabel('名称').fill('测试上游')
  await dialog.getByLabel('接口地址').fill('https://example.invalid/v1')
  await dialog.getByLabel('上游 API 密钥').fill('fixture-upstream-secret')
  await dialog.getByLabel('模型标识').fill('fixture-model\nother-model')
  await dialog.getByRole('button', { name: '保存' }).click()
  await page.getByRole('button', { name: '返回上游列表' }).or(page.getByRole('link', { name: '返回上游列表' })).first().click()
  await page.getByText('测试上游', { exact: true }).waitFor()
  assert.deepEqual(writes.at(-1).body.models, ['fixture-model', 'other-model'])
  await page.locator('.gateway-card').filter({ hasText: '测试上游' }).hover()
  await page.getByRole('button', { name: '更多操作 · 测试上游' }).click()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  dialog = page.locator('.gateway-editor-page')
  assert.equal(await dialog.getByLabel('上游 API 密钥').inputValue(), '')
  await dialog.getByLabel('名称').fill('已编辑上游')
  await dialog.getByRole('button', { name: '保存' }).click()
  await page.getByText('已编辑上游', { exact: true }).waitFor()
  assert.equal(Object.hasOwn(writes.at(-1).body, 'credential'), false)
  await page.goto(origin + '/#/app/plugins/model-services/keys')
  await page.getByRole('heading', { name: '还没有访问密钥' }).waitFor()
  await page.getByRole('button', { name: '创建访问密钥' }).first().click()
  dialog = page.locator('.gateway-editor-page')
  await dialog.getByLabel('名称').fill('测试应用')
  await dialog.getByLabel('Token 额度').fill('0')
  await dialog.getByRole('button', { name: '保存' }).click()
  dialog = page.getByRole('dialog', { name: '访问密钥已创建' })
  await dialog.getByText('fixture-one-time-secret').waitFor()
  assert.equal(writes.at(-1).body.quotaTokens, 0)
  await dialog.getByRole('button', { name: '完成' }).click()
  assert.equal(await page.getByText('fixture-one-time-secret').count(), 0)
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('fixture-one-time-secret')), false)
  await page.getByText('测试应用', { exact: true }).waitFor()
  await page.locator('.gateway-card').filter({ hasText: '测试应用' }).hover()
  await page.getByRole('button', { name: '更多操作 · 测试应用' }).click()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  dialog = page.locator('.gateway-editor-page')
  await dialog.getByLabel('Token 额度').fill('1000')
  await dialog.getByLabel('启用').uncheck()
  await dialog.getByRole('button', { name: '保存' }).click()
  await page.getByText('已停用', { exact: true }).waitFor()
  assert.equal(writes.at(-1).body.quotaTokens, 1000)
  assert.equal(writes.at(-1).body.enabled, false)
  showRecord = true
  await page.goto(origin + '/#/app/plugins/model-services/usage')
  await page.getByText('fixture-model', { exact: true }).waitFor()
  await page.getByText('测试应用', { exact: true }).waitFor()
  await page.getByText('待对账', { exact: true }).waitFor()
  await page.getByRole('button', { name: '对账 · fixture-model' }).click()
  dialog = page.getByRole('dialog', { name: '对账' })
  await dialog.getByLabel('输入 Token').fill('12')
  await dialog.getByLabel('输出 Token').fill('8')
  await dialog.getByLabel('总 Token').fill('20')
  await dialog.getByRole('button', { name: '保存' }).click()
  await page.getByText('已对账', { exact: true }).waitFor()
  assert.deepEqual(writes.at(-1).body, { promptTokens: 12, completionTokens: 8, totalTokens: 20 })
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.getByText('已编辑上游', { exact: true }).waitFor()
  assert.equal(await page.locator('.gateway-page').evaluate(element => element.scrollWidth <= element.clientWidth), true)
  await page.getByRole('button', { name: '添加上游' }).click()
  dialog = page.locator('.gateway-editor-page')
  await dialog.getByLabel('名称').waitFor()
  await dialog.getByRole('button', { name: '取消' }).click()
  available = false
  await page.goto(origin + '/#/app/plugins/model-services/overview')
  await page.getByText('网关服务尚未就绪', { exact: true }).waitFor()
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.getByText('网关服务尚未就绪', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '添加上游' }).count(), 0)
  available = true
  manager = false
  await page.goto(origin + '/#/app/plugins/model-services/overview')
  await page.getByText('管理员尚未为你开通模型服务。', { exact: true }).waitFor()
  assert.equal(await page.getByText('已启用的上游').count(), 0)
  assert.deepEqual(errors, [])
})

test('gateway UI configures the actual isolated backend and a synthetic upstream', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-gateway-real-browser-'))
  const credentials = { username: 'gateway-real-browser', password: 'isolated-real-browser-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const upstreamRequests = []
  const upstream = createServer(async (request, response) => {
    upstreamRequests.push([request.method, request.url])
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') return response.writeHead(404).end()
    const parts = []
    for await (const chunk of request) parts.push(chunk)
    const input = JSON.parse(Buffer.concat(parts).toString())
    if (input.model !== 'fixture-model') return response.writeHead(400).end()
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'fixture-response', object: 'chat.completion', model: 'fixture-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'fixture' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  let app
  let browser
  t.after(async () => {
    try {
      await browser?.close()
      await app?.close()
      await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() })
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  app = await startApplication({ port: 0, dataDirectory: directory })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = 'http://127.0.0.1:' + app.address.port
  await page.goto(origin + '/#settings/plugins')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  const [login] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/identity/login' && response.request().method() === 'POST'),
    page.getByRole('button', { name: '登录', exact: true }).click(),
  ])
  assert.equal(login.status(), 200)
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  await page.goto(origin + '/#settings/plugins')
  await page.getByRole('tab', { name: '插件商店' }).click()
  const plugin = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '模型服务', exact: true }) })
  await plugin.getByRole('button', { name: '安装' }).click()
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.getByRole('heading', { name: '还没有上游服务' }).waitFor()
  await page.getByRole('button', { name: '添加上游' }).first().click()
  let dialog = page.locator('.gateway-editor-page')
  await dialog.getByLabel('名称').fill('本地测试服务')
  await dialog.getByLabel('接口地址').fill('http://127.0.0.1:' + upstream.address().port + '/v1')
  await dialog.getByLabel('模型标识').fill('fixture-model')
  await dialog.getByRole('button', { name: '保存' }).click()
  await page.getByText('本地测试服务', { exact: true }).waitFor()
  await page.goto(origin + '/#/app/plugins/model-services/keys')
  await page.getByRole('button', { name: '创建访问密钥' }).first().click()
  dialog = page.locator('.gateway-editor-page')
  await dialog.getByLabel('名称').fill('测试客户端')
  await dialog.getByLabel('Token 额度').fill('100000')
  await dialog.getByRole('button', { name: '保存' }).click()
  dialog = page.getByRole('dialog', { name: '访问密钥已创建' })
  const token = await dialog.locator('code').innerText()
  assert.match(token, /^cgk_[\w-]+$/)
  await dialog.getByRole('button', { name: '完成' }).click()
  const response = await fetch(origin + '/v1/plugins/model-services/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 16 }),
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.total_tokens, 20)
  assert.deepEqual(upstreamRequests, [['POST', '/v1/chat/completions']])
  await page.goto(origin + '/#/app/plugins/model-services/usage')
  await page.getByText('fixture-model', { exact: true }).waitFor()
  await page.getByText('测试客户端', { exact: true }).waitFor()
  await page.getByText('成功', { exact: true }).waitFor()
  await page.goto(origin + '/#/app/plugins/model-services/keys')
  await page.getByText('20 / 100,000 Token', { exact: true }).waitFor()
  await page.locator('.gateway-card').filter({ hasText: '测试客户端' }).hover()
  await page.getByRole('button', { name: '更多操作 · 测试客户端' }).click()
  await page.getByRole('button', { name: '撤销密钥' }).click()
  dialog = page.getByRole('dialog', { name: '撤销' })
  await dialog.getByRole('button', { name: '撤销', exact: true }).click()
  await page.getByRole('heading', { name: '还没有访问密钥' }).waitFor()
  assert.equal((await fetch(origin + '/v1/plugins/model-services/v1/models', { headers: { authorization: 'Bearer ' + token } })).status, 401)
  assert.deepEqual(errors, [])
})
