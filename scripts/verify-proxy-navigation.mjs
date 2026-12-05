import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('proxy navigation, node search and source editor use the current workspace layout', { timeout: 45000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-navigation-'))
  const credentials = { username: 'fixture-proxy-ui', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) }
  finally { identity.close() }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory,
    plugins: [{ directory: fileURLToPath(new URL('../plugins/proxy-services/', import.meta.url)), trusted: true,
      permissions: ['device:read', 'plugins:develop'] }],
  }, { webRoot })
  const origin = 'http://127.0.0.1:' + app.address.port
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let submitted, restarts = 0
  const service = { id: 'cordiss-mihomo', label: 'CordisS · Mihomo', manageable: true, owned: true,
    localPlatform: false, lockedSettings: [] }
  const results = {
    services: { services: [service], canConfigure: true, refreshSeconds: 20 },
    status: { state: 'ready', version: 'fixture', implementation: 'mihomo',
      groups: [{ name: 'CordisS', type: 'Selector', current: '测试节点', members: ['测试节点'], switchable: true }],
      truncated: false },
    nodes: { nodes: [{ name: '测试节点', type: 'http', alive: true, udp: false, delay: 15 }],
      truncated: false, providersAvailable: true },
    'managed-profile': { revision: 0, profile: { dns: { enabled: false, nameservers: [] }, unifiedDelay: false, chains: [], groups: [] },
      ready: true, availableChains: [], nodes: [] },
    'node-view': { revision: 0, pinned: [], favorites: [], hidden: [], groups: [], collapsed: [] },
    sources: { sources: [{ id: 'fixture-source', label: '示例订阅', kind: 'inline', nodeCount: 0,
      skipped: 0, insecureSkipped: 0, updatedAt: null }], nodes: [] },
    'source-save': { id: 's-' + 'b'.repeat(24) },
    'managed-restart': { ready: true },
  }
  await page.route('**/v1/actions/proxy-services.*', route => {
    const name = new URL(route.request().url()).pathname.split('.').at(-1)
    if (name === 'source-save') submitted = route.request().postDataJSON()?.input
    if (name === 'managed-restart') restarts++
    return route.fulfill({ status: results[name] ? 200 : 404,
      json: results[name] ? { result: results[name] } : { error: 'not_found' } })
  })
  await page.goto(origin + '/app/plugins/proxy-services/nodes')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const menu = page.locator('#module-list')
  await menu.getByRole('link', { name: '节点', exact: true }).waitFor()
  assert.equal(await menu.getByRole('link', { name: '代理组', exact: true }).count(), 0)
  await menu.getByRole('link', { name: '节点', exact: true }).click()
  await page.getByText('测试节点', { exact: true }).first().waitFor()
  await page.getByRole('button', { name: '搜索节点', exact: true }).click()
  const search = page.getByRole('searchbox', { name: '搜索节点' })
  await search.fill('不存在的节点')
  await page.getByText('没有匹配的条目', { exact: true }).waitFor()
  await search.clear()
  await page.getByText('测试节点', { exact: true }).first().waitFor()
  await menu.getByRole('link', { name: '总览', exact: true }).click()
  await page.locator('header.app-header').getByRole('button', { name: '重启服务' }).click()
  const restart = page.getByRole('dialog', { name: '重启服务' })
  await restart.getByRole('button', { name: '重启服务' }).click()
  await page.getByText('服务已重启').waitFor()
  assert.equal(restarts, 1)
  await menu.getByRole('link', { name: '上游订阅', exact: true }).click()
  await page.getByText('示例订阅', { exact: true }).waitFor()
  await page.getByRole('button', { name: '添加上游订阅', exact: true }).click()
  const sourceUrl = 'https://subscription.example.invalid/feed'
  await page.getByLabel('HTTPS 订阅地址', { exact: true }).fill(sourceUrl)
  const saved = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/proxy-services.source-save'))
  await page.getByRole('button', { name: '保存', exact: true }).click()
  assert.equal((await saved).status(), 200)
  assert.equal(submitted.url, sourceUrl)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual(errors, [])
})
