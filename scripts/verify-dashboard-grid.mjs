import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'

const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const revision = 'a'.repeat(64)
const fixture = {
  manifest: { id: 'grid-fixture', version: '1.0.0', sdkVersion: '1.0.0',
    entries: { browser: 'browser.mjs' }, routeScopes: ['dashboard.widgets'], permissions: ['identity:subjects:manage'] },
  revision, grants: { scopes: ['dashboard.widgets'], permissions: ['identity:subjects:manage'] },
}
const fixtureSource = `import { createElement } from '@cordiss/plugin-sdk/react';
export default { inject: ['platformBrowser'], apply(ctx) {
  function Panel({ viewport }) { return createElement('output', {
    'data-grid-fixture': '', 'data-viewport': JSON.stringify(viewport)
  }, viewport.width >= 400 ? 'expanded' : 'compact') }
  ctx.platformBrowser.panel({ id: 'panel', container: 'host:dashboard', scope: 'dashboard.widgets',
    label: 'Grid fixture', component: Panel, permissions: ['identity:subjects:manage'] });
} };`

async function noOverlaps(page) {
  return page.locator('.dashboard-widget').evaluateAll(cards => {
    const boxes = cards.map(card => card.getBoundingClientRect())
    return boxes.every((a, i) => boxes.slice(i + 1).every(b =>
      a.right <= b.left + 0.1 || b.right <= a.left + 0.1 || a.bottom <= b.top + 0.1 || b.bottom <= a.top + 0.1))
  })
}

test('dashboard cards respond to real dimensions, pointer, touch, permissions and account changes', { timeout: 90_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-grid-'))
  let application, browser
  t.after(async () => {
    try { await browser?.close(); await application?.close() } finally { await rm(dataDirectory, { recursive: true, force: true }) }
  })
  const password = 'grid-fixture-password-only'
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let admin, reader
  try {
    admin = await identity.bootstrapAdministrator({ username: 'grid-admin', password, permissions: administratorPermissions })
    const { principal } = await identity.login({ username: 'grid-admin', password })
    reader = await identity.createSubject(principal, { username: 'grid-reader', kind: 'user', password })
  } finally { identity.close() }
  application = await startApplication({ port: 0, dataDirectory }, { webRoot })
  const origin = `http://127.0.0.1:${application.address.port}`
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1300, height: 850 }, hasTouch: true })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  let installed = true
  let sampled = false
  await page.route('**/_cordiss/plugins', async route => {
    const response = await route.fetch()
    const catalog = await response.json()
    if (installed) catalog.plugins.push(fixture)
    return route.fulfill({ response, json: catalog })
  })
  await page.route(`**/_cordiss/plugins/grid-fixture/${revision}/browser.mjs`, route =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: fixtureSource }))
  await page.route('**/v1/plugins/host-metrics/snapshot', async route => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const metrics = await response.json()
    const at = metrics.sampledAt
    metrics.cpu = { cores: 8, usage: sampled ? 0.18 : null,
      history: sampled ? [{ at: at - 2000, usage: 0.1 }, { at, usage: 0.18 }] : [] }
    return route.fulfill({ response, json: metrics })
  })
  const login = async username => {
    await page.getByLabel('用户名', { exact: true }).fill(username)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.dashboard-grid').waitFor()
  }
  const adminKey = `cordiss.dashboard.layout.${encodeURIComponent(admin.id)}`
  const readerKey = `cordiss.dashboard.layout.${encodeURIComponent(reader.id)}`
  const read = key => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key)
  await page.addInitScript(key => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
      order: ['resources', 'network', 'system', 'health', 'tasks', 'plugin:grid-fixture:panel'], hidden: [],
    }))
  }, adminKey)
  await page.goto(`${origin}/#overview`)
  await login('grid-admin')
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.version === 2, adminKey)
  assert.deepEqual((await read(adminKey)).order.slice(0, 4), ['resources', 'memory', 'storage', 'network'])
  const cpu = page.locator('[data-dashboard-id="resources"]')
  const panel = page.locator('[data-dashboard-id="plugin:grid-fixture:panel"]')
  const output = panel.locator('[data-grid-fixture]')
  await output.waitFor()
  await cpu.getByText('采集中', { exact: true }).first().waitFor()
  assert.equal(await cpu.getByRole('meter', { name: 'CPU 使用率' }).count(), 0)
  sampled = true
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/host-metrics/snapshot' && response.status() === 200),
    page.evaluate(() => window.dispatchEvent(new Event('focus'))),
  ])
  await cpu.getByRole('meter', { name: 'CPU 使用率' }).waitFor()
  assert.equal(await cpu.getByRole('meter', { name: 'CPU 使用率' }).getAttribute('aria-valuenow'), '18')
  assert.equal(await cpu.locator('.overview-cpu-ring-value').getAttribute('stroke-dasharray'), '18 100')
  assert.equal(await cpu.locator('.overview-cpu-ring .lucide-cpu').count(), 1)
  await cpu.getByRole('img', { name: '近 2 分钟 CPU 使用率' }).waitFor()
  await page.waitForFunction(() => {
    const output = document.querySelector('[data-grid-fixture]')
    const viewport = output && JSON.parse(output.dataset.viewport)
    const rect = output?.parentElement.getBoundingClientRect()
    return viewport?.width > 0 && Math.abs(viewport.width - rect.width) < 1 && Math.abs(viewport.height - rect.height) < 1
  })
  assert.equal(await output.textContent(), 'expanded')
  if (process.env.CORDISS_GRID_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.CORDISS_GRID_SCREENSHOTS, 'desktop.png') })

  await page.getByRole('button', { name: '编辑看板' }).click()
  const move = cpu.getByRole('button', { name: '移动 CPU 使用率' })
  const box = await move.boundingBox()
  const grid = await page.locator('.dashboard-grid').boundingBox()
  const pitch = (grid.width + 16) / 12
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + pitch * 2, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up()
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.desktop.resources.x === 2, adminKey)
  assert.ok(await noOverlaps(page), 'mouse movement pushes collisions apart')
  const beforeCancel = (await read(adminKey)).desktop.resources
  const moveBox = await move.boundingBox()
  const mainBox = await page.locator('.app-main').boundingBox()
  await page.mouse.move(moveBox.x + moveBox.width / 2, moveBox.y + moveBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(moveBox.x + moveBox.width / 2, mainBox.y + mainBox.height - 5)
  await page.waitForFunction(() => document.querySelector('.app-main').scrollTop > 15)
  await move.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' })
  await page.mouse.up()
  await page.evaluate(() => { document.querySelector('.app-main').scrollTop = 0 })
  assert.deepEqual((await read(adminKey)).desktop.resources, beforeCancel, 'cancelled gestures do not change saved geometry')

  const resizeCpu = cpu.getByRole('button', { name: '调整 CPU 使用率 的大小' })
  await resizeCpu.scrollIntoViewIfNeeded()
  const cpuResizeBox = await resizeCpu.boundingBox()
  const cx = cpuResizeBox.x + cpuResizeBox.width / 2, cy = cpuResizeBox.y + cpuResizeBox.height / 2
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx + pitch, cy + 88, { steps: 5 })
  await page.mouse.up()
  await page.waitForFunction(key => {
    const position = JSON.parse(localStorage.getItem(key))?.desktop.resources
    return position?.w === 7 && position.h === 6
  }, adminKey)
  assert.ok(await noOverlaps(page), 'mouse resize adjusts both dimensions without overlap')
  await resizeCpu.press('ArrowLeft')
  await resizeCpu.press('ArrowUp')
  await resizeCpu.press('ArrowLeft')
  await resizeCpu.press('ArrowLeft')
  await resizeCpu.press('ArrowLeft')
  await page.waitForFunction(() => document.querySelector('[data-dashboard-id="resources"] .overview-cpu-card')?.dataset.expanded !== 'true')
  assert.equal(await cpu.getByRole('img', { name: '近 2 分钟 CPU 使用率' }).count(), 0)
  assert.equal(await cpu.getByRole('meter', { name: 'CPU 使用率' }).getAttribute('aria-valuenow'), '18')
  await resizeCpu.press('ArrowRight')
  await resizeCpu.press('ArrowRight')
  await resizeCpu.press('ArrowRight')
  await page.waitForFunction(() => document.querySelector('[data-dashboard-id="resources"] .overview-cpu-card')?.dataset.expanded === 'true')
  await cpu.getByRole('img', { name: '近 2 分钟 CPU 使用率' }).waitFor()
  const pluginResize = panel.getByRole('button', { name: '调整 Grid fixture 的大小' })
  await pluginResize.scrollIntoViewIfNeeded()
  for (let i = 0; i < 3; i++) await pluginResize.press('ArrowLeft')
  await page.waitForFunction(() => document.querySelector('[data-grid-fixture]')?.textContent === 'compact')
  const measured = JSON.parse(await output.getAttribute('data-viewport'))
  assert.equal(measured.grid.w, 3)
  assert.ok(measured.width > 0 && measured.width < 400)
  assert.ok(await noOverlaps(page), 'keyboard resize pushes collisions apart')
  const pluginPosition = (await read(adminKey)).desktop['plugin:grid-fixture:panel']
  await page.reload()
  await output.waitFor()
  assert.deepEqual((await read(adminKey)).desktop['plugin:grid-fixture:panel'], pluginPosition)
  installed = false
  await page.reload()
  await panel.waitFor({ state: 'hidden' })
  assert.deepEqual((await read(adminKey)).desktop['plugin:grid-fixture:panel'], pluginPosition)
  installed = true
  await page.reload()
  await output.waitFor()
  assert.deepEqual((await read(adminKey)).desktop['plugin:grid-fixture:panel'], pluginPosition)

  const desktopBeforeMobile = (await read(adminKey)).desktop
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => document.querySelector('.dashboard-grid')?.dataset.gridMode === 'mobile')
  await page.getByRole('button', { name: '编辑看板' }).click()
  await move.scrollIntoViewIfNeeded()
  const mobileBox = await move.boundingBox()
  const cdp = await context.newCDPSession(page)
  const touch = async (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type,
    touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] })
  const tx = mobileBox.x + mobileBox.width / 2, ty = mobileBox.y + mobileBox.height / 2
  await touch('touchStart', tx, ty)
  await touch('touchMove', tx, ty + 90)
  await touch('touchEnd', tx, ty + 90)
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.mobile?.resources.y === 1, adminKey)
  assert.ok(await noOverlaps(page), 'touch movement pushes collisions apart')
  const mobileResize = cpu.getByRole('button', { name: '调整 CPU 使用率 的大小' })
  await mobileResize.scrollIntoViewIfNeeded()
  const resizeBox = await mobileResize.boundingBox()
  const mobileGrid = await page.locator('.dashboard-grid').boundingBox()
  const mobilePitch = (mobileGrid.width + 16) / 4
  const rx = resizeBox.x + resizeBox.width / 2, ry = resizeBox.y + resizeBox.height / 2
  await touch('touchStart', rx, ry)
  await touch('touchMove', rx - mobilePitch, ry + 90)
  await touch('touchEnd', rx - mobilePitch, ry + 90)
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.mobile?.resources.w === 3, adminKey)
  const afterMobile = await read(adminKey)
  assert.deepEqual(afterMobile.desktop, desktopBeforeMobile)
  assert.equal(afterMobile.mobile.resources.h, Math.min(3, desktopBeforeMobile.resources.h) + 1)
  assert.ok(await noOverlaps(page))
  assert.equal(await page.evaluate(() => document.querySelector('.app-main').scrollWidth), 390)
  if (process.env.CORDISS_GRID_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.CORDISS_GRID_SCREENSHOTS, 'mobile.png') })
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.dashboard-grid')?.dataset.gridMode === 'mobile')
  assert.deepEqual((await read(adminKey)).mobile, afterMobile.mobile)
  await page.setViewportSize({ width: 1300, height: 850 })
  await page.waitForFunction(() => document.querySelector('.dashboard-grid')?.dataset.gridMode === 'desktop')
  assert.deepEqual((await read(adminKey)).desktop, desktopBeforeMobile)

  assert.equal(await page.evaluate(async () => (await fetch('/v1/plugins/identity/logout', { method: 'POST' })).status), 200)
  await page.reload()
  await login('grid-reader')
  await page.waitForFunction(key => Boolean(localStorage.getItem(key)), readerKey)
  assert.equal(await panel.count(), 0, 'a panel requiring admin permission is not projected for this user')
  const readerLayout = await read(readerKey)
  assert.notDeepEqual(readerLayout.desktop.resources, desktopBeforeMobile.resources)
  assert.deepEqual((await read(adminKey)).desktop, desktopBeforeMobile)
  assert.deepEqual(errors, [])
})
