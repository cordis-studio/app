import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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

test('empty Trash confirms the complete server snapshot and handles change, cancellation and uncertain outcomes', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-empty-trash-ui-'))
  const admin = { username: 'empty-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'empty-viewer', password: 'fixture-viewer-password' }
  const revoked = { username: 'empty-revoked', password: 'fixture-revoked-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Read only', permissions: ['storage:access', 'storage:read'] })
  const other = await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  const deleteGroup = identity.createGroup(principal, { name: 'Can delete', permissions: ['storage:access', 'storage:read', 'storage:delete'] })
  const third = await identity.createSubject(principal, { ...revoked, kind: 'user', groupIds: [deleteGroup.id] })
  identity.close()
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  const actor = id => ({ id, kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete'] })
  const items = []
  for (let i = 0; i < 104; i++) items.push(await runtime.storage.mkdir(actor(owner.id), 'user:' + owner.id,
    { name: 'fixture-' + String(i).padStart(3, '0') }))
  const bytes = Buffer.from('synthetic')
  const trashedFile = await runtime.storage.write(actor(owner.id), 'user:' + owner.id, {
    name: 'fixture-file.bin', size: bytes.length, body: Readable.from([bytes]),
  })
  items.push(trashedFile)
  const keep = await runtime.storage.write(actor(owner.id), 'user:' + owner.id, {
    name: 'keep.bin', size: bytes.length, body: Readable.from([bytes]),
  })
  await runtime.storage.moveManyToTrash(actor(owner.id), 'user:' + owner.id, items.slice(0, 100).map(item => item.id))
  await runtime.storage.moveManyToTrash(actor(owner.id), 'user:' + owner.id, items.slice(100).map(item => item.id))
  const viewerTrash = await runtime.storage.mkdir(actor(other.id), 'user:' + other.id, { name: 'viewer-item' })
  await runtime.storage.moveToTrash(actor(other.id), 'user:' + other.id, viewerTrash.id)
  const revokedTrash = await runtime.storage.mkdir(actor(third.id), 'user:' + third.id, { name: 'revoked-item' })
  await runtime.storage.moveToTrash(actor(third.id), 'user:' + third.id, revokedTrash.id)
  await runtime.close()

  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function login(account) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, hasTouch: true })
    page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage/trash')
    await page.getByLabel('用户名', { exact: true }).fill(account.username)
    await page.getByLabel('密码', { exact: true }).fill(account.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.storage-canvas').waitFor()
    return page
  }
  const page = await login(admin)
  const banner = page.getByRole('banner'), canvas = page.locator('.storage-canvas')
  const clear = banner.getByRole('button', { name: '清空回收站', exact: true })
  await clear.waitFor()
  await page.waitForFunction(() => !document.querySelector('header button[aria-label="清空回收站"]')?.disabled)
  const base = `/v1/plugins/storage/user/${owner.id}`, trash = base + '/trash', empty = trash + '/empty'
  const trashRows = async () => (await (await page.request.get(origin + trash)).json()).entries
  const dialog = page.getByRole('dialog', { name: '清空回收站' })
  const snapshotList = dialog.getByRole('list', { name: '回收站' })
  async function start(count, touch = false) {
    const prepared = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/prepare')
    if (touch) await clear.tap()
    else await clear.click()
    const response = await prepared
    assert.equal(response.status(), 200)
    const body = await response.json()
    assert.equal(body.count, count)
    await dialog.getByText(`将彻底删除回收站中的全部 ${count} 项，且无法恢复。`).waitFor()
  }
  async function restore(id) {
    const response = await page.request.post(origin + trash + '/' + id + '/restore', { headers: { Origin: origin }, data: {} })
    assert.equal(response.status(), 200)
  }
  await banner.getByRole('button', { name: '搜索回收站' }).click()
  await page.getByRole('searchbox', { name: '搜索回收站' }).fill('fixture-000')
  await page.waitForURL(/q=fixture-000/)
  assert.equal(await canvas.getByRole('button', { name: 'fixture-000', exact: true }).count(), 1)
  await start(105)
  assert.equal(await snapshotList.locator('li').count(), 100)
  assert.ok((await snapshotList.locator('li').allTextContents()).some(text => !text.includes('fixture-000')))
  assert.equal(await dialog.getByRole('button', { name: '上一页' }).isDisabled(), true)
  await dialog.getByRole('button', { name: '下一页' }).click()
  await dialog.getByText('101–105 / 105').waitFor()
  assert.equal(await snapshotList.locator('li').count(), 5)
  await dialog.getByRole('button', { name: '上一页' }).click()
  await dialog.getByText('1–100 / 105').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.equal(Math.round((await dialog.getByRole('button', { name: '下一页' }).boundingBox()).height), 44)
  await snapshotList.locator('li').last().scrollIntoViewIfNeeded()
  await page.setViewportSize({ width: 1280, height: 850 })

  await restore(items[0].id)
  const stalePage = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/page')
  await dialog.getByRole('button', { name: '下一页' }).click()
  assert.equal((await stalePage).status(), 409)
  await page.getByText('回收站内容已变化，请重新确认。').waitFor()
  assert.equal((await trashRows()).length, 104)
  await page.waitForFunction(() => !document.querySelector('header button[aria-label="清空回收站"]')?.disabled)
  await start(104)
  await restore(items[1].id)
  const staleCommit = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/commit')
  await dialog.getByRole('button', { name: '清空回收站', exact: true }).click()
  assert.equal((await staleCommit).status(), 409)
  await page.getByText('回收站内容已变化，请重新确认。').waitFor()
  assert.equal((await trashRows()).length, 103)

  await page.waitForFunction(() => !document.querySelector('header button[aria-label="清空回收站"]')?.disabled)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(Math.round((await clear.boundingBox()).height), 44)
  await start(103, true)
  const cancelled = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/cancel')
  await page.keyboard.press('Escape')
  assert.equal((await cancelled).status(), 200)
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '清空回收站')
  assert.equal((await trashRows()).length, 103)
  await start(103, true)
  const touchCancelled = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/cancel')
  await dialog.getByRole('button', { name: '取消', exact: true }).tap()
  assert.equal((await touchCancelled).status(), 200)
  await dialog.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1280, height: 850 })

  let forbid = true, mismatch = true, loseResponse = false
  await page.route('**' + empty + '/commit', async route => {
    if (forbid) { forbid = false; return route.fulfill({ status: 403, json: { error: 'forbidden' } }) }
    if (mismatch) { mismatch = false; return route.fulfill({ status: 200, json: { deleted: 0 } }) }
    if (loseResponse) { await route.fetch(); return route.abort('failed') }
    return route.continue()
  })
  await start(103)
  const forbidden = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/commit')
  await dialog.getByRole('button', { name: '清空回收站', exact: true }).click()
  assert.equal((await forbidden).status(), 403)
  await page.getByRole('alert').getByText('操作失败，请重试。').waitFor()
  assert.equal((await trashRows()).length, 103)
  await start(103)
  await dialog.getByRole('button', { name: '清空回收站', exact: true }).click()
  await page.getByRole('alert').getByText('无法确认操作结果，请先查看当前资源状态。').waitFor()
  assert.equal((await trashRows()).length, 103)
  await start(103)
  loseResponse = true
  await dialog.getByRole('button', { name: '清空回收站', exact: true }).click()
  await page.getByRole('alert').getByText('无法确认操作结果，请先查看当前资源状态。').waitFor()
  await page.waitForFunction(() => document.querySelector('header button[aria-label="清空回收站"]')?.disabled)
  assert.equal((await trashRows()).length, 0)
  assert.equal((await page.request.get(origin + base + '/entries/' + trashedFile.id + '/content')).status(), 404)
  assert.equal((await page.request.get(origin + base + '/entries/' + keep.id + '/content')).status(), 200)
  assert.equal((await page.request.get(origin + `/v1/plugins/storage/user/${other.id}/trash`)).status(), 403)

  loseResponse = false
  const created = await page.request.post(origin + base + '/entries', { headers: { Origin: origin }, data: { name: 'fixture-new' } })
  assert.equal(created.status(), 201)
  const item = await created.json()
  assert.equal((await page.request.post(origin + trash, { headers: { Origin: origin }, data: { id: item.id } })).status(), 201)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForFunction(() => !document.querySelector('header button[aria-label="清空回收站"]')?.disabled)
  assert.equal(await canvas.getByRole('button', { name: 'fixture-new', exact: true }).count(), 0)
  await start(1)
  const committed = page.waitForResponse(response => new URL(response.url()).pathname === empty + '/commit')
  await dialog.getByRole('button', { name: '清空回收站', exact: true }).click()
  assert.deepEqual(await (await committed).json(), { deleted: 1 })
  await page.getByText('回收站已清空。').waitFor()
  await page.waitForFunction(() => document.querySelector('header button[aria-label="清空回收站"]')?.disabled)
  assert.equal((await trashRows()).length, 0)

  const reader = await login(viewer)
  await reader.locator('.storage-canvas').getByRole('button', { name: 'viewer-item', exact: true }).waitFor()
  assert.equal(await reader.getByRole('banner').getByRole('button', { name: '清空回收站', exact: true }).count(), 0)
  assert.equal((await reader.request.post(origin + `/v1/plugins/storage/user/${other.id}/trash/empty/prepare`,
    { headers: { Origin: origin }, data: {} })).status(), 403)

  const revokedPage = await login(revoked)
  const revokedClear = revokedPage.getByRole('banner').getByRole('button', { name: '清空回收站', exact: true })
  await revokedPage.locator('.storage-canvas').getByRole('button', { name: 'revoked-item', exact: true }).waitFor()
  await revokedClear.click()
  await revokedPage.getByRole('dialog', { name: '清空回收站' }).waitFor()
  const changedPermissions = await page.request.post(origin + '/v1/actions/identity.update-group', {
    headers: { Origin: origin }, data: { input: { id: deleteGroup.id, permissions: ['storage:access', 'storage:read'] } },
  })
  assert.equal(changedPermissions.status(), 200)
  await revokedPage.evaluate(() => window.dispatchEvent(new Event('focus')))
  await revokedPage.getByRole('dialog', { name: '清空回收站' }).waitFor({ state: 'hidden' })
  assert.equal(await revokedClear.count(), 0)
  const remaining = await revokedPage.request.get(origin + `/v1/plugins/storage/user/${third.id}/trash`)
  assert.ok((await remaining.json()).entries.some(entry => entry.id === revokedTrash.id))
})
