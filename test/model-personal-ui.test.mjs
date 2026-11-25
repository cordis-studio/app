import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const candidate = process.env.CORDISS_CANDIDATE ?? process.cwd()
const webRoot = process.env.CORDISS_TEST_WEB ?? join(candidate, 'dist')
const require = createRequire(join(candidate, 'package.json'))
const { chromium } = require('playwright-core')
const { openIdentityStore } = await import(pathToFileURL(require.resolve('@personal-platform/identity-plugin')))
const { startApplication } = await import(pathToFileURL(join(candidate, 'src/application.js')))
const { administratorPermissions } = await import(pathToFileURL(join(candidate, 'src/configuration.js')))

test('a user without device:read can issue, use, inspect and revoke a group-authorized model credential', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-personal-model-ui-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'synthetic-admin', password }
  const user = { username: 'synthetic-user', password }
  const outsider = { username: 'synthetic-outsider', password }
  const originalFetch = globalThis.fetch
  let app, browser, upstream
  t.after(async () => {
    await browser?.close()
    await app?.close()
    if (upstream?.listening) await new Promise(resolveDone => { upstream.close(resolveDone); upstream.closeAllConnections() })
    globalThis.fetch = originalFetch
    await rm(directory, { recursive: true, force: true })
  })

  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const administrator = (await identity.login(admin)).principal
  const entitledGroup = identity.createGroup(administrator, { name: 'Synthetic entitled group', permissions: [] })
  const noScopeGroup = identity.createGroup(administrator, { name: 'Synthetic no-scope group', permissions: [] })
  const userSubject = await identity.createSubject(administrator, { ...user, kind: 'user', groupIds: [entitledGroup.id] })
  await identity.createSubject(administrator, { ...outsider, kind: 'user', groupIds: [noScopeGroup.id] })
  const actor = (await identity.login(user)).principal
  assert.equal(actor.id, userSubject.id)
  assert(!actor.permissions.includes('device:read'))
  identity.close()

  let chatCalls = 0
  const upstreamKey = 'synthetic-upstream-credential'
  upstream = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'fixture-model', object: 'model' }] }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions' ||
        request.headers.authorization !== 'Bearer ' + upstreamKey) {
      response.writeHead(404); response.end(); return
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body.model !== 'fixture-model') { response.writeHead(400); response.end(); return }
    chatCalls++
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: 'synthetic-response', object: 'chat.completion', choices: [],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }))
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const fakeBase = 'http://127.0.0.1:' + upstream.address().port + '/v1'
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('non_fixture_network_blocked')
    return originalFetch(input, init)
  }

  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [{
    directory: join(candidate, 'plugins/model-services'), trusted: true,
    label: { 'zh-CN': '模型服务', en: 'Model services' }, permissions: ['device:read'],
  }] }, { webRoot: pathToFileURL(resolve(webRoot) + '/') })
  const origin = 'http://127.0.0.1:' + app.address.port
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function newPage(credentials) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } })
    page.setDefaultTimeout(10000)
    const errors = [], external = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) { external.push(url.origin); return route.abort() }
      return route.continue()
    })
    const login = await page.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
    assert.equal(login.status(), 200, 'synthetic session login')
    return { page, errors, external }
  }
  const adminPage = (await newPage(admin)).page
  const install = await adminPage.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })
  assert.equal(install.status(), 200, 'install the isolated candidate')
  const manage = async (path, data) => {
    const response = await adminPage.request.post(origin + '/v1/plugins/model-services/' + path, {
      headers: { Origin: origin }, data,
    })
    assert.equal(response.status(), 200, 'management call: ' + path)
    return response.json()
  }
  const source = (await manage('gateway/upstreams', { name: 'Synthetic loopback', provider: 'openai-compatible',
    baseUrl: fakeBase, credential: upstreamKey, models: ['fixture-model'], enabled: true, capabilities: ['chat'] })).upstream
  const quota = groupId => ({ groupId, enabled: true, priority: 1, period: 'monthly', timeZone: 'UTC',
    quotaTokens: 10000, quotaImages: 10, quotaVideoSeconds: 60, quotaAudioRequests: 10, quotaToolRequests: 10 })
  await manage('gateway/group-policies', quota(entitledGroup.id))
  await manage('gateway/group-policies', quota(noScopeGroup.id))
  await manage('gateway/scopes', { name: 'Synthetic collection', items: [{ sourceId: source.id, model: 'fixture-model' }],
    userIds: [], groupIds: [entitledGroup.id] })

  const normal = await newPage(user), page = normal.page
  await page.goto(origin + '/#/app/plugins/identity/me')
  await page.getByRole('tab', { name: '凭证', exact: true }).click()
  await page.getByRole('button', { name: '新建凭证', exact: true }).click()
  const type = page.getByRole('combobox', { name: '凭证类型', exact: true })
  await type.waitFor()
  assert.match(await type.innerText(), /模型 API Key/)
  await page.getByLabel('名称', { exact: true }).fill('Synthetic model key')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const secretDialog = page.getByRole('dialog', { name: '凭证已生成' })
  await secretDialog.waitFor()
  const token = await secretDialog.getByLabel('API Key', { exact: true }).inputValue()
  assert(token.startsWith('cgk_') && token.length === 47, 'one-time synthetic model token has expected format')
  await secretDialog.getByRole('button', { name: '关闭', exact: true }).click()
  const keyLink = page.getByRole('link', { name: 'Synthetic model key', exact: true })
  await keyLink.waitFor()
  const credentialId = await keyLink.getAttribute('data-credential-id')
  assert(credentialId, 'issued credential has a stable identifier')
  assert.equal(await page.locator('.cordiss-identity__token').count(), 0)
  assert.equal(await page.evaluate(value => location.href.includes(value) || JSON.stringify(localStorage).includes(value) ||
    JSON.stringify(sessionStorage).includes(value) || document.body.innerText.includes(value), token), false)
  const listedAfterIssue = await (await page.request.get(origin + '/v1/plugins/identity/me/credentials')).text()
  assert(!listedAfterIssue.includes(token), 'personal credential metadata must not redisplay the secret')

  const call = () => page.request.post(origin + '/v1/plugins/model-services/v1/chat/completions', {
    headers: { Authorization: 'Bearer ' + token },
    data: { model: 'fixture-model', messages: [{ role: 'user', content: 'synthetic request' }], max_tokens: 1 },
  })
  const response = await call()
  assert.equal(response.status(), 200, 'group-authorized call')
  assert.equal((await response.json()).usage.total_tokens, 9)
  assert.equal(chatCalls, 1)
  const usageResponse = await page.request.get(origin + '/v1/plugins/identity/me/credentials/model-api/' + credentialId + '/usage')
  assert.equal(usageResponse.status(), 200, 'credential-specific usage API')
  const usage = await usageResponse.json()
  assert.equal(usage.summary.totalTokens, 9)
  assert.equal(usage.events.filter(event => event.model === 'fixture-model').length, 1)
  const publicUsage = JSON.stringify(usage)
  assert(!publicUsage.includes(token) && !publicUsage.includes(upstreamKey) && !publicUsage.includes('synthetic request'))
  app.host.pluginState.forPlugin('model-services').update(root => {
    root.records.push({ id: 'synthetic-legacy-no-time', keyId: credentialId, ownerId: userSubject.id,
      sourceId: source.id, model: 'fixture-model', service: 'chat', status: 'unknown',
      createdAt: null, promptTokens: null, completionTokens: null, totalTokens: null, reservedTokens: 0 })
  })
  const legacyUsage = await (await page.request.get(origin + '/v1/plugins/identity/me/credentials/model-api/' + credentialId + '/usage')).json()
  assert.equal(legacyUsage.events.find(event => event.id === 'synthetic-legacy-no-time')?.time, null)
  assert.equal(legacyUsage.summary.totalTokens, 9)

  const denied = await newPage(outsider), outsiderPage = denied.page
  assert.equal((await outsiderPage.request.get(origin + '/v1/plugins/identity/me/credentials/model-api/' + credentialId + '/usage')).status(), 404)
  const listResponse = await outsiderPage.request.get(origin + '/v1/plugins/identity/me/credentials')
  assert.equal(listResponse.status(), 200)
  const list = await listResponse.json()
  assert(!list.types.some(item => item.type === 'model-api' && item.canIssue))
  await outsiderPage.goto(origin + '/#/app/plugins/identity/me')
  await outsiderPage.getByRole('tab', { name: '凭证', exact: true }).click()
  await outsiderPage.getByText('暂无凭证', { exact: true }).waitFor()
  assert.equal(await outsiderPage.getByRole('button', { name: '新建凭证', exact: true }).count(), 0)
  assert.deepEqual(denied.errors, []); assert.deepEqual(denied.external, [])

  await keyLink.click()
  try { await page.getByRole('tab', { name: '用量', exact: true }).click() }
  catch (error) {
    const revoke = await page.request.post(origin + '/v1/plugins/identity/me/credentials/manage', {
      headers: { Origin: origin }, data: { type: 'model-api', id: credentialId, operation: 'revoke' },
    })
    assert.equal(revoke.status(), 200, 'synthetic fallback validates server-side revoke while UI route is broken')
    assert.equal((await call()).status(), 401, 'server-side revoke denies the next request')
    assert.equal(chatCalls, 1, 'revocation prevents another upstream call')
    assert.equal((await page.request.get(origin + '/v1/plugins/identity/me/credentials/model-api/' + credentialId + '/usage')).status(), 200,
      'the owner can still read retained history after revocation')
    const view = await page.evaluate(() => ({ url: location.pathname + location.search + location.hash,
      text: document.querySelector('main')?.innerText?.slice(0, 1200),
      tabs: [...document.querySelectorAll('[role="tab"]')].map(node => node.innerText) }))
    throw new Error('Could not open usage: ' + JSON.stringify({ view, errors: normal.errors }), { cause: error })
  }
  const summary = page.locator('.cordiss-identity__usage-summary > div').filter({ has: page.getByText('Token 总数', { exact: true }) })
  await summary.waitFor()
  assert.equal(await summary.locator('dd').innerText(), '9')
  await page.getByRole('row').filter({ hasText: 'fixture-model' }).first().waitFor()
  const modelRows = page.getByRole('row').filter({ hasText: 'fixture-model' })
  assert.equal(await modelRows.count(), 2)
  const unknownTimeRow = modelRows.filter({ hasText: '未知' })
  assert.equal(await unknownTimeRow.count(), 1)
  assert.equal(await unknownTimeRow.locator('td').first().innerText(), '未知')

  await page.getByRole('button', { name: '管理 Synthetic model key', exact: true }).click()
  await page.getByRole('menuitem', { name: '撤销', exact: true }).click()
  await page.getByRole('dialog', { name: '撤销', exact: true }).getByRole('button', { name: '撤销', exact: true }).click()
  await page.getByRole('tab', { name: '详情', exact: true }).click()
  await page.getByText('已撤销', { exact: true }).waitFor()
  assert.equal((await call()).status(), 401, 'revoked model token is rejected')
  assert.equal(chatCalls, 1, 'revocation prevents another upstream call')
  assert.equal((await page.request.get(origin + '/v1/plugins/identity/me/credentials/model-api/' + credentialId + '/usage')).status(), 200,
    'the owner can still read retained history after revocation')
  assert.deepEqual(normal.errors, []); assert.deepEqual(normal.external, [])

})
