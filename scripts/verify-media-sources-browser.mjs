import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const pluginDirectory = process.env.CORDISS_MEDIA_PLUGIN_DIR ?? fileURLToPath(new URL('../plugins/media-subscriptions/', import.meta.url))
test('media sources can be managed and played on desktop and mobile', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-media-browser-'))
  const credentials = { username: 'media-fixture', password: 'media-fixture-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const upstream = createServer(async (request, response) => {
    if (request.url === '/Users/AuthenticateByName' && request.method === 'POST') {
      for await (const _chunk of request) { /* consume the synthetic credentials */ }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ AccessToken: 'fixture-token', User: { Id: 'fixture-user' } })); return
    }
    response.writeHead(404); response.end()
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [], plugins: [{ directory: pluginDirectory,
    trusted: true, permissions: ['storage:access'], config: { feedUrl: '', refreshMinutes: 15 } }] },
  process.env.CORDISS_TEST_WEB_ROOT ? { webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') } : {})
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await new Promise(resolve => upstream.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  const origin = 'http://127.0.0.1:' + app.address.port
  const login = await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })
  assert.equal(login.status(), 200)
  let slowSource = null
  await page.route('**/v1/plugins/media-subscriptions/search?*', async route => {
    const sourceId = new URL(route.request().url()).searchParams.get('source')
    if (sourceId === slowSource) await new Promise(resolve => setTimeout(resolve, 1200))
    return route.fulfill({ json: { page: 1, sources: [{ sourceId, label: '测试视频', more: false,
      items: [{ id: 'BV1234567890', sourceId, sourceLabel: '测试视频', title: '示例视频', author: '测试作者', kind: 'video',
        playback: { mode: 'embed', url: 'https://player.bilibili.com/player.html?bvid=BV1234567890' }, externalUrl: 'https://www.bilibili.com/video/BV1234567890/' }] }] } })
  })
  await page.route('https://player.bilibili.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>fixture player</p>' }))
  await page.goto(origin + '/#/app/plugins/media-subscriptions')
  await page.getByText('还没有影音来源').waitFor()
  async function add(label) {
    await page.getByRole('button', { name: '添加来源', exact: true }).first().click()
    const editor = page.getByRole('region', { name: '添加来源' })
    await editor.getByLabel('来源名称').fill(label)
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.waitForURL(url => url.pathname === '/app/plugins/media-subscriptions')
  }
  await add('测试视频一')
  await page.getByText('示例视频', { exact: true }).waitFor()
  await page.getByRole('button', { name: '播放: 示例视频' }).click()
  assert.equal(await page.locator('iframe[title="示例视频"]').count(), 1)
  if (process.env.CORDISS_MEDIA_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_MEDIA_SCREENSHOT + '-desktop.png' })
  await page.getByRole('button', { name: '关闭播放器' }).click()
  await add('测试视频二')
  const currentSources = await (await context.request.get(origin + '/v1/plugins/media-subscriptions/sources')).json()
  slowSource = currentSources.sources.find(source => source.label === '测试视频二').id
  const searchButton = page.getByRole('button', { name: '搜索影音', exact: true })
  if (await searchButton.count() && !await page.getByRole('searchbox', { name: '搜索影音' }).isVisible()) await searchButton.click()
  await page.getByRole('searchbox', { name: '搜索影音' }).fill('测试')
  await page.getByText('示例视频', { exact: true }).first().waitFor()
  await page.getByText('正在获取影音', { exact: true }).waitFor()
  await page.getByText('正在获取影音', { exact: true }).waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '管理来源' }).click()
  await page.getByText('测试视频一', { exact: true }).waitFor()
  await page.getByText('测试视频二', { exact: true }).waitFor()
  await page.getByRole('button', { name: '更多操作: 测试视频二' }).click()
  await page.getByRole('button', { name: '停用', exact: true }).click()
  await page.getByText('已停用', { exact: false }).waitFor()
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  await page.getByRole('button', { name: '添加来源', exact: true }).first().click()
  const editor = page.getByRole('region', { name: '添加来源' })
  await editor.getByRole('combobox', { name: '来源类型' }).click()
  await page.getByRole('option', { name: 'Emby 服务器', exact: true }).click()
  await editor.getByLabel('地址').fill(`http://127.0.0.1:${upstream.address().port}`)
  await editor.getByLabel('用户名').fill('fixture-user')
  await editor.getByLabel('密码').fill('fixture-password')
  assert.equal(page.url().includes('fixture-password'), false)
  await editor.getByText('HTTP 会明文传输用户名和密码，建议使用 HTTPS。').waitFor()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/media-subscriptions')
  await page.getByRole('button', { name: '管理来源' }).click()
  await page.getByRole('button', { name: '更多操作: Emby 服务器' }).click()
  await page.getByRole('button', { name: '编辑来源', exact: true }).click()
  const editPage = page.getByRole('region', { name: '编辑来源' })
  assert.equal(await editPage.getByLabel('密码').inputValue(), '')
  await editPage.getByPlaceholder('留空保留已保存的密码').waitFor()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/media-subscriptions')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const addButton = await page.getByRole('button', { name: '添加来源', exact: true }).first().boundingBox()
  assert.ok(addButton.width >= 44 && addButton.height >= 44)
  if (process.env.CORDISS_MEDIA_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_MEDIA_SCREENSHOT + '-mobile.png' })
  assert.deepEqual(errors, [])
  await context.close()
})
