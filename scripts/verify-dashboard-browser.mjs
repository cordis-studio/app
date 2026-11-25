import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createBrowserRegistry } from '@cordiss/plugin-sdk/host/browser'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const run = promisify(execFile)
const example = fileURLToPath(new URL('../examples/dashboard-plugin/', import.meta.url))
const pluginId = 'system-load-widget'
const widgetId = `plugin:${pluginId}:load`
const snapshotPath = `/v1/plugins/${pluginId}/snapshot`
const webRoot = process.env.CORDISS_TEST_WEB_ROOT
  ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)

test('dashboard editing and a real SDK widget preserve layout and enforce lifecycle permissions', { timeout: 100_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-dashboard-'))
  let app, browser
  t.after(async () => {
    try { await browser?.close(); await app?.close() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  const { stdout } = await run('npm', ['pack', example, '--pack-destination', directory, '--json'])
  const archive = JSON.parse(stdout)[0].filename
  await run('tar', ['-xzf', join(directory, archive), '-C', directory])
  const admin = { username: 'dashboard-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'dashboard-viewer', password: 'fixture-viewer-password' }
  const db = join(directory, 'identity', 'identity.sqlite')
  const identity = openIdentityStore({ databasePath: db })
  let viewerId, groupId
  try {
    await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
    const { principal } = await identity.login(admin)
    const group = identity.createGroup(principal, { name: 'Dashboard readers', permissions: ['device:read'] })
    groupId = group.id
    viewerId = (await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })).id
  } finally { identity.close() }
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [{
    directory: join(directory, 'package'), trusted: true,
    label: { 'zh-CN': '系统负载看板示例', en: 'System load widget example' },
    permissions: ['device:read'], scopes: ['dashboard.widgets'],
  }] }, { webRoot })
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const origin = `http://127.0.0.1:${app.address.port}`
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const login = async (target, credentials) => {
    await target.goto(origin + '/#overview')
    await target.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await target.getByLabel('密码', { exact: true }).fill(credentials.password)
    await target.getByRole('button', { name: '登录', exact: true }).click()
    await target.getByRole('button', { name: '编辑看板', exact: true }).waitFor()
  }
  const navigate = async hash => {
    await page.evaluate(value => { location.hash = value }, hash)
    await page.waitForURL('**/' + hash)
  }
  const widget = target => target.locator(`[data-dashboard-id="${widgetId}"]`)
  const order = target => target.locator('[data-dashboard-id]').evaluateAll(nodes => nodes.map(node => node.dataset.dashboardId))
  const management = async () => {
    await navigate('#settings/plugins')
    await page.getByRole('tab', { name: '已安装插件' }).waitFor()
  }
  const card = () => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '系统负载看板示例' }) })

  await login(page, admin)
  assert.equal(await widget(page).count(), 0)
  const anonymous = await browser.newContext()
  assert.equal((await anonymous.request.get(origin + snapshotPath)).status(), 404, 'Not installed yet')
  await anonymous.close()
  await management()
  await page.getByRole('tab', { name: '插件商店' }).click()
  await card().getByRole('button', { name: '安装' }).click()
  await page.getByRole('tab', { name: '已安装插件' }).click()
  await card().getByText('已启用', { exact: true }).waitFor()
  await page.locator('.activity-brand').click()
  await page.waitForURL('**/#overview')
  assert.equal(await page.locator('.activity-brand').getAttribute('aria-label'), '概览')
  await widget(page).getByRole('heading', { name: '系统负载' }).waitFor()

  const response = await page.request.get(origin + snapshotPath)
  assert.equal(response.status(), 200)
  const actual = await response.json()
  assert.ok(Math.abs(Date.now() - actual.sampledAt) < 10_000)
  if (process.platform === 'win32') {
    assert.equal(actual.load, null)
    await widget(page).getByText('当前系统不支持负载平均值').waitFor()
  } else {
    assert.equal(actual.load.length, 3)
    const hostLoad = loadavg()
    for (let index = 0; index < 3; index++) {
      assert.ok(Math.abs(actual.load[index] - hostLoad[index]) < 1, 'The endpoint reads the host load')
    }
    await widget(page).locator('dd').first().waitFor()
    const displayed = (await widget(page).locator('dd').allTextContents()).map(Number)
    for (let index = 0; index < 3; index++) {
      assert.ok(Math.abs(displayed[index] - actual.load[index]) < 0.02, 'The widget renders the real snapshot')
    }
  }
  const anonymousAfter = await browser.newContext()
  assert.equal((await anonymousAfter.request.get(origin + snapshotPath)).status(), 401)
  await anonymousAfter.close()

  await page.getByRole('button', { name: '编辑看板' }).click()
  const upNetwork = page.getByRole('button', { name: '上移 网络状态' })
  await upNetwork.focus()
  await page.keyboard.press('Enter')
  assert.equal((await order(page))[0], 'network', 'Keyboard sorting works')
  await page.evaluate(() => {
    window.dashboardDragEvents = []
    for (const type of ['pointerdown', 'mousedown', 'dragstart', 'dragover', 'drop', 'dragend']) document.addEventListener(type, event => {
      window.dashboardDragEvents.push([type, event.target.closest?.('[data-dashboard-id]')?.dataset.dashboardId, event.target.tagName])
    })
  })
  const dragHandle = page.getByRole('button', { name: '拖动 网络状态' })
  await dragHandle.hover()
  const source = await dragHandle.boundingBox()
  const target = await page.locator('[data-dashboard-id="resources"]').boundingBox()
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 300),
    { x: source.x + source.width / 2, y: source.y + source.height / 2 })
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + 25, { steps: 16 })
  await page.waitForTimeout(400)
  await page.mouse.up()
  assert.equal((await order(page))[0], 'resources', `A real mouse drag changes the order: ${JSON.stringify({ source, target, hit, events: await page.evaluate(() => window.dashboardDragEvents) })}`)
  const upPlugin = page.getByRole('button', { name: '上移 系统负载' })
  while (await upPlugin.isEnabled()) await upPlugin.click()
  assert.equal((await order(page))[0], widgetId)
  await page.getByRole('button', { name: '隐藏 系统负载' }).click()
  assert.equal(await widget(page).count(), 0)
  await page.getByRole('button', { name: '完成编辑' }).click()
  await page.reload()
  await page.getByRole('button', { name: '编辑看板' }).click()
  assert.equal(await widget(page).count(), 0)
  await page.getByRole('button', { name: '添加看板' }).click()
  await page.getByRole('button', { name: '系统负载', exact: true }).click()
  await widget(page).waitFor()
  assert.equal((await order(page))[0], widgetId, 'Hidden state and order survive reload')
  await page.getByRole('button', { name: '完成编辑' }).click()

  const storedLayouts = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('cordiss.dashboard.layout.')))
  const viewerContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const viewerPage = await viewerContext.newPage()
  viewerPage.setDefaultTimeout(8000)
  await viewerPage.addInitScript(entries => { for (const [key, value] of entries) localStorage.setItem(key, value) }, storedLayouts)
  await login(viewerPage, viewer)
  await widget(viewerPage).waitFor()
  assert.equal((await order(viewerPage))[0], 'resources', 'A different account starts with its own layout')
  const changeViewerGroups = async groupIds => {
    const store = openIdentityStore({ databasePath: db })
    try {
      const { principal } = await store.login(admin)
      await store.updateSubject(principal, { id: viewerId, groupIds })
    } finally { store.close() }
  }
  await changeViewerGroups([])
  assert.equal((await viewerPage.request.get(origin + snapshotPath)).status(), 403)
  await viewerPage.evaluate(() => window.dispatchEvent(new Event('focus')))
  await widget(viewerPage).waitFor({ state: 'detached' })
  await changeViewerGroups([groupId])
  await viewerPage.evaluate(() => window.dispatchEvent(new Event('focus')))
  await widget(viewerPage).waitFor()

  await management()
  await card().getByRole('button', { name: '停用' }).click()
  await card().getByText('已停用', { exact: true }).waitFor()
  assert.equal((await page.request.get(origin + snapshotPath)).status(), 404)
  await viewerPage.evaluate(() => window.dispatchEvent(new Event('focus')))
  await widget(viewerPage).waitFor({ state: 'detached' })
  await page.locator('.activity-brand').click()
  await page.getByRole('button', { name: '编辑看板' }).click()
  await page.getByRole('button', { name: '上移 主机信息' }).click()
  await page.getByRole('button', { name: '完成编辑' }).click()
  await management()
  await card().getByRole('button', { name: '启用' }).click()
  await card().getByText('已启用', { exact: true }).waitFor()
  await page.locator('.activity-brand').click()
  await widget(page).waitFor()
  assert.equal((await order(page))[0], widgetId, 'An unavailable widget keeps its saved position while others are rearranged')

  const adminSaved = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('cordiss.dashboard.layout.')))
  await navigate('#/app/plugins/identity/me')
  await page.getByRole('button', { name: '退出登录' }).click()
  await page.getByLabel('用户名', { exact: true }).fill(viewer.username)
  await page.getByLabel('密码', { exact: true }).fill(viewer.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await navigate('#overview')
  await page.getByRole('button', { name: '编辑看板' }).click()
  assert.equal((await order(page))[0], 'resources', 'Switching users in one browser loads the new account layout')
  await page.getByRole('button', { name: '隐藏 系统负载' }).click()
  await page.getByRole('button', { name: '完成编辑' }).click()
  assert.deepEqual(await page.evaluate(entries => entries.map(([key]) => [key, localStorage.getItem(key)]), adminSaved), adminSaved)
  await navigate('#/app/plugins/identity/me')
  await page.getByRole('button', { name: '退出登录' }).click()
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await navigate('#overview')
  await widget(page).waitFor()
  assert.equal((await order(page))[0], widgetId, 'Returning to the first account restores its layout')
  if (process.env.CORDISS_DASHBOARD_DESKTOP_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_DASHBOARD_DESKTOP_SCREENSHOT })

  const mobileContext = await browser.newContext({ locale: 'zh-CN', isMobile: true, hasTouch: true,
    viewport: { width: 360, height: 780 }, deviceScaleFactor: 1 })
  const mobile = await mobileContext.newPage()
  mobile.setDefaultTimeout(8000)
  await login(mobile, admin)
  await mobile.getByRole('button', { name: '编辑看板' }).click()
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const mobileControl = await mobile.getByRole('button', { name: '上移 网络状态' }).boundingBox()
  assert.ok(mobileControl.width >= 44 && mobileControl.height >= 44)
  const mobileNetwork = mobile.locator('[data-dashboard-id="network"]')
  const mobileSystem = mobile.locator('[data-dashboard-id="system"]')
  await mobileSystem.scrollIntoViewIfNeeded()
  const mobileHandle = mobileNetwork.getByRole('button', { name: '拖动 网络状态' })
  await mobileHandle.scrollIntoViewIfNeeded()
  const handle = await mobileHandle.boundingBox()
  const destination = await mobileSystem.boundingBox()
  assert.ok(handle.y >= 0 && destination.y + 20 < 780, `Both touch targets are visible: ${JSON.stringify({ handle, destination })}`)
  const touch = await mobileContext.newCDPSession(mobile)
  const start = { x: Math.round(handle.x + handle.width / 2), y: Math.round(handle.y + handle.height / 2) }
  const end = { x: Math.round(destination.x + destination.width / 2), y: Math.round(destination.y + 20) }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
  for (let step = 1; step <= 12; step++) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{
      x: Math.round(start.x + (end.x - start.x) * step / 12), y: Math.round(start.y + (end.y - start.y) * step / 12),
    }] })
  }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  const mobileOrder = await order(mobile)
  assert.ok(mobileOrder.indexOf('network') > mobileOrder.indexOf('system'), 'A touch drag changes the order')
  assert.equal(await mobile.locator('[data-dragging]').count(), 0, 'Touch release clears the dragging state')
  if (process.env.CORDISS_DASHBOARD_SCREENSHOT) await mobile.screenshot({ path: process.env.CORDISS_DASHBOARD_SCREENSHOT })
  await mobile.setViewportSize({ width: 320, height: 780 })
  await mobile.evaluate(() => localStorage.setItem('cordiss.locale', 'en'))
  await mobile.reload()
  const englishEdit = mobile.getByRole('button', { name: 'Edit dashboard' })
  await englishEdit.waitFor()
  const englishBox = await englishEdit.boundingBox()
  assert.ok(englishBox.x >= 0 && englishBox.x + englishBox.width <= 320 && englishBox.height >= 44,
    'The English edit button fits a narrow mobile viewport')
  await englishEdit.click()
  const englishDone = await mobile.getByRole('button', { name: 'Done editing' }).boundingBox()
  assert.ok(englishDone.x >= 0 && englishDone.x + englishDone.width <= 320)
  await mobileContext.close()
  await viewerContext.close()
  assert.deepEqual(errors, [])
})

test('the example requires an explicit dashboard scope and is removed with its SDK lifecycle', async t => {
  const manifest = JSON.parse(await readFile(join(example, 'cordiss.plugin.json'), 'utf8'))
  const plugin = (await import(pathToFileURL(join(example, 'browser.mjs')).href)).default
  let admitted = true
  const registry = await createBrowserRegistry({
    hostScopes: [{ id: 'dashboard.widgets', path: '/dashboard/widgets' }],
    hostContainers: [{ id: 'dashboard', scope: 'dashboard.widgets' }],
    authorizeHostScope: () => admitted,
  })
  t.after(() => registry.dispose())
  await assert.rejects(registry.mount(manifest, plugin, { permissions: ['device:read'], scopes: [] }), /scope was not granted/)
  const dispose = await registry.mount(manifest, plugin, { permissions: ['device:read'], scopes: ['dashboard.widgets'] })
  assert.deepEqual(registry.panels('host:dashboard', () => true).map(panel => panel.id), [`${pluginId}:load`])
  assert.deepEqual(registry.panels('host:dashboard', () => false), [])
  await dispose()
  assert.deepEqual(registry.panels('host:dashboard', () => true), [])
  admitted = false
  await assert.rejects(registry.mount(manifest, plugin, { permissions: ['device:read'], scopes: ['dashboard.widgets'] }), /scope was not granted/)
})
