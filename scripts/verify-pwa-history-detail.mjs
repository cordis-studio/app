import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'

const directory = await mkdtemp(join(tmpdir(), 'cordiss-history-detail-'))
const revision = 'b'.repeat(64)
const fixture = { manifest: { id: 'breadcrumb-fixture', version: '1.0.0', sdkVersion: '1.0.0',
  entries: { browser: 'browser.mjs' }, routeScopes: [], permissions: [] }, revision, grants: { scopes: [], permissions: [] } }
const fixtureSource = `import { createElement as h, useState } from '@cordiss/plugin-sdk/react';
import { useWorkspaceBreadcrumbs } from '@cordiss/plugin-sdk/ui';
export default { inject: ['platformBrowser'], apply({ platformBrowser: browser }) {
  function Root({ children }) { return children }
  function Icon({ size = 19, ...props }) { return h('svg', { ...props, width:size, height:size, viewBox:'0 0 24 24' }, h('path', { d:'M4 4h16v16H4z' })) }
  function View() {
    const [detail,setDetail]=useState(false)
    useWorkspaceBreadcrumbs(detail ? [{ label:'测试详情', icon:Icon }] : [],
      { back: detail ? { label:'返回示例列表', onActivate:()=>setDetail(false) } : undefined })
    return h('div', null, h('button', { onClick:()=>setDetail(true) }, '打开测试详情'),
      detail && h('p', null, '测试详情正文'))
  }
  browser.container({id:'root',path:'',component:Root})
  browser.route({id:'list',path:'list',title:'示例列表',component:View,icon:Icon})
  browser.menu({id:'root',route:'root',label:'模型服务',icon:Icon})
  browser.menu({id:'list',route:'list',parent:'root',label:'示例列表',icon:Icon,isDefault:true})
} };`
let app, browser
try {
  const credentials = { username: 'history-detail-fixture', password: randomBytes(24).toString('base64url') }
  const store = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try { await store.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { store.close() }
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'work-dist') + sep)
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  browser = await chromium.launch({ headless: true, executablePath: process.env.CORDISS_CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  await context.route('**/_cordiss/plugins', async route => {
    const response = await route.fetch(), catalog = await response.json()
    catalog.plugins.push(fixture)
    await route.fulfill({ response, json: catalog })
  })
  await context.route(`**/_cordiss/plugins/breadcrumb-fixture/${revision}/browser.mjs`, route =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: fixtureSource }))
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/app/plugins/breadcrumb-fixture/list')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const open = page.getByRole('button', { name: '打开测试详情', exact: true })
  await open.waitFor()
  const header = page.locator('.app-header'), list = page.locator('#module-list')
  await list.waitFor()
  await page.waitForFunction(() => Math.abs(document.querySelector('#module-list').getBoundingClientRect().width - 228) < 1)
  const heading = list.locator('.list-heading')
  const title = heading.locator('.page-heading :is(h1,h2)')
  assert.equal(await title.innerText(), '模型服务')
  const fullTitle = await title.evaluate(node => {
    const parent = node.closest('.list-heading'), actions = parent.querySelector('.list-heading-actions')
    return { width: node.clientWidth, scrollWidth: node.scrollWidth, titleBox: node.getBoundingClientRect().toJSON(),
      parentBox: parent.getBoundingClientRect().toJSON(), pageHeading: node.parentElement.getBoundingClientRect().toJSON(),
      actions: actions.getBoundingClientRect().toJSON(), parentClass: parent.className }
  })
  assert.ok(fullTitle.width > 0 && fullTitle.width >= fullTitle.scrollWidth,
    `The default 228px sidebar keeps all four title characters visible: ${JSON.stringify(fullTitle)}`)
  const boxes = await Promise.all(['后退', '前进', '收起列表'].map(name => heading.getByRole('button', { name, exact: true }).boundingBox()))
  assert.ok(boxes.every(box => box && Math.abs(box.y - boxes[0].y) < 2), 'Default width keeps the history and collapse controls on one line')
  assert.ok(Math.abs((await title.boundingBox()).y - boxes[0].y) < 20, 'Default width keeps the title on the same row')
  await page.getByRole('separator', { name: '调整列表宽度' }).focus()
  await page.keyboard.press('Home')
  await page.waitForFunction(() => Math.abs(document.querySelector('#module-list').getBoundingClientRect().width - 176) < 1)
  const narrowTitle = await title.evaluate(node => {
    const actions = node.closest('.list-heading').querySelector('.list-heading-actions')
    return { width: node.clientWidth, scrollWidth: node.scrollWidth,
      titleBox: node.getBoundingClientRect().toJSON(), actions: actions.getBoundingClientRect().toJSON() }
  })
  assert.ok(narrowTitle.width > 0 && narrowTitle.width >= narrowTitle.scrollWidth,
    `The minimum 176px sidebar keeps all four title characters visible: ${JSON.stringify(narrowTitle)}`)
  assert.ok(narrowTitle.titleBox.bottom <= narrowTitle.actions.top + 1,
    `The minimum-width title and actions use separate rows: ${JSON.stringify(narrowTitle)}`)
  await open.click()
  const localBack = header.getByRole('button', { name: '返回示例列表', exact: true })
  await localBack.waitFor()
  assert.equal(await list.getByRole('button', { name: '后退', exact: true }).count(), 0, 'A local back action suppresses the duplicate PWA back')
  assert.equal(await list.getByRole('button', { name: '前进', exact: true }).count(), 1)
  await localBack.focus(); await page.keyboard.press('Enter')
  assert.equal(await page.getByText('测试详情正文', { exact: true }).count(), 0)
  assert.equal(await list.getByRole('button', { name: '后退', exact: true }).count(), 1)
  await open.click()
  await localBack.waitFor()
  await list.getByRole('button', { name: '收起列表', exact: true }).click()
  await header.getByRole('button', { name: '展开列表', exact: true }).waitFor()
  assert.equal(await header.getByRole('button', { name: '前进', exact: true }).count(), 1)
  assert.equal(await localBack.count(), 1)
  await localBack.focus(); await page.keyboard.press('Enter')
  assert.equal(await page.getByText('测试详情正文', { exact: true }).count(), 0)
  await page.setViewportSize({ width: 390, height: 844 })
  await open.click(); await localBack.waitFor()
  await header.getByRole('button', { name: '展开列表', exact: true }).click()
  await list.waitFor()
  assert.equal(await header.evaluate(node => node.inert), true)
  assert.equal(await list.getByRole('button', { name: '前进', exact: true }).count(), 1)
  await list.getByRole('button', { name: '收起列表', exact: true }).click()
  await localBack.waitFor()
  await localBack.click()
  assert.equal(await page.getByText('测试详情正文', { exact: true }).count(), 0)
  assert.deepEqual(errors, [])
  console.log(`desktop/mobile PWA: local breadcrumb back remains unique; 228px title ${fullTitle.width}/${fullTitle.scrollWidth}px; 176px title ${narrowTitle.width}/${narrowTitle.scrollWidth}px`)
} finally {
  await browser?.close()
  await app?.close()
  await rm(directory, { recursive: true, force: true })
}
