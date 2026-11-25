import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const options = typeof first === 'object' && first !== null ? first : null
  const host = options ? options.host ?? options.hostname : typeof first === 'number' ? args[1] : undefined
  if (!(typeof first === 'string' || options?.path && !host || !host || host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host))) {
    throw new Error('non-loopback socket blocked')
  }
  return originalConnect.apply(this, args)
}
const fetchOriginal = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (url.protocol !== 'data:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('non-loopback fetch blocked')
  return fetchOriginal(input, init)
}

test('cloud path copy feedback and existing manual editor', { timeout: 35_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clipboard-ui-synthetic-'))
  const credentials = { username: 'copy-fixture', password: 'fixture-only-copy-pass' }
  const db = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const account = await db.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); db.close()
  const taskId = '61d796d1-bcef-4759-9c59-b7f90b640851'
  const taskPath = `/v1/plugins/tasks/user/${account.id}/items`
  const task = { id: taskId, type: 'fixture.check', status: 'succeeded', namespace: `user:${account.id}`,
    owner: { kind: 'user', id: account.id }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true });
    net.Socket.prototype.connect = originalConnect; globalThis.fetch = fetchOriginal })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [], hostFiles: [], externalStorage: [] },
    { webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/') })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    args: ['--disable-background-networking', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' })
  await context.routeWebSocket('**/*', ws => ws.close())
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    window.__copyMode = 'success'; window.__copies = []; window.__copyCalls = 0
    document.execCommand = command => {
      if (command !== 'copy') throw new Error('unexpected_command')
      window.__copyCalls++
      const field = document.activeElement
      window.__copies.push(field.value.slice(field.selectionStart, field.selectionEnd))
      return window.__copyMode === 'success'
    }
  })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort('blockedbyclient')
    if (url.pathname === '/v1/plugins/external-storage/sources') return route.fulfill({ json: [
      { id: 'copy-fixture-dav', label: '合成云盘', type: 'webdav', editable: false },
    ] })
    if (url.pathname === '/v1/plugins/external-storage/listing') return route.fulfill({ json: {
      entries: url.searchParams.get('path') ? [] : [{ name: '资料', kind: 'directory' }], truncated: false,
    } })
    if (url.pathname.startsWith('/v1/plugins/external-storage/')) return route.fulfill({ status: 404, json: { error: 'synthetic_only' } })
    if (url.pathname === taskPath) return route.fulfill({ json: [task] })
    if (url.pathname === `${taskPath}/${taskId}`) return route.fulfill({ json: task })
    return route.continue()
  })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.locator('.app-shell').waitFor()
  await page.goto(origin + '/app/plugins/storage/remote/copy-fixture-dav')
  await page.locator('.storage-path-target').waitFor()
  async function copyPath() {
    await page.locator('.storage-path-target').click({ button: 'right' })
    await page.getByRole('button', { name: '复制路径', exact: true }).click()
  }
  await copyPath()
  await page.getByText('路径已复制。', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.__copies.at(-1)), '/')
  await page.getByRole('main').getByRole('button', { name: '资料', exact: true }).dblclick()
  await page.waitForURL(url => url.pathname.endsWith('/资料') || decodeURI(url.pathname).endsWith('/资料'))
  await page.evaluate(() => { window.__copyMode = 'failure' })
  await copyPath()
  await page.getByText('无法复制路径。', { exact: true }).waitFor()
  const editor = page.getByRole('textbox', { name: '编辑路径' }); await editor.waitFor()
  assert.equal(await editor.inputValue(), '/资料')
  await page.waitForFunction(() => {
    const input = document.querySelector('input[aria-label="编辑路径"]')
    return document.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length
  })
  await page.keyboard.press('Escape'); await editor.waitFor({ state: 'detached' })
  const calls = await page.evaluate(() => window.__copyCalls)
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    async writeText() { throw new DOMException('denied', 'NotAllowedError') },
  } }))
  await copyPath()
  await page.getByText('无法复制路径。', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.__copyCalls), calls, 'do not bypass permission denial')
  await page.getByRole('textbox', { name: '编辑路径' }).waitFor()

  await page.goto(origin + `/app/plugins/tasks/${taskId}`)
  const taskDetails = page.getByRole('dialog', { name: '详情' }); await taskDetails.waitFor()
  await taskDetails.getByRole('button', { name: '复制任务链接', exact: true }).click()
  await taskDetails.getByText('已复制任务链接。', { exact: true }).waitFor()
  assert.match(await page.evaluate(() => window.__copies.at(-1)), new RegExp(taskId))
  await page.evaluate(() => { window.__copyMode = 'failure' })
  await taskDetails.getByRole('button', { name: '复制任务链接', exact: true }).click()
  await taskDetails.getByText('无法复制，请从地址栏复制链接。', { exact: true }).waitFor()
  assert.ok(page.url().includes(taskId), 'current address bar identifies the selected task')

  const bytes = Buffer.from('synthetic file checksum')
  const upload = await page.request.post(origin + `/v1/plugins/storage/user/${account.id}/files?name=fixture.txt`, {
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream' }, data: bytes,
  })
  assert.equal(upload.status(), 201)
  await page.goto(origin + `/app/plugins/storage/users/${account.id}`)
  const file = page.getByRole('main').getByRole('button', { name: 'fixture.txt', exact: true }); await file.waitFor()
  await file.click(); await file.press('Space')
  const info = page.getByRole('dialog', { name: '文件信息' }); await info.waitFor()
  await info.getByRole('button', { name: '计算 SHA-256', exact: true }).click()
  const digest = createHash('sha256').update(bytes).digest('hex')
  await info.getByText(digest, { exact: true }).waitFor()
  await info.getByRole('button', { name: '复制 SHA-256', exact: true }).click()
  await info.getByText('已复制摘要。', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.__copies.at(-1)), digest)
  await page.evaluate(() => { window.__copyMode = 'failure' })
  await info.getByRole('button', { name: '复制 SHA-256', exact: true }).click()
  await info.getByText('无法复制，请手动复制摘要。', { exact: true }).waitFor()
  assert.equal(await info.locator('code').textContent(), digest)
})
