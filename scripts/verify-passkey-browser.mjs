import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { chromium } from 'playwright-core'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const webRoot = process.env.CORDISS_TEST_WEB_ROOT
  ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/')
  : new URL('../dist/', import.meta.url)
const identity = '/v1/plugins/identity'
const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const chromeOptions = executablePath ? { executablePath } : { channel: 'chrome' }
const named = (scope, role, name) => scope.getByRole(role, { name, exact: true })
const main = page => page.getByRole('main')
const rail = page => named(page, 'navigation', 'CordisS')
const credentialName = '本机虚拟设备'

async function freeLoopbackPort() {
  const socket = createServer()
  await once(socket.listen(0, '127.0.0.1'), 'listening')
  const { port } = socket.address()
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))
  return port
}

function responseFor(page, path) {
  return page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === 'POST')
}

async function clickFor(page, locator, path, status = 200) {
  const [response] = await Promise.all([responseFor(page, path), locator.click()])
  assert.equal(response.status(), status, `${path} should respond with HTTP ${status}`)
  return response
}

async function assertSessionExpiry(page, origin, cookie) {
  const response = await page.request.get(origin + `${identity}/me/sessions`)
  assert.equal(response.status(), 200)
  const current = (await response.json()).sessions.find(entry => entry.current)
  assert.ok(current && Math.abs(current.expiresAt / 1000 - cookie.expires) < 2,
    'Browser cookie and server session use the same expiration')
}

async function openSecurity(page) {
  await named(rail(page), 'button', '我的').click()
  await named(main(page), 'tab', '登录与安全').click()
  return named(main(page), 'tabpanel', '登录与安全')
}

async function enrollPasskey(page, credentials) {
  const security = await openSecurity(page)
  await named(security, 'button', '添加通行密钥').click()
  await page.getByLabel('名称', { exact: true }).fill(credentialName)
  await page.getByLabel('当前密码', { exact: true }).fill('incorrect-password-for-passkey-fixture')
  const submit = named(page, 'button', '继续')
  await clickFor(page, submit, `${identity}/me/passkeys/options`, 400)
  await page.getByLabel('当前密码', { exact: true }).fill(credentials.password)
  const completed = await clickFor(page, submit, `${identity}/me/passkeys/finish`)
  const { id, name, lastUsedAt } = await completed.json()
  assert.equal(name, credentialName)
  assert.equal(lastUsedAt, null)
  await security.getByText(credentialName, { exact: true }).waitFor()
  await page.reload()
  const reopened = await openSecurity(page)
  await reopened.getByText(credentialName, { exact: true }).waitFor()
  return id
}

async function verifyPluginPrompt(page) {
  await named(rail(page), 'link', '设置').click()
  await named(page.locator('#module-list'), 'link', '插件管理').click()
  await named(main(page), 'tab', '插件商店').click()
  const sample = main(page).getByRole('listitem').filter({ has: named(page, 'heading', 'SDK 示例') })
  await clickFor(page, named(sample, 'button', '安装'), '/v1/plugins/plugin-manager/install')
  await named(rail(page), 'link', 'SDK 示例').click()
  const progress = named(main(page), 'progressbar', '示例进度')
  assert.equal(await progress.getAttribute('value'), '0')
  const trigger = named(main(page), 'button', '验证后增加')
  const [prepared] = await Promise.all([
    page.waitForResponse(response => /\/v1\/actions\/sdk-example\.[^/]+\/verification$/.test(new URL(response.url()).pathname) &&
      response.request().method() === 'POST'),
    trigger.click(),
  ])
  assert.equal(prepared.status(), 200)
  const actionPath = new URL(prepared.url()).pathname.replace(/\/verification$/, '')
  const unverified = await page.request.post(new URL(actionPath, page.url()).href, {
    data: prepared.request().postDataJSON(), headers: { Origin: new URL(page.url()).origin },
  })
  assert.equal(unverified.status(), 403)
  assert.equal((await unverified.json()).error, 'verification_required')
  const prompt = named(page, 'dialog', '验证身份')
  await prompt.waitFor()
  assert.equal(await page.locator('main progress').getAttribute('value'), '0', 'Preparing an action does not execute it')
  const [invoked] = await Promise.all([
    responseFor(page, actionPath),
    clickFor(page, named(prompt, 'button', '使用通行密钥'), `${identity}/verification/passkey/finish`),
  ])
  assert.equal(invoked.status(), 200)
  await progress.and(main(page).locator('progress[value="1"]')).waitFor()
  await prompt.waitFor({ state: 'hidden' })
  assert.equal(await progress.getAttribute('value'), '1', 'Only a verified invocation increments the counter')
  const original = invoked.request()
  const replayHeaders = Object.fromEntries(Object.entries(await original.allHeaders())
    .filter(([name]) => name === 'content-type' || name.startsWith('x-cordiss-')))
  const replay = await page.request.post(invoked.url(), {
    data: original.postDataJSON(), headers: { ...replayHeaders, Origin: new URL(page.url()).origin },
  })
  assert.equal(replay.status(), 403, 'The same verified request cannot be replayed')
  assert.equal((await replay.json()).error, 'verification_expired')
}

test('CordisS enrolls, signs in and authorizes opt-in plugin actions with a platform passkey', { timeout: 60_000 }, async t => {
  await access(new URL('index.html', webRoot)).catch(cause => {
    throw new Error('Build CordisS with npm run build before running passkey browser acceptance.', { cause })
  })
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-passkey-browser-'))
  let application
  let browser
  t.after(async () => {
    try {
      await browser?.close()
    } finally {
      try { await application?.close() } finally {
        await rm(dataDirectory, { recursive: true, force: true })
      }
    }
  })
  const credentials = { username: 'passkey-fixture-admin', password: randomBytes(24).toString('base64url') }
  const store = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let administrator
  try {
    administrator = await store.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  } finally {
    store.close()
  }
  const port = await freeLoopbackPort()
  const origin = `http://localhost:${port}`
  const configuration = { port, origin, dataDirectory, plugins: [], oidcProviders: [] }
  application = await startApplication(configuration, { webRoot })
  browser = await chromium.launch({ ...chromeOptions, headless: true }).catch(cause => {
    throw new Error('Set CORDISS_CHROME_PATH to an installed Chrome or Chromium executable.', { cause })
  })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1343, height: 895 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } })

  await page.goto(origin)
  await main(page).getByLabel('用户名', { exact: true }).fill(credentials.username)
  await main(page).getByLabel('密码', { exact: true }).fill(credentials.password)
  await clickFor(page, named(main(page), 'button', '登录'), `${identity}/login`)
  const passkeyId = await enrollPasskey(page, credentials)
  await clickFor(page, named(page.getByRole('banner'), 'button', '退出登录'), `${identity}/logout`)
  await application.close()
  application = await startApplication(configuration, { webRoot })
  await page.reload()
  const usePasskey = named(main(page), 'button', '使用通行密钥')
  const remember = named(main(page), 'checkbox', '记住此设备')
  const optionsUrl = origin + `${identity}/passkeys/login/options`
  const legacy = await page.request.post(optionsUrl, { data: {}, headers: { Origin: origin } })
  assert.equal(legacy.status(), 200, 'Existing clients may omit the preference')
  const invalid = await page.request.post(optionsUrl, { data: { rememberDevice: 'yes' }, headers: { Origin: origin } })
  assert.equal(invalid.status(), 400)
  const crossOrigin = await page.request.post(optionsUrl, { data: { rememberDevice: true }, headers: { Origin: 'http://elsewhere.test' } })
  assert.equal(crossOrigin.status(), 403)
  await remember.uncheck()
  const options = responseFor(page, `${identity}/passkeys/login/options`)
  const standard = await clickFor(page, usePasskey, `${identity}/passkeys/login/finish`)
  assert.deepEqual((await options).request().postDataJSON(), { rememberDevice: false })
  assert.equal((await standard.json()).principal.id, administrator.id)
  let cookie = (await context.cookies(origin)).find(entry => entry.name === 'cordiss-session')
  assert.ok(cookie?.httpOnly)
  let remaining = cookie.expires - Date.now() / 1000
  assert.ok(remaining > 43_190 && remaining <= 43_201, 'Unremembered passkeys last 12 hours')
  await assertSessionExpiry(page, origin, cookie)
  await clickFor(page, named(page.getByRole('banner'), 'button', '退出登录'), `${identity}/logout`)
  await remember.check()
  const rememberedOptions = responseFor(page, `${identity}/passkeys/login/options`)
  const signIn = await clickFor(page, usePasskey, `${identity}/passkeys/login/finish`)
  assert.deepEqual((await rememberedOptions).request().postDataJSON(), { rememberDevice: true })
  assert.equal((await signIn.json()).principal.id, administrator.id)
  cookie = (await context.cookies(origin)).find(entry => entry.name === 'cordiss-session')
  assert.ok(cookie?.httpOnly)
  remaining = cookie.expires - Date.now() / 1000
  assert.ok(remaining > 2_591_990 && remaining <= 2_592_001, 'Remembered passkeys last 30 days')
  await assertSessionExpiry(page, origin, cookie)
  await page.reload()
  await named(rail(page), 'button', '我的').waitFor()

  await verifyPluginPrompt(page)
  const security = await openSecurity(page)
  const key = security.getByText(credentialName, { exact: true })
  await key.waitFor()
  const remove = security.getByRole('button', { name: /^移除(?:通行密钥)?(?: .*)?$/ })
  const removal = responseFor(page, `${identity}/me/passkeys/remove`)
  await remove.click()
  const confirmation = page.getByRole('alertdialog').or(page.getByRole('dialog'))
    .getByRole('button', { name: /^(确认移除.*|移除)$/ })
  if (await confirmation.count() > 0) await confirmation.click()
  const removed = await removal
  assert.equal(removed.status(), 200)
  assert.equal(removed.request().postDataJSON().id, passkeyId)
  await key.waitFor({ state: 'hidden' })

  await named(page.getByRole('banner'), 'button', '退出登录').click()
  await clickFor(page, usePasskey, `${identity}/passkeys/login/finish`, 401)
  await named(main(page), 'button', '登录').waitFor()
  assert.deepEqual(errors, [], 'The login, enrollment and shared verification UI have no uncaught errors')
})
