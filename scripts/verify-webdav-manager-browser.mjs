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
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const xml = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>'

test('WebDAV locations can be added, tested, edited and removed from Files', { timeout: 50_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-webdav-manager-browser-'))
  const admin = { username: 'dav-ui-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'dav-ui-viewer', password: 'fixture-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
  await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] }); identity.close()
  const requests = []
  const dav = createServer((request, response) => {
    requests.push({ method: request.method, authorization: request.headers.authorization })
    request.resume(); response.writeHead(207, { 'Content-Type': 'application/xml' }).end(xml)
  })
  dav.listen(0, '127.0.0.1'); await once(dav, 'listening')
  const url = `http://127.0.0.1:${dav.address().port}/dav/`
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await new Promise(done => dav.close(done)); await rm(dir, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(page, user) {
    await page.goto(origin + '/#/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(user.username)
    await page.getByLabel('密码', { exact: true }).fill(user.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
  }
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1280, height: 850 } }); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await login(page, admin)
  const groupPanel = page.getByRole('group', { name: '位置' })
  await groupPanel.getByRole('button', { name: '添加 WebDAV' }).click()
  let dialog = page.getByRole('dialog', { name: '添加 WebDAV' })
  for (const label of ['名称', '服务器地址', '用户名（可选）', '密码或应用密码（可选）']) {
    assert.equal(await dialog.getByText(label, { exact: true }).locator('svg[aria-hidden="true"]').count(), 1)
  }
  await dialog.getByLabel('名称', { exact: true }).fill('家庭云盘')
  await dialog.getByLabel('服务器地址').fill(url)
  await dialog.getByLabel('用户名（可选）').fill('fixture-user')
  await dialog.getByLabel('密码或应用密码（可选）').fill('fixture-secret')
  await dialog.getByText('HTTP 连接会明文传输凭据。').waitFor()
  if (process.env.CORDISS_WEBDAV_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_WEBDAV_SCREENSHOT })
  await dialog.getByRole('button', { name: '测试连接' }).click()
  await page.getByRole('status').filter({ hasText: '连接成功。' }).waitFor()
  assert.equal(requests.at(-1).authorization, 'Basic ' + Buffer.from('fixture-user:fixture-secret').toString('base64'))
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForURL(/#\/app\/plugins\/storage\/remote\/dav-/)
  const entry = groupPanel.getByRole('link', { name: '家庭云盘', exact: true })
  await entry.waitFor()
  await page.reload(); await entry.waitFor()
  await entry.click({ button: 'right' })
  await page.getByRole('button', { name: '编辑 WebDAV' }).click()
  dialog = page.getByRole('dialog', { name: '编辑 WebDAV' })
  const password = dialog.getByLabel('密码或应用密码（可选）')
  await password.waitFor(); assert.equal(await password.inputValue(), '')
  assert.equal(await password.getAttribute('placeholder'), '留空保留原密码')
  await dialog.getByLabel('名称', { exact: true }).fill('家庭云盘已更新')
  await dialog.getByRole('button', { name: '测试连接' }).click()
  await page.getByRole('status').filter({ hasText: '连接成功。' }).waitFor()
  assert.equal(requests.at(-1).authorization, 'Basic ' + Buffer.from('fixture-user:fixture-secret').toString('base64'))
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const renamed = groupPanel.getByRole('link', { name: '家庭云盘已更新', exact: true }); await renamed.waitFor()
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 360, height: 780 } }); other.setDefaultTimeout(8000)
  await login(other, viewer)
  assert.equal(await other.getByRole('button', { name: '添加 WebDAV' }).count(), 0)
  assert.equal(await other.getByRole('link', { name: '家庭云盘已更新' }).count(), 0)
  await page.setViewportSize({ width: 360, height: 780 })
  await page.locator('.activity-bottom').waitFor()
  await page.locator('#module-list').waitFor({ state: 'hidden' })
  const expand = page.getByRole('banner').getByRole('button', { name: '展开列表' })
  await expand.click()
  const manage = page.getByRole('button', { name: '管理 家庭云盘已更新' })
  await manage.waitFor()
  await page.waitForFunction(() => document.querySelector('.webdav-location-more')?.getBoundingClientRect().width >= 44)
  const bounds = await manage.boundingBox(); assert.ok(bounds.width >= 44 && bounds.height >= 44)
  await manage.click()
  await page.getByRole('button', { name: '移除位置' }).click()
  dialog = page.getByRole('dialog', { name: '移除位置' })
  await dialog.getByText('移除后，已授权用户将无法从此位置访问；远程文件不会被删除。').waitFor()
  await dialog.getByRole('button', { name: '取消' }).click()
  await renamed.waitFor()
  await manage.click(); await page.getByRole('button', { name: '移除位置' }).click()
  await page.getByRole('dialog', { name: '移除位置' }).getByRole('button', { name: '移除', exact: true }).click()
  await page.waitForURL('**/#/app/plugins/storage')
  await renamed.waitFor({ state: 'detached' })
  assert.ok(requests.every(request => request.method === 'PROPFIND'), 'Managing a location never deletes remote files')
  assert.deepEqual(errors, [])
})
