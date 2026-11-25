import { chooseSelect, selectValue } from './browser-select.mjs'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { chromium } from 'playwright-core'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const chromeOptions = executablePath ? { executablePath } : { channel: 'chrome' }
const named = (scope, role, name) => scope.getByRole(role, { name, exact: true })
const exact = (scope, value) => scope.getByText(value, { exact: true })
const sidebar = page => named(page, 'navigation', 'CordisS')
const main = page => page.getByRole('main')
const toolbar = page => page.getByRole('banner')
const moduleList = page => page.locator('#module-list')

async function assertPageTitle(page, scope, title) {
  const heading = scope.getByRole('heading', { name: title, level: 1, exact: true })
  await heading.waitFor()
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1)
  const icon = await heading.evaluate(element => {
    const beforeTitle = element.previousElementSibling
    return Boolean(element.querySelector('svg[aria-hidden=true]') ||
      beforeTitle?.matches('svg[aria-hidden=true]') ||
      beforeTitle?.querySelector('svg[aria-hidden=true]') ||
      element.closest('.workspace-breadcrumbs')?.querySelector('svg[aria-hidden=true]'))
  })
  assert.ok(icon, 'Every product page displays its own title icon')
}

function responseFor(page, path, method) {
  return page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === method)
}

async function assertTabIcons(scope) {
  const tabs = scope.getByRole('tab')
  assert.ok(await tabs.count() > 0)
  for (const tab of await tabs.all()) assert.equal(await tab.locator('svg[aria-hidden="true"]').count(), 1)
}

async function assertSelectDesign(select, { outsideIcon = false, mobile = false } = {}) {
  await select.waitFor()
  const design = await select.evaluate(element => {
    const style = getComputedStyle(element)
    const outer = element.closest('label')
    return { tag: element.tagName, appearance: style.appearance,
      icons: (style.backgroundImage.match(/url\(/g) ?? []).length,
      left: parseFloat(style.paddingLeft), right: parseFloat(style.paddingRight),
      height: element.getBoundingClientRect().height,
      drawn: element.querySelectorAll('svg[aria-hidden="true"]').length,
      outerIcon: Boolean(outer?.querySelector('svg[aria-hidden="true"]')) }
  })
  if (design.tag === 'BUTTON') {
    assert.equal(design.drawn, 2)
    assert.ok(design.left >= 8 && design.right >= 8)
    assert.ok(design.height >= (mobile ? 44 : 34))
    return
  }
  assert.equal(design.tag, 'SELECT', 'The control retains native select semantics')
  assert.equal(design.appearance, 'none')
  assert.equal(design.icons, outsideIcon ? 1 : 2)
  assert.ok(design.right >= (outsideIcon ? 24 : 32), 'The arrow has reserved space')
  assert.ok(outsideIcon ? design.outerIcon : design.left >= 32, 'A leading icon is visible')
  assert.ok(design.height >= (mobile ? outsideIcon ? 42 : 44 : 34))
}

async function fixturePage(browser, errors) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1343, height: 895 },
    acceptDownloads: true,
  })
  await context.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined })
  })
  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  page.on('pageerror', error => errors.push(error.name))
  return page
}

function visitPlugin(page, label) {
  return named(sidebar(page), 'link', label).click()
}

async function submitLogin(page, principal) {
  await assertLoginGate(page)
  await main(page).getByLabel('用户名', { exact: true }).fill(principal.username)
  await main(page).getByLabel('密码', { exact: true }).fill(principal.password)
  const [login] = await Promise.all([
    responseFor(page, '/v1/plugins/identity/login', 'POST'),
    named(main(page), 'button', '登录').click(),
  ])
  return login.status()
}

async function signIn(page, principal) {
  assert.equal(await submitLogin(page, principal), 200)
  await sidebar(page).waitFor()
}

async function assertLoginGate(page) {
  await named(main(page), 'button', '登录').waitFor()
  await main(page).getByLabel('用户名', { exact: true }).waitFor()
  await main(page).getByLabel('密码', { exact: true }).waitFor()
  assert.equal(await named(main(page), 'checkbox', '记住此设备').isChecked(), true)
  assert.equal(await sidebar(page).count(), 0, 'Guests do not see the workspace')
  assert.equal(await page.locator('.app-header, #module-list').count(), 0)
  await named(main(page), 'heading', '登录').waitFor()
  assert.equal(await named(main(page), 'button', '创建空间').count(), 0)
}

async function verifyActivityNavigation(page) {
  const rail = sidebar(page)
  const links = ['概览', '设备与 Docker', '私密空间', '文件', '任务', '备份', '下载', '设置']
  for (const label of links) await named(rail, 'link', label).waitFor()
  assert.deepEqual(await rail.getByRole('link').evaluateAll(elements =>
    elements.map(element => element.getAttribute('aria-label')).sort()), [...links].sort())
  const footer = rail.locator('.activity-footer')
  assert.equal(await footer.locator(':scope > :first-child').getAttribute('href'), '#settings')
  await named(footer, 'button', '我的').waitFor()
  assert.equal(await named(footer, 'button', '身份与权限').count(), 0)
  await moduleList(page).waitFor({ state: 'hidden' })

  const tasks = named(rail, 'link', '任务')
  await tasks.click({ button: 'right' })
  await named(named(page, 'dialog', '任务'), 'button', '取消固定').click()
  await tasks.waitFor({ state: 'hidden' })
  const more = named(rail, 'button', '更多')
  const lastEntry = rail.locator('.activity-stack > a').last()
  const lastBox = await lastEntry.boundingBox()
  const moreBox = await more.boundingBox()
  assert.ok(lastBox && moreBox && moreBox.y >= lastBox.y + lastBox.height &&
    moreBox.y - lastBox.y - lastBox.height <= 8, 'More follows the last visible activity entry')
  await more.click()
  const hidden = named(page, 'dialog', '更多')
  await named(hidden, 'link', '任务').waitFor()
  assert.equal(await hidden.getByRole('link').count(), 1)
  assert.equal(await named(rail, 'link', '私密空间').getAttribute('aria-current'), 'page')
  await named(hidden, 'button', '固定到图标栏').click()
  await tasks.waitFor()
  await more.waitFor({ state: 'hidden' })

  const stack = rail.locator('.activity-stack')
  const railBox = await rail.boundingBox()
  const stackBox = await stack.boundingBox()
  const footerBox = await footer.boundingBox()
  assert.ok(footerBox.y > stackBox.y + stackBox.height + 20, 'The rail has a usable empty area')
  await page.mouse.click(railBox.x + railBox.width / 2, stackBox.y + stackBox.height + 10, { button: 'right' })
  const customize = named(page, 'dialog', '自定义图标栏')
  await customize.waitFor()
  await named(customize, 'checkbox', '设备与 Docker').uncheck()
  await named(customize, 'checkbox', '私密空间').uncheck()
  assert.equal(await named(customize, 'checkbox', '设备与 Docker').isChecked(), false)
  assert.equal(await named(customize, 'checkbox', '私密空间').isChecked(), false)
  await named(customize, 'button', '向上移动 任务').click()
  const reordered = await stack.locator(':scope > a').evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')))
  assert.ok(reordered.indexOf('任务') < reordered.indexOf('文件'))
  await named(customize, 'button', '向下移动 任务').click()
  await named(customize, 'checkbox', '设备与 Docker').check()
  await named(customize, 'checkbox', '私密空间').check()
  await page.keyboard.press('Escape')
  await customize.waitFor({ state: 'hidden' })
  await more.waitFor({ state: 'hidden' })

  const files = named(rail, 'link', '文件')
  const device = named(rail, 'link', '设备与 Docker')
  const vault = named(rail, 'link', '私密空间')
  await files.dragTo(device, { targetPosition: { x: 10, y: 2 } })
  assert.deepEqual((await stack.locator(':scope > a').evaluateAll(elements =>
    elements.map(element => element.getAttribute('aria-label')))).slice(0, 4), ['概览', '文件', '设备与 Docker', '私密空间'])
  await page.reload()
  await files.waitFor()
  assert.deepEqual((await stack.locator(':scope > a').evaluateAll(elements =>
    elements.map(element => element.getAttribute('aria-label')))).slice(0, 4), ['概览', '文件', '设备与 Docker', '私密空间'])
  const vaultBounds = await vault.boundingBox()
  await files.dragTo(vault, { targetPosition: { x: 10, y: vaultBounds.height - 2 } })

  const desktopOrder = await rail.locator('.activity-stack > a').evaluateAll(elements =>
    elements.map(element => element.getAttribute('aria-label')))

  await page.setViewportSize({ width: 320, height: 568 })
  try {
    const bottom = rail.and(page.locator('.activity-bottom'))
    await bottom.waitFor()
    for (const label of links.slice(0, 3)) {
      const box = await named(bottom, 'link', label).boundingBox()
      assert.ok(box?.width >= 44 && box.height >= 44, `${label} has a touch-sized target`)
    }
    assert.equal(await bottom.locator('.activity-stack > :is(a,button)').count(), 4)
    assert.ok(await bottom.locator('.activity-stack').evaluate(stack => stack.scrollWidth <= stack.clientWidth))
    assert.equal(await named(bottom, 'link', '设置').count(), 0)
    const moreButton = named(bottom, 'button', '更多')
    const moreDrawer = named(page, 'dialog', '更多')
    await moreButton.click()
    await moreDrawer.waitFor()
    assert.deepEqual(await moreDrawer.getByRole('link').evaluateAll(elements =>
      elements.map(element => element.getAttribute('aria-label'))), desktopOrder.slice(3))
    await named(moreDrawer, 'link', '任务').click()
    await page.waitForURL('**/#/app/plugins/tasks')
    await assertPageTitle(page, toolbar(page), '任务')
    await moreDrawer.waitFor({ state: 'hidden' })
    assert.equal(await moreButton.getAttribute('data-selected'), 'true')
    await page.setViewportSize({ width: 430, height: 932 })
    const myButton = named(bottom, 'button', '我的')
    await myButton.locator('.activity-account-avatar').waitFor()
    await myButton.click()
    const myDrawer = named(page, 'dialog', '我的')
    await named(myDrawer, 'button', '我的').click()
    await page.waitForURL('**/#/app/plugins/identity/me')
    await myDrawer.waitFor({ state: 'hidden' })
    assert.equal(await myButton.getAttribute('data-selected'), 'true')
    await myButton.click()
    await named(myDrawer, 'link', '设置').click()
    await page.waitForURL('**/#settings')
    await myDrawer.waitFor({ state: 'hidden' })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'A full module rail does not overflow the mobile page')
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
}

async function verifyModuleSwitcherRemoved(page) {
  assert.equal(await named(toolbar(page), 'button', '切换模块').count(), 0)
  const allowed = await page.evaluate(() => [
    new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }),
    new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
  ].map(event => window.dispatchEvent(event)))
  assert.deepEqual(allowed, [true, true], 'Browser shortcuts are not intercepted')
  assert.equal(await named(page, 'dialog', '切换模块').count(), 0)
  await page.setViewportSize({ width: 360, height: 780 })
  try {
    assert.equal(await named(toolbar(page), 'button', '切换模块').count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
}

async function verifyDownloadAndBackupEmptyStates(page) {
  await visitPlugin(page, '备份')
  const backup = named(main(page), 'button', '新建备份')
  await backup.waitFor()
  assert.equal((await backup.textContent()).trim(), '')
  assert.equal(await backup.locator('svg[aria-hidden="true"]').count(), 1)
  await visitPlugin(page, '下载')
  const filter = named(main(page), 'combobox', '任务状态')
  await assertSelectDesign(filter)
  await filter.focus()
  assert.equal(await filter.evaluate(element => document.activeElement === element), true)
  await chooseSelect(filter, 'active')
  assert.equal(await selectValue(filter), 'active')
  await chooseSelect(filter, 'all')
  const empty = main(page).locator('.download-empty')
  await exact(empty, '还没有下载任务').waitFor()
  assert.equal(await empty.evaluate(element => getComputedStyle(element).borderTopWidth), '0px')
  await named(main(page), 'searchbox', '搜索下载任务').fill('not-a-match')
  await exact(empty, '没有符合条件的任务').waitFor()
  await named(main(page), 'searchbox', '搜索下载任务').clear()
  const create = named(main(page), 'button', '新建下载')
  await page.waitForFunction(() => !document.querySelector('button[aria-label="新建下载"]')?.disabled)
  assert.equal((await create.textContent()).trim(), '')
  assert.equal(await create.locator('svg[aria-hidden="true"]').count(), 1)
  assert.equal(await named(main(page), 'button', '刷新').count(), 0)
}

async function openPersonalPage(page) {
  const entry = named(sidebar(page).locator('.activity-footer'), 'button', '我的')
  await entry.click()
  await page.waitForURL('**/#/app/plugins/identity/me')
  await assertPageTitle(page, toolbar(page), '我的')
  assert.equal(await entry.getAttribute('aria-current'), 'page')
  await moduleList(page).waitFor({ state: 'hidden' })
}

async function openManagementSection(page, label, { settings = '设置', management = '管理' } = {}) {
  await named(sidebar(page), 'link', settings).click()
  const group = named(moduleList(page), 'group', management)
  const link = named(group, 'link', label)
  await link.click()
  assert.equal(await link.getAttribute('aria-current'), 'page')
}

async function verifyIdentityManagement(page) {
  await openManagementSection(page, '身份与权限')
  await page.waitForURL('**/#/app/plugins/identity/manage')
  await named(toolbar(page), 'heading', '账户').waitFor()
  const workspace = main(page)
  await named(workspace, 'tab', '账户').waitFor()
  await assertTabIcons(workspace)
  await named(workspace, 'link', 'browser-fixture-admin').click()
  await page.waitForURL('**/#/profile/*')
  await named(main(page), 'heading', '个人详情').waitFor()
  assert.equal(await sidebar(page).count(), 0)
  await page.goBack()
  await page.waitForURL('**/#/app/plugins/identity/manage')
  await named(workspace, 'tab', '用户组').click()
  await named(workspace, 'button', '新建用户组').waitFor()
  await named(toolbar(page), 'heading', '用户组').waitFor()
  assert.equal(await named(workspace, 'tab', '个人资料').count(), 0)
  assert.equal(await named(workspace, 'tab', 'API Key').count(), 0)
  assert.equal(await named(workspace, 'button', '退出登录').count(), 0)
  assert.equal(await named(sidebar(page), 'button', '我的').getAttribute('aria-current'), null)
}

async function verifyPersonalProfileAndKeys(page, userId) {
  await openPersonalPage(page)
  const workspace = main(page)
  const displayName = 'CordisS browser profile'
  const editProfile = named(workspace, 'button', '编辑资料')
  const editAvatar = named(workspace, 'button', '编辑头像')
  const basics = named(page, 'dialog', '基础信息')
  const avatarEditor = named(page, 'dialog', '头像')
  const nameInput = basics.getByLabel('显示名称', { exact: true })
  const cover = workspace.locator('.cordiss-identity__profile-cover')
  await editProfile.waitFor()
  assert.equal(await named(workspace, 'tab', '个人资料').count(), 0)
  assert.equal(await named(workspace, 'button', '保存').count(), 0)
  assert.equal(await page.getByLabel('显示名称', { exact: true }).count(), 0)
  assert.equal(await named(page, 'button', '更换头像').count(), 0)
  assert.equal(await named(page, 'button', '移除头像').count(), 0)
  assert.ok(await editProfile.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('[role="tablist"]')) & Node.DOCUMENT_POSITION_FOLLOWING)))
  const coverResponse = await page.request.get(new URL(await cover.getAttribute('src'), page.url()).href)
  assert.equal(coverResponse.status(), 200)
  assert.equal(coverResponse.headers()['content-type'], 'image/jpeg')
  assert.ok(await cover.evaluate(async image => { await image.decode(); return image.naturalWidth > 0 }))

  await editProfile.click()
  await basics.waitFor()
  const [nameSaved] = await Promise.all([
    responseFor(page, '/v1/plugins/identity/me/profile', 'POST'),
    nameInput.fill(displayName),
  ])
  assert.equal(nameSaved.status(), 200)
  assert.equal((await nameSaved.json()).displayName, displayName)
  await exact(basics, '已保存').waitFor()
  await named(basics, 'button', '关闭').click()
  await basics.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑资料')
  await exact(workspace, displayName).waitFor()
  const avatarData = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 40
    canvas.height = 24
    const context = canvas.getContext('2d')
    context.fillStyle = '#1665a8'
    context.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const avatar = editAvatar.locator('img')
  await editAvatar.click()
  await avatarEditor.waitFor()
  await named(avatarEditor, 'button', '更换头像').waitFor()
  const [saved] = await Promise.all([
    responseFor(page, '/v1/plugins/identity/me/profile', 'POST'),
    avatarEditor.locator('input[type=file]').setInputFiles({
      name: 'fixture-profile.png', mimeType: 'image/png', buffer: Buffer.from(avatarData, 'base64'),
    }),
  ])
  assert.equal(saved.status(), 200)
  const profile = await saved.json()
  assert.equal(profile.displayName, displayName)
  assert.ok(profile.avatar?.startsWith('data:image/png;base64,'))
  await exact(avatarEditor, '已保存').waitFor()
  await named(avatarEditor, 'button', '移除头像').waitFor()
  await named(avatarEditor, 'button', '关闭').click()
  await avatarEditor.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑头像')
  const activityAvatar = named(sidebar(page), 'button', '我的').locator('img')
  await activityAvatar.waitFor({ timeout: 2000 })
  assert.equal(await activityAvatar.getAttribute('src'), profile.avatar, 'Saving updates the ActivityBar without a reload')
  await page.reload()
  await assertPageTitle(page, toolbar(page), '我的')
  await avatar.waitFor()
  await activityAvatar.waitFor()
  await exact(workspace, displayName).waitFor()
  assert.equal(await avatar.getAttribute('src'), profile.avatar)
  assert.equal(await activityAvatar.getAttribute('src'), profile.avatar)
  assert.deepEqual(await avatar.evaluate(image => [image.naturalWidth, image.naturalHeight]), [24, 24])
  assert.equal(await named(workspace, 'tab', '账户').count(), 0)

  const keyName = 'CordisS browser personal key'
  const keysTab = named(workspace, 'tab', 'API Key')
  await keysTab.click()
  await editProfile.click()
  await basics.waitFor()
  assert.equal(await nameInput.inputValue(), displayName)
  await nameInput.press('Escape')
  await basics.waitFor({ state: 'hidden' })
  await named(workspace, 'button', '新建 API Key').click()
  const keyEditor = named(page, 'dialog', '新建 API Key')
  await keyEditor.getByLabel('名称', { exact: true }).fill(keyName)
  await chooseSelect(keyEditor.getByLabel('有效期', { exact: true }), { label: '7 天' })
  await named(keyEditor, 'checkbox', 'example:read').check()
  const [created] = await Promise.all([
    responseFor(page, '/v1/plugins/identity/me/keys', 'POST'),
    named(keyEditor, 'button', '创建').click(),
  ])
  assert.equal(created.status(), 200)
  const { key, token } = await created.json()
  assert.equal(key.subjectId, userId)
  assert.deepEqual(key.permissions, ['example:read'])
  assert.ok(key.expiresAt - key.createdAt === 7 * 86_400_000)
  const receipt = named(page, 'dialog', 'API Key 已生成')
  await receipt.waitFor()
  const secret = named(page, 'textbox', 'API Key')
  assert.ok(typeof token === 'string' && token.length > 32 && await secret.inputValue() === token)
  await named(receipt, 'button', '关闭').click()
  await exact(workspace, keyName).waitFor()
  assert.equal(await secret.count(), 0)
  await page.reload()
  await keysTab.click()
  await exact(workspace, keyName).waitFor()
  assert.equal(await secret.count(), 0)
}

async function verifySessions(page, credentials, errors) {
  const peer = await fixturePage(page.context().browser(), errors)
  try {
    await peer.goto(new URL('/#overview', page.url()).href)
    await signIn(peer, credentials)
    await openPersonalPage(page)
    await named(main(page), 'tab', '登录会话').click()
    const history = named(main(page), 'region', '登录历史')
    const passwordLogins = named(history, 'cell', '密码')
    await passwordLogins.first().waitFor()
    const historyCount = await passwordLogins.count()
    assert.ok(historyCount >= 2)
    await exact(main(page), '当前会话').waitFor()
    await named(main(page), 'button', '结束会话').click()
    const confirm = named(page, 'dialog', '确认结束会话')
    const [revoked] = await Promise.all([
      responseFor(page, '/v1/plugins/identity/me/sessions/revoke', 'POST'),
      named(confirm, 'button', '确认结束会话').click(),
    ])
    assert.equal(revoked.status(), 200)
    await exact(main(page), '会话已结束').waitFor()
    await peer.reload()
    await assertLoginGate(peer)
    assert.ok(await exact(main(page), '当前会话').isVisible())
    assert.equal(await passwordLogins.count(), historyCount)
  } finally {
    await peer.context().close()
  }
}

async function verifyPasswordChange(page, currentPassword, newPassword) {
  await openPersonalPage(page)
  const workspace = main(page)
  await named(workspace, 'tab', '登录与安全').click()
  const trigger = named(workspace, 'button', '修改密码')
  await trigger.click()
  const form = named(page, 'dialog', '修改密码')
  const current = form.getByLabel('当前密码', { exact: true })
  const replacement = form.getByLabel('新密码', { exact: true })
  const confirmation = form.getByLabel('确认新密码', { exact: true })
  const save = named(form, 'button', '保存')
  const endpoint = '/v1/plugins/identity/me/password'

  await current.fill(currentPassword)
  await replacement.fill(newPassword)
  await confirmation.fill(randomBytes(24).toString('base64url'))
  await save.click()
  await exact(form, '两次输入的新密码不一致。').waitFor()
  await confirmation.fill(newPassword)
  await current.fill(randomBytes(24).toString('base64url'))
  const [rejected] = await Promise.all([
    responseFor(page, endpoint, 'POST'),
    save.click(),
  ])
  assert.equal(rejected.status(), 400)
  await exact(form, '当前密码错误。').waitFor()

  await current.fill(currentPassword)
  const [changed] = await Promise.all([
    responseFor(page, endpoint, 'POST'),
    save.click(),
  ])
  assert.equal(changed.status(), 200)
  await form.waitFor({ state: 'hidden' })
  await exact(workspace, '密码已更新').waitFor()
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
  await page.reload()
  await assertPageTitle(page, toolbar(page), '我的')
  await named(toolbar(page), 'button', '退出登录').waitFor()
}

async function verifyPluginManagement(page, errors) {
  await openManagementSection(page, '插件管理')
  await page.waitForURL('**/#settings/plugins')
  await assertPageTitle(page, toolbar(page), '插件管理')
  const workspace = main(page)
  const installedTab = named(workspace, 'tab', '已安装插件')
  const storeTab = named(workspace, 'tab', '插件商店')
  const navigationLink = named(sidebar(page), 'link', 'SDK 示例')
  const card = (label) => workspace.getByRole('listitem').filter({ has: named(page, 'heading', label) })
  const example = card('SDK 示例')

  await installedTab.waitFor()
  await assertTabIcons(workspace)
  const builtIn = card('身份与权限')
  await named(builtIn, 'link', '查看详情').waitFor()
  await exact(builtIn, '内置').waitFor()
  assert.equal(await named(builtIn, 'button', '启用').count(), 0)
  assert.equal(await named(builtIn, 'button', '停用').count(), 0)
  assert.equal(await card('示例插件').count(), 0)
  assert.equal(await navigationLink.count(), 0)
  await storeTab.click()
  const search = workspace.getByRole('searchbox', { name: '搜索插件' })
  await search.fill('no fixture result')
  await exact(workspace, '暂无数据').waitFor()
  await search.fill('SDK 示例')
  const [installed] = await Promise.all([
    responseFor(page, '/v1/plugins/plugin-manager/install', 'POST'),
    named(example, 'button', '安装').click(),
  ])
  assert.equal(installed.status(), 200)
  await navigationLink.waitFor()
  await exact(workspace, '暂无数据').waitFor()
  assert.equal(await example.count(), 0, 'Installed plugins are not shown in the store')
  await installedTab.click()
  await exact(example, '已启用').waitFor()
  await named(example, 'button', '更多操作').press('Space')
  await named(named(page, 'dialog', '更多操作'), 'link', '查看详情').click()
  await page.waitForURL('**/#settings/plugins/sdk-example')
  const message = main(page).getByLabel('问候语', { exact: true })
  await message.fill('CordisS browser configuration')
  const [configured] = await Promise.all([
    responseFor(page, '/v1/plugins/plugin-manager/config/sdk-example', 'POST'),
    named(main(page), 'button', '保存').click(),
  ])
  assert.equal(configured.status(), 200)
  await exact(main(page), '配置已保存。').waitFor()
  const effective = await page.request.get(new URL('/v1/plugins/sdk-example/hello', page.url()).href)
  assert.equal((await effective.json()).message, 'CordisS browser configuration')
  await named(toolbar(page), 'link', '插件管理').click()
  await page.waitForURL('**/#settings/plugins')

  const peer = await page.context().newPage()
  try {
    peer.setDefaultTimeout(7000)
    peer.on('pageerror', error => errors.push(error.name))
    await peer.goto(new URL('/#settings/integrations', page.url()).href)
    const integrations = moduleList(peer).locator('a[href="#settings/integrations"]')
    const panel = exact(main(peer), '示例设置')
    await integrations.waitFor()
    await panel.waitFor()

    await page.bringToFront()
    const [disabled] = await Promise.all([
      responseFor(page, '/v1/plugins/plugin-manager/disable', 'POST'),
      named(example, 'button', '停用').click(),
    ])
    assert.equal(disabled.status(), 200)
    await exact(example, '已停用').waitFor()
    await navigationLink.waitFor({ state: 'hidden' })

    await peer.bringToFront()
    await peer.evaluate(() => window.dispatchEvent(new Event('focus')))
    await integrations.waitFor({ state: 'detached' })
    await panel.waitFor({ state: 'detached' })
    await named(sidebar(peer), 'link', 'SDK 示例').waitFor({ state: 'detached' })
    await named(moduleList(peer), 'link', '外观').waitFor()
  } finally {
    await peer.close()
  }
  await page.reload()
  await exact(example, '已停用').waitFor()
  assert.equal(await navigationLink.count(), 0)

  const [enabled] = await Promise.all([
    responseFor(page, '/v1/plugins/plugin-manager/enable', 'POST'),
    named(example, 'button', '启用').click(),
  ])
  assert.equal(enabled.status(), 200)
  await exact(example, '已启用').waitFor()
  await navigationLink.click()
  await page.waitForURL('**/#/app/plugins/sdk-example/counter')
  await assertPageTitle(page, toolbar(page), 'SDK 示例')
  const increase = named(workspace, 'button', '增加')
  await increase.waitFor()
  await increase.click()
  assert.equal(await named(workspace, 'progressbar', '示例进度').getAttribute('value'), '1')

  await named(sidebar(page), 'link', '设置').click()
  await chooseSelect(named(workspace, 'combobox', '语言'), 'en')
  await named(sidebar(page), 'link', 'SDK Example').waitFor()
  await openManagementSection(page, 'Plugin management', { settings: 'Settings', management: 'Management' })
  await named(workspace, 'tab', 'Installed plugins').waitFor()
  await exact(card('SDK example'), 'Enabled').waitFor()
  await named(sidebar(page), 'link', 'Settings').click()
  await chooseSelect(named(workspace, 'combobox', 'Language'), 'zh-CN')
  await named(sidebar(page), 'link', '设置').waitFor()
}

function dockerFixture(rootPath) {
  const socketPath = join(rootPath, 'engine.sock')
  const image = 'registry.test/cordiss/fixture:stable'
  const imageId = 'sha256:' + 'a'.repeat(64)
  const containerId = 'b'.repeat(64)
  const containerName = 'browser-fixture'
  const networkId = 'e'.repeat(64)
  const writes = []
  let pulled = false
  let state
  let created
  let restartCount = 0
  const unowned = {
    Id: 'd'.repeat(64), Names: ['/outside-cordiss'], State: 'exited', Image: 'registry.test/cordiss/other:stable', ImageID: 'sha256:' + 'c'.repeat(64), Labels: {},
    Mounts: [{ Type: 'volume', Name: 'fixture-data', Source: '/fixture/private-volume', Destination: '/data' }],
    NetworkSettings: { Networks: { fixture: { NetworkID: networkId } } },
  }

  const server = createServer(async (request, response) => {
    function json(status, value) {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(value))
    }

    const route = request.method + ' ' + request.url
    if (['POST', 'DELETE'].includes(request.method)) writes.push(route)
    switch (route) {
      case 'GET /v1.41/info':
        return json(200, {
          ServerVersion: '20.10.24', OSType: 'linux', Architecture: 'arm64',
          Containers: state ? 2 : 1, ContainersRunning: Number(state === 'running'), Images: Number(pulled),
          DockerRootDir: rootPath, MemoryLimit: true, SwapLimit: true, CpuCfsQuota: true, PidsLimit: true,
        })
      case 'GET /v1.41/images/json':
        return json(200, pulled ? [{ Id: imageId, RepoTags: [image], Size: 2048, Created: 0 }] : [])
      case 'GET /v1.41/volumes':
        return json(200, { Volumes: [
          { Name: 'fixture-data', Driver: 'local', Scope: 'local', Mountpoint: '/fixture/private-volume' },
          { Name: 'fixture-unused', Driver: 'local', Scope: 'local' },
        ] })
      case 'GET /v1.41/networks':
        return json(200, [{ Id: networkId, Name: 'fixture-network', Driver: 'bridge', Scope: 'local',
          Internal: true, EnableIPv6: false, Options: { value: 'fixture-private-option' } }])
      case `GET /v1.41/images/${encodeURIComponent(image)}/json`:
      case `GET /v1.41/images/${encodeURIComponent(imageId)}/json`:
        return pulled ? json(200, {
          Id: imageId, RepoTags: [image], RepoDigests: [], Os: 'linux', Architecture: 'arm64', Config: {},
        }) : json(404, {})
      case 'GET /v1.41/containers/json?all=1':
        return json(200, state
          ? [unowned, { Id: containerId, Names: ['/' + containerName], State: state, Image: imageId, ImageID: imageId, Labels: created.Labels, Created: 1_700_000_000 }]
          : [unowned])
      case `GET /v1.41/containers/${containerId}/json`:
        return state ? json(200, {
          Id: containerId, Name: '/' + containerName, Image: imageId,
          Created: '2026-01-02T03:04:05.000Z', RestartCount: restartCount,
          State: { Status: state, Running: state === 'running', ExitCode: 0 },
          HostConfig: { NetworkMode: 'none' },
          Config: { Hostname: containerName, Labels: created?.Labels, Tty: false }, NetworkSettings: { Networks: {} },
        }) : json(404, {})
      case `GET /v1.41/containers/${unowned.Id}/json`:
        return json(200, {
          Id: unowned.Id, Name: unowned.Names[0], Image: unowned.ImageID,
          State: { Status: unowned.State }, HostConfig: { NetworkMode: 'bridge' },
          Config: { Hostname: 'outside-cordiss', Labels: {} }, NetworkSettings: unowned.NetworkSettings,
        })
      case `GET /v1.41/containers/${containerId}/stats?stream=false`:
        return state === 'running' ? json(200, {
          id: containerId, read: '2026-01-02T03:04:06.000Z',
          cpu_stats: { cpu_usage: { total_usage: 125 }, system_cpu_usage: 200, online_cpus: 2 },
          precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 100 },
          memory_stats: { usage: 3 * 1024 ** 2, limit: 4 * 1024 ** 2, stats: { inactive_file: 1024 ** 2 } },
          pids_stats: { current: 7 },
          networks: { eth0: { rx_bytes: 4096, tx_bytes: 1024 } },
          blkio_stats: { io_service_bytes_recursive: [{ op: 'read', value: 8192 }] },
        }) : json(404, {})
      case `GET /v1.41/containers/${containerId}/logs?stdout=true&stderr=true&tail=200`: {
        const line = Buffer.from('fixture container output')
        const frame = Buffer.alloc(8)
        frame[0] = 1
        frame.writeUInt32BE(line.length, 4)
        response.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' })
        return response.end(Buffer.concat([frame, line]))
      }
      case `POST /v1.41/images/create?${new URLSearchParams({ fromImage: image })}`:
        pulled = true
        return json(200, { status: 'Downloaded' })
      case `POST /v1.41/containers/create?name=${containerName}`: {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        created = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        state = 'created'
        return json(201, { Id: containerId })
      }
      case `POST /v1.41/containers/${containerId}/start`:
        state = 'running'
        return response.writeHead(204).end()
      case `POST /v1.41/containers/${containerId}/restart?t=10`:
        restartCount += 1
        return response.writeHead(204).end()
      case `POST /v1.41/containers/${containerId}/stop?t=10`:
        state = 'exited'
        return response.writeHead(204).end()
      case `DELETE /v1.41/containers/${containerId}?force=false&v=false`:
        state = undefined
        return response.writeHead(204).end()
      default:
        return json(404, {})
    }
  })

  return {
    config: {
      docker: { socketPath, requestTimeoutMs: 1000,
        rootBudget: { rootPath, minFreeBytes: 1, minPullFreeBytes: 1 } },
      dockerConfig: { vendorContainerId: 'c'.repeat(64), allowedImages: [image] },
    },
    image, imageId, containerId, containerName, writes,
    get created() { return created },
    imageRemoved() { pulled = false },
    start: () => once(server.listen(socketPath), 'listening'),
    async close() {
      if (!server.listening) return
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

async function verifyServicePlugins(page) {
  const catalog = '#settings/plugins'
  const workspace = main(page)
  const origin = new URL(page.url()).origin
  const connectors = [
    ['media-subscriptions', '影音订阅', 'GET', '/v1/plugins/media-subscriptions/feed'],
    ['model-services', '模型服务', 'GET', '/v1/plugins/model-services/services'],
    ['proxy-services', '代理服务', 'POST', '/v1/actions/proxy-services.services'],
  ]
  async function responseStatus(method, endpoint) {
    const options = method === 'POST' ? { headers: { Origin: origin }, data: { input: {} } } : undefined
    const response = await page.request.fetch(origin + endpoint, { method, ...options })
    const status = response.status()
    await response.dispose()
    return status
  }
  for (const [id, label, method, endpoint] of connectors) {
    await page.goto(origin + '/' + catalog)
    await named(workspace, 'tab', '插件商店').click()
    const plugin = workspace.getByRole('listitem').filter({ has: named(page, 'heading', label) })
    const entry = named(sidebar(page), 'link', label)
    await named(plugin, 'button', '安装').waitFor()
    assert.equal(await entry.count(), 0, 'Available catalog plugins are optional')
    assert.equal(await responseStatus(method, endpoint), 404)
    const [installation] = await Promise.all([
      responseFor(page, '/v1/plugins/plugin-manager/install', 'POST'),
      named(plugin, 'button', '安装').click(),
    ])
    assert.equal(installation.status(), 200)
    await entry.waitFor()
    await entry.click()
    await page.waitForURL('**/#/app/plugins/' + id)
    await assertPageTitle(page, toolbar(page), label)
    assert.equal(await responseStatus(method, endpoint), 200)
    if (id === 'model-services') {
      await named(moduleList(page), 'heading', '模型服务').waitFor()
      await named(moduleList(page), 'link', '上游服务').click()
      await assertPageTitle(page, toolbar(page), '上游服务')
      await named(moduleList(page), 'heading', '模型服务').waitFor()
    }
    await page.goto(origin + '/' + catalog)
    await named(workspace, 'tab', '已安装插件').waitFor()
    await named(plugin, 'button', '停用').click()
    await entry.waitFor({ state: 'detached' })
    assert.equal(await responseStatus(method, endpoint), 404, 'A disabled plugin no longer serves its API')
  }
}

async function verifyBuiltinCapabilities(page) {
  const origin = new URL(page.url()).origin
  await page.goto(origin + '/#settings/plugins')
  await named(main(page), 'tab', '已安装插件').waitFor()
  assert.equal(await main(page).getByRole('heading', { name: '服务健康' }).count(), 0)
  await named(main(page), 'tab', '插件商店').click()
  assert.equal(await main(page).getByRole('heading', { name: '服务健康' }).count(), 0)
  assert.equal(await main(page).getByRole('heading', { name: '文件校验' }).count(), 0)
  assert.equal(await named(sidebar(page), 'link', '服务健康').count(), 0)
  assert.equal((await page.request.get(origin + '/v1/system/health')).status(), 200)
  await page.goto(origin + '/#/app/plugins/service-health')
  await page.waitForURL('**/#overview')
  await page.goto(origin + '/#settings/plugins/service-health')
  await page.waitForURL('**/#settings/workspace')
  await page.goto(origin + '/#settings/workspace')
  await named(main(page), 'button', '配置服务健康').click()
  const dialog = named(page, 'dialog', '配置服务健康')
  await dialog.getByLabel('启用本机检查', { exact: true }).waitFor()
  await named(dialog, 'button', '关闭').click()
}

async function verifyTableDensity(page) {
  const origin = new URL(page.url()).origin
  const settings = origin + '/#settings/workspace'
  await page.goto(settings)
  const select = named(main(page), 'combobox', '桌面列表密度')
  await assertSelectDesign(select)
  await chooseSelect(select, 'compact')
  await page.reload()
  await select.waitFor()
  assert.equal(await selectValue(select), 'compact')
  await visitPlugin(page, '文件')
  const list = named(toolbar(page), 'button', '列表视图')
  await list.click()
  const cell = main(page).locator('.cordiss-ui-table td').first()
  await cell.waitFor()
  assert.equal(await cell.evaluate(element => getComputedStyle(element).paddingBlockStart), '5px')
  await named(toolbar(page), 'button', '图标视图').click()
  await page.goto(settings)
  await chooseSelect(select, 'standard')
}

async function verifyDevice(page, docker) {
  const connectionsPath = '/v1/plugins/device/connections'
  const connectionsPattern = `**${connectionsPath}`
  const overviewLink = named(moduleList(page), 'link', '概览')
  const containersLink = named(moduleList(page), 'link', '容器')
  const imagesLink = named(moduleList(page), 'link', '镜像')
  const workspace = main(page)
  assert.equal((await fetch(new URL(connectionsPath, page.url()))).status, 401)
  const deviceReads = []
  const recordRead = request => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/v1/actions/device.')) deviceReads.push(pathname)
  }
  const openAgain = async () => {
    deviceReads.length = 0
    await visitPlugin(page, '概览')
    await visitPlugin(page, '设备与 Docker')
  }
  page.on('request', recordRead)
  try {
    const [connections, engine] = await Promise.all([
      responseFor(page, connectionsPath, 'GET'),
      responseFor(page, '/v1/actions/device.docker-status', 'POST'),
      visitPlugin(page, '设备与 Docker'),
    ])
    await page.waitForURL('**/#/app/plugins/device')
    await assertPageTitle(page, toolbar(page), '概览')
    await moduleList(page).waitFor()
    assert.equal(await overviewLink.getAttribute('aria-current'), 'page')
    await containersLink.waitFor()
    await imagesLink.waitFor()
    assert.deepEqual(await connections.json(), { nas: false, docker: true })
    assert.equal(engine.status(), 503)
    assert.deepEqual(await engine.json(), { error: 'engine_unavailable' })
    await named(main(page), 'heading', 'Docker').waitFor()
    const connectionFailure = main(page).getByRole('alert').filter({ hasText: 'Docker 没有响应' })
    await connectionFailure.waitFor()
    assert.equal(await main(page).getByRole('alert').count(), 1)
    assert.equal(await named(main(page), 'heading', '容器').count(), 0)
    assert.equal(await named(main(page), 'heading', '镜像').count(), 0)
    assert.deepEqual(deviceReads, ['/v1/actions/device.docker-status'])

    await page.route(connectionsPattern, route => route.fulfill({ json: { nas: false, docker: false } }))
    await openAgain()
    await named(main(page), 'heading', '还没有连接 Docker 或 NAS').waitFor()
    assert.equal(await named(main(page), 'heading', 'Docker').count(), 0)
    assert.equal(await named(main(page), 'heading', '设备状态').count(), 0)
    assert.deepEqual(deviceReads, [])
    await page.unroute(connectionsPattern)

    await page.route(connectionsPattern, route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
    await openAgain()
    await main(page).getByRole('alert').filter({ hasText: '暂时无法读取设备状态' }).waitFor()
    assert.equal(await named(main(page), 'heading', '还没有连接 Docker 或 NAS').count(), 0)
    assert.deepEqual(deviceReads, [])
    await page.unroute(connectionsPattern)

    await docker.start()
    await openAgain()
    await named(workspace, 'heading', '最近创建的容器').waitFor()
    assert.equal(await named(workspace, 'heading', 'Docker').count(), 0)
    assert.equal(await named(workspace, 'heading', '最近创建的容器').locator('svg[aria-hidden="true"]').count(), 1)
    assert.equal(await named(workspace, 'link', '查看全部容器').locator('svg[aria-hidden="true"]').count(), 1)
    await workspace.locator('.docker-overview-metrics').getByRole('link').first().waitFor()
    assert.equal(await exact(workspace, '20.10.24').count(), 0)
    await named(workspace, 'region', '最近创建的容器').getByRole('table').waitFor()
    assert.deepEqual(deviceReads.sort(), ['containers', 'docker-status', 'images'].map(name => `/v1/actions/device.${name}`))

    const dockerStatusRoute = '**/v1/actions/device.docker-status'
    await page.route(dockerStatusRoute, route => route.fulfill({ status: 503, json: { error: 'engine_unavailable' } }))
    try {
      const [failure] = await Promise.all([
        responseFor(page, '/v1/actions/device.docker-status', 'POST'),
        page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ])
      assert.equal(failure.status(), 503)
      await connectionFailure.waitFor()
      assert.equal(await workspace.locator('.docker-overview-metrics').getByRole('link').count(), 2,
        'A failed refresh retains the last container and image counts')
    } finally {
      await page.unroute(dockerStatusRoute)
    }
    await Promise.all([
      responseFor(page, '/v1/actions/device.docker-status', 'POST'),
      page.evaluate(() => window.dispatchEvent(new Event('focus'))),
    ])
    await connectionFailure.waitFor({ state: 'hidden' })

    deviceReads.length = 0
    await named(workspace, 'link', '查看全部容器').click()
    await page.waitForURL('**/#/app/plugins/device/containers')
    await assertPageTitle(page, toolbar(page), '容器')
    assert.equal(await containersLink.getAttribute('aria-current'), 'page')
    const unowned = workspace.getByRole('row').filter({ has: exact(page, 'outside-cordiss') })
    await exact(unowned, '只读').waitFor()
    assert.deepEqual(await unowned.getByRole('button').allTextContents(), ['outside-cordiss'])
    assert.deepEqual(deviceReads.sort(), ['containers', 'docker-status', 'images'].map(name => `/v1/actions/device.${name}`))
    const containerSearch = named(workspace, 'searchbox', '搜索容器')
    const stateFilter = named(workspace, 'combobox', '容器状态')
    await containerSearch.fill('not-an-existing-fixture')
    await exact(workspace, '没有匹配结果').waitFor()
    await containerSearch.clear()
    await unowned.waitFor()
    await chooseSelect(stateFilter, 'running')
    await exact(workspace, '没有匹配结果').waitFor()
    await chooseSelect(stateFilter, 'all')
    await unowned.waitFor()
    assert.equal(await workspace.getByRole('table').count(), 1)
    assert.equal(await named(workspace, 'button', '拉取镜像').count(), 0)
    assert.equal(await named(workspace, 'button', '创建容器').isDisabled(), true)

    async function submit(action, button) {
      const [response] = await Promise.all([
        responseFor(page, '/v1/actions/device.' + action, 'POST'),
        button.click(),
      ])
      assert.equal(response.status(), 200)
      const { result } = await response.json()
      assert.equal(typeof result.taskId, 'string')
    }

    deviceReads.length = 0
    await imagesLink.click()
    await page.waitForURL('**/#/app/plugins/device/images')
    await assertPageTitle(page, toolbar(page), '镜像')
    assert.equal(await imagesLink.getAttribute('aria-current'), 'page')
    const openPull = named(workspace, 'button', '拉取镜像')
    await openPull.waitFor()
    assert.deepEqual(deviceReads.sort(), ['docker-status', 'images'].map(name => `/v1/actions/device.${name}`))
    assert.equal(await named(workspace, 'button', '创建容器').count(), 0)
    await openPull.click()
    const pull = named(page, 'dialog', '拉取镜像')
    await chooseSelect(named(pull, 'combobox', '镜像'), docker.image)
    await submit('pull', named(pull, 'button', '拉取镜像'))
    await pull.waitFor({ state: 'hidden' })
    const images = workspace.getByRole('table').filter({ has: named(page, 'columnheader', '大小') })
    await exact(images, docker.image).waitFor()
    await page.reload()
    await assertPageTitle(page, toolbar(page), '镜像')
    await exact(images, docker.image).waitFor()

    await containersLink.click()
    await page.waitForURL('**/#/app/plugins/device/containers')
    await named(workspace, 'button', '创建容器').click()
    const create = named(page, 'dialog', '创建容器')
    await chooseSelect(named(create, 'combobox', '镜像'), docker.image)
    await named(create, 'textbox', '容器名称').fill(docker.containerName)
    await submit('create', named(create, 'button', '创建容器'))
    const managed = workspace.getByRole('row').filter({ has: exact(page, docker.containerName) })
    await exact(managed, '已创建').waitFor()
    await exact(managed, '受控').waitFor()
    await exact(managed, docker.image).waitFor()
    assert.equal(await exact(managed, docker.imageId).count(), 0)

    await submit('start', named(managed, 'button', '启动容器 ' + docker.containerName))
    await exact(managed, '运行中').waitFor()
    await named(managed, 'button', docker.containerName).click()
    const inspection = named(page, 'dialog', docker.containerName)
    await exact(inspection, '网络模式').waitFor()
    await assertTabIcons(inspection)
    await exact(inspection, 'none').waitFor()
    assert.equal(deviceReads.includes('/v1/actions/device.container-stats'), false)
    const [stats] = await Promise.all([
      responseFor(page, '/v1/actions/device.container-stats', 'POST'),
      named(inspection, 'tab', '资源').click(),
    ])
    assert.equal(stats.status(), 200)
    await exact(inspection, 'CPU 使用率').waitFor()
    await exact(inspection, '50%').waitFor()
    await exact(inspection, '2 MiB').waitFor()
    await exact(inspection, '4 KiB').waitFor()
    await exact(inspection, '8 KiB').waitFor()
    await named(inspection, 'tab', '日志').click()
    await exact(inspection, 'fixture container output').waitFor()
    await named(inspection, 'button', '关闭').click()
    await inspection.waitFor({ state: 'hidden' })
    await named(managed, 'button', '重启容器 ' + docker.containerName).click()
    const confirm = named(page, 'dialog', '确认')
    await submit('restart', named(confirm, 'button', '确认'))
    await named(managed, 'button', '停止容器 ' + docker.containerName).click()
    await submit('stop', named(confirm, 'button', '确认'))
    await exact(managed, '已停止').waitFor()

    await imagesLink.click()
    const imageName = named(images, 'button', docker.image)
    await imageName.click()
    const imageDetails = named(page, 'dialog', docker.image)
    const usage = named(imageDetails, 'region', '使用此镜像的容器')
    await exact(imageDetails, docker.imageId).waitFor()
    await exact(imageDetails, '2 KiB').waitFor()
    await exact(usage, '已停止').waitFor()
    await exact(imageDetails, '当前 Docker 连接未开放镜像删除。').waitFor()
    assert.equal(await named(imageDetails, 'button', '删除镜像').count(), 0)
    await named(usage, 'button', docker.containerName).click()
    await exact(inspection, '网络模式').waitFor()
    await named(inspection, 'button', '关闭').click()
    await inspection.waitFor({ state: 'hidden' })
    await containersLink.click()

    await named(managed, 'button', '删除容器 ' + docker.containerName).click()
    await submit('remove', named(confirm, 'button', '确认'))
    await confirm.waitFor({ state: 'hidden' })
    await managed.waitFor({ state: 'detached' })
    assert.deepEqual(docker.writes, [
      `POST /v1.41/images/create?${new URLSearchParams({ fromImage: docker.image })}`,
      `POST /v1.41/containers/create?name=${docker.containerName}`,
      `POST /v1.41/containers/${docker.containerId}/start`,
      `POST /v1.41/containers/${docker.containerId}/restart?t=10`,
      `POST /v1.41/containers/${docker.containerId}/stop?t=10`,
      `DELETE /v1.41/containers/${docker.containerId}?force=false&v=false`,
    ])
    assert.equal(docker.created.Image, docker.imageId)
    assert.equal(docker.created.HostConfig.NetworkMode, 'none')

    await overviewLink.click()
    const actions = named(workspace, 'region', '最近的 Docker 操作')
    await exact(actions, '删除容器').waitFor()
    await named(actions, 'link', '查看任务').waitFor()

    await page.setViewportSize({ width: 430, height: 932 })
    try {
      await moduleList(page).waitFor({ state: 'hidden' })
      const toggle = named(toolbar(page), 'button', '展开列表')
      assert.ok((await toggle.boundingBox()).x < (await named(toolbar(page), 'heading', '概览').boundingBox()).x)
      assert.match(await toggle.locator('svg').getAttribute('class'), /panel-left-open/)
      await named(toolbar(page), 'button', '展开列表').click()
      await imagesLink.click()
      await page.waitForURL('**/#/app/plugins/device/images')
      await assertPageTitle(page, toolbar(page), '镜像')
      await moduleList(page).waitFor({ state: 'hidden' })
      await exact(images, docker.image).waitFor()
    } finally {
      await page.setViewportSize({ width: 1343, height: 895 })
    }
    await verifyEligibleImageRemoval(page, docker, imageName, imageDetails)
    await verifyDockerInfrastructure(page, docker)
  } finally {
    page.off('request', recordRead)
  }
}

async function verifyDockerInfrastructure(page, docker) {
  const writes = docker.writes.length
  const workspace = main(page)
  const volume = named(workspace, 'button', 'fixture-data')
  const [volumeResponse] = await Promise.all([
    responseFor(page, '/v1/actions/device.volumes', 'POST'),
    named(moduleList(page), 'link', '数据卷').click(),
  ])
  assert.equal(volumeResponse.status(), 200)
  assert.doesNotMatch(await volumeResponse.text(), /private-volume|Mountpoint/)
  await assertPageTitle(page, toolbar(page), '数据卷')
  await volume.waitFor()
  assert.equal(await workspace.locator('.docker-infrastructure').evaluate(element => {
    const style = getComputedStyle(element)
    return style.borderTopWidth === '0px' && style.paddingTop === '0px'
  }), true, 'Standalone volumes do not have a top separator')
  const usage = named(workspace, 'combobox', '使用情况')
  await assertSelectDesign(usage)
  await chooseSelect(usage, 'unused')
  await named(workspace, 'button', 'fixture-unused').waitFor()
  assert.equal(await volume.count(), 0)
  await chooseSelect(usage, 'used')
  await volume.click()
  const details = named(page, 'dialog', 'fixture-data')
  await named(details, 'button', 'outside-cordiss').click()
  const container = named(page, 'dialog', 'outside-cordiss')
  await exact(container, 'bridge').waitFor()
  await named(container, 'button', '关闭').click()
  await container.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.textContent === 'fixture-data')

  await page.setViewportSize({ width: 360, height: 780 })
  try {
    await named(toolbar(page), 'button', '展开列表').click()
    const [networkResponse] = await Promise.all([
      responseFor(page, '/v1/actions/device.networks', 'POST'),
      named(moduleList(page), 'link', '网络').click(),
    ])
    assert.equal(networkResponse.status(), 200)
    assert.doesNotMatch(await networkResponse.text(), /private-option|Options/)
    await assertPageTitle(page, toolbar(page), '网络')
    const network = named(workspace, 'button', 'fixture-network')
    await network.waitFor()
    assert.equal(await workspace.locator('.docker-infrastructure').evaluate(element => {
      const style = getComputedStyle(element)
      return style.borderTopWidth === '0px' && style.paddingTop === '0px'
    }), true, 'Standalone networks do not have a top separator')
    const search = named(workspace, 'searchbox', '搜索网络')
    await assertSelectDesign(named(workspace, 'combobox', '使用情况'), { mobile: true })
    await search.fill('no matching network')
    await exact(workspace, '没有匹配结果').waitFor()
    await search.fill('fixture-network')
    await network.waitFor()
    const [refreshed] = await Promise.all([
      responseFor(page, '/v1/actions/device.networks', 'POST'),
      page.evaluate(() => window.dispatchEvent(new Event('focus'))),
    ])
    assert.equal(refreshed.status(), 200)
    const networkRoute = '**/v1/actions/device.networks'
    await page.route(networkRoute, route => route.fulfill({ status: 503, json: { error: 'engine_unavailable' } }))
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await exact(workspace, '刷新失败，显示上次读取的结果。').waitFor()
      await network.waitFor()
    } finally {
      await page.unroute(networkRoute)
    }
    await network.click()
    const networkDetails = named(page, 'dialog', 'fixture-network')
    await exact(networkDetails, '内部网络').waitFor()
    await exact(networkDetails, 'IPv6').waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await named(networkDetails, 'button', '关闭').click()
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
  assert.equal(docker.writes.length, writes)
}

async function verifyEligibleImageRemoval(page, docker, imageName, imageDetails) {
  const detailRoute = '**/v1/actions/device.image-detail'
  const removeRoute = '**/v1/actions/device.remove-image'
  const taskRoute = '**/v1/plugins/tasks/status?id=image-cleanup-browser-fixture'
  let usageComplete = false
  let submissions = 0

  // The Unix fixture uses vendor protection. Exercise the eligible drawer using the same real
  // detail data and simulate a successful standalone operation at the browser action boundary.
  await page.route(detailRoute, async route => {
    const response = await route.fetch()
    const { result } = await response.json()
    assert.deepEqual(result.image.containers, [])
    await route.fulfill({ response, json: { result: { image: {
      ...result.image, usageComplete, canRemove: usageComplete,
      removeBlocked: usageComplete ? null : 'image_usage_unavailable',
    } } } })
  })
  await page.route(removeRoute, async route => {
    assert.deepEqual(route.request().postDataJSON(), { input: { id: docker.imageId } })
    submissions += 1
    await route.fulfill({ json: { result: { taskId: 'image-cleanup-browser-fixture' } } })
  })
  await page.route(taskRoute, async route => {
    docker.imageRemoved()
    await route.fulfill({ json: { id: 'image-cleanup-browser-fixture', status: 'succeeded' } })
  })
  try {
    await imageName.click()
    await exact(imageDetails, '暂时无法确认容器是否使用此镜像，请重试。').waitFor()
    assert.equal(await exact(imageDetails, '没有容器使用此镜像。').count(), 0)
    assert.equal(await named(imageDetails, 'button', '删除镜像').count(), 0)
    await named(imageDetails, 'button', '关闭').click()
    await imageDetails.waitFor({ state: 'hidden' })
    usageComplete = true
    await imageName.click()
    await exact(imageDetails, '没有容器使用此镜像。').waitFor()
    const remove = named(imageDetails, 'button', '删除镜像')
    const confirm = named(page, 'dialog', '确认删除镜像')
    await remove.click()
    await named(confirm, 'button', '取消').click()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(submissions, 0)
    await remove.click()
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).searchParams.get('id') === 'image-cleanup-browser-fixture'),
      named(confirm, 'button', '确认删除镜像').click(),
    ])
    await confirm.waitFor({ state: 'hidden' })
    await named(sidebar(page), 'link', '文件').waitFor()
    await imageDetails.waitFor({ state: 'hidden' })
    await imageName.waitFor({ state: 'detached' })
    assert.equal(submissions, 1)
  } finally {
    await page.unroute(taskRoute)
    await page.unroute(removeRoute)
    await page.unroute(detailRoute)
  }
}

async function verifyFiles(page, userId) {
  await visitPlugin(page, '文件')
  await page.waitForURL('**/#/app/plugins/storage')
  await assertPageTitle(page, moduleList(page), '文件')
  await named(moduleList(page), 'button', '收起列表').click()
  assert.equal(await toolbar(page).locator('.page-heading').count(), 0, 'Collapsed Files does not duplicate the breadcrumb title')
  await named(toolbar(page), 'button', '展开列表').click()
  const quickAccess = named(moduleList(page), 'group', '快速访问')
  const homeShortcut = named(quickAccess, 'link', '主目录')
  assert.equal(await homeShortcut.getAttribute('aria-current'), 'page')
  const workspace = main(page)
  const fileControls = toolbar(page)
  const goUp = named(fileControls, 'button', '上一级')
  assert.equal(await goUp.isDisabled(), true)
  assert.equal(await named(fileControls, 'button', '新建文件夹').count(), 0)
  assert.equal(await named(fileControls, 'button', '上传文件').count(), 0)
  for (const folder of ['图库', '音乐', '文档', '视频', '下载']) {
    await named(workspace, 'button', folder).waitFor()
    await named(quickAccess, 'link', folder).waitFor()
  }
  assert.equal(await workspace.getByRole('table').count(), 0)
  const surface = named(workspace, 'region', '当前文件夹')
  const entry = name => surface.locator('[data-file-entry]').filter({ has: exact(page, name) })
  const selected = surface.locator('[data-file-selected="true"]')
  const openFolderActions = named(fileControls, 'button', '文件夹操作')
  const folderActions = named(page, 'dialog', '文件夹操作')
  const path = named(fileControls, 'navigation', '路径')
  assert.equal(await path.locator('[aria-current=location]').textContent(), 'Home')
  const documents = named(quickAccess, 'link', '文档')
  await documents.click()
  await page.waitForURL('**/#/app/plugins/storage/home/*')
  await exact(path, '文档').waitFor()
  assert.equal(await documents.getAttribute('aria-current'), 'page')
  await goUp.click()
  await page.waitForURL('**/#/app/plugins/storage')
  await named(workspace, 'button', '文档').waitFor()
  assert.equal(await goUp.isDisabled(), true)

  const footer = exact(workspace, '账户存储用量')
  await footer.waitFor()
  const mainBox = await workspace.boundingBox()
  const surfaceBox = await surface.boundingBox()
  const footerBox = await footer.boundingBox()
  assert.ok(surfaceBox?.height > 400, 'File canvas spans the available desktop workspace')
  assert.ok(mainBox.y + mainBox.height - footerBox.y - footerBox.height <= 32, 'The account quota sits at the bottom')

  await surface.press('Shift+F10')
  await folderActions.waitFor()
  assert.equal(await named(folderActions, 'button', '下载').count(), 0)
  await named(folderActions, 'button', '新建文件夹').press('Escape')
  await folderActions.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.matches('.storage-canvas'))

  const gridView = named(fileControls, 'button', '图标视图')
  const listView = named(fileControls, 'button', '列表视图')
  assert.equal(await gridView.getAttribute('aria-pressed'), 'true')
  const toolbarStyle = button => button.evaluate(element => {
    const style = getComputedStyle(element)
    const box = element.getBoundingClientRect()
    const icon = element.querySelector('svg')?.getBoundingClientRect()
    return { width: box.width, height: box.height, iconWidth: icon?.width, iconHeight: icon?.height,
      radius: style.borderRadius, color: style.color, background: style.backgroundColor }
  })
  assert.deepEqual(await toolbarStyle(named(fileControls, 'button', '搜索文件')),
    await toolbarStyle(named(toolbar(page), 'button', '站内信')),
    'File and workspace actions share the same toolbar appearance')

  const name = '浏览器验收.bin'
  const folder = '01-验收目录'
  const sortFolder = '02-排序验收'
  const bytes = Buffer.from([0, 37, 240, 12, 255])
  const storage = '/v1/plugins/storage/user/' + userId
  async function createFolderFromMenu(folderName) {
    await named(folderActions, 'button', '新建文件夹').click()
    const editor = named(page, 'dialog', '新建文件夹')
    await editor.getByLabel('名称', { exact: true }).fill(folderName)
    const [created] = await Promise.all([
      responseFor(page, storage + '/entries', 'POST'),
      named(editor, 'button', '保存').click(),
    ])
    assert.equal(created.status(), 201)
    await named(workspace, 'button', folderName).waitFor()
    return (await created.json()).id
  }

  await surface.click({ button: 'right', position: { x: 12, y: surfaceBox.height - 10 } })
  assert.equal(await named(folderActions, 'button', '删除').count(), 0)
  const folderId = await createFolderFromMenu(folder)
  const populated = await surface.boundingBox()
  await surface.click({ button: 'right', position: { x: 12, y: populated.height - 10 } })
  const sortFolderId = await createFolderFromMenu(sortFolder)

  await openFolderActions.click()
  await named(named(folderActions, 'radiogroup', '图标大小'), 'radio', '大').check()
  const descending = named(folderActions, 'radio', '降序')
  await descending.check()
  await descending.press('Escape')
  await folderActions.waitFor({ state: 'hidden' })
  const folderItems = named(workspace, 'list', '图标视图').locator('.storage-file-name')
  assert.equal(await named(workspace, 'list', '图标视图').getAttribute('data-icon-size'), 'large')
  const folderOrder = async () => (await folderItems.allTextContents()).filter(name => name === sortFolder || name === folder)
  assert.deepEqual(await folderOrder(), [sortFolder, folder])
  await page.reload()
  await named(workspace, 'button', sortFolder).waitFor()
  assert.equal(await named(workspace, 'list', '图标视图').getAttribute('data-icon-size'), 'large')
  assert.deepEqual(await folderOrder(), [sortFolder, folder], 'Sort order persists through reload')

  const child = entry(folder)
  await child.click()
  assert.equal(await child.getAttribute('data-file-selected'), 'true')
  assert.equal(await path.locator('[aria-current=location]').textContent(), 'Home', 'A desktop click selects a folder')
  const other = entry(sortFolder)
  await other.click({ modifiers: ['ControlOrMeta'] })
  assert.equal(await selected.count(), 2)
  await other.click({ button: 'right' })
  const selectedMenu = named(page, 'dialog', '更多 · ' + sortFolder)
  await named(selectedMenu, 'button', '批量移到回收站').waitFor()
  await named(selectedMenu, 'button', '批量移到回收站').press('Escape')
  await selectedMenu.waitFor({ state: 'hidden' })
  await surface.press('Escape')
  assert.equal(await selected.count(), 0)
  await child.click()
  await other.click({ modifiers: ['Shift'] })
  assert.equal(await selected.count(), 2)
  await surface.press('ControlOrMeta+a')
  assert.equal(await selected.count(), await surface.locator('[data-file-entry]').count())

  await child.dblclick()
  await exact(path, folder).waitFor()
  await goUp.click()
  await exact(path, 'Home').waitFor()
  await child.press('Shift+F10')
  const renameFolder = named(page, 'button', '重命名')
  await renameFolder.waitFor()
  await renameFolder.press('Escape')
  await child.click({ button: 'right' })
  const itemMenu = named(page, 'dialog', '更多 · ' + folder)
  assert.equal(await named(itemMenu, 'button', '下载').count(), 0, 'Folders have an open action and no file download action')
  await named(itemMenu, 'button', '打开').click()
  assert.equal(await path.locator('[aria-current=location]').textContent(), folder)
  const goToRoot = named(path, 'button', 'Home')
  await goToRoot.waitFor()
  assert.equal(await goToRoot.locator('svg[aria-hidden=true]').count(), 1)
  await exact(workspace, '暂无文件').waitFor()
  await openFolderActions.click()
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    named(folderActions, 'button', '上传文件').click(),
  ])
  const [uploaded] = await Promise.all([
    responseFor(page, storage + '/files', 'POST'),
    chooser.setFiles({
      name,
      mimeType: 'application/octet-stream',
      buffer: bytes,
    }),
  ])
  assert.equal(uploaded.status(), 201)
  assert.equal(new URL(uploaded.url()).searchParams.get('parentId'), folderId)
  const { id } = await uploaded.json()
  const uploadDialog = named(page, 'dialog', '上传文件')
  await exact(uploadDialog, '已完成').waitFor()
  await named(uploadDialog, 'button', '关闭').click()
  await uploadDialog.waitFor({ state: 'hidden' })
  const tile = workspace.getByRole('listitem').filter({ has: exact(page, name) })
  await tile.waitFor()
  const openSearch = named(fileControls, 'button', '搜索文件')
  const search = named(named(page, 'dialog', '搜索文件'), 'searchbox', '搜索文件')
  assert.equal(await search.count(), 0)
  await openSearch.click()
  await search.waitFor()
  assert.equal(await search.evaluate(element => element === document.activeElement), true)
  await search.fill('验收.BIN')
  await tile.waitFor()
  await search.fill('不匹配的文件名')
  await exact(workspace, '没有匹配结果').waitFor()
  await tile.waitFor({ state: 'detached' })
  await named(page, 'button', '清除搜索').click()
  await search.press('Enter')
  await search.waitFor({ state: 'hidden' })
  await tile.waitFor()

  await page.setViewportSize({ width: 437, height: 835 })
  const expand = named(toolbar(page), 'button', '展开列表')
  await expand.waitFor()
  const headerRow = await Promise.all([expand.boundingBox(), goUp.boundingBox(), gridView.boundingBox()])
  assert.ok(headerRow.every(Boolean) && headerRow.every(box => Math.abs(box.y - headerRow[0].y) < 2),
    'The collapsed file header stays on one row on mobile')
  assert.equal(await toolbar(page).locator('.page-heading').count(), 0, 'File breadcrumbs replace the repeated module title')
  await page.setViewportSize({ width: 320, height: 568 })
  try {
    await gridView.waitFor()
    assert.ok((await gridView.boundingBox()).height >= 44)
    assert.ok(await workspace.evaluate(element => element.scrollWidth <= element.clientWidth))
    await openFolderActions.click()
    await folderActions.waitFor()
    assert.equal(await folderActions.getAttribute('data-presentation'), 'drawer')
    await named(folderActions, 'radio', '降序').press('Escape')
    await folderActions.waitFor({ state: 'hidden' })
    await goUp.click()
    const mobileFolder = entry(folder)
    await mobileFolder.waitFor()
    await mobileFolder.scrollIntoViewIfNeeded()
    assert.equal(await named(workspace, 'button', '更多 · ' + folder).count(), 0)
    const touch = await page.context().newCDPSession(page)
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    try {
      const box = await mobileFolder.boundingBox()
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      })
      try {
        await itemMenu.waitFor()
        assert.equal(await itemMenu.getAttribute('data-presentation'), 'drawer')
      } finally {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
      await named(itemMenu, 'button', '打开').press('Escape')
      await itemMenu.waitFor({ state: 'hidden' })
      assert.equal(await path.locator('[aria-current=location]').textContent(), 'Home')
    } finally {
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false })
      await touch.detach()
    }
    await mobileFolder.click()
    await exact(path, folder).waitFor()
    await tile.waitFor()
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
  await listView.click()
  assert.equal(await listView.getAttribute('aria-pressed'), 'true')
  await openFolderActions.click()
  await named(folderActions, 'radiogroup', '排序').waitFor()
  assert.equal(await named(folderActions, 'radiogroup', '图标大小').count(), 0)
  await named(folderActions, 'radio', '降序').press('Escape')
  const row = workspace.getByRole('row').filter({ has: exact(page, name) })
  await row.waitFor()
  assert.equal(await named(row, 'button', '更多 · ' + name).count(), 0)
  const openFileMenu = () => entry(name).press('Shift+F10')
  await entry(name).click({ button: 'right' })
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    named(page, 'button', '下载').click(),
  ])
  assert.equal(download.suggestedFilename(), name)
  assert.deepEqual(await readFile(await download.path()), bytes)
  await row.waitFor()
  await openFileMenu()
  await named(page, 'button', '移动').click()
  const move = named(page, 'dialog', '移动')
  const [moved] = await Promise.all([
    responseFor(page, storage + '/entries/' + id, 'PATCH'),
    named(move, 'button', '保存').click(),
  ])
  assert.equal(moved.status(), 200)
  await row.waitFor({ state: 'detached' })
  await goToRoot.click()
  await row.waitFor()
  assert.equal(await path.locator('[aria-current=location]').textContent(), 'Home')
  await page.reload()
  await row.waitFor()
  assert.equal(await listView.getAttribute('aria-pressed'), 'true')

  async function pasteFiles(mode, parentId, ids) {
    await exact(workspace, '暂无文件').waitFor()
    const [response] = await Promise.all([
      responseFor(page, storage + '/transfer', 'POST'),
      surface.press('ControlOrMeta+v'),
    ])
    assert.equal(response.status(), 200)
    assert.deepEqual(response.request().postDataJSON(), { mode, parentId, ids })
    return (await response.json()).entries
  }

  const original = entry(name)
  const contentPath = storage + '/entries/' + id + '/content'
  let contentRequests = 0
  const observeContent = request => { if (new URL(request.url()).pathname === contentPath) contentRequests++ }
  page.on('request', observeContent)
  await original.click()
  await original.press('Space')
  const fileInfo = named(page, 'dialog', '文件信息')
  await exact(fileInfo, name).waitFor()
  await exact(fileInfo, '大小').waitFor()
  assert.equal(contentRequests, 0, 'Opening file info does not read file content for the checksum')
  const digest = createHash('sha256').update(bytes).digest('hex')
  await named(fileInfo, 'button', '计算 SHA-256').click()
  await exact(fileInfo, digest).waitFor()
  assert.equal(contentRequests, 1)
  const expected = named(fileInfo, 'textbox', '预期 SHA-256')
  await expected.fill('sha256: ' + digest.toUpperCase())
  await exact(fileInfo, '摘要一致').waitFor()
  await expected.fill('a'.repeat(64))
  await exact(fileInfo, '摘要不一致').waitFor()
  await expected.fill('123')
  await exact(fileInfo, '请输入 64 位十六进制 SHA-256。').waitFor()
  await page.setViewportSize({ width: 390, height: 780 })
  try {
    assert.ok(await fileInfo.evaluate(element => element.scrollWidth <= element.clientWidth), 'Checksum details fit a phone viewport')
    await expected.fill(digest)
    await exact(fileInfo, '摘要一致').waitFor()
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
  await named(fileInfo, 'button', '复制 SHA-256').click()
  await exact(fileInfo, '已复制摘要。').waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), digest)
  await page.context().clearPermissions()
  page.off('request', observeContent)

  // A slow response makes actual byte progress and cancellation observable in the browser.
  await page.evaluate(path => {
    const originalFetch = window.fetch
    window.__restoreChecksumFetch = () => { window.fetch = originalFetch }
    window.fetch = (input, options = {}) => {
      if (new URL(input, location.href).pathname !== path) return originalFetch(input, options)
      window.__checksumAborted = false
      window.__checksumReaderCancelled = false
      options.signal?.addEventListener('abort', () => { window.__checksumAborted = true }, { once: true })
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([0])) },
        cancel() { window.__checksumReaderCancelled = true },
      }), { headers: { 'Content-Length': '5' } }))
    }
  }, contentPath)
  try {
    await named(fileInfo, 'button', '计算 SHA-256').click()
    const progress = named(fileInfo, 'progressbar', '正在计算 SHA-256')
    await progress.waitFor()
    await page.waitForFunction(() => document.querySelector('.storage-checksum progress')?.value === 1)
    await exact(fileInfo, '1 B / 5 B').waitFor()
    await named(fileInfo, 'button', '取消计算').click()
    await exact(fileInfo, '已取消计算。').waitFor()
    await page.waitForFunction(() => window.__checksumAborted && window.__checksumReaderCancelled)
    await named(fileInfo, 'button', '计算 SHA-256').click()
    await progress.waitFor()
    await named(fileInfo, 'button', '关闭').click()
    await fileInfo.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => window.__checksumAborted && window.__checksumReaderCancelled)
  } finally {
    await page.evaluate(() => window.__restoreChecksumFetch())
  }
  await original.press('Space')
  await fileInfo.waitFor()
  await page.evaluate(path => {
    const originalFetch = window.fetch
    window.__restoreChecksumFetch = () => { window.fetch = originalFetch }
    window.fetch = (input, options) => new URL(input, location.href).pathname === path
      ? Promise.resolve(new Response(new Uint8Array(6), { headers: { 'Content-Length': '6' } }))
      : originalFetch(input, options)
  }, contentPath)
  try {
    await named(fileInfo, 'button', '计算 SHA-256').click()
    await exact(fileInfo, '文件已变化，请关闭后重新打开文件信息。').waitFor()
  } finally {
    await page.evaluate(() => window.__restoreChecksumFetch())
  }
  await page.evaluate(({ path, listPath, entryId }) => {
    const originalFetch = window.fetch
    window.__checksumMode = 'denied'
    window.__unexpectedChecksumRead = false
    window.__restoreChecksumFetch = () => { window.fetch = originalFetch }
    window.fetch = async (input, options) => {
      const pathname = new URL(input, location.href).pathname
      if (pathname === path) {
        window.__unexpectedChecksumRead = true
        return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })
      }
      const response = await originalFetch(input, options)
      if (pathname === listPath && window.__checksumMode === 'deleted') {
        const entries = await response.json()
        return new Response(JSON.stringify(entries.filter(entry => entry.id !== entryId)), { status: 200 })
      }
      return response
    }
  }, { path: contentPath, listPath: storage + '/entries', entryId: id })
  try {
    await named(fileInfo, 'button', '计算 SHA-256').click()
    await exact(fileInfo, '无法读取文件，请检查访问权限并重试。').waitFor()
    await page.evaluate(() => { window.__checksumMode = 'deleted'; window.__unexpectedChecksumRead = false })
    await named(fileInfo, 'button', '计算 SHA-256').click()
    await exact(fileInfo, '文件已变化，请关闭后重新打开文件信息。').waitFor()
    assert.equal(await page.evaluate(() => window.__unexpectedChecksumRead), false, 'Deleted files are not downloaded')
  } finally {
    await page.evaluate(() => window.__restoreChecksumFetch())
  }
  await named(fileInfo, 'button', '关闭').click()
  await fileInfo.waitFor({ state: 'hidden' })
  await original.press('ControlOrMeta+c')
  await entry(sortFolder).dblclick()
  await exact(path, sortFolder).waitFor()
  const [copy] = await pasteFiles('copy', sortFolderId, [id])
  assert.notEqual(copy.id, id)
  assert.equal(copy.name, name)
  const copyEntry = entry(name)
  await copyEntry.click()
  await copyEntry.press('ControlOrMeta+x')
  await goUp.click()
  await original.waitFor()
  await entry(folder).dblclick()
  await exact(path, folder).waitFor()
  const [transferred] = await pasteFiles('move', folderId, [copy.id])
  assert.equal(transferred.id, copy.id)
  await entry(name).waitFor()
  await goUp.click()
  await entry(sortFolder).dblclick()
  await exact(workspace, '暂无文件').waitFor()
  await goUp.click()
  await row.waitFor()

  const [dragged] = await Promise.all([
    responseFor(page, storage + '/transfer', 'POST'),
    original.dragTo(entry(sortFolder)),
  ])
  assert.equal(dragged.status(), 200)
  assert.deepEqual(dragged.request().postDataJSON(), { mode: 'move', parentId: sortFolderId, ids: [id] })
  await original.waitFor({ state: 'detached' })
  await entry(sortFolder).dblclick()
  await row.waitFor()

  const removalPath = storage + '/trash'
  let deleteRequests = 0
  function countDeletes(request) {
    if (request.method() === 'POST' && new URL(request.url()).pathname === removalPath) deleteRequests += 1
  }
  page.on('request', countDeletes)
  try {
    const remove = named(page, 'button', '移到回收站')
    const dialog = named(page, 'dialog', '确认移到回收站')
    await openFileMenu()
    await remove.click()
    await named(dialog, 'button', '取消').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.ok(await row.isVisible(), 'Cancelling confirmation keeps the uploaded file')
    assert.equal(deleteRequests, 0)
    if (!await remove.isVisible()) await openFileMenu()
    await remove.click()
    const [deleted] = await Promise.all([
      responseFor(page, removalPath, 'POST'),
      named(dialog, 'button', '确认移到回收站').click(),
    ])
    assert.equal(deleted.status(), 201)
    assert.deepEqual(deleted.request().postDataJSON(), { id })
    await row.waitFor({ state: 'detached' })
    assert.equal(deleteRequests, 1)
  } finally {
    page.off('request', countDeletes)
  }

  const trashLink = named(moduleList(page), 'link', '回收站')
  const trashed = main(page).getByRole('row').filter({ hasText: name })
  const trashItemPath = removalPath + '/' + id
  await trashLink.click()
  await named(main(page), 'region', '回收站').waitFor()
  assert.ok((await trashed.innerText()).includes(sortFolder))
  const [restored] = await Promise.all([
    responseFor(page, trashItemPath + '/restore', 'POST'),
    named(trashed, 'button', '恢复 ' + name).click(),
  ])
  assert.equal(restored.status(), 200)
  const restoreResult = await restored.json()
  assert.equal(restoreResult.entry.id, id)
  assert.equal(restoreResult.entry.parentId, sortFolderId)
  assert.equal(restoreResult.restoredToRoot, false)
  await trashed.waitFor({ state: 'detached' })

  await named(moduleList(page), 'link', '主目录').click()
  await entry(sortFolder).dblclick()
  await row.waitFor()
  await openFileMenu()
  await named(page, 'button', '移到回收站').click()
  const moveConfirmation = named(page, 'dialog', '确认移到回收站')
  const [movedAgain] = await Promise.all([
    responseFor(page, removalPath, 'POST'),
    named(moveConfirmation, 'button', '确认移到回收站').click(),
  ])
  assert.equal(movedAgain.status(), 201)
  await row.waitFor({ state: 'detached' })
  await trashLink.click()
  await named(trashed, 'button', '彻底删除 ' + name).click()
  const purgeConfirmation = named(page, 'dialog', '彻底删除')
  await exact(purgeConfirmation, '彻底删除「' + name + '」后将无法恢复。').waitFor()
  const [purged] = await Promise.all([
    responseFor(page, trashItemPath, 'DELETE'),
    named(purgeConfirmation, 'button', '彻底删除').click(),
  ])
  assert.equal(purged.status(), 204)
  await exact(main(page), '回收站为空').waitFor()

  await named(moduleList(page), 'link', '主目录').click()
  await entry(folder).waitFor()
  await page.setViewportSize({ width: 390, height: 780 })
  try {
    await openFolderActions.click()
    await named(folderActions, 'button', '选择文件').click()
    await folderActions.waitFor({ state: 'hidden' })
    await entry(folder).click()
    await entry(sortFolder).click()
    const selectionBar = named(workspace, 'group', '选择文件')
    await exact(selectionBar, '已选 2 项').waitFor()
    await named(selectionBar, 'button', '批量移到回收站').click()
    const batchMoveDialog = named(page, 'dialog', '确认移到回收站')
    const [batchMove] = await Promise.all([
      responseFor(page, removalPath, 'POST'),
      named(batchMoveDialog, 'button', '确认移到回收站').click(),
    ])
    assert.equal(batchMove.status(), 201)
    assert.deepEqual(new Set(batchMove.request().postDataJSON().ids), new Set([folderId, sortFolderId]))
    await entry(folder).waitFor({ state: 'detached' })
    await entry(sortFolder).waitFor({ state: 'detached' })
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
  await trashLink.click()
  await page.setViewportSize({ width: 390, height: 780 })
  try {
    const trash = named(main(page), 'region', '回收站')
    await named(trash, 'checkbox', '选择所有显示的条目').check()
    await exact(trash, '已选 2 项').waitFor()
    await named(trash, 'button', '批量恢复').click()
    const batchRestoreDialog = named(page, 'dialog', '批量恢复')
    const [batchRestore] = await Promise.all([
      responseFor(page, removalPath + '/restore', 'POST'),
      named(batchRestoreDialog, 'button', '批量恢复').click(),
    ])
    assert.equal(batchRestore.status(), 200)
    assert.deepEqual(new Set((await batchRestore.json()).entries.map(item => item.entry.id)), new Set([folderId, sortFolderId]))
    await exact(trash, '回收站为空').waitFor()
  } finally {
    await page.setViewportSize({ width: 1343, height: 895 })
  }
}

async function verifyHostFiles(page, homeFixture) {
  const locations = named(moduleList(page), 'group', '位置')
  const host = named(locations, 'link', '验收系统目录')
  const path = named(toolbar(page), 'navigation', '路径')
  const openFolderActions = named(toolbar(page), 'button', '文件夹操作')
  const folderActions = named(page, 'dialog', '文件夹操作')
  await host.click()
  assert.equal(await path.locator('[aria-current=location]').textContent(), '/')
  assert.equal(await host.getAttribute('aria-current'), 'page')
  await openFolderActions.click()
  await named(folderActions, 'radiogroup', '排序').waitFor()
  assert.equal(await named(folderActions, 'button', '上传文件').count(), 0)
  assert.equal(await named(folderActions, 'button', '新建文件夹').count(), 0)
  await named(folderActions, 'radio', '名称').press('Escape')
  await named(main(page), 'button', '资料').dblclick()
  await exact(main(page), '系统文件验收.txt').waitFor()
  await named(main(page), 'button', '系统文件验收.txt').click()
  await named(main(page), 'button', '系统文件验收.txt').press('Space')
  const readOnlyInfo = named(page, 'dialog', '文件信息')
  await readOnlyInfo.waitFor()
  assert.equal(await named(readOnlyInfo, 'button', '计算 SHA-256').count(), 0, 'Checksum requires download access')
  await named(readOnlyInfo, 'button', '关闭').click()
  assert.equal(await named(main(page), 'button', '更多 · 系统文件验收.txt').count(), 0)
  assert.equal(await path.locator('[aria-current=location]').textContent(), '资料')
  assert.equal(await named(moduleList(page), 'link', '全局查询').count(), 0)

  await named(locations, 'link', '验收授权位置').click()
  const workspace = main(page)
  const name = '另一位置文件验收.txt'
  const openActions = file => named(workspace, 'button', file).click({ button: 'right' })
  const menu = file => named(page, 'dialog', `更多 · ${file}`)
  await named(workspace, 'button', name).click()
  await named(workspace, 'button', name).press('Space')
  const hostInfo = named(page, 'dialog', '文件信息')
  await named(hostInfo, 'button', '计算 SHA-256').click()
  await exact(hostInfo, createHash('sha256').update('temporary fixture').digest('hex')).waitFor()
  await named(hostInfo, 'button', '关闭').click()
  await openActions(name)
  await menu(name).waitFor()
  assert.equal(await named(menu(name), 'button', '删除').count(), 0)
  assert.equal(await named(menu(name), 'button', '重命名').count(), 0)
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    named(menu(name), 'button', '下载').click(),
  ])
  assert.equal(await readFile(await download.path(), 'utf8'), 'temporary fixture')

  await openFolderActions.click()
  await folderActions.waitFor()
  assert.equal(await named(folderActions, 'button', '上传文件').count(), 0, 'The location allows selected operations only')
  await named(folderActions, 'button', '新建文件夹').click()
  const create = named(page, 'dialog', '新建文件夹')
  await named(create, 'textbox', '名称').fill('资料')
  await named(create, 'button', '保存').click()
  await named(workspace, 'button', '资料').waitFor()

  await openActions(name)
  await named(menu(name), 'button', '移动').click()
  const editor = named(page, 'dialog', '移动')
  await named(editor, 'button', '资料').click()
  await named(editor, 'textbox', '名称').fill('已移动.txt')
  const [moved] = await Promise.all([
    responseFor(page, '/v1/plugins/host-files/move', 'PATCH'),
    named(editor, 'button', '保存').click(),
  ])
  assert.equal(moved.status(), 204)
  await editor.waitFor({ state: 'hidden' })
  await exact(workspace, name).waitFor({ state: 'detached' })
  assert.equal(await readFile(join(homeFixture, '资料', '已移动.txt'), 'utf8'), 'temporary fixture')

  await named(moduleList(page), 'link', '主目录').click()
  await openFolderActions.click()
  await named(folderActions, 'button', '上传文件').waitFor()
  await named(folderActions, 'button', '上传文件').press('Escape')
}

async function verifyTasks(page, userId) {
  const [response] = await Promise.all([
    responseFor(page, '/v1/plugins/tasks/user/' + userId + '/items', 'GET'),
    visitPlugin(page, '任务'),
  ])
  assert.equal(response.status(), 200)
  await page.waitForURL('**/#/app/plugins/tasks')
  await assertPageTitle(page, toolbar(page), '任务')
  const empty = exact(main(page), '暂无任务')
  await empty.waitFor()
  await exact(main(page), '插件发起的后台任务会出现在这里，例如拉取 Docker 镜像。').waitFor()
  assert.equal(await main(page).getByRole('table').count(), 0)
  const status = named(main(page), 'combobox', '状态')
  await chooseSelect(status, 'active')
  await exact(main(page), '没有匹配结果').waitFor()
  await chooseSelect(status, 'all')
  await empty.waitFor()
  const search = named(main(page), 'searchbox', '搜索任务')
  await search.fill('不匹配的任务')
  const noResults = exact(main(page), '没有匹配结果')
  await noResults.waitFor()
  await empty.waitFor({ state: 'detached' })
  await search.clear()
  await empty.waitFor()
  await noResults.waitFor({ state: 'detached' })

  const origin = new URL(page.url()).origin
  const storage = '/v1/plugins/storage/user/' + userId
  const directory = await page.request.post(origin + storage + '/entries', {
    headers: { Origin: origin }, data: { name: '任务详情验收' },
  })
  assert.equal(directory.status(), 201)
  const { id: parentId } = await directory.json()
  const upload = await page.request.post(origin + storage + '/files?' + new URLSearchParams({ parentId, name: 'fixture.txt' }), {
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream' }, data: Buffer.from('task result fixture'),
  })
  assert.equal(upload.status(), 201)
  const backup = await page.request.post(origin + '/v1/actions/backups.create', {
    headers: { Origin: origin }, data: { input: { parentId } },
  })
  assert.equal(backup.status(), 200)
  const { taskId } = (await backup.json()).result
  const row = main(page).getByRole('row').filter({ hasText: '创建备份' })
  await exact(row, '已完成').waitFor({ timeout: 15_000 })
  await chooseSelect(status, 'failed')
  await noResults.waitFor()
  await chooseSelect(status, 'finished')
  await row.waitFor()
  await named(row, 'button', '详情').click()
  const details = named(page, 'dialog', '详情')
  const detailPath = '#/app/plugins/tasks/' + taskId
  await page.waitForURL('**/' + detailPath)
  const link = named(details, 'link', '下载备份')
  await link.waitFor()
  assert.match(await link.getAttribute('href'), /^\/v1\/plugins\/storage\/user\/[a-z0-9-]+\/entries\/[a-z0-9-]+\/content$/)
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
  assert.ok(download.suggestedFilename().endsWith('.tar.gz'))
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async writeText(value) { document.body.dataset.cordissTestTaskLink = value },
    } })
  })
  await named(details, 'button', '复制任务链接').click()
  await exact(details, '已复制任务链接。').waitFor()
  assert.equal(await page.locator('body').getAttribute('data-cordiss-test-task-link'), origin + '/' + detailPath)
  const peer = await page.context().newPage()
  try {
    peer.setDefaultTimeout(7000)
    await peer.setViewportSize({ width: 320, height: 568 })
    await peer.goto(origin + '/' + detailPath)
    const peerDetails = named(peer, 'dialog', '详情')
    await named(peerDetails, 'link', '下载备份').waitFor()
    assert.ok(await peerDetails.evaluate(element => element.scrollWidth <= element.clientWidth),
      'A task deep link opens the detail panel without overflowing a narrow viewport')
  } finally { await peer.close() }
  await named(details, 'button', '关闭').click()
  await page.waitForURL('**/#/app/plugins/tasks')
  await details.waitFor({ state: 'hidden' })
  await row.waitFor()
  const listing = '**/v1/plugins/tasks/user/' + userId + '/items'
  await page.route(listing, route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  const stale = exact(main(page), '暂时无法刷新任务，正在显示上次读取的状态。')
  try {
    await stale.waitFor()
    await row.waitFor()
  } finally {
    await page.unroute(listing)
  }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await stale.waitFor({ state: 'hidden' })

  const snapshot = await page.request.get(origin + '/v1/plugins/tasks/user/' + userId + '/items/' + taskId)
  const { archiveId } = (await snapshot.json()).result
  const restore = await page.request.post(origin + '/v1/actions/backups.restore', {
    headers: { Origin: origin }, data: { input: { archiveId, destinationId: null, name: '任务还原验收' } },
  })
  assert.equal(restore.status(), 200)
  const restoreRow = main(page).getByRole('row').filter({ hasText: '还原备份' })
  await exact(restoreRow, '已完成').waitFor({ timeout: 15_000 })
  await named(restoreRow, 'button', '详情').click()
  await named(details, 'link', '打开还原文件夹').click()
  await page.waitForURL('**/#/app/plugins/storage/home/*')
  await named(main(page), 'button', 'fixture.txt').waitFor()
}

async function verifyVault(page) {
  await visitPlugin(page, '私密空间')
  await page.waitForURL('**/#/app/plugins/private-vault')
  await assertPageTitle(page, toolbar(page), '私密空间')
  const password = Array.from(randomBytes(6), byte => String(byte % 10)).join('')
  for (const digit of password + password) await named(main(page), 'button', digit).click()
  await named(main(page), 'button', '创建空间').click()
  await named(main(page), 'heading', '保存恢复码').waitFor({ timeout: 15_000 })
  await named(main(page), 'button', '已保存').click()
  await exact(main(page), '没有文件').waitFor()

  async function verifyVaultToolbar(minimum) {
    await page.waitForFunction(size => document.querySelector('.inbox-trigger')?.getBoundingClientRect().width >= size - 0.1, minimum)
    await assertSelectDesign(named(toolbar(page), 'combobox', '闲置自动锁定'), { outsideIcon: true, mobile: minimum === 44 })
    const inbox = await named(toolbar(page), 'button', '站内信').boundingBox()
    for (const label of ['图标视图', '列表视图', '上传文件', '锁定']) {
      const box = await named(toolbar(page), 'button', label).boundingBox()
      assert.ok(box && Math.abs(box.width - box.height) < 0.5 && box.width >= minimum &&
        Math.abs(box.width - inbox.width) < 0.5,
        `${label} must be a square touch target`)
    }
    const lock = named(toolbar(page), 'button', '锁定')
    assert.equal(await lock.locator('svg[aria-hidden="true"]').count(), 1)
    assert.equal((await lock.textContent()).trim(), '')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true)
  }
  await verifyVaultToolbar(36)
  assert.equal(await named(toolbar(page), 'button', '私密空间').count(), 0,
    'No separate hidden-entry button is shown in the vault toolbar')
  await page.setViewportSize({ width: 320, height: 680 })
  await verifyVaultToolbar(44)
  await page.setViewportSize({ width: 1343, height: 895 })

  const outerFilename = '外层验收.bin'
  const innerFilename = '内层验收.bin'
  await verifyVaultFile(page, outerFilename, Buffer.from([1, 0, 127, 255]))
  await named(toolbar(page), 'button', '锁定').press('Shift+F10')
  const innerPassword = randomBytes(24).toString('base64url')
  await named(main(page), 'button', '使用键盘输入').click()
  await main(page).getByLabel('设置密码', { exact: true }).fill(innerPassword)
  await main(page).getByLabel('再次输入密码', { exact: true }).fill(innerPassword)
  await named(main(page), 'button', '创建空间').click()
  await named(main(page), 'heading', '保存恢复码').waitFor({ timeout: 15_000 })
  await named(main(page), 'button', '已保存').click()
  await exact(main(page), '没有文件').waitFor()
  assert.equal(await exact(main(page), outerFilename).count(), 0)
  await verifyVaultFile(page, innerFilename, Buffer.from([3, 251, 0, 17]))
  await named(toolbar(page), 'button', '返回').click()
  await exact(main(page), outerFilename).waitFor()
  assert.equal(await exact(main(page), innerFilename).count(), 0)

  const protectedToolbar = await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    return [...document.querySelectorAll('.app-header [data-vault-private]')].every(element => element.hidden)
  })
  assert.equal(protectedToolbar, true, 'Vault controls outside the page are hidden immediately on pagehide')
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await named(main(page), 'button', '解锁').waitFor()

  await page.reload()
  const unlock = named(main(page), 'button', '解锁')
  await unlock.waitFor()
  const recover = named(main(page), 'button', '恢复访问')
  assert.equal((await unlock.boundingBox()).width, (await recover.boundingBox()).width)
  assert.equal((await unlock.boundingBox()).height, (await recover.boundingBox()).height)
  assert.equal(await main(page).locator('input[type=password]').count(), 0)
  await named(main(page), 'button', '0').click()
  await named(main(page), 'button', '删除一位').click()
  for (const digit of password) await named(main(page), 'button', digit).click()
  await unlock.click()
  await exact(main(page), outerFilename).waitFor({ timeout: 15_000 })
  assert.equal(await exact(main(page), innerFilename).count(), 0)
  await named(toolbar(page), 'button', '锁定').click()
  await named(main(page), 'button', '解锁').waitFor()
}

async function verifyVaultFile(page, name, bytes) {
  await main(page).locator('input[type=file]').setInputFiles({
    name,
    mimeType: 'application/octet-stream',
    buffer: bytes,
  })
  const entry = named(main(page), 'button', name)
  await entry.waitFor()
  assert.equal(await named(main(page), 'list', '图标视图').count(), 1)
  await entry.click({ button: 'right' })
  const menu = named(page, 'dialog', '文件操作')
  await menu.waitFor()
  const responses = []
  function trackResponse(response) {
    if (new URL(response.url()).pathname !== '/v1/plugins/private-vault/objects') return
    responses.push({ op: response.request().postDataJSON()?.op, status: response.status() })
  }
  page.on('response', trackResponse)
  try {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      named(menu, 'button', '下载').click(),
    ])
    assert.equal(download.suggestedFilename(), name)
    assert.deepEqual(await readFile(await download.path()), bytes)
  } catch (error) {
    throw new Error('Vault download did not return the expected file. API: ' + JSON.stringify(responses) +
      '. Alerts: ' + JSON.stringify(await main(page).getByRole('alert').allTextContents()), { cause: error })
  } finally {
    page.off('response', trackResponse)
  }
}

test('CordisS product routes use real browser sessions and services', { timeout: 120_000 }, async t => {
  await access(new URL('index.html', webRoot)).catch(cause => {
    throw new Error('Build CordisS before running the product browser test with npm run build.', { cause })
  })
  const dataDirectory = await mkdtemp(join(tmpdir(), 'c-product-'))
  const docker = dockerFixture(dataDirectory)
  let application
  let browser
  t.after(async () => {
    try {
      await browser?.close()
    } finally {
      try {
        await application?.close()
      } finally {
        try {
          await docker.close()
        } finally {
          await rm(dataDirectory, { recursive: true, force: true })
        }
      }
    }
  })
  const credentials = { username: 'browser-fixture-admin', password: randomBytes(24).toString('base64url') }
  const vaultCredentials = { username: 'vault-fixture-user', password: randomBytes(24).toString('base64url') }
  const store = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let administrator
  try {
    administrator = await store.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
    const session = await store.login(credentials)
    assert.ok(session)
    const group = store.createGroup(session.principal, {
      name: 'Vault fixture users',
      permissions: [
        'private-vault:use',
        'storage:access',
        'storage:read',
        'storage:read:plugin:private-vault',
        'storage:write:plugin:private-vault',
        'storage:delete:plugin:private-vault',
      ],
    })
    await store.createSubject(session.principal, { ...vaultCredentials, kind: 'user', groupIds: [group.id] })
    store.logout(session.principal)
  } finally {
    store.close()
  }
  const systemFixture = join(dataDirectory, 'system-fixture')
  const homeFixture = join(dataDirectory, 'home-fixture')
  await mkdir(join(systemFixture, '资料'), { recursive: true })
  await mkdir(homeFixture)
  await writeFile(join(systemFixture, '资料', '系统文件验收.txt'), 'temporary fixture')
  await writeFile(join(homeFixture, '另一位置文件验收.txt'), 'temporary fixture')
  application = await startApplication({
    port: 0,
    dataDirectory,
    device: docker.config,
    plugins: [],
    hostFiles: [
      { id: 'test-system', label: '验收系统目录', root: systemFixture, subjects: [administrator.id] },
      { id: 'test-home', label: '验收授权位置', root: homeFixture, subjects: [administrator.id],
        operations: ['download', 'createDirectory', 'move'] },
    ],
  }, { webRoot })
  assert.equal(application.address.address, '127.0.0.1')
  const origin = `http://127.0.0.1:${application.address.port}`
  assert.equal((await fetch(origin + '/v1/plugins/example/hello')).status, 404,
    'Default startup does not mount the retired greeting plugin')
  browser = await chromium.launch({ ...chromeOptions, headless: true }).catch(cause => {
    throw new Error('Set CORDISS_CHROME_PATH to an installed Chrome or Chromium executable.', { cause })
  })
  const errors = []
  const page = await fixturePage(browser, errors)
  await page.goto(origin + '/')
  await assertLoginGate(page)
  await page.goto(origin + '/#/app/plugins/private-vault')
  await assertLoginGate(page)
  await signIn(page, credentials)
  await page.waitForURL('**/#/app/plugins/private-vault')
  await assertPageTitle(page, toolbar(page), '私密空间')
  await named(main(page), 'button', '创建空间').waitFor()
  await verifyActivityNavigation(page)
  await verifyModuleSwitcherRemoved(page)
  await verifyDownloadAndBackupEmptyStates(page)
  await verifyTasks(page, administrator.id)
  await verifyDevice(page, docker)
  await verifyFiles(page, administrator.id)
  await verifyHostFiles(page, homeFixture)

  await verifyIdentityManagement(page)
  await verifyPersonalProfileAndKeys(page, administrator.id)
  await verifySessions(page, credentials, errors)
  await verifyPluginManagement(page, errors)
  await verifyServicePlugins(page)
  await verifyBuiltinCapabilities(page)
  await verifyTableDensity(page)

  const updatedCredentials = { ...credentials, password: randomBytes(24).toString('base64url') }
  await verifyPasswordChange(page, credentials.password, updatedCredentials.password)
  await named(toolbar(page), 'button', '退出登录').click()
  await assertLoginGate(page)
  await page.goto(origin + '/#/app/plugins/private-vault')
  await assertLoginGate(page)
  assert.equal(await submitLogin(page, credentials), 401)
  await exact(main(page), '用户名或密码错误。').waitFor()
  await signIn(page, updatedCredentials)
  await named(main(page), 'button', '创建空间').waitFor()

  const vaultPage = await fixturePage(browser, errors)
  await vaultPage.goto(origin + '/')
  await signIn(vaultPage, vaultCredentials)
  await named(sidebar(vaultPage), 'link', '文件').waitFor()
  assert.equal(await named(sidebar(vaultPage), 'link', '设备与 Docker').count(), 0)
  assert.equal(await named(sidebar(vaultPage), 'link', '任务').count(), 0)
  await visitPlugin(vaultPage, '文件')
  await named(main(vaultPage), 'button', '文档').waitFor()
  assert.equal(await named(moduleList(vaultPage), 'group', '位置').count(), 0)
  assert.equal(await named(toolbar(vaultPage), 'button', '上传文件').count(), 0)
  const readOnlyCanvas = named(main(vaultPage), 'region', '当前文件夹')
  const readOnlyBox = await readOnlyCanvas.boundingBox()
  await readOnlyCanvas.click({ button: 'right', position: { x: 12, y: readOnlyBox.height - 10 } })
  const readOnlyFolderMenu = named(vaultPage, 'dialog', '文件夹操作')
  await named(readOnlyFolderMenu, 'radiogroup', '排序').waitFor()
  assert.equal(await named(readOnlyFolderMenu, 'button', '上传文件').count(), 0)
  assert.equal(await named(readOnlyFolderMenu, 'button', '新建文件夹').count(), 0)
  await named(readOnlyFolderMenu, 'radio', '名称').press('Escape')
  await verifyVault(vaultPage)
  await named(sidebar(vaultPage), 'link', '设置').click()
  await named(moduleList(vaultPage), 'link', '外观').waitFor()
  assert.equal(await named(moduleList(vaultPage), 'group', '管理').count(), 0)
  await openPersonalPage(vaultPage)
  await named(main(vaultPage), 'button', '编辑资料').click()
  const vaultBasics = named(vaultPage, 'dialog', '基础信息')
  await vaultBasics.getByLabel('显示名称', { exact: true }).waitFor()
  await named(vaultBasics, 'button', '关闭').click()
  await vaultBasics.waitFor({ state: 'hidden' })
  await named(main(vaultPage), 'tab', '登录与安全').waitFor()
  assert.equal(await named(main(vaultPage), 'tab', 'API Key').count(), 0)
  assert.deepEqual(errors, [], 'The composed browser app has no uncaught errors')
})
