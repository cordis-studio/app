import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'

const revision = 'b'.repeat(64)
const fixture = { manifest: { id: 'breadcrumb-fixture', version: '1.0.0', sdkVersion: '1.0.0',
  entries: { browser: 'browser.mjs' }, routeScopes: [], permissions: [] }, revision, grants: { scopes: [], permissions: [] } }
const fixtureSource = `import { createElement as h, useState } from '@cordiss/plugin-sdk/react';
import { Dialog, DialogPanel, useWorkspaceBreadcrumbs } from '@cordiss/plugin-sdk/ui';
export default { inject: ['platformBrowser'], apply({ platformBrowser: browser }) {
  function Root({ children }) { return children }
  function Icon(props) { return h('svg', { ...props, viewBox: '0 0 24 24' }, h('path', { d: 'M4 4h16v16H4z' })) }
  function View() {
    const [detail, setDetail] = useState(false)
    const [inactive, setInactive] = useState(false)
    const [dialog, setDialog] = useState(false)
    const back = () => setDetail(false)
    useWorkspaceBreadcrumbs(detail ? [{ label: '测试详情', icon: Icon, ariaLabel: inactive ? '测试详情，已停用' : undefined }] : [],
      { back: detail ? { label: '返回示例列表', onActivate: back } : undefined })
    return h('div', null, h('button', { onClick: () => setDetail(true) }, '打开测试详情'),
      h('button', { onClick: () => setInactive(value => !value) }, '切换测试状态'),
      h('button', { onClick: () => setDialog(true) }, '打开测试说明'),
      dialog && h(Dialog, { open: true, onOpenChange: setDialog }, h(DialogPanel,
        { title: '测试标题', description: '测试说明文字', closeLabel: '关闭' }, '测试内容')))
  }
  browser.container({ id: 'root', path: '', component: Root })
  browser.route({ id: 'list', path: 'list', title: '示例列表', component: View, icon: Icon })
  browser.menu({ id: 'root', route: 'root', label: '示例模块', icon: Icon })
  browser.menu({ id: 'list', route: 'list', parent: 'root', label: '示例列表', icon: Icon, isDefault: true })
} };`

test('workspace breadcrumbs and back action are rendered consistently by the host', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-breadcrumbs-'))
  let app, browser
  t.after(async () => { try { await browser?.close(); await app?.close() } finally { await rm(directory, { recursive: true, force: true }) } })
  const credentials = { username: 'breadcrumb-fixture', password: 'temporary-breadcrumb-fixture-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.stack || error.message))
  await page.route('**/_cordiss/plugins', async route => {
    const response = await route.fetch(), catalog = await response.json()
    catalog.plugins.push(fixture)
    await route.fulfill({ response, json: catalog })
  })
  await page.route(`**/_cordiss/plugins/breadcrumb-fixture/${revision}/browser.mjs`, route =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: fixtureSource }))
  await page.goto(origin + '/#/app/plugins/breadcrumb-fixture/list')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  try { await page.getByRole('button', { name: '打开测试详情' }).waitFor() }
  catch (error) { console.error('Breadcrumb fixture did not load:', await page.locator('body').innerText(), errors); throw error }
  const header = page.locator('header.app-header')
  await header.getByRole('heading', { name: '示例列表', exact: true }).waitFor()
  await page.getByRole('button', { name: '打开测试说明' }).click()
  const dialog = page.getByRole('dialog', { name: '测试标题' })
  await dialog.waitFor()
  const descriptionStyle = await dialog.locator('.cordiss-dialog-panel-description').evaluate(element => ({
    size: parseFloat(getComputedStyle(element).fontSize), color: getComputedStyle(element).color,
    titleSize: parseFloat(getComputedStyle(element.closest('header').querySelector('[data-slot="dialog-title"]')).fontSize),
    titleColor: getComputedStyle(element.closest('header').querySelector('[data-slot="dialog-title"]')).color,
  }))
  assert.ok(descriptionStyle.size < descriptionStyle.titleSize)
  assert.notEqual(descriptionStyle.color, descriptionStyle.titleColor)
  await dialog.getByRole('button', { name: '关闭' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await header.getByRole('button', { name: '返回示例列表' }).count(), 0)
  await page.getByRole('button', { name: '打开测试详情' }).click()
  await header.getByRole('heading', { name: '测试详情', exact: true }).waitFor()
  const breadcrumb = header.getByRole('navigation', { name: '页面路径' })
  const back = breadcrumb.getByRole('button', { name: '返回示例列表' })
  assert.match(await breadcrumb.innerText(), /示例列表.*测试详情/s)
  await page.getByRole('button', { name: '切换测试状态' }).click()
  const inactive = header.getByRole('heading', { name: '测试详情，已停用', exact: true })
  await inactive.waitFor()
  assert.equal(await inactive.innerText(), '测试详情')
  await page.getByRole('button', { name: '切换测试状态' }).click()
  await header.getByRole('heading', { name: '测试详情', exact: true }).waitFor()
  assert.equal(await header.locator('.app-history').getByRole('button', { name: '返回示例列表' }).count(), 0)
  await page.getByRole('button', { name: '收起列表' }).click()
  const expand = header.getByRole('button', { name: '展开列表' })
  await expand.waitFor()
  assert.ok((await expand.boundingBox()).x + (await expand.boundingBox()).width <= (await back.boundingBox()).x)
  await back.focus(); await page.keyboard.press('Enter')
  await header.getByRole('heading', { name: '示例列表', exact: true }).waitFor()
  assert.equal(await back.count(), 0)
  await page.getByRole('button', { name: '打开测试详情' }).click()
  await header.getByRole('button', { name: '示例列表', exact: true }).click()
  await header.getByRole('heading', { name: '示例列表', exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '打开测试详情' }).click()
  await header.getByRole('heading', { name: '测试详情', exact: true }).waitFor()
  const bounds = await back.boundingBox()
  assert.ok(bounds.width >= 44 && bounds.height >= 44)
  assert.ok((await expand.boundingBox()).x + (await expand.boundingBox()).width <= bounds.x)
  assert.ok((await breadcrumb.boundingBox()).width > 100, 'The breadcrumb remains visible on a narrow screen')
  const aligned = await header.getByRole('button', { name: '示例列表', exact: true }).evaluate(element => {
    const icon = element.querySelector('svg').getBoundingClientRect(), label = element.querySelector('span').getBoundingClientRect()
    return Math.abs((icon.top + icon.bottom) / 2 - (label.top + label.bottom) / 2) < 2
  })
  assert.equal(aligned, true, 'The breadcrumb icon and label align on mobile')
  const geometry = await header.evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth,
    children: [...element.querySelector('.app-header-inner').children].map(child => ({ className: child.className,
      width: Math.round(child.getBoundingClientRect().width), scroll: child.scrollWidth })) }))
  assert.equal(geometry.scroll <= geometry.width, true, JSON.stringify(geometry))
  await page.goto(origin + '/#settings')
  await header.getByRole('heading', { name: '外观', exact: true }).waitFor()
  assert.equal(await back.count(), 0)
  await page.setViewportSize({ width: 1280, height: 850 })
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  await page.goto(origin + '/#/app/plugins/breadcrumb-fixture/list')
  await page.reload()
  await page.getByRole('button', { name: '打开测试详情' }).click()
  await header.getByRole('heading', { name: '测试详情', exact: true }).waitFor()
  assert.equal(await header.getByRole('button', { name: '前进', exact: true }).count(), 1)
  assert.equal(await back.count(), 1)
  assert.ok((await expand.boundingBox()).x + (await expand.boundingBox()).width <= (await back.boundingBox()).x)
  await back.click()
  await header.getByRole('heading', { name: '示例列表', exact: true }).waitFor()
  assert.deepEqual(errors, [])
})
