import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'

const directory = await mkdtemp(join(tmpdir(), 'cordiss-history-guard-'))
let app, browser
try {
  const credentials = { username: 'history-guard-fixture', password: randomBytes(24).toString('base64url') }
  const store = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try { await store.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { store.close() }
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'work-dist') + sep)
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  browser = await chromium.launch({ headless: true, executablePath: process.env.CORDISS_CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.text().includes('Blocked aria-hidden')) errors.push(message.text()) })
  await page.goto(origin + '/overview')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.locator('.app-shell').waitFor()
  const nav = page.locator('nav[aria-label="CordisS"]'), header = page.locator('.app-header'), list = page.locator('#module-list')
  await nav.getByRole('button', { name: '我的', exact: true }).tap()
  await page.getByRole('dialog', { name: '我的', exact: true }).getByRole('link', { name: '设置', exact: true }).tap()
  await page.waitForURL(url => url.pathname === '/settings')
  await header.getByRole('button', { name: '展开列表', exact: true }).tap()
  await list.getByRole('link', { name: '通知', exact: true }).tap()
  await page.waitForURL(url => url.pathname === '/settings/notifications')
  await page.getByRole('tab', { name: '系统发件邮箱', exact: true }).tap()
  const input = page.getByLabel('SMTP 服务器', { exact: true })
  await input.fill('fixture.invalid')
  await header.getByRole('button', { name: '展开列表', exact: true }).tap()
  await list.getByRole('button', { name: '后退', exact: true }).focus()
  await page.keyboard.press('Enter')
  const guard = page.getByRole('dialog', { name: '保存未保存的更改？' })
  await guard.waitFor()
  await guard.getByRole('button', { name: '继续编辑', exact: true }).tap()
  await guard.waitFor({ state: 'hidden' })
  assert.equal(new URL(page.url()).pathname, '/settings/notifications')
  assert.equal(await list.isVisible(), true, 'Canceling navigation leaves the list open')
  assert.equal(await input.inputValue(), 'fixture.invalid', 'Canceling navigation retains the draft')
  await list.getByRole('button', { name: '收起列表', exact: true }).focus()
  await page.keyboard.press('Enter')
  await list.waitFor({ state: 'hidden' })
  const cancel = header.getByRole('button', { name: '取消', exact: true })
  await cancel.focus(); await page.keyboard.press('Enter')
  await guard.waitFor()
  await guard.getByRole('button', { name: '放弃更改', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/settings')
  await header.getByRole('heading', { name: '外观', exact: true }).waitFor()
  assert.equal(await list.isVisible(), false, 'Unrelated navigation does not reopen or close the list')
  const afterCancel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
  assert.ok(!['后退', '前进'].includes(afterCancel), `Canceled history must not steal focus later: ${afterCancel}`)
  await header.getByRole('button', { name: '展开列表', exact: true }).tap()
  await list.getByRole('link', { name: '通知', exact: true }).tap()
  await page.waitForURL(url => url.pathname === '/settings/notifications')
  await page.getByRole('tab', { name: '系统发件邮箱', exact: true }).tap()
  await page.getByLabel('SMTP 服务器', { exact: true }).fill('fixture.invalid')
  await header.getByRole('button', { name: '展开列表', exact: true }).tap()
  await list.getByRole('button', { name: '后退', exact: true }).tap()
  await guard.waitFor()
  await guard.getByRole('button', { name: '放弃更改', exact: true }).tap()
  await page.waitForURL(url => url.pathname === '/settings')
  await list.waitFor({ state: 'hidden' })
  assert.equal(await header.evaluate(node => node.inert), false)
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '后退' ||
    document.activeElement?.getAttribute('aria-label') === '前进' || document.activeElement?.getAttribute('aria-label') === '展开列表')
  const desktopContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  await desktopContext.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  const desktop = await desktopContext.newPage(); desktop.setDefaultTimeout(8000)
  desktop.on('pageerror', error => errors.push(error.message))
  await desktop.goto(origin + '/overview')
  await desktop.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await desktop.getByLabel('密码', { exact: true }).fill(credentials.password)
  await desktop.getByRole('button', { name: '登录', exact: true }).click()
  const desktopNav = desktop.locator('nav[aria-label="CordisS"]'), desktopList = desktop.locator('#module-list')
  const desktopHeader = desktop.locator('.app-header')
  await desktopNav.getByRole('link', { name: '设置', exact: true }).click()
  await desktop.waitForURL(url => url.pathname === '/settings')
  await desktopHeader.getByRole('heading', { name: '外观', exact: true }).waitFor()
  if (!await desktopList.isVisible()) await desktopHeader.getByRole('button', { name: '展开列表', exact: true }).click()
  async function dirtyDesktop() {
    await desktopList.getByRole('link', { name: '通知', exact: true }).click()
    await desktop.waitForURL(url => url.pathname === '/settings/notifications')
    await desktop.getByRole('tab', { name: '系统发件邮箱', exact: true }).click()
    await desktop.getByLabel('SMTP 服务器', { exact: true }).fill('fixture.invalid')
    const back = desktopList.getByRole('button', { name: '后退', exact: true })
    await back.focus(); await desktop.keyboard.press('Enter')
    const dialog = desktop.getByRole('dialog', { name: '保存未保存的更改？' })
    await dialog.waitFor()
    return dialog
  }
  for (const cancelWith of ['button', 'escape']) {
    const dialog = await dirtyDesktop()
    if (cancelWith === 'button') await dialog.getByRole('button', { name: '继续编辑', exact: true }).click()
    else { await dialog.focus(); await desktop.keyboard.press('Escape') }
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(new URL(desktop.url()).pathname, '/settings/notifications')
    assert.equal(await desktop.getByLabel('SMTP 服务器', { exact: true }).inputValue(), 'fixture.invalid')
    const formCancel = desktopHeader.getByRole('button', { name: '取消', exact: true })
    await formCancel.focus(); await desktop.keyboard.press('Enter')
    await dialog.waitFor()
    await dialog.getByRole('button', { name: '放弃更改', exact: true }).click()
    await desktop.waitForURL(url => url.pathname === '/settings')
    await desktopHeader.getByRole('heading', { name: '外观', exact: true }).waitFor()
    assert.equal(await desktopList.isVisible(), true, 'A canceled history operation does not close the desktop list later')
    const focused = await desktop.evaluate(() => document.activeElement?.getAttribute('aria-label'))
    assert.ok(!['后退', '前进'].includes(focused), `Canceled history must not steal focus after ${cancelWith}: ${focused}`)
  }
  await desktopContext.close()
  assert.deepEqual(errors, [])
  console.log('mobile/desktop dirty form: cancel clears history intent; confirmed history closes mobile list and restores focus')
} finally {
  await browser?.close()
  await app?.close()
  await rm(directory, { recursive: true, force: true })
}
