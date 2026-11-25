import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const project = process.env.CORDISS_PROJECT_ROOT ?? process.cwd()
const candidate = process.env.CORDISS_MODEL_TEST_PACKAGE ?? join(project, 'plugins/model-services')
const webRoot = process.env.CORDISS_TOOLBAR_TEST_WEB_ROOT ?? join(project, 'dist')
const require = createRequire(join(project, 'package.json'))
const { chromium } = require('playwright-core')
const { openIdentityStore } = await import(pathToFileURL(require.resolve('@personal-platform/identity-plugin')))
const { administratorPermissions } = await import(pathToFileURL(join(project, 'src/configuration.js')))
const { startApplication } = await import(pathToFileURL(join(project, 'src/application.js')))
const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
const accountCard = (page, name) => page.locator('.gateway-account-cards > li').filter({ has: page.locator('strong', { hasText: name }) })

test('switching from an identity administrator to a limited manager never carries a private avatar across sessions', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'model-avatar-real-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'avatar-fixture-admin', password }, owner = { username: 'avatar-private-owner', password },
    viewer = { username: 'avatar-limited-manager', password }, blank = { username: 'avatar-no-image', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(directory, { recursive: true, force: true }) })
  let ownerId, blankId, serviceId
  try {
    await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
    const administrator = (await identity.login(admin)).principal
    const group = identity.createGroup(administrator, { name: 'Limited model managers',
      permissions: ['device:read', 'plugins:develop', 'identity:keys:manage'] })
    const ownerSubject = await identity.createSubject(administrator, { ...owner, kind: 'user', groupIds: [] })
    const blankSubject = await identity.createSubject(administrator, { ...blank, kind: 'user', groupIds: [] })
    const service = await identity.createSubject(administrator, { username: 'avatar-service-identity', kind: 'service', groupIds: [] })
    await identity.createSubject(administrator, { ...viewer, kind: 'user', groupIds: [group.id] })
    ownerId = ownerSubject.id; blankId = blankSubject.id; serviceId = service.id
    const ownerPrincipal = (await identity.login(owner)).principal
    identity.updateProfile(ownerPrincipal, { avatar, displayName: 'Synthetic profile', bio: 'PRIVATE SYNTHETIC BIO' })
    assert.equal(identity.readProfileVisibility(ownerPrincipal).published, false)
  } finally { identity.close() }
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [{
    directory: candidate, trusted: true, label: { 'zh-CN': '模型服务', en: 'Model services' }, permissions: ['device:read'],
  }] }, { webRoot: pathToFileURL(resolve(webRoot) + '/') })
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(10000)
  const origin = 'http://127.0.0.1:' + app.address.port, external = [], errors = [], profileResponses = [], profileRequests = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => { if (request.url().includes('/v1/plugins/identity/profiles/')) profileRequests.push(request.url()) })
  page.on('response', response => { if (response.url().includes('/v1/plugins/identity/profiles/')) profileResponses.push([response.url(), response.status()]) })
  await page.route('**/*', route => { const url = new URL(route.request().url());
    if (url.origin !== origin) { external.push(url.origin); return route.abort() } return route.continue() })
  const login = await page.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: admin })
  assert.equal(login.status(), 200)
  const install = await page.request.post(origin + '/v1/plugins/plugin-manager/install', { headers: { Origin: origin }, data: { id: 'model-services' } })
  assert.equal(install.status(), 200)
  for (const userId of [ownerId, blankId, serviceId]) {
    const response = await page.request.post(origin + '/v1/plugins/model-services/gateway/accounts', { headers: { Origin: origin }, data: {
      userId, enabled: true, models: null, period: 'lifetime', timeZone: 'UTC', quotaTokens: null,
      quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null } })
    assert.equal(response.status(), 200, await response.text())
  }
  await page.goto(origin + '/#/app/plugins/model-services/accounts')
  const ownerCard = accountCard(page, owner.username), blankCard = accountCard(page, blank.username), serviceCard = accountCard(page, 'avatar-service-identity')
  await ownerCard.waitFor(); await ownerCard.locator('.gateway-account-avatar img').waitFor()
  assert.equal(await ownerCard.locator('.gateway-account-avatar img').getAttribute('src'), avatar)
  await blankCard.locator('.gateway-account-avatar').waitFor()
  await serviceCard.locator('.gateway-account-avatar').waitFor()
  assert.equal(await blankCard.locator('.gateway-account-avatar img').count(), 0)
  assert.equal(await serviceCard.locator('.gateway-account-avatar img').count(), 0)
  assert.equal(profileRequests.some(url => url.endsWith('/' + serviceId)), false)
  assert(!await page.locator('body').innerText().then(text => text.includes('PRIVATE SYNTHETIC BIO')))
  assert(profileResponses.some(([url, status]) => url.endsWith('/' + ownerId) && status === 200))
  await page.locator('.activity-footer').getByRole('button', { name: '我的', exact: true }).click()
  await page.getByRole('button', { name: '退出登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor()
  assert.equal(await page.locator('.gateway-account-avatar img').count(), 0)
  await page.getByLabel('用户名', { exact: true }).fill(viewer.username)
  await page.getByLabel('密码', { exact: true }).fill(viewer.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'detached' })
  const current = await (await page.request.get(origin + '/v1/plugins/identity/me')).json()
  assert(current.principal.permissions.includes('identity:keys:manage'))
  assert(!current.principal.permissions.includes('identity:subjects:manage'))
  const list = await page.request.post(origin + '/v1/actions/identity.list-subjects', { headers: { Origin: origin }, data: { input: {} } })
  assert.equal(list.status(), 200)
  assert.equal((await page.request.get(origin + '/v1/plugins/identity/profiles/' + ownerId)).status(), 404)
  const deniedProfile = page.waitForResponse(response => response.url().endsWith('/v1/plugins/identity/profiles/' + ownerId) && response.status() === 404).catch(error => error)
  await page.getByRole('button', { name: '更多', exact: true }).click()
  await page.getByRole('link', { name: '模型服务', exact: true }).click()
  await page.getByRole('link', { name: '用户额度', exact: true }).click()
  const limitedOwner = accountCard(page, owner.username)
  await limitedOwner.waitFor(); await limitedOwner.locator('.gateway-account-avatar').waitFor()
  const denied = await deniedProfile
  if (denied instanceof Error) throw new Error('No denied profile response; URL=' + page.url() + ', responses=' + JSON.stringify(profileResponses) + ', body=' + (await page.locator('body').innerText()).slice(0, 2500))
  assert.equal(await limitedOwner.locator('.gateway-account-avatar img').count(), 0)
  assert.equal(await accountCard(page, 'avatar-service-identity').locator('.gateway-account-avatar img').count(), 0)
  assert(!await page.locator('body').innerText().then(text => text.includes('PRIVATE SYNTHETIC BIO')))
  assert.deepEqual(external, []); assert.deepEqual(errors, [])
})
