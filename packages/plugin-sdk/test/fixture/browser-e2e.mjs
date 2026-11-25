import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createServer as createVite } from 'vite'
import { createLocalPluginCatalog } from '../../host/local-catalog.mjs'

const project = fileURLToPath(new URL('../..', import.meta.url))
const productionBuild = new URL('./dist/', import.meta.url)
const mime = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }

async function production(request, response, pathname) {
  const asset = /^\/assets\/[a-z0-9_.-]+\.(js|css)$/i.exec(pathname)
  const content = await readFile(new URL(asset ? pathname.slice(1) : 'index.html', productionBuild))
  response.writeHead(200, { 'Content-Type': asset ? mime[asset[1]] : 'text/html; charset=utf-8' })
  response.end(content)
}

async function withBrowser(t, development) {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-sdk-e2e-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const pack = JSON.parse(execFileSync('npm', [
    'pack', '-w', '@cordiss/example-plugin', '--pack-destination', temporary, '--json',
  ], { cwd: project, encoding: 'utf8' }))[0]
  assert.deepEqual(pack.files.map(file => file.path).sort(), [
    'cordiss.plugin.json', 'dist/backend.mjs', 'dist/browser.mjs', 'dist/style.css', 'package.json',
  ])
  execFileSync('tar', ['-xzf', join(temporary, pack.filename), '-C', temporary])

  const backendModules = []
  const catalog = createLocalPluginCatalog({
    temporaryDirectory: temporary,
    async mountBackend({ modulePath }) {
      const module = await import(pathToFileURL(modulePath))
      backendModules.push(module.default.id)
      return () => { backendModules.pop() }
    },
  })
  t.after(() => catalog.dispose())
  await catalog.install(join(temporary, 'package'), {
    trusted: true, permissions: ['example:read', 'identity:verify'], scopes: ['settings.integrations'],
  })
  assert.deepEqual(backendModules, ['sdk-example'])

  const vite = development && await createVite({
    configFile: fileURLToPath(new URL('./vite.config.mjs', import.meta.url)),
    server: { middlewareMode: true, hmr: false },
  })
  if (vite) t.after(() => vite.close())

  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost')
    async function dispatch() {
      if (await catalog.handle(request, response, pathname)) return
      if (pathname.startsWith('/_cordiss/')) {
        response.writeHead(404)
        response.end()
      } else if (vite) {
        vite.middlewares(request, response, () => {
          response.writeHead(404)
          response.end()
        })
      } else {
        await production(request, response, pathname)
      }
    }
    dispatch().catch(error => {
      response.writeHead(500)
      response.end(error.message)
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const browser = await chromium.launch({ executablePath: process.env.CORDISS_TEST_CHROMIUM })
  t.after(() => browser.close())
  const page = await browser.newPage(development ? { viewport: { width: 390, height: 844 } } : {})
  page.setDefaultTimeout(8_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.goto('http://127.0.0.1:' + server.address().port)
  return { page, errors }
}

for (const development of [false, true]) {
  test('real Chromium loads packed React plugin with host singleton in ' + (development ? 'Vite dev' : 'production'), async t => {
    const { page, errors } = await withBrowser(t, development)
    const menu = page.getByRole('link', { name: 'SDK 示例' })
    await menu.waitFor()
    await menu.click()
    assert.match(page.url(), /\/app\/plugins\/sdk-example\/counter$/)
    const counter = page.getByRole('button', { name: '增加' })
    await counter.click()
    assert.equal(await counter.getAttribute('data-host-button'), '')
    assert.equal(await page.getByRole('progressbar', { name: '示例进度' }).getAttribute('value'), '1')
    assert.equal(await page.locator('.sdk-example-page').evaluate(node => getComputedStyle(node).borderLeftWidth), '4px')

    const language = page.getByRole('combobox', { name: 'Language' })
    await language.selectOption('en')
    await page.getByRole('link', { name: 'SDK Example' }).waitFor()
    await page.getByRole('button', { name: 'Increase' }).waitFor()
    assert.equal(await page.getByRole('progressbar', { name: 'Example progress' }).getAttribute('value'), '1')
    assert.match(page.url(), /\/app\/plugins\/sdk-example\/counter$/)
    await language.selectOption('zh-CN')
    await counter.waitFor()

    await page.getByRole('button', { name: '切换访问' }).click()
    await counter.waitFor({ state: 'hidden' })
    await page.getByText('forbidden', { exact: true }).waitFor()
    assert.equal(await menu.count(), 0)
    await page.getByRole('button', { name: '切换访问' }).click()
    await counter.waitFor()

    await page.getByRole('link', { name: '设置', exact: true }).click()
    await page.getByText('示例设置').waitFor()
    await language.selectOption('en')
    await page.getByText('Example settings').waitFor()
    await language.selectOption('zh-CN')
    await menu.click()
    await page.getByRole('button', { name: '停用示例' }).click()
    await page.getByText('not-found', { exact: true }).waitFor()
    await page.locator('link[href*="/_cordiss/plugins/"]').waitFor({ state: 'detached' })
    assert.equal(await page.getByLabel('可复用组件').textContent(), 'unavailable')
    await page.getByRole('link', { name: '设置', exact: true }).click()
    assert.equal(await page.getByText('示例设置').count(), 0)
    await page.getByRole('button', { name: '恢复示例' }).click()
    await page.getByText('示例设置').waitFor()

    await page.getByRole('link', { name: '公共表单' }).click()
    await page.getByRole('button', { name: '下一页' }).click()
    await page.getByRole('cell', { name: '示例数据 2' }).waitFor()
    await page.getByRole('searchbox', { name: '筛选' }).fill('匹配')
    await page.getByRole('cell', { name: '匹配 2' }).waitFor()
    await page.getByRole('textbox', { name: '名称' }).fill('合成数据')
    await page.getByRole('spinbutton', { name: '数量' }).fill('3')
    await page.getByRole('button', { name: '提交' }).click()
    assert.deepEqual(JSON.parse(await page.getByLabel('提交结果').textContent()), { name: '合成数据', amount: 3 })
    const file = page.getByRole('button', { name: '文件' })
    await file.click()
    assert.equal(await file.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(errors, [])
  })
}
