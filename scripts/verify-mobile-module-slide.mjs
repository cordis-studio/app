import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('mobile module navigation slides across the workspace while bottom navigation remains available', { timeout: 45_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-mobile-slide-'))
  const credentials = { username: 'slide-fixture', password: 'temporary-fixture-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [], plugins: [{
    directory: resolve('plugins/model-services'), trusted: true, permissions: ['device:read'], scopes: [],
  }] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(dir, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 583, height: 835 }, hasTouch: true, isMobile: true })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.text().includes('Blocked aria-hidden')) errors.push(message.text()) })
  const origin = 'http://127.0.0.1:' + app.address.port
  await page.goto(origin + '/#/app/plugins/model-services')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const list = page.locator('#module-list'), nav = page.locator('.activity-bottom')
  await page.evaluate(() => document.documentElement.style.setProperty('--motion-panel', '2s'))
  await page.getByRole('banner').getByRole('button', { name: '展开列表' }).click()
  await page.waitForFunction(() => {
    const list = document.querySelector('#module-list'), main = document.querySelector('.app-main')
    return list?.getAnimations().some(animation => animation.animationName === 'workspace-list-enter') &&
      main?.getAnimations().some(animation => animation.transitionProperty === 'translate')
  })
  const moving = await page.evaluate(() => {
    const list = document.querySelector('#module-list'), main = document.querySelector('.app-main')
    const animations = [list, main, document.querySelector('.app-header')].flatMap(element => element.getAnimations())
      .filter(animation => animation.animationName === 'workspace-list-enter' || animation.transitionProperty === 'translate')
    for (const animation of animations) { animation.pause(); animation.currentTime = 500 }
    const left = list.getBoundingClientRect(), right = main.getBoundingClientRect()
    for (const animation of animations) animation.finish()
    document.documentElement.style.removeProperty('--motion-panel')
    return { listLeft: left.left, listRight: left.right, mainLeft: right.left }
  })
  assert.ok(moving.listLeft < 0 && moving.mainLeft > 0 && Math.abs(moving.listRight - moving.mainLeft) < 2,
    'The list enters from the left while content moves right')
  await list.getByRole('link', { name: '上游服务' }).waitFor()
  await page.waitForFunction(() => {
    const list = document.querySelector('#module-list')?.getBoundingClientRect()
    const main = document.querySelector('.app-main')?.getBoundingClientRect()
    return list && main && Math.abs(list.x) < 1 && Math.abs(list.width - innerWidth) < 1 && main.left >= innerWidth - 1
  })
  const sidebar = await list.boundingBox(), bottom = await nav.boundingBox()
  const title = await list.locator('.list-heading').boundingBox(), header = await page.locator('.app-header').boundingBox()
  assert.ok(Math.abs(title.height - header.height) <= 1, 'List heading aligns with the workspace header')
  assert.ok(Math.abs(sidebar.y) <= 1 && Math.abs(sidebar.height + sidebar.y - bottom.y) <= 1, 'List fills the area above bottom navigation')
  assert.equal(await page.locator('.workspace-list-scrim').count(), 0)
  assert.equal(await page.locator('.app-main').evaluate(element => element.inert), true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.equal(await nav.isVisible(), true)
  if (process.env.CORDISS_SLIDE_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_SLIDE_SCREENSHOT })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '收起列表')
  await page.keyboard.press('Escape')
  await list.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '展开列表')

  const touch = await context.newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  async function swipe(x1, y1, x2, y2) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] })
    for (const step of [0.25, 0.5, 0.75, 1]) await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [{ x: x1 + (x2 - x1) * step, y: y1 + (y2 - y1) * step }],
    })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  const mainBox = await page.locator('.app-main').boundingBox()
  await swipe(500, mainBox.y + mainBox.height - 30, 140, mainBox.y + mainBox.height - 30)
  assert.equal(await list.isVisible(), false, 'Swiping left on content does not open the list')
  await swipe(140, mainBox.y + mainBox.height - 30, 500, mainBox.y + mainBox.height - 30)
  await list.getByRole('link', { name: '上游服务' }).waitFor()
  await page.waitForFunction(() => Math.abs(document.querySelector('#module-list').getBoundingClientRect().x) < 1)
  await swipe(200, 450, 200, 260)
  assert.equal(await list.isVisible(), true, 'A vertical scroll does not close the list')
  await swipe(100, 400, 470, 400)
  assert.equal(await list.isVisible(), true, 'Swiping right on the list does not close it')
  await swipe(470, 400, 100, 400)
  await list.waitFor({ state: 'hidden' })
  await touch.detach()

  await page.getByRole('banner').getByRole('button', { name: '展开列表' }).click()
  await nav.getByRole('link', { name: '概览', exact: true }).click()
  await page.waitForURL('**/#overview')
  await list.waitFor({ state: 'hidden' })

  await page.goto(origin + '/#settings/plugins')
  const search = page.getByRole('searchbox', { name: '搜索插件' })
  await search.fill('fixture draft')
  await page.getByRole('banner').getByRole('button', { name: '展开列表' }).click()
  await list.getByRole('link', { name: '工作区' }).waitFor()
  await list.getByRole('button', { name: '收起列表' }).click()
  await list.waitFor({ state: 'hidden' })
  assert.equal(await search.inputValue(), 'fixture draft', 'Opening the list retains the current page state')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 320, height: 780 })
  await page.getByRole('banner').getByRole('button', { name: '展开列表' }).click()
  await list.getByRole('link', { name: '工作区' }).waitFor()
  assert.equal(await list.evaluate(element => getComputedStyle(element).animationName), 'none')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual(errors, [])
})
