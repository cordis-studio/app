import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const project = process.env.CORDISS_PROJECT_ROOT ?? process.cwd()
const webRoot = process.env.CORDISS_TEST_WEB ?? join(project, 'dist')
const require = createRequire(join(project, 'package.json'))
const { chromium } = require('playwright-core')
const { openIdentityStore } = await import(pathToFileURL(require.resolve('@personal-platform/identity-plugin')))
const { startApplication } = await import(pathToFileURL(join(project, 'src/application.js')))
const { administratorPermissions } = await import(pathToFileURL(join(project, 'src/configuration.js')))
const hint = '模型 API Key 暂时无法新建，请联系管理员检查模型授权或服务状态。已有 Key 仍受现有授权和状态约束。'

test('real legacy owners see guidance without gaining new model credentials', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-guidance-real-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'guidance-admin', password }, owner = { username: 'guidance-owner', password },
    noKey = { username: 'guidance-no-key', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  let app, browser, upstream
  const originalFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = originalFetch
    await browser?.close(); await app?.close()
    if (upstream?.listening) await new Promise(done => { upstream.close(done); upstream.closeAllConnections() })
    await rm(directory, { recursive: true, force: true })
  })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const adminPrincipal = (await identity.login(admin)).principal
  const group = identity.createGroup(adminPrincipal, { name: 'Synthetic legacy readers', permissions: ['device:read'] })
  const ownerSubject = await identity.createSubject(adminPrincipal, { ...owner, kind: 'user', groupIds: [group.id] })
  const noKeySubject = await identity.createSubject(adminPrincipal, { ...noKey, kind: 'user', groupIds: [group.id] })
  identity.close()
  upstream = createServer((request, response) => {
    if (request.url === '/v1/models') return response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'legacy-model' }, { id: 'new-model' }] }))
    response.writeHead(404); response.end()
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('non_fixture_network_blocked')
    return originalFetch(input, init)
  }
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [{
    directory: join(project, 'plugins/model-services'), trusted: true,
    label: { 'zh-CN': '模型服务', en: 'Model services' }, permissions: ['device:read'],
  }] }, { webRoot: pathToFileURL(resolve(webRoot) + '/') })
  const oldToken = 'cgk_' + 'a'.repeat(43)
  const account = userId => ({ userId, enabled: true, models: null, scopeIds: null, period: 'lifetime', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} })
  app.host.pluginState.forPlugin('model-services').update(root => Object.assign(root, {
    version: 1, upstreams: [{ id: 'source', name: 'Synthetic source', routingKey: 'source', enabled: true,
      provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1/`, credential: 'synthetic-upstream',
      models: ['legacy-model', 'new-model'], capabilities: ['chat'] }],
    keys: [{ id: 'legacy-key', name: 'Legacy key', ownerId: ownerSubject.id,
      digest: createHash('sha256').update(oldToken).digest('hex'), enabled: true, models: null,
      quotaTokens: null, usedTokens: 7, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
    accounts: [account(ownerSubject.id), account(noKeySubject.id)], legacyModelSnapshot: { source: ['legacy-model'] },
    modelScopes: [], modelGroupPolicies: [], records: [], jobs: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }))
  const origin = 'http://127.0.0.1:' + app.address.port
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function newPage(credentials, viewport = { width: 1280, height: 900 }) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport })
    page.setDefaultTimeout(10000)
    const errors = [], external = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) { external.push(url.origin); return route.abort() }
      return route.continue()
    })
    const login = await page.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
    assert.equal(login.status(), 200)
    return { page, errors, external }
  }
  const adminPage = (await newPage(admin)).page
  const install = await adminPage.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })
  assert.equal(install.status(), 200, await install.text())
  const ownerView = await newPage(owner), page = ownerView.page
  const listing = await (await page.request.get(origin + '/v1/plugins/identity/me/credentials')).json()
  assert.equal(listing.types.find(type => type.type === 'model-api')?.canIssue, false)
  assert(listing.credentials.some(item => item.id === 'legacy-key' && item.type === 'model-api'))
  const existing = await page.request.get(origin + '/v1/plugins/model-services/v1/models', { headers: { Authorization: 'Bearer ' + oldToken } })
  assert.equal(existing.status(), 200)
  assert.deepEqual((await existing.json()).data.map(item => item.id), ['legacy-model'])
  const denied = await page.request.post(origin + '/v1/plugins/identity/me/credentials', {
    headers: { Origin: origin }, data: { type: 'model-api', name: 'Not authorized' },
  })
  assert.equal(denied.status(), 403)
  await page.goto(origin + '/#/app/plugins/identity/me?tab=credentials')
  await page.getByText(hint, { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Legacy key', exact: true }).waitFor()
  if (process.env.CORDISS_GUIDANCE_SHOT_DIR) {
    await mkdir(process.env.CORDISS_GUIDANCE_SHOT_DIR, { recursive: true })
    await page.screenshot({ path: join(process.env.CORDISS_GUIDANCE_SHOT_DIR, 'desktop.png') })
  }
  assert.equal(await page.getByRole('button', { name: '新建凭证', exact: true }).count(), 0)
  const noKeyView = await newPage(noKey, { width: 390, height: 844 })
  const noKeyList = await (await noKeyView.page.request.get(origin + '/v1/plugins/identity/me/credentials')).json()
  assert(!noKeyList.types.some(type => type.type === 'model-api'))
  await noKeyView.page.goto(origin + '/#/app/plugins/identity/me?tab=credentials')
  await noKeyView.page.getByText(hint, { exact: true }).waitFor()
  if (process.env.CORDISS_GUIDANCE_SHOT_DIR) {
    await noKeyView.page.screenshot({ path: join(process.env.CORDISS_GUIDANCE_SHOT_DIR, 'mobile.png') })
  }
  assert.equal(await noKeyView.page.getByRole('button', { name: '新建凭证', exact: true }).count(), 0)
  const grant = await adminPage.request.post(origin + '/v1/plugins/model-services/gateway/scopes', {
    headers: { Origin: origin }, data: { name: 'Explicit scope', items: [{ sourceId: 'source', model: 'legacy-model' }],
      userIds: [ownerSubject.id], groupIds: [] },
  })
  assert.equal(grant.status(), 200, await grant.text())
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText(hint, { exact: true }).waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '新建凭证', exact: true }).click()
  const type = page.getByRole('combobox', { name: '凭证类型' })
  await type.waitFor()
  assert.match(await type.innerText(), /模型 API Key/)
  assert.equal(await page.getByText(hint, { exact: true }).count(), 0)
  assert.deepEqual(ownerView.errors, []); assert.deepEqual(ownerView.external, [])
  assert.deepEqual(noKeyView.errors, []); assert.deepEqual(noKeyView.external, [])
})
