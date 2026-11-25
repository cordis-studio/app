import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('dragging managed items to trash is recoverable and purge still requires confirmation', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-trash-drop-'))
  const local = join(dir, 'host-location'); await mkdir(local)
  await writeFile(join(local, 'fixture-host.bin'), 'host')
  const credentials = {
    admin: { username: 'drop-admin', password: 'fixture-admin-password' },
    noDelete: { username: 'drop-no-delete', password: 'fixture-nodelete-password' },
    deleteOnly: { username: 'drop-delete-only', password: 'fixture-delete-password' },
  }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const admin = await identity.bootstrapAdministrator({ ...credentials.admin, permissions: administratorPermissions })
  const { principal } = await identity.login(credentials.admin)
  const readerGroup = identity.createGroup(principal, { name: 'No delete', permissions: ['storage:access', 'storage:read', 'storage:write'] })
  const deleteGroup = identity.createGroup(principal, { name: 'Delete only', permissions: ['storage:access', 'storage:read', 'storage:delete'] })
  const noDelete = await identity.createSubject(principal, { ...credentials.noDelete, kind: 'user', groupIds: [readerGroup.id] })
  const deleteOnly = await identity.createSubject(principal, { ...credentials.deleteOnly, kind: 'user', groupIds: [deleteGroup.id] })
  identity.close()
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  const actor = id => ({ id, kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete'] })
  async function seed(id, name, data = 'data', parentId = null) {
    const bytes = Buffer.from(data)
    return runtime.storage.write(actor(id), 'user:' + id, { name, parentId, size: bytes.length, body: Readable.from([bytes]) })
  }
  const a = await seed(admin.id, 'fixture-a.bin', 'aaaa')
  const b = await seed(admin.id, 'fixture-b.bin', 'bbbb')
  const c = await seed(admin.id, 'fixture-c.bin', 'cccc')
  const failure = await seed(admin.id, 'fixture-failure.bin', 'fail')
  const failure2 = await seed(admin.id, 'fixture-failure-2.bin', 'fail2')
  const permanent = await seed(admin.id, 'permanent-file.bin', 'permanent')
  const permFolder = await runtime.storage.mkdir(actor(admin.id), 'user:' + admin.id, { name: 'permanent-folder' })
  const permChild = await seed(admin.id, 'permanent-child.bin', 'nested', permFolder.id)
  const permBatch1 = await seed(admin.id, 'permanent-batch-1.bin', 'one')
  const permBatch2 = await seed(admin.id, 'permanent-batch-2.bin', 'two')
  const permChanged = await seed(admin.id, 'permanent-changed.bin', 'changed')
  const permUnknown = await seed(admin.id, 'permanent-unknown.bin', 'unknown')
  const escDesktop = await seed(admin.id, 'permanent-escape-desktop.bin', 'keep-desktop')
  const escMobile = await seed(admin.id, 'permanent-escape-mobile.bin', 'keep-mobile')
  const folder = await runtime.storage.mkdir(actor(admin.id), 'user:' + admin.id, { name: 'fixture-folder' })
  const child = await seed(admin.id, 'fixture-child.bin', 'child', folder.id)
  const readonlyFile = await seed(noDelete.id, 'fixture-no-delete.bin')
  const deleteFile = await seed(deleteOnly.id, 'fixture-delete-only.bin')
  await runtime.close()
  const inventory = JSON.parse(await readFile(join(dir, 'storage/inventory.json'), 'utf8'))
  const blobFor = id => join(dir, 'storage/blobs', inventory.entries.find(entry => entry.id === id).blobId)
  const blobPath = blobFor(a.id)
  await access(blobPath)
  const remoteMethods = []
  const dav = createServer((request, response) => {
    remoteMethods.push(request.method)
    if (request.method !== 'PROPFIND') return response.writeHead(404).end()
    request.resume()
    response.writeHead(207, { 'Content-Type': 'application/xml' }).end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/fixture/remote.bin</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>4</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    </d:multistatus>`)
  })
  dav.listen(0, '127.0.0.1'); await once(dav, 'listening')
  let app, browser
  t.after(async () => {
    await browser?.close(); await app?.close(); await new Promise(done => dav.close(done)); await rm(dir, { recursive: true, force: true })
  })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [],
    hostFiles: [{ id: 'fixture-host', label: '主机样本', root: local, subjects: [admin.id], operations: ['download', 'move', 'delete'] }],
    externalStorage: [{ id: 'fixture-dav', label: '云盘样本', url: `http://127.0.0.1:${dav.address().port}/fixture/`, subjects: [admin.id] }],
  }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })

  async function login(account) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
    page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(account.username)
    await page.getByLabel('密码', { exact: true }).fill(account.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('#module-list').waitFor()
    return page
  }
  const page = await login(credentials.admin)
  const canvas = page.locator('.storage-canvas')
  const target = page.locator('#module-list').getByRole('link', { name: '回收站', exact: true })
  const entry = name => canvas.getByRole('button', { name, exact: true })
  const base = `/v1/plugins/storage/user/${admin.id}`
  const trashPath = base + '/trash'
  const trashRows = async () => (await (await page.request.get(origin + trashPath)).json()).entries
  const homeRows = async () => (await (await page.request.get(origin + base + '/entries')).json())
  let posts = 0, failNext = false
  await page.route('**/v1/plugins/storage/user/*/trash', async route => {
    if (route.request().method() !== 'POST') return route.continue()
    posts++
    if (failNext) { failNext = false; return route.fulfill({ status: 409, json: { error: 'conflict' } }) }
    return route.continue()
  })
  async function drag(name, ids) {
    const response = page.waitForResponse(result => new URL(result.url()).pathname === trashPath && result.request().method() === 'POST')
    await entry(name).dragTo(target)
    const result = await response
    assert.equal(result.status(), 201)
    assert.deepEqual(new Set(result.request().postDataJSON().ids), new Set(ids))
  }

  await entry('fixture-a.bin').waitFor()
  await drag('fixture-a.bin', [a.id])
  await entry('fixture-a.bin').waitFor({ state: 'detached' })
  assert.ok((await trashRows()).some(item => item.id === a.id))
  assert.ok(!(await homeRows()).some(item => item.id === a.id))
  await entry('fixture-folder').waitFor()
  await drag('fixture-folder', [folder.id])
  assert.ok((await trashRows()).some(item => item.id === folder.id))
  assert.equal((await page.request.get(origin + base + '/entries/' + child.id + '/content')).status(), 404)

  await target.click()
  const trashRegion = page.getByRole('region', { name: '回收站' })
  const trashEntry = name => trashRegion.getByRole('button', { name, exact: true })
  async function trashAction(name, action) {
    await trashEntry(name).click({ button: 'right' })
    await page.getByRole('dialog', { name: '更多 · ' + name }).getByRole('button', { name: action, exact: true }).click()
  }
  await trashAction('fixture-folder', '恢复')
  await trashEntry('fixture-folder').waitFor({ state: 'detached' })
  const childResponse = await page.request.get(origin + base + '/entries/' + child.id + '/content')
  assert.equal(childResponse.status(), 200)
  assert.equal(await childResponse.text(), 'child')
  const aRow = trashEntry('fixture-a.bin')
  await trashAction('fixture-a.bin', '恢复')
  await aRow.waitFor({ state: 'detached' })
  assert.equal(await (await page.request.get(origin + base + '/entries/' + a.id + '/content')).text(), 'aaaa')
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  await entry('fixture-a.bin').waitFor()
  await drag('fixture-a.bin', [a.id])
  await target.click()
  await aRow.waitFor()
  await trashAction('fixture-a.bin', '彻底删除')
  const confirmation = page.getByRole('dialog', { name: '彻底删除' })
  await confirmation.getByRole('button', { name: '取消' }).click()
  assert.ok((await trashRows()).some(item => item.id === a.id))
  await access(blobPath)
  await trashAction('fixture-a.bin', '彻底删除')
  const purged = page.waitForResponse(result => new URL(result.url()).pathname === trashPath + '/' + a.id && result.request().method() === 'DELETE')
  await confirmation.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.equal((await purged).status(), 204)
  await assert.rejects(access(blobPath), { code: 'ENOENT' })
  await aRow.waitFor({ state: 'detached' })
  assert.ok(!(await trashRows()).some(item => item.id === a.id))
  assert.equal((await page.request.post(origin + trashPath + '/' + a.id + '/restore', { headers: { Origin: origin }, data: {} })).status(), 404)
  assert.equal((await page.request.get(origin + base + '/entries/' + a.id + '/content')).status(), 404)

  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  await entry('fixture-b.bin').waitFor()
  await entry('fixture-b.bin').click()
  await entry('fixture-c.bin').click({ modifiers: ['Meta'] })
  await drag('fixture-b.bin', [b.id, c.id])
  await entry('fixture-b.bin').waitFor({ state: 'detached' })
  await entry('fixture-c.bin').waitFor({ state: 'detached' })
  assert.deepEqual(new Set((await trashRows()).map(item => item.id)), new Set([b.id, c.id]))

  await entry('fixture-failure.bin').waitFor()
  const beforeCopy = posts
  await page.keyboard.down('Alt')
  try { await entry('fixture-failure.bin').dragTo(target).catch(() => {}) } finally { await page.keyboard.up('Alt') }
  assert.equal(posts, beforeCopy)
  assert.ok((await homeRows()).some(item => item.id === failure.id))
  await entry('fixture-failure.bin').click()
  await entry('fixture-failure-2.bin').click({ modifiers: ['Meta'] })
  failNext = true
  const failureResponse = page.waitForResponse(result => new URL(result.url()).pathname === trashPath && result.request().method() === 'POST')
  await entry('fixture-failure.bin').dragTo(target)
  const failed = await failureResponse
  assert.equal(failed.status(), 409)
  assert.deepEqual(new Set(failed.request().postDataJSON().ids), new Set([failure.id, failure2.id]))
  await page.getByText('所选条目有重叠或正在使用，未移入任何条目。').waitFor()
  assert.ok((await homeRows()).some(item => item.id === failure.id))
  assert.ok((await homeRows()).some(item => item.id === failure2.id))
  assert.ok(!(await trashRows()).some(item => item.id === failure.id))
  assert.ok(!(await trashRows()).some(item => item.id === failure2.id))

  async function openPermanent(name, touch = false) {
    if (touch) {
      const pointer = { pointerType: 'touch', isPrimary: true, button: 0, pointerId: 11, clientX: 120, clientY: 250 }
      const target = await entry(name).elementHandle()
      await target.dispatchEvent('pointerdown', pointer)
      await page.getByRole('dialog', { name: '更多 · ' + name }).waitFor()
      await target.dispatchEvent('pointerup', pointer)
    } else await entry(name).click({ button: 'right' })
    const item = page.getByRole('dialog', { name: '更多 · ' + name })
    await item.getByRole('button', { name: '管理', exact: true }).click()
    await page.getByRole('dialog', { name: '管理' }).getByRole('button', { name: '彻底删除', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '彻底删除', exact: true })
    await dialog.getByText('删除后无法恢复。', { exact: false }).waitFor()
    await dialog.getByRole('button', { name: '彻底删除', exact: true }).waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].find(item => item.querySelector('h2')?.textContent === '彻底删除')
      return dialog && [...dialog.querySelectorAll('button')].some(button => button.textContent.trim() === '彻底删除' && !button.disabled)
    })
    return dialog
  }
  let commits = 0
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === base + '/permanent-delete/commit') commits++
  })
  let escapeDialog = await openPermanent('permanent-escape-desktop.bin')
  await escapeDialog.dispatchEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 229 })
  assert.equal(await escapeDialog.isVisible(), true)
  await page.keyboard.press('Escape')
  await escapeDialog.waitFor({ state: 'hidden', timeout: 2500 })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'permanent-escape-desktop.bin')
  assert.equal(commits, 0)
  assert.equal((await page.request.get(origin + base + '/entries/' + escDesktop.id + '/content')).status(), 200)
  let deleteDialog = await openPermanent('permanent-file.bin')
  await deleteDialog.getByRole('button', { name: '取消', exact: true }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'permanent-file.bin')
  assert.equal((await page.request.get(origin + base + '/entries/' + permanent.id + '/content')).status(), 200)
  await access(blobFor(permanent.id))
  deleteDialog = await openPermanent('permanent-file.bin')
  const deleteResult = page.waitForResponse(result => new URL(result.url()).pathname === base + '/permanent-delete/commit' && result.request().method() === 'POST')
  await deleteDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.deepEqual(await (await deleteResult).json(), { deleted: 1 })
  await entry('permanent-file.bin').waitFor({ state: 'detached' })
  assert.equal((await page.request.get(origin + base + '/entries/' + permanent.id + '/content')).status(), 404)
  assert.ok(!(await trashRows()).some(item => item.id === permanent.id))
  await assert.rejects(access(blobFor(permanent.id)), { code: 'ENOENT' })

  deleteDialog = await openPermanent('permanent-folder')
  const folderDeleted = page.waitForResponse(result => new URL(result.url()).pathname === base + '/permanent-delete/commit' && result.request().method() === 'POST')
  await deleteDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.deepEqual(await (await folderDeleted).json(), { deleted: 1 })
  await entry('permanent-folder').waitFor({ state: 'detached' })
  assert.equal((await page.request.get(origin + base + '/entries/' + permChild.id + '/content')).status(), 404)
  assert.ok(!(await trashRows()).some(item => item.id === permFolder.id))
  await assert.rejects(access(blobFor(permChild.id)), { code: 'ENOENT' })

  await entry('permanent-batch-1.bin').click()
  await entry('permanent-batch-2.bin').click({ modifiers: ['Meta'] })
  deleteDialog = await openPermanent('permanent-batch-1.bin')
  await deleteDialog.getByText('已选 2 项', { exact: false }).waitFor()
  const batchDeleted = page.waitForResponse(result => new URL(result.url()).pathname === base + '/permanent-delete/commit' && result.request().method() === 'POST')
  await deleteDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.deepEqual(await (await batchDeleted).json(), { deleted: 2 })
  await entry('permanent-batch-1.bin').waitFor({ state: 'detached' })
  await entry('permanent-batch-2.bin').waitFor({ state: 'detached' })
  assert.ok(!(await trashRows()).some(item => item.id === permBatch1.id || item.id === permBatch2.id))

  deleteDialog = await openPermanent('permanent-changed.bin')
  const renamed = await page.request.patch(origin + base + '/entries/' + permChanged.id, {
    headers: { Origin: origin }, data: { name: 'permanent-changed-renamed.bin' },
  })
  assert.equal(renamed.status(), 200)
  const conflict = page.waitForResponse(result => new URL(result.url()).pathname === base + '/permanent-delete/commit' && result.request().method() === 'POST')
  await deleteDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
  assert.equal((await conflict).status(), 409)
  await page.getByText('所选条目已发生变化，请重新确认。').first().waitFor()
  assert.equal((await page.request.get(origin + base + '/entries/' + permChanged.id + '/content')).status(), 200)
  assert.ok(!(await trashRows()).some(item => item.id === permChanged.id))
  await page.keyboard.press('Escape')

  let loseResponse = true, unknownSnapshot
  await page.route('**/permanent-delete/commit', async route => {
    if (!loseResponse) return route.continue()
    loseResponse = false
    unknownSnapshot = route.request().postDataJSON().snapshot
    const response = await route.fetch()
    assert.equal(response.status(), 200)
    await route.abort('failed')
  })
  deleteDialog = await openPermanent('permanent-unknown.bin')
  await deleteDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
  await page.getByText('无法确认操作结果，请先查看当前资源状态。').first().waitFor()
  const repeated = await page.request.post(origin + base + '/permanent-delete/commit', {
    headers: { Origin: origin }, data: { snapshot: unknownSnapshot },
  })
  assert.equal(repeated.status(), 409)
  assert.equal((await page.request.get(origin + base + '/entries/' + permUnknown.id + '/content')).status(), 404)
  assert.ok(!(await trashRows()).some(item => item.id === permUnknown.id))
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 390, height: 844 })
  await entry('permanent-escape-mobile.bin').waitFor()
  escapeDialog = await openPermanent('permanent-escape-mobile.bin', true)
  const commitsBeforeEscape = commits
  await page.keyboard.press('Escape')
  await escapeDialog.waitFor({ state: 'hidden', timeout: 2500 })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'permanent-escape-mobile.bin')
  assert.equal(commits, commitsBeforeEscape)
  assert.equal((await page.request.get(origin + base + '/entries/' + escMobile.id + '/content')).status(), 200)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1280, height: 850 })

  await entry('fixture-folder').dblclick()
  await entry('fixture-child.bin').waitFor()
  const movedToHome = page.waitForResponse(result => new URL(result.url()).pathname === base + '/transfer' && result.request().method() === 'POST')
  await entry('fixture-child.bin').dragTo(page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }))
  assert.equal((await movedToHome).status(), 200)
  assert.ok((await homeRows()).some(item => item.id === child.id))
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  await entry('fixture-failure.bin').waitFor()

  const beforeOutside = posts
  const outside = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.items.add(new File(['fixture'], 'outside.bin'))
    return data
  })
  await target.dispatchEvent('dragover', { dataTransfer: outside })
  await target.dispatchEvent('drop', { dataTransfer: outside })
  assert.equal(posts, beforeOutside)
  assert.equal(await target.getAttribute('data-file-drop-target'), null)
  await page.locator('#module-list').getByRole('link', { name: '主机样本', exact: true }).click()
  await entry('fixture-host.bin').waitFor()
  await entry('fixture-host.bin').dragTo(target).catch(() => {})
  assert.equal(posts, beforeOutside)
  assert.equal(await readFile(join(local, 'fixture-host.bin'), 'utf8'), 'host')
  await page.locator('#module-list').getByRole('link', { name: '云盘样本', exact: true }).click()
  await entry('remote.bin').waitFor()
  assert.equal(await entry('remote.bin').getAttribute('draggable'), 'false')
  await entry('remote.bin').dragTo(target).catch(() => {})
  assert.equal(posts, beforeOutside)
  assert.ok(remoteMethods.every(method => method === 'PROPFIND'))

  const noDeletePage = await login(credentials.noDelete)
  const noDeleteTarget = noDeletePage.locator('#module-list').getByRole('link', { name: '回收站', exact: true })
  await noDeletePage.locator('.storage-canvas').getByRole('button', { name: 'fixture-no-delete.bin' }).waitFor()
  await noDeletePage.locator('.storage-canvas').getByRole('button', { name: 'fixture-no-delete.bin' }).click({ button: 'right' })
  await noDeletePage.getByRole('dialog', { name: '更多 · fixture-no-delete.bin' }).getByRole('button', { name: '管理' }).click()
  assert.equal(await noDeletePage.getByRole('dialog', { name: '管理' }).getByRole('button', { name: '彻底删除', exact: true }).count(), 0)
  await noDeletePage.keyboard.press('Escape')
  await noDeletePage.keyboard.press('Escape')
  let deniedPosts = 0
  noDeletePage.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/trash')) deniedPosts++ })
  await noDeletePage.locator('.storage-canvas').getByRole('button', { name: 'fixture-no-delete.bin' }).dragTo(noDeleteTarget).catch(() => {})
  assert.equal(deniedPosts, 0)
  const denied = await noDeletePage.request.post(origin + `/v1/plugins/storage/user/${noDelete.id}/trash`, {
    headers: { Origin: origin }, data: { ids: [readonlyFile.id] },
  })
  assert.equal(denied.status(), 403)
  assert.equal((await noDeletePage.request.get(origin + `/v1/plugins/storage/user/${noDelete.id}/entries/${readonlyFile.id}/content`)).status(), 200)

  const deletePage = await login(credentials.deleteOnly)
  const deleteTarget = deletePage.locator('#module-list').getByRole('link', { name: '回收站', exact: true })
  const deleteEntry = deletePage.locator('.storage-canvas').getByRole('button', { name: 'fixture-delete-only.bin' })
  await deleteEntry.waitFor()
  const deleteOnlyFolder = deletePage.locator('#module-list').getByRole('link', { name: '文档', exact: true })
  await deleteOnlyFolder.waitFor()
  let unauthorizedTransfers = 0
  deletePage.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/transfer')) unauthorizedTransfers++
  })
  await deleteEntry.dragTo(deleteOnlyFolder).catch(() => {})
  assert.equal(unauthorizedTransfers, 0)
  const deletedOnly = deletePage.waitForResponse(result => new URL(result.url()).pathname === `/v1/plugins/storage/user/${deleteOnly.id}/trash` && result.request().method() === 'POST')
  await deleteEntry.dragTo(deleteTarget)
  assert.equal((await deletedOnly).status(), 201)
  assert.equal((await deletePage.request.get(origin + `/v1/plugins/storage/user/${deleteOnly.id}/entries/${deleteFile.id}/content`)).status(), 404)
})
