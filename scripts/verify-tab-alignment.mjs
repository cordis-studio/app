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

test('page tabs align with the header without clipping their first icon', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-tab-alignment-'))
  let app, browser
  t.after(async () => { try { await browser?.close(); await app?.close() } finally { await rm(directory, { recursive: true, force: true }) } })
  const credentials = { username: 'tab-alignment-fixture', password: 'temporary-tab-alignment-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10000)
  const origin = `http://127.0.0.1:${app.address.port}`
  await page.goto(origin + '/#/app/plugins/identity/manage')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  async function verify(label, desktop) {
    const tab = page.getByRole('main').getByRole('tab', { name: label, exact: true })
    await tab.waitFor()
    await page.waitForFunction(() => {
      const rect = document.querySelector('main.app-main')?.getBoundingClientRect()
      return rect && rect.left >= -0.5 && rect.right <= innerWidth + 0.5
    })
    const geometry = await tab.evaluate(element => {
      const rect = element.getBoundingClientRect(), icon = element.querySelector('svg').getBoundingClientRect()
      const header = document.querySelector('header.app-header .workspace-breadcrumbs svg').getBoundingClientRect()
      const list = element.closest('[data-slot="tabs-list"]'), tabStyle = getComputedStyle(element), listStyle = getComputedStyle(list)
      const main = document.querySelector('main.app-main'), mainRect = main.getBoundingClientRect()
      let ancestor = element.parentElement, clipped = false
      while (ancestor && !ancestor.matches('main')) {
        const style = getComputedStyle(ancestor), box = ancestor.getBoundingClientRect()
        const clipMargin = style.overflowX === 'clip' ? parseFloat(style.overflowClipMargin) || 0 : 0
        if (/(hidden|clip|auto|scroll)/.test(style.overflowX) && (rect.left < box.left - clipMargin - 0.5 || rect.right > box.right + clipMargin + 0.5)) clipped = true
        if (/(hidden|clip|auto|scroll)/.test(style.overflowY) && (rect.top < box.top - clipMargin - 0.5 || rect.bottom > box.bottom + clipMargin + 0.5)) clipped = true
        ancestor = ancestor.parentElement
      }
      return { tabLeft: rect.left, tabRight: rect.right, viewport: innerWidth, iconLeft: icon.left, headerLeft: header.left, clipped,
        paddingStart: parseFloat(tabStyle.paddingInlineStart), listPadding: parseFloat(listStyle.paddingInlineStart),
        listMargin: parseFloat(listStyle.marginInlineStart), contentLeft: mainRect.left + parseFloat(getComputedStyle(main).paddingLeft) }
    })
    assert.equal(geometry.clipped, false, JSON.stringify(geometry))
    assert.ok(geometry.tabLeft >= 0 && geometry.tabRight <= geometry.viewport, JSON.stringify(geometry))
    assert.ok(geometry.paddingStart >= 8 && geometry.listPadding >= 3 && geometry.listMargin < 0, JSON.stringify(geometry))
    if (desktop) assert.ok(Math.abs(geometry.iconLeft - geometry.headerLeft) <= 2, JSON.stringify(geometry))
    else assert.ok(Math.abs(geometry.iconLeft - geometry.contentLeft) <= 2, JSON.stringify(geometry))
  }
  await verify('账户', true)
  if (process.env.CORDISS_TABS_SCREENSHOTS) await page.screenshot({ path: join(process.env.CORDISS_TABS_SCREENSHOTS, 'tabs-desktop.png') })
  await page.getByRole('tab', { name: '用户组', exact: true }).click()
  assert.equal(await page.getByRole('tab', { name: '用户组', exact: true }).getAttribute('data-state'), 'active')
  await page.goto(origin + '/#settings/notifications')
  await verify('个人', true)
  await page.goto(origin + '/#settings/plugins')
  await verify('已安装插件', true)
  await page.setViewportSize({ width: 390, height: 844 })
  await verify('已安装插件', false)
  await page.goto(origin + '/#settings/notifications')
  await verify('个人', false)
  if (process.env.CORDISS_TABS_SCREENSHOTS) await page.screenshot({ path: join(process.env.CORDISS_TABS_SCREENSHOTS, 'tabs-mobile.png') })
  await page.goto(origin + '/#/app/plugins/identity/manage')
  await verify('账户', false)
  assert.deepEqual(errors, [])
})
