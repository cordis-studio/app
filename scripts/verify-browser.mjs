import { chooseSelect, selectValue } from './browser-select.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { chromium, devices } from 'playwright-core'
import { createServer as createViteServer } from 'vite'
import { startApplication } from '../src/application.js'

const webRoot = process.env.CORDISS_TEST_WEB_ROOT
  ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const sdkExample = fileURLToPath(new URL('../packages/plugin-sdk/example/', import.meta.url))
const sdkRoute = '**/#/app/plugins/sdk-example/counter'
const statusEndpoint = '**/v1/status'

const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const chromeOptions = executablePath ? { executablePath } : { channel: 'chrome' }

const named = (scope, role, name) => scope.getByRole(role, { name, exact: true })
const navigation = page => named(page, 'navigation', 'CordisS')
const moduleList = page => page.locator('#module-list')
const exact = (page, message) => page.getByText(message, { exact: true })
const workspaceToolbar = page => page.getByRole('banner')
const identityEndpoint = '/v1/plugins/identity'

async function withPage(browser, options, exercise) {
  const context = await browser.newContext({ locale: 'zh-CN', ...options })
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(7000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await exercise(page)
    assert.deepEqual(errors, [], 'The browser should have no uncaught errors')
  } finally {
    await context.close()
  }
}

async function ready(page) {
  await exact(page, '运行正常').waitFor()
  await named(page.getByRole('main'), 'region', '本机资源').waitFor()
}

async function authenticate(context, origin, credentials) {
  const response = await context.request.post(origin + identityEndpoint + '/login', {
    headers: { Origin: origin },
    data: credentials,
  })
  assert.equal(response.status(), 200, 'The isolated account can create a real session')
}

async function assertLoginGate(page) {
  await page.getByLabel('用户名', { exact: true }).waitFor()
  await page.getByLabel('密码', { exact: true }).waitFor()
  await named(page, 'button', '登录').waitFor()
  assert.equal(await navigation(page).count(), 0, 'Guests do not see workspace navigation')
  assert.equal(await named(page, 'region', '本机资源').count(), 0, 'Guests do not see workspace content')
}

async function signInAtGate(page, credentials) {
  await assertLoginGate(page)
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === identityEndpoint + '/login' &&
      response.request().method() === 'POST'),
    named(page, 'button', '登录').click(),
  ])
  return response.status()
}

async function verifyLoginGate(page, origin, credentials) {
  await page.addInitScript(() => {
    window.workspaceMounted = false
    const observer = new MutationObserver(() => {
      if (document.querySelector('.app-shell')) window.workspaceMounted = true
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  await page.goto(origin + '/')
  await assertLoginGate(page)
  assert.equal(await page.evaluate(() => window.workspaceMounted), false, 'Guests do not briefly mount the workspace')
  await page.goto(origin + '/#settings/workspace')
  await assertLoginGate(page)
  assert.equal(await signInAtGate(page, { ...credentials, password: randomBytes(24).toString('base64url') }), 401)
  await assertLoginGate(page)
  await exact(page, '用户名或密码错误。').waitFor()
  assert.equal(await signInAtGate(page, credentials), 200)
  await page.waitForURL('**/#settings/workspace')
  await named(page, 'slider', '列表宽度').waitFor()
  await named(navigation(page), 'link', '概览').click()
  await ready(page)

  await page.context().clearCookies({ name: 'cordiss-session' })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await assertLoginGate(page)
}

async function assertNoGlobalRefresh(page) {
  const toolbar = page.getByRole('banner')
  assert.equal(await named(toolbar, 'button', '刷新').count(), 0)
  assert.equal(await named(toolbar, 'button', '主题').count(), 0)
}

async function assertSettingsContent(page) {
  const content = page.getByRole('main')
  assert.equal(await content.getByRole('tablist').count(), 0, 'Settings navigation belongs to the module list')
  assert.equal(await content.getByRole('heading', { name: /^(设置|偏好|外观|工作区)$/ }).count(), 0,
    'Settings content does not repeat the navigation titles')
}

async function assertPageTitle(page, scope, title) {
  const heading = scope.getByRole('heading', { name: title, level: 1, exact: true })
  await heading.waitFor()
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1, 'The current page has a single title')
  assert.equal(await named(page, 'heading', 'CordisS').count(), 0, 'The application name does not substitute for the title')
  const hasIcon = await heading.evaluate(element => {
    const beforeTitle = element.previousElementSibling
    return Boolean(element.querySelector('svg[aria-hidden=true]') ||
      beforeTitle?.matches('svg[aria-hidden=true]') ||
      beforeTitle?.querySelector('svg[aria-hidden=true]') ||
      element.closest('.workspace-breadcrumbs')?.querySelector('svg[aria-hidden=true]'))
  })
  assert.ok(hasIcon, 'The title includes its page icon')
  const bounds = await heading.boundingBox()
  assert.ok(bounds && bounds.width > 8 && bounds.height > 8, 'The page title is visibly rendered')
  return bounds
}

async function assertListControl(page, title, open) {
  const list = moduleList(page)
  const toolbar = workspaceToolbar(page)
  const scope = open ? list : toolbar
  const label = open ? '收起列表' : '展开列表'
  const control = named(scope, 'button', label)
  await control.waitFor()
  assert.equal(await named(page, 'button', label).count(), 1, 'The list control is not duplicated')
  assert.equal(await control.getAttribute('aria-controls'), 'module-list')
  assert.equal(await control.getAttribute('aria-expanded'), String(open))
  assert.equal(await named(page, 'button', open ? '展开列表' : '收起列表').count(), 0)
  const compact = await page.evaluate(() => matchMedia('(max-width: 45rem)').matches)
  if (compact && open) {
    await named(list, 'heading', '设置').waitFor()
    assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1,
      JSON.stringify(await page.getByRole('heading', { level: 1 }).evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, html: node.outerHTML })))) )
  } else await assertPageTitle(page, toolbar, title)
  if (open) {
    const moduleTitle = named(list, 'heading', '设置')
    await moduleTitle.waitFor()
    const titleBox = await moduleTitle.boundingBox()
    const buttonBox = await control.boundingBox()
    assert.ok(buttonBox && buttonBox.x >= titleBox.x + titleBox.width - 1, 'Collapse is to the right of the list title')
    assert.ok(buttonBox.y < titleBox.y + titleBox.height && buttonBox.y + buttonBox.height > titleBox.y,
      'Collapse and the list title share the same header row')
  } else {
    await list.waitFor({ state: 'hidden' })
  }
  return control
}

async function toggleListWithKeyboard(page, title, wasOpen) {
  const previous = await assertListControl(page, title, wasOpen)
  await previous.press('Enter')
  const next = await assertListControl(page, title, !wasOpen)
  const label = await next.getAttribute('aria-label')
  await page.waitForFunction(expected => document.activeElement?.getAttribute('aria-label') === expected, label)
}

async function verifyDesktop(page, origin) {
  await page.goto(origin + '/#overview')
  await ready(page)
  await assertNoGlobalRefresh(page)
  await assertPageTitle(page, workspaceToolbar(page), '总览')

  const rail = navigation(page)
  const settings = named(rail, 'link', '设置')
  const overview = named(rail, 'link', '概览')
  const plugin = named(rail, 'link', 'SDK 示例')
  const more = named(rail, 'button', '更多')
  assert.equal(await moduleList(page).isVisible(), false, 'Overview does not need a list')
  assert.equal(await named(page, 'button', '展开列表').count(), 0)
  assert.equal(await named(page, 'button', '收起列表').count(), 0)
  assert.deepEqual(await rail.getByRole('link').evaluateAll(links => links.map(link => link.getAttribute('aria-label'))),
    ['概览', 'SDK 示例', '设置'])
  assert.equal(await named(rail, 'link', '示例插件').count(), 0, 'The retired example is absent from navigation')
  assert.equal(await exact(page.getByRole('main'), '示例插件').count(), 0, 'Overview has no retired example row')
  assert.equal(await more.isVisible(), false, 'More is absent when all modules are visible')
  const footer = rail.locator('.activity-footer')
  const footerBox = await footer.boundingBox()
  const railBox = await rail.boundingBox()
  const railPadding = await rail.evaluate(element => {
    const style = getComputedStyle(element)
    return parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth)
  })
  assert.ok(Math.abs(railBox.y + railBox.height - footerBox.y - footerBox.height - railPadding) <= 1,
    'The footer is anchored to the bottom of the rail padding')
  assert.equal(await footer.locator(':scope > :first-child').getAttribute('href'), '#settings')
  await named(footer, 'button', '我的').waitFor()
  assert.equal(await named(footer, 'button', '身份与权限').count(), 0)

  await plugin.click()
  await page.waitForURL(sdkRoute)
  await assertPageTitle(page, workspaceToolbar(page), 'SDK 示例')
  assert.equal(await plugin.getAttribute('aria-current'), 'page')
  const list = moduleList(page)
  await list.waitFor({ state: 'hidden' })
  assert.equal(await named(page, 'button', '展开列表').count(), 0, 'A plugin with no child views has no list toggle')

  await plugin.press('Shift+F10')
  await named(named(page, 'dialog', 'SDK 示例'), 'button', '取消固定').click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '更多')
  await page.reload()
  await more.click()
  const popover = named(page, 'dialog', '更多')
  await popover.waitFor()
  assert.deepEqual(await popover.getByRole('link').evaluateAll(links => links.map(link => link.getAttribute('aria-label'))), ['SDK 示例'])
  assert.equal(await named(popover, 'link', 'SDK 示例').getAttribute('aria-current'), 'page')
  assert.equal(await overview.count(), 1, 'Visible entries are not duplicated in More')
  await named(popover, 'button', '固定到图标栏').click()
  await plugin.waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'SDK 示例')
  assert.equal(await more.isVisible(), false)

  await settings.click()
  await page.waitForURL('**/#settings')
  const preferences = named(list, 'group', '偏好')
  const appearance = named(preferences, 'link', '外观')
  const workspace = named(preferences, 'link', '工作区')
  await appearance.waitFor()
  await exact(list, '偏好').waitFor()
  assert.equal(await appearance.getAttribute('aria-current'), 'page')
  assert.equal((await list.locator('.list-heading').boundingBox()).height, (await workspaceToolbar(page).boundingBox()).height)
  await toggleListWithKeyboard(page, '外观', true)
  await toggleListWithKeyboard(page, '外观', false)
  await assertSettingsContent(page)
  const blue = named(page, 'radio', '浅蓝')
  const green = named(page, 'radio', '浅绿')
  assert.equal(await blue.isChecked(), true)
  await green.press('Space')
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'green')

  await workspace.click()
  await page.waitForURL('**/#settings/workspace')
  assert.equal(await workspace.getAttribute('aria-current'), 'page')
  await assertPageTitle(page, workspaceToolbar(page), '工作区')
  await assertSettingsContent(page)
  const expanded = named(page, 'checkbox', '默认展开列表')
  const width = named(page, 'slider', '列表宽度')
  const startingWidth = await width.inputValue()
  await width.press('Home')
  const savedWidth = await width.inputValue()
  assert.notEqual(savedWidth, startingWidth)

  await expanded.press('Space')
  assert.equal(await expanded.isChecked(), false)
  await assertListControl(page, '工作区', false)
  await page.reload()
  await assertListControl(page, '工作区', false)
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'green')
  await toggleListWithKeyboard(page, '工作区', false)
  assert.equal(await named(list, 'separator', '调整列表宽度').getAttribute('aria-valuenow'), savedWidth)

  for (const retiredRoute of ['#plugins', '#plugins/example']) {
    await page.goto(origin + '/' + retiredRoute)
    await assertPageTitle(page, workspaceToolbar(page), '总览')
    assert.equal(await overview.getAttribute('aria-current'), 'page')
    await list.waitFor({ state: 'hidden' })
  }
}

async function verifyMobile(page, origin, credentials) {
  await page.goto(origin + '/')
  await assertLoginGate(page)
  assert.ok(await page.evaluate(() => window.innerWidth === 320 && document.documentElement.scrollWidth <= 320))
  assert.equal(await signInAtGate(page, credentials), 200)
  await ready(page)
  await assertNoGlobalRefresh(page)
  await assertPageTitle(page, workspaceToolbar(page), '总览')
  const bottom = navigation(page)
  const main = page.getByRole('main')
  const my = named(bottom, 'button', '我的')
  const accountDrawer = named(page, 'dialog', '我的')
  async function openSettings() {
    await my.click()
    await named(accountDrawer, 'link', '设置').click()
    await accountDrawer.waitFor({ state: 'hidden' })
  }
  const navBox = await bottom.boundingBox()
  const mainBox = await main.boundingBox()
  assert.ok(navBox.y >= mainBox.y + mainBox.height - 1, 'Navigation stays below the mobile workspace')
  assert.ok((await my.boundingBox()).height >= 44, 'The account drawer has a touch-sized hit target')
  assert.equal(await named(bottom, 'link', '设置').count(), 0)
  assert.equal(await named(bottom, 'button', '更多').isVisible(), false)
  const plugin = named(bottom, 'link', 'SDK 示例')
  const pluginBox = await plugin.boundingBox()
  assert.ok(pluginBox.width >= 44 && pluginBox.height >= 44, 'The plugin has a touch-sized hit target')
  await plugin.click()
  await page.waitForURL(sdkRoute)
  await assertPageTitle(page, workspaceToolbar(page), 'SDK 示例')
  await moduleList(page).waitFor({ state: 'hidden' })
  await openSettings()
  await page.waitForURL('**/#settings')
  await named(page, 'radio', '浅绿').check()
  const list = moduleList(page)
  await toggleListWithKeyboard(page, '外观', false)
  await toggleListWithKeyboard(page, '外观', true)
  await toggleListWithKeyboard(page, '外观', false)
  await exact(list, '偏好').waitFor()
  const preferences = named(list, 'group', '偏好')
  await named(preferences, 'link', '外观').waitFor()
  const workspace = named(preferences, 'link', '工作区')
  assert.ok(await workspace.evaluate(entry => entry.offsetHeight >= 44),
    'The narrow module list has a touch-sized hit target')
  assert.ok(await page.evaluate(() => window.innerWidth === 320 && document.documentElement.scrollWidth <= 320))
  await workspace.click()
  await page.waitForURL('**/#settings/workspace')
  await named(page, 'slider', '列表宽度').waitFor()
  await assertListControl(page, '工作区', false)
  await assertSettingsContent(page)
  assert.ok(await page.evaluate(() => window.innerWidth === 320 && document.documentElement.scrollWidth <= 320))
  await openSettings()
  await chooseSelect(named(page, 'combobox', '语言'), 'en')
  await named(page, 'combobox', 'Language').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320))
}

async function verifyRefresh(page, origin) {
  await page.clock.install()
  const releaseResponse = Promise.withResolvers()
  let calls = 0
  await page.route(statusEndpoint, async route => {
    calls += 1
    if (calls === 2) {
      await releaseResponse.promise
      await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    } else await route.continue()
  })
  try {
    await page.goto(origin + '/#overview')
    await ready(page)
    assert.equal(calls, 1)
    const nextRequest = page.waitForRequest(statusEndpoint)
    await Promise.all([nextRequest, page.clock.fastForward(30_200)])
    assert.equal(await exact(workspaceToolbar(page), '运行正常').isVisible(), true,
      'The last platform state stays visible while a health check is pending')
    assert.equal(await exact(workspaceToolbar(page), '正在读取').isVisible(), false)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.clock.fastForward(200)
    assert.equal(calls, 2, 'A pending refresh coalesces additional triggers')
    releaseResponse.resolve()
    await exact(workspaceToolbar(page), '无法连接').waitFor()
    await Promise.all([page.waitForRequest(statusEndpoint), page.clock.fastForward(30_200)])
    await ready(page)
  } finally {
    releaseResponse.resolve()
  }
}

async function verifyLanguage(page, origin) {
  await page.goto(origin + '/#overview')
  await exact(page, 'Operational').waitFor()
  await named(page.getByRole('main'), 'region', 'Host resources').waitFor()
  await assertPageTitle(page, workspaceToolbar(page), 'Overview')
  const rail = navigation(page)
  await named(rail, 'link', 'Settings').click()
  const appearance = named(moduleList(page), 'link', 'Appearance')
  await appearance.waitFor()
  await assertPageTitle(page, workspaceToolbar(page), 'Appearance')
  const language = named(page, 'combobox', 'Language')
  assert.equal(await selectValue(language), 'en')
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  await named(page, 'radio', 'Light green').press('Space')

  // Switching languages should preserve the route and unrelated settings.
  await chooseSelect(language, 'zh-CN')
  await named(rail, 'link', '设置').waitFor()
  await named(moduleList(page), 'link', '外观').waitFor()
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
  assert.match(page.url(), /\/#settings$/)
  await assertPageTitle(page, workspaceToolbar(page), '外观')
  assert.equal(await named(page, 'radio', '浅绿').isChecked(), true)

  await page.reload()
  const chinese = named(page, 'combobox', '语言')
  await chinese.waitFor()
  assert.equal(await selectValue(chinese), 'zh-CN')
  await chooseSelect(chinese, 'en')
  await named(rail, 'link', 'SDK Example').click()
  await assertPageTitle(page, workspaceToolbar(page), 'SDK Example')
  await named(page.getByRole('main'), 'progressbar', 'Example progress').waitFor()
}

async function verifyLanguageWithoutStorage(page, origin) {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('Storage unavailable', 'SecurityError') },
    })
  })
  await page.goto(origin + '/#settings')
  const chinese = named(page, 'combobox', '语言')
  await chinese.waitFor()
  assert.equal(await selectValue(chinese), 'zh-CN')
  await chooseSelect(chinese, 'en')
  await named(page, 'combobox', 'Language').waitFor()
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  await page.reload()
  await chinese.waitFor()
  assert.equal(await selectValue(chinese), 'zh-CN')
}

async function assertIntlFormats(page, locale) {
  const expected = await page.evaluate(language => ({
    number: new Intl.NumberFormat(language).format(1_234.5),
    date: new Intl.DateTimeFormat(language, { dateStyle: 'long', timeZone: 'UTC' }).format(Date.UTC(2026, 10, 18)),
    'relative time': new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(-1, 'day'),
  }), locale)
  for (const [field, formatted] of Object.entries(expected)) {
    assert.equal(await page.getByLabel('alpha ' + field, { exact: true }).textContent(), formatted)
  }
}

async function verifyLocaleScopes(page) {
  const vite = await createViteServer({
    configFile: false,
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
  })
  try {
    await vite.listen()
    const origin = new URL(vite.resolvedUrls.local[0]).origin
    await page.route(origin + '/v1/status', route => route.fulfill({ json: { status: 'ok' } }))
    await page.goto(origin + '/scripts/fixtures/i18n.html')
    const alpha = page.getByLabel('alpha message')
    const beta = page.getByLabel('beta message')
    const missing = page.getByLabel('missing catalog')
    const count = page.getByLabel('alpha notifications')
    await alpha.waitFor()
    assert.equal(await alpha.textContent(), '甲 <b>测试</b>')
    assert.equal(await alpha.locator('b').count(), 0)
    assert.equal(await beta.textContent(), '乙')
    assert.equal(await missing.textContent(), 'Default label')
    assert.equal(await count.textContent(), '0')
    await assertIntlFormats(page, 'zh-CN')

    const language = page.getByRole('combobox', { name: 'Language' })
    await chooseSelect(language, 'en')
    await exact(page, 'Alpha <b>测试</b>').waitFor()
    assert.equal(await beta.textContent(), 'Beta')
    assert.equal(await page.getByLabel('alpha fallback').textContent(), '仅甲回退')
    assert.equal(await missing.textContent(), 'Default label')
    assert.equal(await count.textContent(), '1')
    await assertIntlFormats(page, 'en')

    await named(page, 'button', 'Unmount alpha').click()
    await exact(page, 'Unmounted').waitFor()
    await chooseSelect(language, 'zh-CN')
    await exact(page, '乙').waitFor()
    assert.equal(await count.textContent(), '1')
    await named(page, 'button', 'Mount alpha').click()
    await exact(page, '甲 <b>测试</b>').waitFor()
    await chooseSelect(language, 'en')
    await exact(page, 'Alpha <b>测试</b>').waitFor()
    assert.equal(await count.textContent(), '2')
  } finally {
    await vite.close()
  }
}

async function verifyPwa(origin, profile, credentials) {
  const context = await chromium.launchPersistentContext(profile, { ...chromeOptions, headless: true, locale: 'zh-CN' })
  try {
    const page = context.pages()[0]
    page.setDefaultTimeout(7000)
    await authenticate(context, origin, credentials)
    await page.goto(origin + '/#overview')
    await ready(page)
    await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller))
    const cdp = await context.newCDPSession(page)
    const { data, errors } = await cdp.send('Page.getAppManifest')
    assert.deepEqual(errors, [])
    assert.equal(JSON.parse(data).display, 'standalone')
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors')
    assert.deepEqual(installabilityErrors, [])

    const cachedRoutes = await page.evaluate(async () => {
      const groups = await Promise.all((await caches.keys()).map(async key => (await caches.open(key)).keys()))
      return groups.flat().map(request => new URL(request.url).pathname)
    })
    assert.ok(cachedRoutes.length > 0)
    assert.ok(cachedRoutes.every(path => !path.startsWith('/v1/')), 'Only the PWA shell is cached')
    await named(navigation(page), 'link', '设置').click()
    await named(page, 'radio', '浅绿').press('Space')
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'green')
    await chooseSelect(named(page, 'combobox', '语言'), 'en')
    await named(navigation(page), 'link', 'Overview').click()
    await context.setOffline(true)
    const response = await page.reload()
    assert.ok(response?.ok() && response.fromServiceWorker())
    await named(page, 'button', 'Retry').waitFor()
    assert.equal(await navigation(page).count(), 0, 'Offline reload still requires a verified session')
    assert.equal(await named(page, 'region', 'Host resources').isVisible(), false)
    await context.setOffline(false)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await exact(page, 'Operational').waitFor()
    await named(page.getByRole('main'), 'region', 'Host resources').waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'green')
  } finally {
    await context.close()
  }
}

test('CordisS browser integration', { timeout: 60_000 }, async t => {
  await access(new URL('index.html', webRoot)).catch(cause => {
    throw new Error('Build CordisS before running the browser tests with npm run build.', { cause })
  })
  const scratch = await mkdtemp(join(tmpdir(), 'cordiss-browser-'))
  let application
  t.after(async () => {
    try { await application?.close() } finally { await rm(scratch, { recursive: true, force: true }) }
  })
  const profile = join(scratch, 'profile')
  const dataDirectory = join(scratch, 'data')
  const databasePath = join(dataDirectory, 'identity', 'identity.sqlite')
  const credentials = { username: 'shell-fixture-admin', password: randomBytes(24).toString('base64url') }
  const identityStore = openIdentityStore({ databasePath })
  try {
    await identityStore.bootstrapAdministrator({ ...credentials, permissions: ['example:read'] })
  } finally {
    identityStore.close()
  }
  application = await startApplication({
    port: 0, dataDirectory,
    plugins: [{ directory: sdkExample, trusted: true, permissions: ['example:read', 'identity:verify'], scopes: ['settings.integrations'] }],
  }, { webRoot })
  const origin = `http://127.0.0.1:${application.address.port}`
  const browser = await chromium.launch({ ...chromeOptions, headless: true }).catch(cause => {
    throw new Error('Set CORDISS_CHROME_PATH to an installed Chrome or Chromium executable.', { cause })
  })
  t.after(() => browser.close())
  const { defaultBrowserType, ...mobile } = devices['iPhone 13']
  const withSession = (options, exercise) => withPage(browser, options, async page => {
    await authenticate(page.context(), origin, credentials)
    await exercise(page)
  })

  await t.test('login by default, protected direct link and stale session', () =>
    withPage(browser, { viewport: { width: 1343, height: 895 } }, page => verifyLoginGate(page, origin, credentials)))
  await t.test('desktop navigation, grouped settings list and persistence', () =>
    withSession({ viewport: { width: 1343, height: 895 } }, page => verifyDesktop(page, origin)))
  await t.test('320 px mobile navigation and settings', () =>
    withPage(browser, { ...mobile, viewport: { width: 320, height: 568 } }, page => verifyMobile(page, origin, credentials)))
  await t.test('browser language, live host and plugin labels, and saved preference', () =>
    withSession({ locale: 'en-GB' }, page => verifyLanguage(page, origin)))
  await t.test('unsupported browser language and unavailable local storage', () =>
    withSession({ locale: 'fr-FR' }, page => verifyLanguageWithoutStorage(page, origin)))
  await t.test('Cordis plugin language scopes, fallback, and disposal in Chrome', () =>
    withPage(browser, {}, verifyLocaleScopes))
  await t.test('real manifest, offline login gate and verified reconnect', () => verifyPwa(origin, profile, credentials))
  await t.test('silent platform revalidation preserves the last state until the request completes', () =>
    withSession({ serviceWorkers: 'block' }, page => verifyRefresh(page, origin)))
})
