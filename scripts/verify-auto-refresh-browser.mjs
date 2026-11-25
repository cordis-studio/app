import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

async function assertDecoratedSelect(select) {
  const style = await select.evaluate(element => {
    const computed = getComputedStyle(element)
    return { tag: element.tagName, drawn: element.querySelectorAll('svg[aria-hidden="true"]').length,
      appearance: computed.appearance, icons: (computed.backgroundImage.match(/url\(/g) ?? []).length,
      left: parseFloat(computed.paddingLeft), right: parseFloat(computed.paddingRight) }
  })
  if (style.tag === 'BUTTON') { assert.equal(style.drawn, 2); assert.ok(style.left >= 8 && style.right >= 8); return }
  assert.equal(style.appearance, 'none')
  assert.equal(style.icons, 2)
  assert.ok(style.left >= 32 && style.right >= 32)
}

test('subscription and proxy pages refresh automatically on focus and retain stale data on failure', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-auto-refresh-'))
  const credentials = { username: 'auto-refresh-admin', password: 'fixture-admin-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  identity.close()
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT
    ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  const app = await startApplication({ port: 0, dataDirectory: directory }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { force: true, recursive: true }) })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  const origin = 'http://127.0.0.1:' + app.address.port
  await page.goto(origin + '/')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.goto(origin + '/#settings/plugins')
  await page.getByRole('tab', { name: '插件商店' }).click()
  for (const name of ['影音订阅', '代理服务']) {
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) })
    await card.getByRole('button', { name: '安装' }).click()
  }

  let feedTitle = '第一条', failed = false
  await page.route('**/v1/plugins/media-subscriptions/feed*', route => failed
    ? route.fulfill({ status: 503, json: { error: 'unavailable' } })
    : route.fulfill({ json: { phase: 'ready', label: 'Fixture', syncedAt: '2026-11-19T00:00:00Z', truncated: false,
      items: [{ id: 'item', title: feedTitle, kind: 'video', url: 'https://example.test/file.mp4', size: 100, publishedAt: null }] } }))
  await page.goto(origin + '/#/app/plugins/media-subscriptions')
  await page.getByText('第一条', { exact: true }).waitFor()
  await assertDecoratedSelect(page.getByRole('combobox', { name: '影音类型' }))
  assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 0)
  feedTitle = '第二条'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText('第二条', { exact: true }).waitFor()
  failed = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText('同步失败，显示上次成功读取的条目。', { exact: true }).waitFor()
  await page.getByText('第二条', { exact: true }).waitFor()
  failed = false; feedTitle = '第三条'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText('第三条', { exact: true }).waitFor()

  await page.goto(origin + '/#/app/plugins/proxy-services')
  const empty = page.locator('.proxy-services-empty')
  await empty.getByText('暂无可访问的控制器').waitFor()
  const emptyBox = await empty.boundingBox(), mainBox = await page.getByRole('main').boundingBox()
  assert.equal(await empty.evaluate(element => getComputedStyle(element).borderTopWidth), '0px')
  assert.ok(emptyBox.height >= mainBox.height * 0.8)
  assert.ok(Math.abs(emptyBox.y + emptyBox.height / 2 - (mainBox.y + mainBox.height / 2)) < 24)

  let version = '1', proxyFailed = false
  await page.route('**/v1/actions/proxy-services.*', route => {
    const endpoint = new URL(route.request().url()).pathname.split('.').at(-1)
    if (proxyFailed && endpoint === 'status') return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    return route.fulfill({ json: { result: endpoint === 'services'
      ? { services: [{ id: 'local', label: 'Fixture proxy' }], refreshSeconds: 20, canConfigure: true }
      : { state: 'ready', implementation: 'mihomo', version, groups: [], truncated: false } } })
  })
  await page.goto(origin + '/#/app/plugins/proxy-services')
  await page.reload()
  await page.getByText('Mihomo · 1', { exact: true }).waitFor()
  await assertDecoratedSelect(page.getByRole('combobox', { name: '控制器' }))
  assert.equal(await page.getByRole('button', { name: '刷新服务状态', exact: true }).count(), 0)
  version = '2'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText('Mihomo · 2', { exact: true }).waitFor()
  proxyFailed = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText(/刷新失败，以下是上一次读取的状态/).waitFor()
  await page.getByText('Mihomo · 2', { exact: true }).waitFor()
  proxyFailed = false; version = '3'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText('Mihomo · 3', { exact: true }).waitFor()
})
