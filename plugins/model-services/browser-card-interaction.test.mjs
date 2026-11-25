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
import { fillToolbarSearch, testWebRootOption } from './test-toolbar-helpers.mjs'

test('card actions remain stable, keyboard reachable and available on touch', {timeout: 60000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-card-actions-'))
  const credentials = { username: 'card-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({databasePath: join(directory, 'identity/identity.sqlite')})
  await identity.bootstrapAdministrator({...credentials, permissions: administratorPermissions}); identity.close()
  const app = await startApplication({port: 0, dataDirectory: directory}, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? {executablePath} : {channel: 'chrome'})
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, {recursive: true, force: true}) })
  const origin = `http://127.0.0.1:${app.address.port}`
  const source = (id, name, models) => ({id, name, provider:'openai-compatible', baseUrl:`https://${id}.example.invalid/v1`, enabled:true, hasCredential:false, models, capabilities:['chat']})
  const upstreams = [source('first', '样例一', ['model-one']), source('empty', '无模型服务', []),
    source('long', '超长服务商ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789测试', ['model-long'])]
  const routeFixtures = async page => {
    await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({json:{available:true, canManage:true, managedAvailable:true, counts:{}, usage:{}}}))
    await page.route('**/v1/plugins/model-services/gateway/upstreams', route => route.fulfill({json:{canManage:true, upstreams}}))
  }
  const login = async page => {
    await page.goto(origin + '/#settings/plugins')
    await page.getByLabel('用户名', {exact:true}).fill(credentials.username)
    await page.getByLabel('密码', {exact:true}).fill(credentials.password)
    await page.getByRole('button', {name:'登录', exact:true}).click()
    await page.getByRole('button', {name:'登录', exact:true}).waitFor({state:'hidden'})
  }
  const page = await browser.newPage({locale:'zh-CN', viewport:{width:1280, height:850}})
  await page.emulateMedia({reducedMotion:'reduce'})
  const errors=[];page.on('pageerror', error => errors.push(error.message))
  await routeFixtures(page); await login(page)
  const install = await page.request.post(origin+'/v1/plugins/plugin-manager/install', {headers:{Origin:origin}, data:{id:'model-services'}})
  assert.equal(install.status(), 200)
  await page.reload()
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  await page.getByText('样例一', {exact:true}).waitFor()
  assert.equal(await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches), true)
  const cards = page.locator('.gateway-cards > .gateway-card')
  const first = cards.filter({hasText:'样例一'}), second = cards.filter({hasText:'无模型服务'})
  const actions = first.locator('.gateway-card-actions')
  const opacity = element => element.evaluate(node => getComputedStyle(node).opacity)
  const bounds = element => element.evaluate(node => {
    const box=node.getBoundingClientRect(); return [box.x, box.y, box.width, box.height]
  })
  const verifyNoTitleOverlap = async card => {
    const result = await card.evaluate(node => {
      const rect = element => element.getBoundingClientRect()
      const title = [...node.querySelectorAll('.gateway-upstream-title > strong, .gateway-upstream-title > .gateway-badge')].map(rect)
      const buttons = [...node.querySelectorAll('.gateway-card-actions button')].map(rect)
      const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      return { overflow: node.scrollWidth > node.clientWidth, overlap: title.some(a => buttons.some(b => overlaps(a, b))) }
    })
    assert.deepEqual(result, {overflow:false, overlap:false})
  }
  await page.mouse.move(0, 0); await page.evaluate(() => document.activeElement?.blur())
  assert.equal(await opacity(actions), '0')
  assert.equal(await actions.evaluate(element => getComputedStyle(element).pointerEvents), 'none')
  assert.equal(await opacity(second.locator('.gateway-card-actions')), '0')
  const before = await bounds(first), secondBefore = await bounds(second)
  const titleBefore = await bounds(first.locator('.gateway-upstream-header'))
  await first.hover()
  assert.equal(await opacity(actions), '1')
  assert.equal(await actions.evaluate(element => getComputedStyle(element).pointerEvents), 'auto')
  assert.equal(await opacity(second.locator('.gateway-card-actions')), '0')
  assert.deepEqual(await bounds(first), before); assert.deepEqual(await bounds(second), secondBefore)
  assert.deepEqual(await bounds(first.locator('.gateway-upstream-header')), titleBefore)
  await verifyNoTitleOverlap(first)
  const longCard = cards.filter({hasText:'超长服务商'})
  await longCard.hover(); await verifyNoTitleOverlap(longCard); await first.hover()
  await page.setViewportSize({width:680, height:800})
  await longCard.hover(); await verifyNoTitleOverlap(longCard)
  await page.setViewportSize({width:1280, height:850}); await first.hover()
  assert.equal(await first.getByRole('button', {name:'编辑 · 样例一'}).count(), 1)
  assert.equal(await first.getByRole('button', {name:'更多操作 · 样例一'}).count(), 1)
  await first.getByRole('link', {name:/查看上游详情/}).click()
  await page.getByRole('tab', {name:'模型'}).waitFor()
  await page.getByText('model-one', {exact:true}).waitFor()
  await page.goBack(); await first.waitFor(); await first.hover()
  await first.getByRole('button', {name:'更多操作 · 样例一'}).click()
  await page.getByRole('button', {name:'编辑', exact:true}).waitFor()
  await page.mouse.move(0, 0)
  assert.equal(await first.getAttribute('data-actions-open'), 'true')
  assert.equal(await opacity(actions), '1')
  await page.keyboard.press('Escape')
  assert.equal(await first.getAttribute('data-actions-open'), null)
  await page.waitForTimeout(300)
  assert.equal(await first.getByRole('button', {name:'更多操作 · 样例一'}).evaluate(element => element === document.activeElement), true)
  assert.equal(await opacity(actions), '1')
  await fillToolbarSearch(page, '搜索上游', '无模型服务')
  assert.equal(await cards.count(), 1)
  await page.locator('.gateway-cards').focus(); await page.mouse.move(0, 0)
  assert.equal(await opacity(second.locator('.gateway-card-actions')), '0')
  await page.keyboard.press('Tab')
  assert.equal(await second.getByRole('link', {name:/查看上游详情/}).evaluate(element => element === document.activeElement), true)
  await page.keyboard.press('Tab')
  assert.equal(await second.getByRole('button', {name:'编辑 · 无模型服务'}).evaluate(element => element === document.activeElement), true)
  assert.equal(await opacity(second.locator('.gateway-card-actions')), '1')
  await page.keyboard.press('Shift+F10')
  await page.getByRole('button', {name:'编辑', exact:true}).waitFor()
  assert.equal(await second.getAttribute('data-actions-open'), 'true')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await page.keyboard.press('Shift+Tab')
  assert.equal(await second.getByRole('button', {name:'编辑 · 无模型服务'}).evaluate(element => element === document.activeElement), true)
  await page.keyboard.press('Enter')
  await page.getByLabel('名称', {exact:true}).waitFor()
  await page.getByRole('button', {name:'取消', exact:true}).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑 · 无模型服务')
  for (const viewport of [{width:320,height:700},{width:390,height:844},{width:680,height:800},{width:1024,height:768}]) {
    const touch = await browser.newPage({locale:'zh-CN', viewport, hasTouch:true, isMobile: viewport.width < 600})
    await routeFixtures(touch); await login(touch)
    await touch.goto(origin+'/#/app/plugins/model-services/upstreams')
    await touch.getByText('无模型服务', {exact:true}).waitFor()
    assert.equal(await touch.evaluate(() => matchMedia('(any-pointer: coarse)').matches), true)
    const card=touch.locator('.gateway-card').filter({hasText:'无模型服务'})
    const controls=card.locator('.gateway-card-actions')
    assert.equal(await opacity(controls), '1')
    await verifyNoTitleOverlap(touch.locator('.gateway-card').filter({hasText:'超长服务商'}))
    const buttons=await controls.locator('button').evaluateAll(elements => elements.map(element=>{
      const rect=element.getBoundingClientRect();return {width:rect.width,height:rect.height}
    }))
    assert(buttons.every(item=>item.width>=43.99&&item.height>=43.99), JSON.stringify({ viewport, buttons }))
    await card.getByRole('button', {name:'更多操作 · 无模型服务'}).click()
    await touch.getByRole('button', {name:'编辑', exact:true}).click()
    await touch.getByLabel('名称', {exact:true}).waitFor()
    await touch.close()
  }
  assert.deepEqual(errors, [])
})
