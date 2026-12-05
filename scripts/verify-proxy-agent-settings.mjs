import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('proxy Agent node selection is opt-in and persists in plugin settings', { timeout: 45000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-agent-settings-'))
  const credentials = { username: 'proxy-fixture', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) }
  finally { identity.close() }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory }, { webRoot })
  const origin = 'http://127.0.0.1:' + app.address.port
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/#settings/plugins')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  await page.goto(origin + '/#settings/plugins')
  await page.getByRole('tab', { name: '插件商店' }).click()
  await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '代理服务', exact: true }) })
    .getByRole('button', { name: '安装' }).click()
  await page.goto(origin + '/#settings/plugins/proxy-services')
  const agentSelect = page.getByLabel('允许授权 Agent 切换节点', { exact: true })
  await agentSelect.waitFor()
  assert.equal(await agentSelect.isChecked(), false)
  await agentSelect.check()
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/v1/plugins/plugin-manager/config/proxy-services'),
    page.getByRole('button', { name: '保存', exact: true }).click(),
  ])
  assert.equal(saved.status(), 200)
  await page.reload()
  await agentSelect.waitFor()
  assert.equal(await agentSelect.isChecked(), true)
  await page.setViewportSize({ width: 390, height: 800 })
  assert.equal(await agentSelect.isVisible(), true)
  assert.deepEqual(errors, [])
})
