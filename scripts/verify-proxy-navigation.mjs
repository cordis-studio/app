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

test('proxy overview, sidebar navigation, header action and service widgets share the host layout', { timeout: 60_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-navigation-'))
  const credentials = { username: 'proxy-ui-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  identity.close()
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist-proxy-test') + '/')
  const app = await startApplication({ port: 0, dataDirectory }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let restarts = 0
  let savedSourceInput
  let managedProfile = { revision: 0, profile: { dns: { enabled: false, nameservers: [] }, unifiedDelay: false, chains: [], groups: [] },
    ready: true, availableChains: [], nodes: [{ id: 'n-' + 'a'.repeat(32), label: '测试节点', type: 'vless' }] }
  const service = { id: 'cordiss-mihomo', label: 'CordisS · Mihomo', manageable: true, owned: true, localPlatform: false, lockedSettings: [] }
  await page.route('**/v1/actions/proxy-services.*', async route => {
    const name = new URL(route.request().url()).pathname.split('.').at(-1)
    const results = {
      services: { services: [service], canConfigure: true, refreshSeconds: 20 },
      status: { state: 'ready', version: 'v1.0', implementation: 'mihomo', groups: [
        { name: 'CordisS', type: 'Selector', current: '测试节点', members: ['测试节点'], switchable: true },
        ...managedProfile.profile.groups.map(group => ({ name: group.label + ' [' + group.id + ']', type: 'Selector',
          current: 'REJECT', members: ['REJECT', '测试节点'], switchable: true })),
      ], truncated: false },
      nodes: { nodes: [{ name: '测试节点', type: 'http', alive: true, udp: false, delay: 15 },
        ...Array.from({ length: 40 }, (_, index) => ({ name: `测试节点 ${index}`, type: 'vless', alive: null, udp: null,
          delay: null, configuredOnly: true }))], truncated: false, providersAvailable: true },
      connections: { uploadTotal: 100, downloadTotal: 200, connections: [], truncated: false, manageable: true },
      runtime: { mode: 'rule', httpPort: 0, socksPort: 0, mixedPort: 7890, allowLan: false, ipv6: false, tun: false, logLevel: 'info', manageable: true },
      'managed-profile': managedProfile,
      'managed-profile-save': { revision: managedProfile.revision + 1 },
      'source-save': { id: 's-' + 'b'.repeat(24) },
      sources: { sources: [{ id: 'fixture-source', label: '示例订阅', kind: 'inline', nodeCount: 0,
        skipped: 0, insecureSkipped: 0, updatedAt: null }], nodes: [] },
      'managed-restart': { ready: true },
    }
    if (name === 'managed-profile-save') {
      const input = route.request().postDataJSON()?.input
      assert.equal(input.expectedRevision, managedProfile.revision)
      managedProfile = { ...managedProfile, revision: managedProfile.revision + 1, profile: input.profile }
      results[name] = { revision: managedProfile.revision }
    }
    if (name === 'source-save') savedSourceInput = route.request().postDataJSON()?.input
    if (name === 'managed-restart') restarts++
    return route.fulfill({ status: results[name] ? 200 : 404, json: results[name] ? { result: results[name] } : { error: 'not_found' } })
  })
  await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({ status: 200, json: {
    available: true, canManage: true, counts: { requests: 8, enabledUpstreams: 2 }, usage: { totalTokens: 1234 },
  } }))
  const origin = `http://127.0.0.1:${app.address.port}`
  await page.goto(origin + '/#settings/plugins')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
  await page.goto(origin + '/#settings/plugins')
  await page.getByRole('tab', { name: '插件商店' }).click()
  for (const name of ['代理服务', '服务状态看板']) {
    await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) }).getByRole('button', { name: '安装' }).click()
  }
  await page.goto(origin + '/#/app/plugins/proxy-services')
  await page.waitForURL(/\/proxy-services\/overview$/)
  await page.locator('header.app-header').getByRole('heading', { name: '总览' }).waitFor()
  await page.getByText('测试节点', { exact: true }).waitFor()
  const menu = page.locator('#module-list')
  for (const name of ['总览', '代理组', '节点', '连接', '规则', '日志', '连接设置', '上游订阅', '聚合节点', '访问分配', '我的订阅']) {
    assert.equal(await menu.getByRole('link', { name, exact: true }).count(), 1)
  }
  assert.equal(await page.locator('.proxy-services-page [role="tablist"]').count(), 0)
  await page.screenshot({ path: resolve('work/proxy-overview-desktop.png') })
  await menu.getByRole('link', { name: '代理组', exact: true }).click()
  await page.locator('header.app-header').getByRole('heading', { name: '代理组' }).waitFor()
  await page.locator('.proxy-services-group-current').waitFor()
  assert.match(await page.locator('.proxy-services-group-current').first().innerText(), /测试节点/)
  const groupSearch = page.getByRole('searchbox', { name: '搜索代理组' })
  const addGroup = page.getByRole('button', { name: '添加代理组', exact: true })
  await addGroup.waitFor()
  await page.waitForFunction(() => !document.querySelector('button[aria-label="添加代理组"]')?.disabled)
  assert.equal(Math.round((await groupSearch.locator('..').boundingBox()).height), Math.round((await addGroup.boundingBox()).height))
  await addGroup.click()
  await page.locator('[data-slot="popover-content"]').getByRole('button', { name: '添加代理组' }).click()
  const groupEditor = page.getByRole('dialog', { name: '添加代理组' })
  await groupEditor.getByLabel('名称').fill('测试分组')
  await groupEditor.getByRole('checkbox', { name: /测试节点/ }).check()
  await groupEditor.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('测试分组', { exact: true }).waitFor()
  assert.equal(managedProfile.profile.groups.length, 1)
  const groupCard = page.locator('.proxy-services-group-card').filter({ hasText: '测试分组' })
  const groupGeometry = await groupCard.evaluate(node => {
    const heading = node.querySelector('.proxy-services-group-heading'), icon = heading.querySelector('svg').getBoundingClientRect()
    const title = heading.querySelector('strong').getBoundingClientRect(), action = node.querySelector('.proxy-group-action').getBoundingClientRect()
    const meta = node.querySelector('.proxy-services-group-type').getBoundingClientRect()
    return { centers: [icon, title, action].map(rect => (rect.top + rect.bottom) / 2), titleRight: title.right,
      actionRight: action.right, headingBottom: heading.getBoundingClientRect().bottom, metaTop: meta.top }
  })
  assert.ok(Math.max(...groupGeometry.centers) - Math.min(...groupGeometry.centers) < 2, JSON.stringify(groupGeometry))
  assert.ok(groupGeometry.actionRight > groupGeometry.titleRight && groupGeometry.metaTop >= groupGeometry.headingBottom)
  const header = page.locator('header.app-header')
  await header.getByRole('button', { name: '重启服务' }).click()
  const confirm = page.getByRole('dialog', { name: '重启服务' })
  await confirm.getByText('重启会暂时中断代理连接。').waitFor()
  await confirm.getByRole('button', { name: '重启服务' }).click()
  await page.getByText('服务已重启').waitFor()
  assert.equal(restarts, 1)
  await menu.getByRole('link', { name: '节点', exact: true }).click()
  await header.getByRole('heading', { name: '节点' }).waitFor()
  await header.getByRole('button', { name: '重启服务' }).waitFor()
  await page.locator('.proxy-node-card').first().waitFor()
  assert.equal(await page.locator('.proxy-node-card').count(), 41)
  const nodeGeometry = await page.locator('.proxy-node-card').first().evaluate(node => {
    const heading = node.querySelector('.proxy-node-card-heading'), icon = heading.querySelector('svg').getBoundingClientRect()
    const title = heading.querySelector('strong').getBoundingClientRect(), action = node.querySelector('.proxy-node-card-action').getBoundingClientRect()
    const content = node.querySelector('.proxy-node-card-content').getBoundingClientRect()
    return { centers: [icon, title, action].map(rect => (rect.top + rect.bottom) / 2),
      actionRight: action.right, titleRight: title.right, headingBottom: heading.getBoundingClientRect().bottom, contentTop: content.top }
  })
  assert.ok(Math.max(...nodeGeometry.centers) - Math.min(...nodeGeometry.centers) < 2, JSON.stringify(nodeGeometry))
  assert.ok(nodeGeometry.actionRight > nodeGeometry.titleRight && nodeGeometry.contentTop >= nodeGeometry.headingBottom)
  await page.getByRole('searchbox', { name: '搜索节点' }).fill('测试节点 39')
  assert.equal(await page.locator('.proxy-node-card').count(), 1)
  await page.getByRole('searchbox', { name: '搜索节点' }).clear()
  await menu.getByRole('link', { name: '上游订阅', exact: true }).click()
  const sourceSearch = header.getByRole('button', { name: '搜索上游订阅' })
  const sourceAdd = header.getByRole('button', { name: '添加上游订阅' })
  await sourceSearch.waitFor()
  await sourceAdd.waitFor()
  assert.equal((await sourceAdd.boundingBox()).width, 36)
  assert.equal((await sourceSearch.boundingBox()).width, 36)
  const restartBox = await header.getByRole('button', { name: '重启服务' }).boundingBox()
  const searchBox = await sourceSearch.boundingBox()
  const addBox = await sourceAdd.boundingBox()
  assert.equal(Math.round(addBox.x - searchBox.x - searchBox.width), 4)
  assert.equal(Math.round(restartBox.x - addBox.x - addBox.width), 4)
  await sourceSearch.click()
  const searchInput = page.getByRole('searchbox', { name: '搜索上游订阅' })
  await searchInput.fill('missing')
  await page.getByText('没有匹配的条目', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await sourceSearch.getAttribute('data-filter-active'), 'true')
  await sourceSearch.click()
  await page.getByRole('button', { name: '清除搜索' }).click()
  await page.getByText('示例订阅', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await sourceAdd.click()
  const sourceEditor = page.getByRole('dialog', { name: '添加上游订阅' })
  await sourceEditor.getByLabel('HTTPS 订阅地址').fill('https://subscription.fixture.net/list?token=fixture')
  await sourceEditor.getByRole('button', { name: '保存', exact: true }).click()
  await sourceEditor.waitFor({ state: 'hidden' })
  assert.equal(savedSourceInput.label, 'subscription.fixture.net')
  assert.equal(savedSourceInput.kind, 'url')
  assert.equal(savedSourceInput.url, 'https://subscription.fixture.net/list?token=fixture')
  await page.goto(origin + '/#overview')
  const model = page.locator('[data-dashboard-id="plugin:services-dashboard:model"]')
  const proxy = page.locator('[data-dashboard-id="plugin:services-dashboard:proxy"]')
  await model.getByText('1,234').waitFor()
  await proxy.getByText('测试节点').waitFor()
  await page.getByRole('button', { name: '编辑看板' }).click()
  await model.scrollIntoViewIfNeeded()
  const initial = await model.getAttribute('style')
  const bounds = await model.boundingBox()
  assert(bounds)
  await page.mouse.move(bounds.x + 40, bounds.y + 35)
  await page.mouse.down()
  await page.mouse.move(bounds.x + 190, bounds.y + 35, { steps: 8 })
  await page.mouse.up()
  assert.notEqual(await model.getAttribute('style'), initial)
  const before = await model.getAttribute('style')
  const moveButton = model.getByRole('button', { name: '移动 模型服务' })
  if (await moveButton.count()) await moveButton.focus()
  else await model.focus()
  await page.keyboard.press('ArrowDown')
  assert.notEqual(await model.getAttribute('style'), before)
  const moved = await model.getAttribute('style')
  await model.getByRole('button', { name: '调整 模型服务 的大小' }).focus()
  await page.keyboard.press('ArrowRight')
  assert.notEqual(await model.getAttribute('style'), moved)
  await page.getByRole('button', { name: '完成编辑' }).click()
  const saved = await model.getAttribute('style')
  const endpointAvailable = await page.evaluate(async () => (await fetch('/v1/system/dashboard/layout')).ok)
  if (endpointAvailable) {
    const expected = await model.evaluate(element => ({ column: element.style.gridColumn, row: element.style.gridRow }))
    await page.waitForFunction(async expectedPosition => {
      const response = await fetch('/v1/system/dashboard/layout')
      const value = await response.json()
      const position = value.layout?.desktop?.['plugin:services-dashboard:model']
      return position && `${position.x + 1} / span ${position.w}` === expectedPosition.column &&
        `${position.y + 1} / span ${position.h}` === expectedPosition.row
    }, expected)
  }
  await page.reload()
  await model.getByText('1,234').waitFor()
  assert.equal(await model.getAttribute('style'), saved)
  await model.scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve('work/service-widgets-desktop.png') })
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto(origin + '/#/app/plugins/proxy-services/overview')
  await header.getByRole('heading', { name: '总览' }).waitFor()
  await header.getByRole('button', { name: '重启服务' }).waitFor()
  const mobileRestart = await header.getByRole('button', { name: '重启服务' }).boundingBox()
  const mobileSelect = await header.getByRole('combobox').first().boundingBox()
  assert(mobileRestart && mobileSelect)
  assert(mobileRestart.x + mobileRestart.width <= mobileSelect.x || mobileSelect.x + mobileSelect.width <= mobileRestart.x ||
    mobileRestart.y + mobileRestart.height <= mobileSelect.y || mobileSelect.y + mobileSelect.height <= mobileRestart.y,
  'Global and page controls do not overlap on mobile')
  await page.waitForTimeout(500)
  const pageBounds = await page.locator('.proxy-services-page').boundingBox()
  assert(pageBounds && pageBounds.x >= -1 && pageBounds.x + pageBounds.width <= 376)
  assert.equal(await page.locator('.proxy-services-page').evaluate(element => element.scrollWidth <= element.clientWidth), true)
  await page.screenshot({ path: resolve('work/proxy-overview-mobile.png') })
  await page.goto(origin + '/#/app/plugins/proxy-services/nodes')
  await page.locator('.proxy-node-card').first().waitFor()
  const mobileNode = await page.locator('.proxy-node-card').first().evaluate(node => {
    const title = node.querySelector('.proxy-node-card-heading strong').getBoundingClientRect()
    const action = node.querySelector('.proxy-node-card-action').getBoundingClientRect()
    return { difference: Math.abs((title.top + title.bottom - action.top - action.bottom) / 2), width: action.width, height: action.height }
  })
  assert.ok(mobileNode.difference < 2 && mobileNode.width >= 44 && mobileNode.height >= 44, JSON.stringify(mobileNode))
  assert.deepEqual(errors, [])
})
