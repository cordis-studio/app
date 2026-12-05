import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('proxy Agent node selection is opt-in and persists without changing legacy settings', { timeout: 45000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-agent-settings-'))
  const credentials = { username: 'proxy-fixture', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) }
  finally { identity.close() }
  const secretName = 'CORDISS_PROXY_AGENT_BROWSER_FIXTURE'
  const oldSecret = process.env[secretName]
  process.env[secretName] = 'fixture-controller-secret'
  const controller = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer fixture-controller-secret') return response.writeHead(401).end()
    const bodies = { '/version': { version: 'fixture', meta: true }, '/proxies': { proxies: {} },
      '/configs': { mode: 'rule', port: 0, 'socks-port': 0, 'mixed-port': 7890, 'allow-lan': false,
        ipv6: false, tun: { enable: false }, 'log-level': 'info' } }
    return response.writeHead(bodies[request.url] ? 200 : 404, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(bodies[request.url] ?? {}))
  })
  controller.listen(0, '127.0.0.1')
  await once(controller, 'listening')
  let app, browser
  t.after(async () => {
    await browser?.close(); await app?.close(); controller.closeAllConnections()
    await new Promise(resolve => controller.close(resolve))
    if (oldSecret === undefined) delete process.env[secretName]; else process.env[secretName] = oldSecret
    await rm(dataDirectory, { recursive: true, force: true })
  })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory,
    pluginStore: [{ directory: fileURLToPath(new URL('../plugins/proxy-services/', import.meta.url)), trusted: true, label: '代理服务',
      permissions: ['device:read', 'plugins:develop'], config: { services: [{ id: 'fixture', label: 'Fixture',
        url: 'http://127.0.0.1:' + controller.address().port, managed: true, secretEnv: secretName }] } }],
  }, { webRoot })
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
  const [installed] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/plugin-manager/install' && response.request().method() === 'POST'),
    page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '代理服务', exact: true }) })
      .getByRole('button', { name: '安装' }).click(),
  ])
  assert.equal(installed.status(), 200)
  await page.goto(origin + '/app/plugins/proxy-services/runtime')
  const agentSelect = page.getByLabel('允许授权 Agent 切换节点', { exact: true })
  await agentSelect.waitFor()
  assert.equal(await agentSelect.isChecked(), false)
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/v1/actions/proxy-services.agent-selection-set'),
    agentSelect.click(),
  ])
  assert.equal(saved.status(), 200)
  await page.getByRole('switch', { name: '允许授权 Agent 切换节点', checked: true }).waitFor()
  assert.equal(app.host.pluginState.forPlugin('proxy-services').read().agentProxySelection, true)
  const record = JSON.parse(await readFile(join(dataDirectory, 'plugin-manager/proxy-services/installed.json'), 'utf8'))
  assert.equal(Object.hasOwn(record.settings, 'agentSelectEnabled'), false)
  await page.reload()
  await agentSelect.waitFor()
  assert.equal(await agentSelect.isChecked(), true)
  await page.setViewportSize({ width: 390, height: 800 })
  assert.equal(await agentSelect.isVisible(), true)
  assert.deepEqual(errors, [])
})
