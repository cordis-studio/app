import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('direct file paths read ancestors once and load the destination only once', { timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-path-performance-'))
  const local = join(directory, 'local'), deep = join(local, 'A', 'B')
  await mkdir(deep, { recursive: true })
  await writeFile(join(deep, 'fixture-final.txt'), 'synthetic')
  for (let offset = 0; offset < 220; offset += 20) {
    await Promise.all(Array.from({ length: 20 }, (_, index) => writeFile(join(deep,
      `fixture-${String(offset + index).padStart(3, '0')}.txt`), 'synthetic')))
  }
  const credentials = { username: 'path-performance', password: 'synthetic-path-performance-password' }
  const viewer = { username: 'path-viewer', password: 'synthetic-path-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  let admin
  try {
    admin = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
    const { principal } = await identity.login(credentials)
    const group = identity.createGroup(principal, { name: 'Fixture readers', permissions: ['storage:access', 'storage:read'] })
    await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  } finally { identity.close() }
  const app = await startApplication({ port: 0, dataDirectory: directory, hostFiles: [{ id: 'local-fixture', label: 'Local fixture',
    root: local, subjects: [admin.id], operations: ['download'] }] })
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:' + app.address.port, context = await browser.newContext({ locale: 'zh-CN',
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const login = await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
  assert.equal(login.status(), 200)
  const page = await context.newPage(), requests = []
  await page.route('**/v1/plugins/host-files/listing?*', async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('location') !== 'local-fixture') return route.continue()
    const token = url.searchParams.get('parentId')
    let path = []
    if (token) path = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'))
    requests.push(path.join('/'))
    if (path.join('/') === 'A/B') await new Promise(resolve => setTimeout(resolve, 600))
    await route.continue()
  })
  const hostPath = '/app/plugins/storage/filesystem/' + local.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  await page.goto(origin + hostPath + '/A/B')
  const grid = page.locator('.storage-file-grid[data-large="true"]')
  await grid.waitFor()
  assert.equal(await grid.locator('[data-storage-entry]').count(), 221, 'large grids keep every item in the DOM')
  const final = page.getByRole('button', { name: 'fixture-final.txt', exact: true })
  await final.scrollIntoViewIfNeeded(); await final.tap()
  assert.equal(await final.getAttribute('aria-pressed'), 'true')
  await final.focus(); await page.keyboard.press('ArrowUp')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'fixture-219.txt')
  assert.equal(await final.locator('..').evaluate(element => getComputedStyle(element).contentVisibility), 'auto')
  assert.equal(requests.filter(path => path === '').length, 1)
  assert.equal(requests.filter(path => path === 'A').length, 1)
  assert.equal(requests.filter(path => path === 'A/B').length, 1, 'the slow destination is not requested twice')
  requests.length = 0
  await page.goto(origin + hostPath)
  await page.getByRole('button', { name: 'A', exact: true }).waitFor()
  assert.equal(requests.filter(path => path === '').length, 1, 'the root folder is not requested twice')
  await page.goto(origin + hostPath + '/A/missing')
  await page.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'fixture-final.txt', exact: true }).count(), 0)
  const other = await browser.newContext({ locale: 'zh-CN' })
  assert.equal((await other.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: viewer })).status(), 200)
  const denied = await other.newPage()
  await denied.goto(origin + hostPath + '/A/B')
  await denied.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await denied.getByRole('button', { name: 'fixture-final.txt', exact: true }).count(), 0)
  assert.equal((await other.request.get(origin + '/v1/plugins/host-files/listing?location=local-fixture')).status(), 404)
})
