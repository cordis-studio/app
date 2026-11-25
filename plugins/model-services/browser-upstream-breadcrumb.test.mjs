import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'
import { testWebRootOption } from './test-toolbar-helpers.mjs'

test('upstream detail uses the host breadcrumb and keeps an old-host fallback', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-upstream-crumb-'))
  const credentials = { username: 'crumb-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:' + app.address.port
  const source = { id: 'pixai', name: 'PixAI', provider: 'pixai', baseUrl: 'https://api.pixai.art/v2/',
    enabled: true, hasCredential: true, models: ['fixture-model'], capabilities: ['images'] }
  const useHost = process.env.CORDISS_EXPECT_HEADER_TRAIL === '1'
  for (const [index, viewport] of [{ width: 1280, height: 850 }, { width: 390, height: 844 }].entries()) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport, ...(index && { isMobile: true, hasTouch: true }) })
    const errors = []; page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      return url.origin === origin || url.protocol === 'data:' ? route.continue() : route.abort('blockedbyclient')
    })
    await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({
      json: { available: true, canManage: true, managedAvailable: false, counts: {}, usage: {} },
    }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams', route => route.fulfill({ json: { canManage: true, upstreams: [source] } }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams/*/discover', route => route.fulfill({
      json: { provider: 'pixai', kind: 'models', items: [], hasMore: false },
    }))
    await page.goto(origin + '/#settings/plugins')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
    if (!index) {
      const install = await page.request.post(origin + '/v1/plugins/plugin-manager/install', { headers: { Origin: origin }, data: { id: 'model-services' } })
      assert.equal(install.status(), 200); await page.reload()
    }
    await page.goto(origin + '/#/app/plugins/model-services/upstreams')
    await page.getByRole('link', { name: /查看上游详情.*PixAI/ }).click()
    await page.getByRole('tab', { name: '模型' }).waitFor()
    if (useHost) {
      const header = page.locator('header.app-header')
      const back = header.getByRole('button', { name: '返回上游列表' })
      const current = header.getByRole('heading', { name: 'PixAI，已启用', exact: true })
      await back.waitFor(); await current.waitFor()
      const stateGeometry = await current.locator('.gateway-breadcrumb-status').evaluate(state => {
        const dot = state.getBoundingClientRect()
        let clipped = false
        for (let parent = state.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
          const bounds = parent.getBoundingClientRect(), style = getComputedStyle(parent)
          if (/(hidden|clip|auto|scroll)/.test(style.overflowX) && (dot.left < bounds.left - 1 || dot.right > bounds.right + 1)) clipped = true
          if (/(hidden|clip|auto|scroll)/.test(style.overflowY) && (dot.top < bounds.top - 1 || dot.bottom > bounds.bottom + 1)) clipped = true
        }
        return { width: dot.width, height: dot.height, clipped }
      })
      assert.ok(stateGeometry.width >= 6 && stateGeometry.height >= 6 && !stateGeometry.clipped, JSON.stringify(stateGeometry))
      assert.equal(await header.getByRole('navigation', { name: '页面路径' }).getByRole('button', { name: '返回上游列表' }).count(), 1)
      if (!index) await page.getByRole('button', { name: '收起列表' }).click()
      const expand = header.getByRole('button', { name: '展开列表' })
      await expand.waitFor()
      assert.ok((await expand.boundingBox()).x + (await expand.boundingBox()).width <= (await back.boundingBox()).x)
      await header.getByText('上游服务', { exact: true }).waitFor()
      const [left, title] = await Promise.all([back.boundingBox(), current.boundingBox()])
      assert(left && title && left.x + left.width <= title.x)
      const trail = await header.locator('.workspace-breadcrumbs').boundingBox()
      const siblings = await header.locator('.app-header-inner').evaluate(node => [...node.children].map(element => {
        const rect = element.getBoundingClientRect(), css = getComputedStyle(element)
        return { name: element.className, width: rect.width, display: css.display, flex: css.flex }
      }))
      assert(trail && trail.width >= 24 && title.width >= 24 &&
        title.x + title.width > trail.x && title.x < trail.x + trail.width,
      'Breadcrumb text must be visibly inside its header container: ' + JSON.stringify({ viewport, left, title, trail, siblings }))
      assert.equal(await header.getByRole('link', { name: '返回上游列表' }).count(), 0)
      if (process.env.CORDISS_CRUMB_SCREENSHOT_DIR) await page.screenshot({
        path: join(process.env.CORDISS_CRUMB_SCREENSHOT_DIR, index ? 'model-breadcrumb-mobile.png' : 'model-breadcrumb-desktop.png'),
      })
      if (index) await back.click()
      else { await back.focus(); assert.equal(await back.evaluate(element => element === document.activeElement), true); await back.press('Enter') }
    } else {
      const back = page.getByRole('link', { name: '返回上游列表' })
      await back.waitFor()
      if (index) await back.click()
      else { await back.focus(); assert.equal(await back.evaluate(element => element === document.activeElement), true); await back.press('Enter') }
    }
    await page.getByRole('link', { name: /查看上游详情.*PixAI/ }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false)
    assert.deepEqual(errors, []); await page.close()
  }
})
