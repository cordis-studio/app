import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('recent and trash use shared file workspace with authorized source semantics', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-special-roots-'))
  const admin = { username: 'special-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'special-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Read only', permissions: ['storage:access', 'storage:read'] })
  const other = await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  const actor = id => ({ id, kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete'] })
  async function file(id, name, parentId = null) {
    const bytes = Buffer.from('fixture')
    return runtime.storage.write(actor(id), 'user:' + id, { name, parentId, size: bytes.length, body: Readable.from([bytes]) })
  }
  const folder = await runtime.storage.mkdir(actor(owner.id), 'user:' + owner.id, { name: '资料' })
  const recent = await file(owner.id, '近期文档.txt', folder.id)
  const rootFile = await file(owner.id, '主目录文件.txt')
  const restoring = await file(owner.id, '恢复文件.txt')
  const purging = await file(owner.id, '彻删文件.txt')
  const conflict = await file(owner.id, '冲突文件.txt')
  const bulkA = await file(owner.id, '批量甲.txt')
  const bulkB = await file(owner.id, '批量乙.txt')
  const bulkConflictA = await file(owner.id, '批量冲突甲.txt')
  const bulkConflictB = await file(owner.id, '批量冲突乙.txt')
  const touchItem = await file(owner.id, '触屏项目.txt')
  const noAccess = await file(other.id, '只读回收项.txt')
  for (const entry of [restoring, purging, conflict, bulkA, bulkB, bulkConflictA, bulkConflictB, touchItem]) await runtime.storage.moveToTrash(actor(owner.id), 'user:' + owner.id, entry.id)
  await runtime.storage.moveToTrash(actor(other.id), 'user:' + other.id, noAccess.id)
  await file(owner.id, '冲突文件.txt')
  await file(owner.id, '批量冲突甲.txt')
  await runtime.close()
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  let denyRecentReads = false
  let denyRecentContent = false
  await page.route('**/v1/plugins/storage/user/*/entries*', route => {
    if (denyRecentReads && route.request().method() === 'GET' && new URL(route.request().url()).pathname.endsWith('/entries')) {
      return route.fulfill({ status: 403, json: { error: 'forbidden' } })
    }
    return route.continue()
  })
  await page.route('**/v1/plugins/storage/user/*/entries/' + recent.id + '/content', route => denyRecentContent
    ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.continue())
  const records = [
    { trail: [{ id: folder.id, name: '旧名称' }], file: { id: recent.id, name: '旧文件名' }, visitedAt: Date.now() },
    { trail: [{ id: folder.id, name: '旧名称' }], visitedAt: Date.now() - 1000 },
    { trail: [], file: { id: rootFile.id, name: rootFile.name }, visitedAt: Date.now() - 2000 },
    { trail: [], file: { id: randomUUID(), name: '不存在.txt' }, visitedAt: Date.now() - 3000 },
  ]
  await page.addInitScript(({ id, items }) => localStorage.setItem('cordiss.storage.recent-folders.' + encodeURIComponent(id), JSON.stringify(items)), { id: owner.id, items: records })
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const sidebar = page.locator('#module-list'), banner = page.getByRole('banner'), main = page.getByRole('main')
  await sidebar.getByRole('link', { name: '最近访问', exact: true }).click()
  const canvas = page.locator('.storage-canvas')
  await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).waitFor()
  assert.equal(await canvas.getByRole('button', { name: '不存在.txt', exact: true }).count(), 0)
  assert.equal(await canvas.getByRole('button', { name: '旧文件名', exact: true }).count(), 0)
  assert.equal(await banner.locator('.storage-toolbar').count(), 1)
  assert.equal(await main.locator('.storage-location').count(), 0)
  assert.equal(await banner.locator('.storage-breadcrumbs').getByText('最近访问').count(), 1)
  await banner.getByRole('button', { name: '列表视图' }).click()
  const recentRow = canvas.getByRole('row').filter({ has: page.getByRole('button', { name: '近期文档.txt', exact: true }) })
  assert.ok((await recentRow.innerText()).includes('Home / 资料'))
  assert.equal(await recentRow.locator('time').getAttribute('datetime'), new Date(records[0].visitedAt).toISOString())
  await banner.getByRole('button', { name: '文件夹操作' }).click()
  await page.getByRole('radio', { name: '访问时间', exact: true }).check()
  await page.getByRole('radio', { name: '降序', exact: true }).check()
  await page.keyboard.press('Escape')
  assert.ok((await canvas.getByRole('row').nth(1).innerText()).includes('近期文档.txt'))
  await banner.getByRole('button', { name: '搜索文件' }).click()
  await page.getByRole('searchbox', { name: '搜索文件' }).fill('近期')
  assert.equal(await canvas.getByRole('button', { name: '主目录文件.txt', exact: true }).count(), 0)
  await page.getByRole('button', { name: '清除搜索' }).click()
  await page.keyboard.press('Escape')
  denyRecentReads = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await canvas.getByRole('alert').waitFor()
  assert.equal(await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).count(), 0)
  denyRecentReads = false
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).waitFor()
  const recentStorageKey = 'cordiss.storage.recent-folders.' + encodeURIComponent(owner.id)
  const visitsBeforeDeniedDownload = await page.evaluate(key => localStorage.getItem(key), recentStorageKey)
  let emittedDownloads = 0
  page.on('download', () => { emittedDownloads++ })
  denyRecentContent = true
  await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).click({ button: 'right' })
  const deniedRecentMenu = page.getByRole('dialog', { name: '更多 · 近期文档.txt' })
  const deniedContent = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/entries/' + recent.id + '/content'))
  await deniedRecentMenu.getByRole('button', { name: '下载', exact: true }).click()
  assert.equal((await deniedContent).status(), 403)
  await page.getByRole('alert').getByText('暂不可用').waitFor()
  assert.equal(emittedDownloads, 0)
  assert.equal(await page.evaluate(key => localStorage.getItem(key), recentStorageKey), visitsBeforeDeniedDownload)
  denyRecentContent = false
  await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).click({ button: 'right' })
  const recentMenu = page.getByRole('dialog', { name: '更多 · 近期文档.txt' })
  const recentDownload = page.waitForEvent('download')
  await recentMenu.getByRole('button', { name: '下载', exact: true }).click()
  const downloadedRecent = await recentDownload
  assert.equal(downloadedRecent.suggestedFilename(), '近期文档.txt')
  assert.ok(await downloadedRecent.path())
  await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).dblclick()
  await page.getByRole('dialog', { name: '文件信息' }).waitFor()
  await page.getByRole('dialog', { name: '文件信息' }).getByRole('button', { name: '关闭' }).click()
  await page.goBack()
  await canvas.getByRole('button', { name: '主目录文件.txt', exact: true }).waitFor()
  await page.goForward()
  await page.getByRole('dialog', { name: '文件信息' }).waitFor()
  await page.getByRole('dialog', { name: '文件信息' }).getByRole('button', { name: '关闭' }).click()
  await sidebar.getByRole('link', { name: '最近访问', exact: true }).click()
  await canvas.getByRole('button', { name: '资料', exact: true }).dblclick()
  await page.waitForURL(url => decodeURIComponent(url.pathname).endsWith('/资料'))
  await canvas.getByRole('button', { name: '近期文档.txt', exact: true }).waitFor()
  assert.ok(page.url().includes(encodeURIComponent('资料')))

  await sidebar.getByRole('link', { name: '回收站', exact: true }).click()
  await canvas.getByRole('button', { name: '恢复文件.txt', exact: true }).waitFor()
  assert.equal(await banner.locator('.storage-toolbar').count(), 1)
  assert.equal(await main.locator('.storage-location').count(), 0)
  assert.equal(await banner.locator('.storage-breadcrumbs').getByText('回收站').count(), 1)
  await banner.getByRole('button', { name: '图标视图' }).click()
  assert.equal(await canvas.locator('.storage-file-grid').count(), 1)
  const trash = `/v1/plugins/storage/user/${owner.id}/trash`
  let trashContentRequests = 0
  page.on('request', request => {
    if ([restoring.id, purging.id, conflict.id, bulkA.id, bulkB.id, bulkConflictA.id, bulkConflictB.id, touchItem.id]
      .some(id => new URL(request.url()).pathname.endsWith('/entries/' + id + '/content'))) trashContentRequests++
  })
  const item = name => canvas.getByRole('button', { name, exact: true })
  async function menu(name) {
    await item(name).click({ button: 'right' })
    const result = page.getByRole('dialog', { name: '更多 · ' + name })
    await result.waitFor()
    return result
  }
  await item('恢复文件.txt').focus()
  await page.keyboard.press('Shift+F10')
  await page.getByRole('dialog', { name: '更多 · 恢复文件.txt' }).waitFor()
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '恢复文件.txt')
  let actions = await menu('恢复文件.txt')
  assert.equal(await actions.getByRole('button', { name: '下载' }).count(), 0)
  assert.equal(await actions.getByRole('button', { name: '移动到回收站' }).count(), 0)
  let failRestore = true
  await page.route('**' + trash + '/' + restoring.id + '/restore', route => {
    if (failRestore && route.request().method() === 'POST') {
      failRestore = false
      return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    }
    return route.continue()
  })
  const failedRestore = page.waitForResponse(response => new URL(response.url()).pathname === trash + '/' + restoring.id + '/restore')
  const rereadAfterRestore = page.waitForResponse(response => new URL(response.url()).pathname === trash && response.request().method() === 'GET')
  await actions.getByRole('button', { name: '恢复', exact: true }).click()
  assert.equal((await failedRestore).status(), 503)
  assert.equal((await rereadAfterRestore).status(), 200)
  await page.getByRole('alert').getByText('无法确认操作结果，请先查看当前资源状态。').waitFor()
  await item('恢复文件.txt').waitFor()
  actions = await menu('恢复文件.txt')
  const restored = page.waitForResponse(response => new URL(response.url()).pathname === trash + '/' + restoring.id + '/restore')
  await actions.getByRole('button', { name: '恢复', exact: true }).click()
  assert.equal((await restored).status(), 200)
  await item('恢复文件.txt').waitFor({ state: 'detached' })

  actions = await menu('冲突文件.txt')
  await actions.getByRole('button', { name: '恢复', exact: true }).click()
  const rename = page.getByRole('dialog', { name: '重命名后恢复' })
  await rename.waitFor()
  await rename.getByLabel('名称').dispatchEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 229 })
  assert.equal(await rename.isVisible(), true)
  await page.keyboard.press('Escape')
  await rename.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '冲突文件.txt')
  await item('冲突文件.txt').waitFor()
  actions = await menu('冲突文件.txt')
  await actions.getByRole('button', { name: '恢复', exact: true }).click()
  await rename.getByLabel('名称').fill('冲突文件-恢复.txt')
  await rename.getByRole('button', { name: '恢复', exact: true }).click()
  await item('冲突文件.txt').waitFor({ state: 'detached' })

  actions = await menu('彻删文件.txt')
  await actions.getByRole('button', { name: '彻底删除', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '彻底删除' })
  await confirm.waitFor()
  await page.keyboard.press('Escape')
  await confirm.waitFor({ state: 'hidden' })
  await item('彻删文件.txt').waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '彻删文件.txt')
  actions = await menu('彻删文件.txt')
  await actions.getByRole('button', { name: '彻底删除', exact: true }).click()
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  await item('彻删文件.txt').waitFor()
  actions = await menu('彻删文件.txt')
  await actions.getByRole('button', { name: '彻底删除', exact: true }).click()
  let failPurge = true
  await page.route('**' + trash + '/' + purging.id, route => {
    if (failPurge && route.request().method() === 'DELETE') {
      failPurge = false
      return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    }
    return route.continue()
  })
  const failedPurge = page.waitForResponse(response => new URL(response.url()).pathname === trash + '/' + purging.id && response.request().method() === 'DELETE')
  const rereadAfterPurge = page.waitForResponse(response => new URL(response.url()).pathname === trash && response.request().method() === 'GET')
  await confirm.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.equal((await failedPurge).status(), 503)
  assert.equal((await rereadAfterPurge).status(), 200)
  await confirm.getByRole('alert').getByText('无法确认操作结果，请先查看当前资源状态。').waitFor()
  assert.ok((await (await page.request.get(origin + trash)).json()).entries.some(entry => entry.id === purging.id))
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  actions = await menu('彻删文件.txt')
  await actions.getByRole('button', { name: '彻底删除', exact: true }).click()
  const deleted = page.waitForResponse(response => new URL(response.url()).pathname === trash + '/' + purging.id && response.request().method() === 'DELETE')
  await confirm.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.equal((await deleted).status(), 204)
  assert.equal((await page.request.post(origin + trash + '/' + purging.id + '/restore', { headers: { Origin: origin }, data: {} })).status(), 404)
  await item('彻删文件.txt').waitFor({ state: 'detached' })

  await item('批量甲.txt').click()
  await item('批量乙.txt').click({ modifiers: ['Meta'] })
  const selection = page.getByRole('group', { name: '选择文件' })
  await selection.getByText('已选 2 项').waitFor()
  await selection.getByRole('button', { name: '批量恢复' }).click()
  const batch = page.getByRole('dialog', { name: '批量恢复' })
  const batchResult = page.waitForResponse(response => new URL(response.url()).pathname === trash + '/restore' && response.request().method() === 'POST')
  await batch.getByRole('button', { name: '批量恢复', exact: true }).click()
  assert.equal((await batchResult).status(), 200)
  await item('批量冲突甲.txt').click()
  await item('批量冲突乙.txt').click({ modifiers: ['Meta'] })
  await selection.getByText('已选 2 项').waitFor()
  await selection.getByRole('button', { name: '批量恢复' }).click()
  const conflicted = page.waitForResponse(response => new URL(response.url()).pathname === trash + '/restore' && response.request().method() === 'POST')
  await batch.getByRole('button', { name: '批量恢复', exact: true }).click()
  assert.equal((await conflicted).status(), 409)
  await batch.getByText('有同名条目，未恢复任何条目。可单独恢复冲突条目并改名。').waitFor()
  await batch.getByRole('button', { name: '取消' }).click()
  await item('批量冲突甲.txt').waitFor()
  await item('批量冲突乙.txt').waitFor()
  await selection.getByRole('button', { name: '取消选择' }).click()
  assert.equal(trashContentRequests, 0)

  await page.setViewportSize({ width: 390, height: 844 })
  await banner.getByRole('button', { name: '文件夹操作' }).click()
  await page.getByRole('dialog', { name: '文件夹操作' }).getByRole('button', { name: '选择文件', exact: true }).click()
  await item('批量冲突甲.txt').click()
  await item('触屏项目.txt').click()
  await selection.getByText('已选 2 项').waitFor()
  await selection.getByRole('button', { name: '取消选择' }).click()
  await item('触屏项目.txt').dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true, button: 0,
    pointerId: 8, clientX: 120, clientY: 250 })
  const touchMenu = page.getByRole('dialog', { name: '更多 · 触屏项目.txt' })
  await touchMenu.getByRole('button', { name: '恢复', exact: true }).waitFor()
  assert.equal(await touchMenu.getByRole('button', { name: '下载' }).count(), 0)
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const reader = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  await reader.goto(origin + '/app/plugins/storage/trash')
  await reader.getByLabel('用户名', { exact: true }).fill(viewer.username)
  await reader.getByLabel('密码', { exact: true }).fill(viewer.password)
  await reader.getByRole('button', { name: '登录', exact: true }).click()
  const viewerItem = reader.locator('.storage-canvas').getByRole('button', { name: '只读回收项.txt', exact: true })
  await viewerItem.waitFor()
  await viewerItem.click({ button: 'right' })
  assert.equal(await reader.getByRole('dialog', { name: '更多 · 只读回收项.txt' }).count(), 0)
  assert.equal((await reader.request.delete(origin + `/v1/plugins/storage/user/${other.id}/trash/${noAccess.id}`, { headers: { Origin: origin } })).status(), 403)
  assert.equal((await reader.request.get(origin + trash)).status(), 403)
})
