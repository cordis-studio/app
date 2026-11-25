import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { projectGoogleEntry } from '../plugins/external-storage/google-drive.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { openPluginState } from '../src/plugin-state.js'

const collection = '<d:resourcetype><d:collection/></d:resourcetype>'
const file = '<d:resourcetype/><d:getcontentlength>4</d:getcontentlength>'
const row = (href, properties) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
const xml = rows => `<d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`
const google = (id, name, mimeType, extras = {}) => ({ id, name, mimeType, capabilities: { canDownload: true }, ...extras })

test('remote locations use the shared read-only file workspace', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-remote-workspace-'))
  const admin = { username: 'remote-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'remote-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Viewers', permissions: ['storage:access', 'storage:read'] })
  await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()
  const pluginState = await openPluginState(dir)
  pluginState.forPlugin('external-storage').update(state => Object.assign(state, { version: 1, removed: [], overrides: [{
    id: 'gdrive-fixture', type: 'google-drive', label: 'Google 示例', subjects: [owner.id], revision: 1,
    google: { clientId: 'synthetic-client', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access',
      expiresAt: Date.now() + 3_600_000, grantId: 'synthetic-grant' },
  }] }))
  pluginState.close()

  const rawFirst = google('folder-a', '同名', 'application/vnd.google-apps.folder')
  const rawSecond = google('folder-b', '同名', 'application/vnd.google-apps.folder')
  const rawNative = google('native-id', '云端文档', 'application/vnd.google-apps.document')
  const rawShortcut = google('shortcut-id', '快捷方式', 'application/vnd.google-apps.shortcut')
  const rawChildA = google('child-a', '第一目录文件', 'application/octet-stream', { size: '4' })
  const rawChildB = google('child-b', '第二目录文件', 'application/octet-stream', { size: '4' })
  const first = projectGoogleEntry(rawFirst), second = projectGoogleEntry(rawSecond)
  const requestsToGoogle = []
  let failGoogleListing = false
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname !== 'www.googleapis.com') {
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Unexpected external network request')
      return originalFetch(input, options)
    }
    requestsToGoogle.push([options.method ?? 'GET', url.pathname])
    assert.equal(options.method ?? 'GET', 'GET')
    if (url.pathname === '/drive/v3/files') {
      if (failGoogleListing) return new Response(null, { status: 403 })
      const parent = url.searchParams.get('q')?.match(/^'([^']+)'/)?.[1]
      if (parent === 'root') return Response.json({ files: url.searchParams.has('pageToken') ? [] :
        [rawFirst, rawSecond, rawNative, rawShortcut], nextPageToken: 'next-page' })
      if (parent === 'folder-a') return Response.json({ files: [rawChildA] })
      if (parent === 'folder-b') return Response.json({ files: [rawChildB] })
    }
    if (url.pathname === '/drive/v3/files/native-id') return Response.json(rawNative)
    if (url.pathname === '/drive/v3/files/native-id/export') return new Response('synthetic pdf', { headers: { 'Content-Length': '13' } })
    return new Response(null, { status: 404 })
  }

  const requests = []
  const dav = createServer((request, response) => {
    requests.push([request.method, request.url])
    if (request.method === 'PROPFIND') {
      request.resume()
      const rows = request.url === '/vault/' ? [row('/vault/', collection), row('/vault/Folder/', collection),
        row('/vault/file.bin', file), row('/vault/.hidden', file)] : request.url === '/vault/Folder/' ?
        [row('/vault/Folder/', collection), row('/vault/Folder/inside.bin', file)] : []
      return response.writeHead(207, { 'Content-Type': 'application/xml' }).end(xml(rows))
    }
    if (request.method === 'GET' && ['/vault/file.bin', '/vault/Folder/inside.bin'].includes(request.url)) {
      return response.writeHead(200, { 'Content-Length': 4 }).end('test')
    }
    response.writeHead(404).end()
  })
  dav.listen(0, '127.0.0.1'); await once(dav, 'listening')
  let app, browser
  t.after(async () => {
    await browser?.close(); await app?.close(); await new Promise(done => dav.close(done))
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [],
    externalStorage: [{ id: 'fixture-dav', label: 'WebDAV 示例', url: `http://127.0.0.1:${dav.address().port}/vault/`, subjects: [owner.id] }],
  }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, acceptDownloads: true })
  const page = await context.newPage(); page.setDefaultTimeout(8000)

  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(admin.username)
  await page.getByLabel('密码', { exact: true }).fill(admin.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  const initialCanvas = page.locator('.storage-canvas')
  await initialCanvas.getByRole('button', { name: '云端文档', exact: true }).click({ button: 'right' })
  await page.getByRole('dialog', { name: '更多 · 云端文档' }).getByRole('button', { name: '保存到文件' }).click()
  await page.getByRole('dialog', { name: '保存到文件' }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: '保存到文件' }).waitFor({ state: 'hidden' })
  await page.locator('#module-list').getByRole('link', { name: 'WebDAV 示例', exact: true }).click()
  const banner = page.getByRole('banner'), main = page.getByRole('main')
  const canvas = page.locator('.storage-canvas')
  await canvas.getByRole('button', { name: 'file.bin', exact: true }).waitFor()
  assert.equal(await banner.locator('.storage-toolbar').count(), 1)
  assert.equal(await main.locator('.storage-location').count(), 0)
  assert.equal(await canvas.locator('.storage-file-grid').count(), 1)
  assert.equal(await canvas.getByRole('button', { name: '.hidden', exact: true }).count(), 0)
  await banner.getByRole('button', { name: '列表视图' }).click()
  assert.equal(await canvas.locator('table').count(), 1)
  await banner.getByRole('button', { name: '文件夹操作' }).click()
  await page.getByRole('radio', { name: '大小', exact: true }).check()
  await page.waitForURL(/sort=size/)
  await page.keyboard.press('Escape')
  await banner.getByRole('button', { name: '搜索文件' }).click()
  await page.getByRole('searchbox', { name: '搜索文件' }).fill('file')
  await page.waitForURL(/q=file/)
  assert.equal(await canvas.getByRole('button', { name: 'Folder', exact: true }).count(), 0)
  await page.reload()
  assert.equal(await page.getByRole('searchbox', { name: '搜索文件' }).inputValue(), 'file')
  assert.equal(await canvas.getByRole('button', { name: 'Folder', exact: true }).count(), 0)
  await page.getByRole('button', { name: '清除搜索' }).click()
  await page.keyboard.press('Escape')
  await canvas.getByRole('button', { name: 'file.bin', exact: true }).click({ button: 'right' })
  const fileMenu = page.getByRole('dialog', { name: '更多 · file.bin' })
  await fileMenu.getByRole('button', { name: '下载', exact: true }).waitFor()
  assert.equal(await fileMenu.getByRole('button', { name: '重命名' }).count(), 0)
  assert.equal(await fileMenu.getByRole('button', { name: '移动到' }).count(), 0)
  const downloadPromise = page.waitForEvent('download')
  await fileMenu.getByRole('button', { name: '下载', exact: true }).click()
  assert.equal((await downloadPromise).suggestedFilename(), 'file.bin')
  await canvas.getByRole('button', { name: 'file.bin', exact: true }).click({ button: 'right' })
  await fileMenu.getByRole('button', { name: '保存到文件' }).click()
  const saveDialog = page.getByRole('dialog', { name: '保存到文件' })
  await saveDialog.getByRole('button', { name: '保存到文件', exact: true }).click()
  await page.waitForFunction(async ownerId => {
    const response = await fetch(`/v1/plugins/storage/user/${ownerId}/entries`)
    const rows = await response.json()
    return Array.isArray(rows) && rows.some(item => item.name === 'file.bin')
  }, owner.id)
  await canvas.getByRole('button', { name: 'Folder', exact: true }).dblclick()
  await canvas.getByRole('button', { name: 'inside.bin', exact: true }).waitFor()
  await banner.getByRole('button', { name: '上一级' }).click()
  await canvas.getByRole('button', { name: 'file.bin', exact: true }).waitFor()

  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await canvas.getByRole('button', { name: '云端文档', exact: true }).waitFor()
  await main.getByText('此目录仅显示前 500 项。').waitFor()
  assert.equal(await banner.locator('.storage-toolbar').count(), 1)
  assert.equal(await banner.locator('.storage-breadcrumbs').getByText('Google 示例').count(), 1)
  assert.equal(await main.locator('.storage-location').count(), 0)
  const same = canvas.getByRole('button', { name: '同名', exact: true })
  assert.equal(await same.count(), 2)
  failGoogleListing = true
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await main.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await same.count(), 0, 'A failed remote reauthorization must not leave old file names visible')
  failGoogleListing = false
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await canvas.getByRole('button', { name: '云端文档', exact: true }).waitFor()
  await same.nth(0).focus()
  await page.keyboard.press('Shift+F10')
  await page.getByRole('dialog', { name: '更多 · 同名' }).getByRole('button', { name: '打开' }).waitFor()
  await page.keyboard.press('Escape')
  await same.nth(0).click()
  await same.nth(1).click({ modifiers: ['Meta'] })
  const selection = page.getByRole('group', { name: '选择文件' })
  await selection.getByText('已选 2 项').waitFor()
  assert.equal(await selection.getByRole('button', { name: '批量移到回收站' }).count(), 0)
  await selection.getByRole('button', { name: '取消选择' }).click()
  await banner.locator('.storage-path-target').dblclick()
  await banner.getByRole('textbox', { name: '编辑路径' }).fill('/同名')
  await banner.getByRole('textbox', { name: '编辑路径' }).press('Enter')
  await banner.getByRole('alert').getByText('有多个同名文件夹，请从列表选择。').waitFor()
  await banner.getByRole('textbox', { name: '编辑路径' }).press('Escape')
  await same.nth(1).dblclick()
  await canvas.getByRole('button', { name: '第二目录文件', exact: true }).waitFor()
  assert.ok(page.url().includes(second.pathSegment))
  const secondUrl = page.url()
  await page.reload()
  await canvas.getByRole('button', { name: '第二目录文件', exact: true }).waitFor()
  await page.goBack(); await canvas.getByRole('button', { name: '云端文档', exact: true }).waitFor()
  await page.goForward(); await canvas.getByRole('button', { name: '第二目录文件', exact: true }).waitFor()
  assert.equal(page.url(), secondUrl)
  await banner.getByRole('button', { name: '上一级' }).click()
  await canvas.getByRole('button', { name: '云端文档', exact: true }).waitFor()
  await banner.getByRole('button', { name: '列表视图' }).click()
  const nativeRow = canvas.getByRole('row').filter({ has: page.getByRole('button', { name: '云端文档', exact: true }) })
  assert.equal(await nativeRow.getByText('—', { exact: true }).count(), 2)
  await canvas.getByRole('button', { name: '云端文档', exact: true }).click({ button: 'right' })
  const nativeMenu = page.getByRole('dialog', { name: '更多 · 云端文档' })
  await nativeMenu.getByRole('button', { name: '保存到文件' }).click()
  await page.getByRole('dialog', { name: '保存到文件' }).getByText('云端文档', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: '保存到文件' }).waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '云端文档')
  await canvas.getByRole('button', { name: '云端文档', exact: true }).click({ button: 'right' })
  const googleDownload = page.waitForEvent('download')
  await nativeMenu.getByRole('button', { name: '下载', exact: true }).click()
  const savedGoogleFile = await googleDownload
  assert.equal(savedGoogleFile.suggestedFilename(), '云端文档.pdf')
  assert.ok(await savedGoogleFile.path())
  await canvas.getByRole('button', { name: '快捷方式', exact: true }).click({ button: 'right' })
  const shortcutMenu = page.getByRole('dialog', { name: '更多 · 快捷方式' })
  await shortcutMenu.waitFor()
  assert.equal(await shortcutMenu.getByRole('button', { name: '下载', exact: true }).count(), 0)
  assert.equal(await shortcutMenu.getByRole('button', { name: '保存到文件' }).count(), 0)
  await page.keyboard.press('Escape')
  await shortcutMenu.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 390, height: 844 })
  await canvas.focus()
  await page.keyboard.press('Escape')
  await banner.getByRole('button', { name: '文件夹操作' }).click()
  await page.getByRole('dialog', { name: '文件夹操作' }).getByRole('button', { name: '选择文件', exact: true }).click()
  await selection.getByText('已选 0 项').waitFor()
  await canvas.getByRole('button', { name: '云端文档', exact: true }).click()
  await canvas.getByRole('button', { name: '快捷方式', exact: true }).click()
  await selection.getByText('已选 2 项').waitFor()
  assert.equal(await selection.getByRole('button', { name: '批量移到回收站' }).count(), 0)
  await selection.getByRole('button', { name: '取消选择' }).click()
  await canvas.getByRole('button', { name: '云端文档', exact: true }).dispatchEvent('pointerdown', {
    pointerType: 'touch', isPrimary: true, button: 0, pointerId: 8, clientX: 120, clientY: 250,
  })
  await page.getByRole('dialog', { name: '更多 · 云端文档' }).getByRole('button', { name: '保存到文件' }).waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.ok(requests.every(([method]) => ['PROPFIND', 'GET'].includes(method)))
  assert.ok(requestsToGoogle.length > 0 && requestsToGoogle.every(([method]) => method === 'GET'))

  const other = await browser.newPage()
  await other.goto(origin + '/app/plugins/storage')
  await other.getByLabel('用户名', { exact: true }).fill(viewer.username)
  await other.getByLabel('密码', { exact: true }).fill(viewer.password)
  await other.getByRole('button', { name: '登录', exact: true }).click()
  await other.locator('#module-list').waitFor()
  assert.equal((await other.request.get(origin + '/v1/plugins/external-storage/listing?source=fixture-dav')).status(), 404)
  assert.equal((await other.request.get(origin + '/v1/plugins/external-storage/listing?source=gdrive-fixture')).status(), 404)
})
