import assert from 'node:assert/strict'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { chooseSelect } from './browser-select.mjs'

const inboxPath = '/v1/system/inbox'
const inboxHash = '#/inbox'
const composeHash = '#/inbox/compose'
const action = (scope, name) => scope.getByRole('button', { name, exact: true })
const waitForInbox = page => page.waitForURL(url => url.hash === inboxHash)
const waitForCompose = page => page.waitForURL(url => url.hash === composeHash)

test('inbox pages publish announcements and retain separate user and system preferences', { timeout: 60_000 }, async t => {
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT
    ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  await access(new URL('index.html', webRoot))
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-inbox-browser-'))
  let app
  let browser
  t.after(async () => {
    try {
      await browser?.close()
    } finally {
      try {
        await app?.close()
      } finally {
        await rm(directory, { force: true, recursive: true })
      }
    }
  })
  const admin = { username: 'inbox-browser-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'inbox-browser-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try {
    await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
    const { principal } = await identity.login(admin)
    await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [] })
    identity.logout(principal)
  } finally {
    identity.close()
  }
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  assert.equal(app.address.address, '127.0.0.1')
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const origin = 'http://127.0.0.1:' + app.address.port
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/')
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const toolbar = page.getByRole('banner')
  const main = page.getByRole('main')
  const rail = page.getByRole('navigation', { name: 'CordisS' })
  const footer = rail.locator('.activity-footer')
  const bell = action(footer, '站内信')
  await bell.waitFor()
  const railBox = await rail.boundingBox()
  const entryBox = await bell.boundingBox()
  const settingsBox = await footer.getByRole('link', { name: '设置' }).boundingBox()
  assert.ok(entryBox.y > railBox.y + railBox.height / 2 && Math.abs(entryBox.y - settingsBox.y) <= 64)
  assert.equal(await action(toolbar, '站内信').count(), 0)
  await bell.click()
  await waitForInbox(page)
  await toolbar.getByRole('heading', { name: '站内信', level: 1 }).waitFor()
  await main.getByText('暂无消息', { exact: true }).waitFor()
  assert.equal(await bell.getAttribute('aria-current'), 'page')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await action(toolbar, '通知设置').click()
  await page.waitForURL('**/#settings/notifications')
  assert.equal(await page.getByRole('dialog', { name: '通知设置' }).count(), 0)
  const personal = page.getByRole('form', { name: '个人' })
  await personal.getByLabel('接收邮箱').waitFor()
  assert.equal(await page.getByRole('main').getByRole('heading', { name: '个人' }).count(), 1)
  await personal.getByLabel('接收邮箱').fill('recipient@example.test')
  await personal.getByLabel('接收紧急邮件').check()
  const externalChange = await page.request.post(origin + '/v1/system/inbox/preferences', {
    headers: { Origin: origin }, data: { email: 'other@example.test', enabled: false },
  })
  assert.equal(externalChange.ok(), true)
  const refreshed = page.waitForResponse(response => response.url().endsWith('/v1/system/inbox/preferences') && response.request().method() === 'GET')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await refreshed
  assert.equal(await personal.getByLabel('接收邮箱').inputValue(), 'recipient@example.test', 'Automatic refresh retains an unsaved draft')
  await personal.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('配置已保存。').waitFor()
  const savedPersonal = await (await page.request.get(origin + '/v1/system/inbox/preferences')).json()
  assert.equal(savedPersonal.email, 'recipient@example.test')
  assert.equal(savedPersonal.enabled, true)
  const laterChange = await page.request.post(origin + '/v1/system/inbox/preferences', {
    headers: { Origin: origin }, data: { email: 'updated@example.test', enabled: false },
  })
  assert.equal(laterChange.ok(), true)
  const refreshedAgain = page.waitForResponse(response => response.url().endsWith('/v1/system/inbox/preferences') && response.request().method() === 'GET')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await refreshedAgain
  await page.waitForFunction(() => document.querySelector('form[aria-label="个人"] input[type="email"]')?.value === 'updated@example.test')

  const systemForm = page.getByRole('form', { name: '系统' })
  await systemForm.getByLabel('阈值（%）').fill('93')
  await systemForm.getByLabel('SMTP 服务器').fill('smtp.example.test')
  await systemForm.getByLabel('发件地址').fill('sender@example.test')
  await systemForm.getByLabel('用户名').fill('fixture')
  await systemForm.getByLabel('授权码或密码').fill('fixture-secret')
  const saved = page.waitForResponse(response => response.url().endsWith('/v1/system/inbox/mail') && response.request().method() === 'POST')
  await systemForm.getByRole('button', { name: '保存', exact: true }).click()
  assert.equal((await saved).ok(), true)
  let system = await (await page.request.get(origin + '/v1/system/inbox/mail')).json()
  assert.equal(system.memory.threshold, 93)
  assert.equal(system.smtp.enabled, false, 'The isolated test does not send email')
  assert.equal(system.smtp.hasPassword, true)
  assert.equal(JSON.stringify(system).includes('fixture-secret'), false)
  await page.reload()
  await systemForm.getByLabel('授权码或密码').waitFor()
  assert.equal(await systemForm.getByLabel('授权码或密码').inputValue(), '')
  assert.equal(await systemForm.getByLabel('授权码或密码').getAttribute('placeholder'), '留空保留原凭据')
  await systemForm.getByLabel('阈值（%）').fill('94')
  const savedAgain = page.waitForResponse(response => response.url().endsWith('/v1/system/inbox/mail') && response.request().method() === 'POST')
  await systemForm.getByRole('button', { name: '保存', exact: true }).click()
  assert.equal((await savedAgain).ok(), true)
  system = await (await page.request.get(origin + '/v1/system/inbox/mail')).json()
  assert.equal(system.memory.threshold, 94)
  assert.equal(system.smtp.hasPassword, true, 'Saving an empty password preserves the existing credential')
  await page.goto(origin + '/#settings')
  await page.getByRole('link', { name: '通知', exact: true }).click()
  await page.waitForURL('**/#settings/notifications')
  await personal.getByLabel('接收邮箱').waitFor()
  if (process.env.CORDISS_TEST_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_TEST_SCREENSHOT, fullPage: true })
  await page.setViewportSize({ width: 320, height: 760 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true)
  assert.equal(await systemForm.getByLabel('SMTP 服务器').evaluate(element => element.getBoundingClientRect().right <= innerWidth), true)
  await page.setViewportSize({ width: 1280, height: 850 })

  await bell.click()
  await waitForInbox(page)
  await action(toolbar, '发布公告').click()
  await waitForCompose(page)
  await toolbar.getByRole('heading', { name: '发布公告', level: 1 }).waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  await page.goBack()
  await waitForInbox(page)
  await page.goForward()
  await waitForCompose(page)
  await page.reload()
  const subject = main.getByLabel('标题', { exact: true })
  await subject.waitFor()
  await page.setViewportSize({ width: 320, height: 760 })
  const publishBox = await action(main, '发布').boundingBox()
  assert.ok(publishBox?.height >= 44 && publishBox.x + publishBox.width <= 320)
  await page.setViewportSize({ width: 1280, height: 850 })
  await toolbar.getByRole('button', { name: /返回|后退/ }).click()
  await waitForInbox(page)
  await action(toolbar, '发布公告').click()

  const priority = main.getByLabel('级别', { exact: true })
  await priority.waitFor()
  assert.equal(await priority.locator('svg[aria-hidden="true"]').count(), 2)
  await chooseSelect(priority, { label: '紧急' })
  await main.getByText('紧急公告会同时发送给已开启邮件通知的用户。', { exact: true }).waitFor()
  const [scheduledTime, scheduledTimestamp] = await page.evaluate(() => {
    const date = new Date()
    date.setDate(date.getDate() + 1)
    date.setHours(12, 0, 0, 0)
    const timestamp = date.getTime()
    const localTime = new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
    return [localTime, timestamp]
  })
  await subject.fill('定时测试公告')
  await main.getByLabel('内容', { exact: true }).fill('隔离环境中的定时消息。')
  await main.getByLabel('发布时间（可选）', { exact: true }).fill(scheduledTime)
  const [scheduled] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith(inboxPath + '/announcements') && response.request().method() === 'POST'),
    action(page, '发布').click(),
  ])
  assert.equal(scheduled.status(), 200)
  assert.equal(scheduled.request().postDataJSON().priority, 'critical')
  assert.equal((await scheduled.json()).deliverAt, scheduledTimestamp)
  await waitForInbox(page)
  await main.getByText('暂无消息', { exact: true }).waitFor()

  await footer.getByRole('link', { name: '设置' }).click()
  const published = await page.request.post(origin + inboxPath + '/announcements', {
    headers: { Origin: origin }, data: { title: '测试公告', body: '这是一条临时测试消息。', priority: 'warning' },
  })
  assert.equal(published.status(), 200)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const badge = bell.locator('[data-unread]')
  await badge.waitFor()
  await bell.click()
  await waitForInbox(page)
  const [markedRead] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith(inboxPath + '/read') && response.request().method() === 'POST'),
    main.getByRole('button', { name: /测试公告/ }).click(),
  ])
  assert.equal(markedRead.status(), 200)
  await badge.waitFor({ state: 'hidden' })

  const second = await browser.newContext({ locale: 'zh-CN', viewport: { width: 320, height: 760 }, hasTouch: true, isMobile: true })
  const other = await second.newPage()
  other.setDefaultTimeout(8000)
  other.on('pageerror', error => errors.push(error.message))
  await other.goto(origin + '/')
  await other.getByLabel('用户名', { exact: true }).fill(viewer.username)
  await other.getByLabel('密码', { exact: true }).fill(viewer.password)
  await other.getByRole('button', { name: '登录', exact: true }).click()
  const account = action(other.getByRole('navigation', { name: 'CordisS' }), '我的')
  await other.locator('.app-shell[data-inbox-unread]').waitFor()
  assert.notEqual(await account.evaluate(element => getComputedStyle(element, '::after').content), 'none')
  await account.tap()
  const otherBell = action(other.getByRole('dialog', { name: '我的', exact: true }), '站内信')
  const mobileBox = await otherBell.boundingBox()
  assert.ok(mobileBox && mobileBox.width >= 44 && mobileBox.height >= 44)
  await otherBell.locator('[data-unread]').waitFor()
  await otherBell.tap()
  await waitForInbox(other)
  await other.getByRole('main').getByRole('button', { name: /测试公告/ }).waitFor()
  assert.equal(await action(other.getByRole('banner'), '发布公告').count(), 0)
  assert.equal((await (await other.request.get(origin + inboxPath)).json()).unread, 1,
    'The administrator read receipt does not clear the other account’s badge')
  await other.goto(origin + '/' + composeHash)
  await other.getByRole('main').getByRole('alert').getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await action(other, '发布').count(), 0)
  assert.equal((await other.request.post(origin + inboxPath + '/announcements', {
    headers: { Origin: origin }, data: { title: 'Unauthorized', body: 'Fixture' },
  })).status(), 403)
  await other.goto(origin + '/' + inboxHash)
  await action(other.getByRole('banner'), '通知设置').tap()
  await other.waitForURL('**/#settings/notifications')
  await other.getByRole('form', { name: '个人' }).getByLabel('接收邮箱').waitFor()
  assert.equal(await other.getByRole('form', { name: '系统' }).count(), 0)
  assert.equal((await other.request.get(origin + '/v1/system/inbox/mail')).status(), 403)
  assert.equal(await other.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true)
  await other.reload()
  await other.getByRole('form', { name: '个人' }).getByLabel('接收邮箱').waitFor()
  assert.equal(await other.getByRole('banner').evaluate(element => element.scrollWidth <= element.clientWidth), true)
  assert.deepEqual(errors, [])
})
