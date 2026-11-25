import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { openPluginState } from '../src/plugin-state.js'

test('account cache distinguishes clean and interrupted fixture shutdowns', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-account-restart-'))
  const admin = { username: 'restart-admin', password: 'synthetic-admin-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  identity.close()
  const state = await openPluginState(dir)
  state.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, removed: [], cloudBackupPlans: [], overrides: [{
    id: 'gdrive-restart', label: '重启示例', type: 'google-drive', subjects: [owner.id], revision: 1,
    google: { clientId: 'synthetic.apps.googleusercontent.com', clientSecret: 'synthetic-client-secret',
      refreshToken: 'synthetic-refresh-token', accessToken: 'synthetic-access-token', expiresAt: Date.now() + 3_600_000,
      grantId: 'synthetic-restart-grant' },
  }] }))
  state.close()
  const appModule = pathToFileURL(resolve('src/application.js')).href
  const runner = join(dir, 'synthetic-host.mjs')
  await writeFile(runner, `import { startApplication } from ${JSON.stringify(appModule)}
import { pathToFileURL } from 'node:url'
const originalFetch = globalThis.fetch
globalThis.fetch = (input, options = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
  if (url.hostname === 'www.googleapis.com') {
    if ((options.method ?? 'GET') !== 'GET') throw new Error('unexpected write')
    if (url.pathname === '/drive/v3/about') {
      if (process.env.FIXTURE_PROVIDER === 'offline') return Promise.reject(new Error('synthetic offline'))
      return Promise.resolve(Response.json({ user: { displayName: '示例重启用户', emailAddress: 'restart@example.invalid' },
        storageQuota: { usage: '512', limit: '1024' } }))
    }
    return Promise.resolve(Response.json({ files: [] }))
  }
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('unexpected external request')
  return originalFetch(input, options)
}
const app = await startApplication({ port: 0, dataDirectory: process.env.FIXTURE_DATA, pluginStore: [] },
  { webRoot: pathToFileURL(process.env.FIXTURE_WEB_ROOT + '/') })
process.stdout.write('FIXTURE_PORT=' + app.address.port + '\\n')
process.on('SIGTERM', () => { void app.close().then(() => process.exit(0)) })
`)
  let child, browser
  async function stop(signal = 'SIGTERM') {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, 'exit')
    child.kill(signal)
    await exit
    child = null
  }
  t.after(async () => { await browser?.close(); await stop('SIGKILL'); await rm(dir, { recursive: true, force: true }) })
  async function start(mode) {
    child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
      FIXTURE_DATA: dir, FIXTURE_PROVIDER: mode, FIXTURE_WEB_ROOT: resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') } })
    let stdout = '', stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    const port = await new Promise((resolvePort, reject) => {
      child.stdout.on('data', chunk => {
        stdout += chunk.toString()
        const match = stdout.match(/FIXTURE_PORT=(\d+)\n/)
        if (match) resolvePort(Number(match[1]))
      })
      child.once('exit', () => reject(new Error('Fixture host exited before ready: ' + stderr)))
    })
    return `http://127.0.0.1:${port}`
  }
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function login(origin) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1200, height: 800 } })
    const page = await context.newPage(); page.setDefaultTimeout(10_000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(admin.username)
    await page.getByLabel('密码', { exact: true }).fill(admin.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    return page
  }
  let origin = await start('online'), page = await login(origin)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-restart')
  await page.getByRole('main').getByText('示例重启用户 · restart@example.invalid', { exact: true }).waitFor()
  await page.getByRole('main').getByText('已配置 · 连接成功。', { exact: true }).waitFor()
  await page.context().close(); await stop()

  origin = await start('offline'); page = await login(origin)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-restart')
  await page.getByRole('main').getByText('示例重启用户 · restart@example.invalid', { exact: true }).waitFor()
  await page.getByRole('main').getByText('正在显示上次读取的内容。', { exact: true }).waitFor()
  await page.getByRole('main').getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  await page.context().close(); await stop('SIGKILL')

  origin = await start('offline'); page = await login(origin)
  const offline = page.waitForResponse(async response => {
    if (!response.url().includes('/v1/plugins/external-storage/quota?source=gdrive-restart') || response.status() !== 200) return false
    const value = await response.json()
    return value.refreshing === false && value.stale === true && value.account === null
  })
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-restart')
  await offline
  assert.equal(await page.getByRole('main').getByText('账号', { exact: true }).count(), 0)
  assert.equal(await page.getByText('restart@example.invalid').count(), 0)
  await page.getByRole('main').getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  await page.context().close(); await stop()

  origin = await start('online'); page = await login(origin)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-restart')
  await page.getByRole('main').getByText('示例重启用户 · restart@example.invalid', { exact: true }).waitFor()
  await page.getByRole('main').getByText('已配置 · 连接成功。', { exact: true }).waitFor()
})
