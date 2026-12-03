import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'

const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const chrome = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)

test('the inbox-adjacent documentation entry opens the full tree, with shareable articles and untouched raw sources', { timeout: 60_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-handbook-browser-'))
  let app, browser
  t.after(async () => {
    try { await browser?.close(); await app?.close() }
    finally { await rm(dataDirectory, { recursive: true, force: true }) }
  })
  const credentials = { username: 'handbook-reader', password: randomBytes(24).toString('base64url') }
  const store = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
  try { await store.bootstrapAdministrator(credentials) } finally { store.close() }
  const plugins = await Promise.all(['model-services', 'proxy-services'].map(async id => {
    const directory = resolve('plugins', id)
    const manifest = JSON.parse(await readFile(join(directory, 'cordiss.plugin.json'), 'utf8'))
    return { directory, trusted: true, permissions: manifest.permissions, scopes: manifest.routeScopes ?? [] }
  }))
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory, pluginStore: [], plugins }, { webRoot })
  const origin = 'http://127.0.0.1:' + app.address.port
  browser = await chromium.launch(chrome ? { executablePath: chrome } : { channel: 'chrome' })
  const user = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const login = await user.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
  assert.equal(login.status(), 200)
  const page = await user.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/overview')
  const footer = page.locator('.activity-footer')
  const docsLink = footer.getByRole('link', { name: '服务文档', exact: true })
  await docsLink.waitFor()
  assert.equal(await docsLink.evaluate(el => el.previousElementSibling?.getAttribute('aria-label')), '站内信')
  await docsLink.click()
  const tree = page.locator('#module-list .docs-tree')
  const readership = page.getByRole('group', { name: '按读者浏览' })
  await page.locator('article').getByRole('heading', { name: '使用 CordisS' }).waitFor()
  assert.equal(await readership.getByRole('link', { name: '使用指南', exact: true }).getAttribute('aria-current'), 'true')
  assert.equal(await tree.locator('a[href$="/SKILL.md"]').count(), 0)
  for (const group of ['内置文档', '插件文档']) await tree.locator('summary', { hasText: group }).waitFor()
  await tree.locator('summary', { hasText: '模型服务' }).click()
  await tree.getByRole('link', { name: '连接模型网关', exact: true }).click()
  await page.locator('article').getByRole('heading', { name: '连接模型网关' }).waitFor()
  await readership.getByRole('link', { name: 'AI 文档', exact: true }).click()
  await page.locator('article').getByRole('heading', { name: '模型网关 HTTP 接口' }).waitFor()
  assert.equal(await tree.locator('a[href$="/model-services/guide.md"]').count(), 0)
  assert.equal(await page.getByRole('link', { name: 'AI 文档和 Skill 原文目录' }).getAttribute('href'), '/docs/ai/')
  await tree.getByRole('link', { name: '为客户端配置模型服务', exact: true }).click()
  const selected = '/docs/services/model-services/SKILL.md'
  const title = page.locator('article').getByRole('heading', { name: '配置模型网关' })
  await title.waitFor()
  assert.equal(new URL(page.url()).pathname, '/app' + selected)
  assert.equal(await docsLink.getAttribute('aria-current'), 'page')
  assert.equal(await tree.getByRole('link', { name: '为客户端配置模型服务' }).getAttribute('aria-current'), 'page')
  assert.equal(await page.getByRole('link', { name: '查看原文', exact: true }).getAttribute('href'), '/docs/raw/model-services/SKILL.md')
  const snap = process.env.CORDISS_DOCS_SCREENSHOTS
  if (snap) await page.screenshot({ path: join(snap, 'workspace-docs-desktop.png') })
  await page.locator('article').getByRole('link', { name: '模型 HTTP 接口' }).click()
  await page.locator('article').getByRole('heading', { name: '模型网关 HTTP 接口' }).waitFor()
  assert.equal(new URL(page.url()).pathname, '/app/docs/services/model-services/api.md')
  await page.goBack()
  await title.waitFor()
  await page.reload()
  await title.waitFor()
  await page.goto(origin + selected)
  await title.waitFor()
  await docsLink.waitFor()
  assert.equal(new URL(page.url()).pathname, '/app' + selected)
  assert.equal(await readership.getByRole('link', { name: 'AI 文档', exact: true }).getAttribute('aria-current'), 'true')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(origin + '/overview')
  await page.locator('.activity-bottom').getByRole('button', { name: '我的', exact: true }).click()
  await page.getByRole('dialog').getByRole('link', { name: '服务文档', exact: true }).click()
  await page.getByRole('button', { name: '展开列表', exact: true }).click()
  await tree.locator('summary', { hasText: '代理服务' }).click()
  if (snap) await page.screenshot({ path: join(snap, 'workspace-docs-mobile-tree.png') })
  await tree.getByRole('link', { name: '取得和使用代理订阅' }).click()
  await page.locator('article').getByRole('heading', { name: '取得和使用代理订阅' }).waitFor()
  assert.equal(await tree.isVisible() && await tree.evaluate(el => !el.closest('[inert]')), false)
  assert.equal(await page.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
  assert.deepEqual(errors, [])

  const guest = await browser.newContext({ javaScriptEnabled: false, locale: 'zh-CN' })
  const reader = await guest.newPage()
  await reader.goto(origin + selected)
  const publicTree = reader.getByRole('navigation', { name: '文档目录' })
  await publicTree.locator('summary', { hasText: '内置文档' }).waitFor()
  await publicTree.locator('summary', { hasText: '插件文档' }).waitFor()
  assert.equal(await publicTree.getByRole('link', { name: '为客户端配置模型服务' }).getAttribute('aria-current'), 'page')
  await reader.getByRole('searchbox').fill('代理订阅')
  await reader.getByRole('button', { name: '搜索文档' }).click()
  assert.equal(new URL(reader.url()).searchParams.get('audience'), 'agent')
  await reader.locator('main').getByRole('link', { name: '代理订阅与转发协议' }).click()
  await reader.getByRole('group', { name: '按读者浏览' }).getByRole('link', { name: '使用指南', exact: true }).click()
  await reader.locator('article').getByRole('heading', { name: '取得和使用代理订阅' }).waitFor()
  await reader.getByRole('link', { name: '查看原文' }).click()
  assert.equal(await reader.locator('body').innerText(), await readFile('plugins/proxy-services/handbook/guide.md', 'utf8'))
})
