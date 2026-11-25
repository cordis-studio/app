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

test('long personal lists scroll independently and alert scripts can be tested without sending', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-alert-scroll-'))
  const credentials = { username: 'scroll-fixture', password: 'temporary-fixture-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  const { principal } = await identity.login(credentials)
  for (let index = 0; index < 34; index++) {
    await identity.login(credentials)
    identity.createKey(principal, { name: `fixture-${index}`, permissions: ['device:read'] }, { selfOnly: true })
  }
  identity.close()
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  const app = await startApplication({ port: 0, dataDirectory: directory, plugins: [], hostFiles: [] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(page) {
    await page.goto(origin + '/#/app/plugins/identity/me')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('tab', { name: '登录会话' }).waitFor()
  }
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, locale: 'zh-CN' }); page.setDefaultTimeout(8000)
    await login(page)
    await page.getByRole('tab', { name: '登录会话' }).click()
    const history = page.locator('.cordiss-identity__sessions .cordiss-ui-table-scroll')
    await history.locator('tbody tr').first().waitFor()
    const before = await page.locator('.cordiss-identity__profile').boundingBox()
    const sizes = await history.evaluate(element => ({ client: element.clientHeight, scroll: element.scrollHeight }))
    assert(sizes.client > 0 && sizes.scroll > sizes.client)
    await history.hover(); await page.mouse.wheel(0, 1200)
    await page.waitForFunction(() => document.querySelector('.cordiss-identity__sessions .cordiss-ui-table-scroll')?.scrollTop > 0,
      null, { timeout: 3000 }).catch(() => {})
    assert((await history.evaluate(element => element.scrollTop)) > 0, `history did not scroll at ${viewport.width}px`)
    assert.equal(await page.locator('.app-main').evaluate(element => element.scrollTop), 0)
    assert.equal(Math.round((await page.locator('.cordiss-identity__profile').boundingBox()).y), Math.round(before.y))
    await page.getByRole('tab', { name: 'API Key' }).click()
    const keys = page.locator('.cordiss-identity__key-list .cordiss-ui-table-scroll')
    await keys.locator('tbody tr').first().waitFor()
    const keySizes = await keys.evaluate(element => ({ client: element.clientHeight, scroll: element.scrollHeight }))
    assert(keySizes.client > 0 && keySizes.scroll > keySizes.client)
    await keys.locator('tbody tr').last().scrollIntoViewIfNeeded()
    assert.equal(await keys.locator('tbody tr').last().isVisible(), true)
    assert.equal(await page.locator('.app-main').evaluate(element => element.scrollHeight <= element.clientHeight), true)
    assert.equal(Math.round((await page.locator('.cordiss-identity__profile').boundingBox()).y), Math.round(before.y))
    await page.close()
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' }); page.setDefaultTimeout(8000)
  await login(page)
  await page.goto(origin + '/#settings/notifications')
  await page.getByRole('tab', { name: '告警规则' }).click()
  await page.getByRole('button', { name: '新增规则' }).click()
  assert.equal(await page.getByRole('tablist', { name: '通知设置' }).count(), 0)
  await page.getByRole('combobox', { name: '检测类型' }).click()
  await page.getByRole('option', { name: '自定义脚本' }).click()
  await page.getByLabel('检测脚本（JavaScript）').fill("notify({ title: 'Fixture', body: 'Synthetic alert' })")
  await page.getByRole('button', { name: '测试脚本' }).click()
  await page.getByText('已触发，测试未发送通知。').waitFor()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const ruleCard = page.locator('.alert-rule-card').filter({ hasText: '自定义脚本' })
  const ruleActions = ruleCard.locator('.alert-rule-actions')
  await ruleCard.getByRole('button', { name: '编辑规则 · 自定义脚本' }).waitFor()
  const heading = await ruleCard.locator('.alert-rule-heading').boundingBox()
  const content = await ruleCard.locator('.alert-rule-content').boundingBox()
  assert.ok(content.y >= heading.y + heading.height, 'Rule card content sits below its icon and title')
  const ruleGeometry = await ruleCard.locator('.alert-rule-heading').evaluate(node => {
    const icon = node.querySelector('svg').getBoundingClientRect(), name = node.querySelector('.alert-rule-name').getBoundingClientRect()
    const action = node.querySelector('.alert-rule-actions button').getBoundingClientRect()
    return { centers: [icon, name, action].map(rect => (rect.top + rect.bottom) / 2), actionRight: action.right, nameRight: name.right }
  })
  assert.ok(Math.max(...ruleGeometry.centers) - Math.min(...ruleGeometry.centers) < 1, JSON.stringify(ruleGeometry))
  assert.ok(ruleGeometry.actionRight > ruleGeometry.nameRight)
  await page.mouse.move(0, 0)
  assert.equal(await ruleActions.evaluate(node => getComputedStyle(node).opacity), '0')
  await ruleCard.hover()
  assert.equal(await ruleActions.evaluate(node => getComputedStyle(node).opacity), '1')
  await ruleCard.getByRole('button', { name: '自定义脚本', exact: true }).click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await ruleCard.waitFor()
  async function augmentCatalog(route) {
    const response = await route.fetch(), catalog = await response.json()
    catalog.installed.push(...Array.from({ length: 60 }, (_, index) => ({ id: `fixture-plugin-${index}`,
      label: `测试插件 ${index}`, version: '1.0.0', enabled: true, mutable: false })))
    await route.fulfill({ response, json: catalog })
  }
  await page.route('**/v1/plugins/plugin-manager/catalog', augmentCatalog)
  await page.goto(origin + '/#settings/plugins')
  const pluginCard = page.locator('.plugin-card').filter({ has: page.getByRole('heading', { name: '身份与权限', exact: true }) })
  const pluginTitle = pluginCard.getByRole('link', { name: '身份与权限', exact: true })
  await pluginTitle.waitFor()
  const pluginGeometry = await pluginCard.locator('.plugin-card-heading').evaluate(node => {
    const iconElement = node.querySelector('.plugin-card-icon'), icon = iconElement.getBoundingClientRect()
    const title = node.querySelector('h2').getBoundingClientRect(), action = node.querySelector('.plugin-card-actions').getBoundingClientRect()
    const style = getComputedStyle(iconElement)
    return { centers: [icon, title, action].map(rect => (rect.top + rect.bottom) / 2),
      iconBackground: style.backgroundColor, iconBorder: parseFloat(style.borderLeftWidth), actionRight: action.right, titleRight: title.right }
  })
  assert.ok(Math.max(...pluginGeometry.centers) - Math.min(...pluginGeometry.centers) < 1, JSON.stringify(pluginGeometry))
  assert.equal(pluginGeometry.iconBackground, 'rgba(0, 0, 0, 0)')
  assert.equal(pluginGeometry.iconBorder, 0)
  assert.ok(pluginGeometry.actionRight > pluginGeometry.titleRight)
  const details = pluginCard.getByRole('link', { name: '查看详情', exact: true })
  await page.mouse.move(0, 0)
  assert.equal(await details.evaluate(node => getComputedStyle(node).opacity), '0')
  await pluginCard.hover()
  assert.equal(await details.evaluate(node => getComputedStyle(node).opacity), '1')
  const pluginList = page.locator('.plugin-manager > [data-slot="tabs-content"][data-state="active"]')
  const toolbarPosition = await page.locator('.plugin-catalog-toolbar').boundingBox()
  const pluginSizes = await pluginList.evaluate(node => ({ client: node.clientHeight, scroll: node.scrollHeight }))
  assert.ok(pluginSizes.scroll > pluginSizes.client, JSON.stringify(pluginSizes))
  await pluginList.locator('.plugin-card').last().scrollIntoViewIfNeeded()
  assert.ok((await pluginList.evaluate(node => node.scrollTop)) > 0)
  assert.equal(await page.locator('.app-main').evaluate(node => node.scrollTop), 0)
  assert.equal(Math.round((await page.locator('.plugin-catalog-toolbar').boundingBox()).y), Math.round(toolbarPosition.y))
  await pluginTitle.scrollIntoViewIfNeeded()
  await pluginTitle.click()
  await page.waitForURL('**/#settings/plugins/identity')
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', isMobile: true, hasTouch: true })
  mobile.setDefaultTimeout(8000)
  await mobile.route('**/v1/plugins/plugin-manager/catalog', augmentCatalog)
  await login(mobile)
  await mobile.goto(origin + '/#settings/notifications')
  await mobile.getByRole('tab', { name: '告警规则' }).click()
  const mobileActions = mobile.locator('.alert-rule-card').filter({ hasText: '自定义脚本' }).locator('.alert-rule-actions')
  await mobileActions.waitFor()
  assert.equal(await mobileActions.evaluate(node => getComputedStyle(node).opacity), '1')
  const mobileEdit = await mobileActions.getByRole('button', { name: '编辑规则 · 自定义脚本' }).boundingBox()
  assert.ok(mobileEdit.width >= 44 && mobileEdit.height >= 44)
  await mobile.goto(origin + '/#settings/plugins')
  const mobileList = mobile.locator('.plugin-manager > [data-slot="tabs-content"][data-state="active"]')
  await mobileList.locator('.plugin-card').last().waitFor()
  const mobileSizes = await mobileList.evaluate(node => ({ client: node.clientHeight, scroll: node.scrollHeight }))
  assert.ok(mobileSizes.scroll > mobileSizes.client, JSON.stringify(mobileSizes))
  await mobileList.locator('.plugin-card').last().scrollIntoViewIfNeeded()
  assert.ok((await mobileList.evaluate(node => node.scrollTop)) > 0)
  assert.equal(await mobile.locator('.app-main').evaluate(node => node.scrollTop), 0)
  await mobile.close()
  const now = new Date().toISOString()
  await page.route('**/v1/plugins/backups/archives', route => route.fulfill({ json: { archives:
    Array.from({ length: 40 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      name: `fixture-${index}.zip`, size: 128, updatedAt: now })) } }))
  await page.goto(origin + '/#/app/plugins/backups')
  const archives = page.locator('.cordiss-backups-archives')
  await archives.locator('li').first().waitFor()
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    const archiveSizes = await archives.evaluate(element => ({ client: element.clientHeight, scroll: element.scrollHeight }))
    assert(archiveSizes.client > 0 && archiveSizes.scroll > archiveSizes.client)
    await archives.locator('li').last().scrollIntoViewIfNeeded()
    assert.equal(await archives.locator('li').last().isVisible(), true)
    assert((await archives.evaluate(element => element.scrollTop)) > 0)
    assert.equal(await page.locator('.app-main').evaluate(element => element.scrollTop), 0)
    assert.equal(await page.getByRole('button', { name: '搜索备份' }).isVisible(), true)
  }
  await page.route('**/v1/system/inbox', route => route.fulfill({ json: { unread: 0, canManage: true,
    messages: Array.from({ length: 40 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      title: `fixture-${index}`, body: 'Synthetic message', priority: 'info', source: 'fixture',
      deliverAt: Date.now(), createdAt: Date.now(), read: true })) } }))
  await page.goto(origin + '/#/inbox')
  // Inbox data is loaded at sign-in, so reload after installing the fixture response.
  await page.reload()
  const inbox = page.locator('.inbox-list')
  await inbox.locator('li').first().waitFor()
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    const inboxSizes = await inbox.evaluate(element => ({ client: element.clientHeight, scroll: element.scrollHeight }))
    assert(inboxSizes.client > 0 && inboxSizes.scroll > inboxSizes.client)
    await inbox.locator('li').last().scrollIntoViewIfNeeded()
    assert.equal(await inbox.locator('li').last().isVisible(), true)
    assert((await inbox.evaluate(element => element.scrollTop)) > 0)
    assert.equal(await page.locator('.app-main').evaluate(element => element.scrollTop), 0)
    assert.equal(await page.getByRole('heading', { name: '站内信' }).isVisible(), true)
  }
  await page.close()
})
