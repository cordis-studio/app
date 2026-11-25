import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { chromium } from 'playwright-core'
import { testClientId, startTestProvider } from '../plugins/identity/test/fixtures/oidc-provider.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const webRoot = process.env.CORDISS_TEST_WEB_ROOT
  ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/')
  : new URL('../dist/', import.meta.url)
const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const identityPath = '/v1/plugins/identity'
const provider = {
  id: 'loopback', label: { en: 'Loopback ID', 'zh-CN': '本机 SSO' }, clientId: testClientId, allowLoopbackHttp: true,
}
const providerName = provider.label['zh-CN']

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const main = page => page.getByRole('main')
const isCallback = response => new URL(response.url()).pathname === identityPath + '/sso/callback'

test('real Chromium links a local user to an OIDC provider, verifies a plugin action, signs in and unlinks', {
  timeout: 55_000,
}, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-browser-sso-'))
  let browser
  let app
  let idp
  t.after(async () => {
    try {
      const results = await Promise.allSettled([browser?.close(), app?.close(), idp?.close()])
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Could not clean up the isolated SSO fixture')
    } finally {
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })
  const credentials = { username: 'browser-sso-fixture', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let user
  try {
    user = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  } finally {
    identity.close()
  }
  idp = await startTestProvider({ hostname: 'localhost', interactive: true })
  app = await startApplication({ port: 0, dataDirectory, oidcProviders: [{ ...provider, issuer: idp.issuer }] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const options = await fetch(origin + identityPath + '/login-options')
  assert.equal(options.status, 200)
  const publicOptions = await options.json()
  assert.deepEqual(publicOptions.providers, [{ id: provider.id, label: provider.label }])
  const crossOriginOptions = await fetch(origin + identityPath + '/sso/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: idp.issuer },
    body: JSON.stringify({ providerId: provider.id }),
  })
  assert.equal(crossOriginOptions.status, 403)
  const legacyStart = await fetch(origin + identityPath + '/sso/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ providerId: provider.id }),
  })
  assert.equal(legacyStart.status, 200, 'Existing clients may omit the preference')
  const invalidStart = await fetch(origin + identityPath + '/sso/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ providerId: provider.id, rememberDevice: 'yes' }),
  })
  assert.equal(invalidStart.status, 400)

  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1343, height: 895 } })
  const page = await context.newPage()
  const pageErrors = []
  context.on('page', tab => tab.on('pageerror', error => pageErrors.push(error.message)))
  page.on('pageerror', error => pageErrors.push(error.message))
  page.setDefaultTimeout(8_000)

  async function completeProvider(tab, expectedOutcome, choice = 'Authorize test account') {
    await tab.waitForURL(idp.issuer + '/authorize**')
    const [callback] = await Promise.all([
      tab.waitForResponse(isCallback),
      button(tab, choice).click(),
    ])
    assert.equal(callback.status(), 303)
    assert.match(await callback.headerValue('location'), new RegExp('^/\\?auth=' + expectedOutcome + '#'))
  }

  async function signInWithPassword() {
    await main(page).getByLabel('用户名', { exact: true }).fill(credentials.username)
    await main(page).getByLabel('密码', { exact: true }).fill(credentials.password)
    await button(main(page), '登录').click()
    await button(page, '我的').waitFor()
  }

  async function showSecurity() {
    await button(page, '我的').click()
    await main(page).getByRole('tab', { name: '登录与安全', exact: true }).click()
  }

  async function sessionCall(path, input) {
    return page.evaluate(async ({ path, input }) => {
      const options = input === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      }
      const response = await fetch(path, options)
      return { status: response.status, body: await response.json() }
    }, { path, input })
  }

  await page.goto(origin + '/#overview')
  const signInSso = () => button(main(page), `使用 ${providerName} 登录`)
  await signInSso().click()
  await completeProvider(page, 'not-linked')
  await button(main(page), '登录').waitFor()
  assert.equal((await sessionCall(identityPath + '/me')).body.principal, null)
  await signInWithPassword()
  await showSecurity()

  const linkAccount = button(main(page), '关联账号')
  await linkAccount.click()
  const password = page.getByLabel('当前密码', { exact: true })
  const continueButton = button(page, '继续')
  await password.fill('incorrect-test-password')
  const [rejectedLink] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === identityPath + '/me/sso/link'),
    continueButton.click(),
  ])
  assert.equal(rejectedLink.status(), 400)
  await password.fill(credentials.password)
  await continueButton.click()
  await completeProvider(page, 'linked')
  await button(page, '我的').waitFor()
  await showSecurity()
  await button(main(page), '解除关联').waitFor()
  const security = await sessionCall(identityPath + '/me/security')
  assert.equal(security.status, 200)
  assert.deepEqual(security.body.connections.map(link => link.providerId), [provider.id])

  const installed = await sessionCall('/v1/plugins/plugin-manager/install', { id: 'sdk-example' })
  assert.equal(installed.status, 200)
  await page.reload()
  await page.getByRole('link', { name: 'SDK 示例', exact: true }).click()
  const verifyIncrease = button(main(page), '验证后增加')
  await verifyIncrease.click()
  const verifyDialog = page.getByRole('dialog', { name: '验证身份', exact: true })
  async function openVerificationPopup() {
    const popupPromise = context.waitForEvent('page', { timeout: 8_000, predicate: tab => tab !== page })
    await button(verifyDialog, `使用 ${providerName} 验证`).click()
    return popupPromise
  }

  const denied = await openVerificationPopup()
  const beforeDenial = idp.exchanges()
  await completeProvider(denied, 'verification', 'Cancel test authorization')
  await verifyDialog.getByText('验证已取消，可以重试。', { exact: true }).waitFor()
  assert.equal(idp.exchanges(), beforeDenial, 'A denied authorization cannot be exchanged for a proof')

  const popup = await openVerificationPopup()
  const actionInvoked = page.waitForResponse(response => response.request().method() === 'POST' &&
    /^\/v1\/actions\/sdk-example\.[a-z-]+$/.test(new URL(response.url()).pathname))
  await completeProvider(popup, 'verification')
  await verifyDialog.waitFor({ state: 'hidden' })
  const execution = await actionInvoked
  assert.equal(execution.status(), 200)
  const approval = execution.request().postDataJSON()
  assert.equal(typeof approval.verification, 'string')
  const actionPath = new URL(execution.url()).pathname
  assert.equal((await sessionCall(actionPath, approval)).status, 403, 'The plugin cannot repeat a used verification')
  assert.equal((await sessionCall(actionPath, { input: approval.input })).status, 403, 'The verified action always requires proof')
  const progress = main(page).getByRole('progressbar', { name: '示例进度', exact: true })
  await progress.and(page.locator('[value="1"]')).waitFor()

  await showSecurity()
  await button(page.getByRole('banner'), '退出登录').click()
  await button(main(page), '登录').waitFor()
  await page.goto(origin + '/#/app/plugins/tasks')
  const remember = main(page).getByRole('checkbox', { name: '记住此设备', exact: true })
  await remember.uncheck()
  const standardStart = page.waitForResponse(response => new URL(response.url()).pathname === identityPath + '/sso/start')
  await signInSso().click()
  assert.equal((await standardStart).request().postDataJSON().rememberDevice, false)
  await completeProvider(page, 'signed-in')
  await page.waitForURL('**/#/app/plugins/tasks')
  await button(page, '我的').waitFor()
  assert.equal((await sessionCall(identityPath + '/me')).body.principal.id, user.id)
  let cookies = await context.cookies(origin)
  assert.equal(cookies.some(cookie => cookie.name === 'cordiss-oidc'), false)
  let session = cookies.find(cookie => cookie.name === 'cordiss-session')
  assert.equal(session?.httpOnly, true)
  assert.equal(session?.sameSite, 'Strict')
  let remaining = session.expires - Date.now() / 1000
  assert.ok(remaining > 43_190 && remaining <= 43_201, 'Unremembered SSO lasts 12 hours')
  let current = (await sessionCall(identityPath + '/me/sessions')).body.sessions.find(entry => entry.current)
  assert.ok(current && Math.abs(current.expiresAt / 1000 - session.expires) < 2)

  await showSecurity()
  await button(page.getByRole('banner'), '退出登录').click()
  await remember.check()
  const rememberedStart = page.waitForResponse(response => new URL(response.url()).pathname === identityPath + '/sso/start')
  await signInSso().click()
  assert.equal((await rememberedStart).request().postDataJSON().rememberDevice, true)
  await completeProvider(page, 'signed-in')
  await button(page, '我的').waitFor()
  cookies = await context.cookies(origin)
  session = cookies.find(cookie => cookie.name === 'cordiss-session')
  remaining = session.expires - Date.now() / 1000
  assert.ok(remaining > 2_591_990 && remaining <= 2_592_001, 'Remembered SSO lasts 30 days')
  current = (await sessionCall(identityPath + '/me/sessions')).body.sessions.find(entry => entry.current)
  assert.ok(current && Math.abs(current.expiresAt / 1000 - session.expires) < 2)

  await showSecurity()
  await button(main(page), '解除关联').click()
  const confirm = page.getByRole('dialog')
  await confirm.getByRole('button', { name: /解除关联/ }).click()
  await button(main(page), '关联账号').waitFor()
  assert.deepEqual((await sessionCall(identityPath + '/me/security')).body.connections, [])
  await button(page.getByRole('banner'), '退出登录').click()
  await signInSso().click()
  await completeProvider(page, 'not-linked')
  await signInWithPassword()
  assert.equal((await sessionCall(identityPath + '/me')).body.principal.id, user.id)
  assert.deepEqual(pageErrors, [])
})
