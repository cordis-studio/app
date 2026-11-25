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
import { verifyCompactCard } from './card-test-helpers.mjs'

test('quota and key cards use compact summaries and guarded page editors', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-resource-pages-'))
  const credentials = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  const { principal } = await identity.login(credentials); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:' + app.address.port
  const accounts = [{ userId: principal.id, enabled: true, models: ['fixture-model'], period: 'monthly', timeZone: 'UTC',
    quotaTokens: 1000, quotaImages: 12, quotaVideoSeconds: 20, quotaAudioRequests: 30,
    usage: { usedTokens: 5, images: 2, videoSeconds: 3, audioRequests: 4 } }]
  const keys = [{ id: 'key-1', name: '家庭服务', ownerId: principal.id, enabled: true,
    models: ['fish-mcp-tts'], quotaTokens: 100, usedTokens: 2, reservedTokens: 0, createdAt: '2026-11-21T00:00:00Z' }]
  const writes = [], errors = []
  const capture = async (page, name) => {
    if (process.env.CORDISS_UPSTREAM_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_UPSTREAM_SCREENSHOT_DIR, name) })
  }
  async function setup(viewport, mobile = false) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport, isMobile: mobile, hasTouch: mobile })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({
      json: { available: true, canManage: true, managedAvailable: false, counts: {}, usage: {} },
    }))
    await page.route('**/v1/actions/identity.list-subjects', route => route.fulfill({
      json: { result: { subjects: [{ id: principal.id, username: 'fixture-admin', kind: 'user', disabled: false }] } },
    }))
    await page.route('**/v1/plugins/model-services/gateway/accounts', route => route.fulfill({ json: { accounts } }))
    await page.route('**/v1/plugins/model-services/gateway/accounts/*', async route => {
      const body = route.request().postDataJSON(); writes.push({ kind: 'account', body }); Object.assign(accounts[0], body)
      return route.fulfill({ json: { account: accounts[0] } })
    })
    await page.route('**/v1/plugins/model-services/gateway/keys', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { canManage: true, keys } })
      const body = route.request().postDataJSON(); writes.push({ kind: 'key', body })
      return route.fulfill({ json: { key: { id: 'new-key' }, token: 'cgk_fixture_one_time_only' } })
    })
    await page.route('**/v1/plugins/model-services/gateway/keys/*', async route => {
      const body = route.request().postDataJSON(); writes.push({ kind: 'key-edit', body })
      Object.assign(keys[0], body)
      return route.fulfill({ json: { key: keys[0] } })
    })
    await page.goto(origin + '/#settings/plugins')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
    return page
  }
  const page = await setup({ width: 1280, height: 850 })
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })).status(), 200)
  await page.reload(); await page.goto(origin + '/#/app/plugins/model-services/accounts')
  const card = page.locator('.gateway-account-cards > li').first()
  await card.waitFor()
  await card.hover(); await verifyCompactCard(card)
  assert.equal(await card.getByText('图片额度', { exact: false }).count(), 0)
  assert.equal(await card.locator('.gateway-upstream-header .gateway-item-icon').count(), 1)
  await capture(page, 'quota-cards.png')
  await card.getByRole('button', { name: '编辑 · fixture-admin' }).click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑 · fixture-admin')
  await card.getByRole('link', { name: /查看用户额度/ }).click()
  await page.getByText('fixture-model', { exact: true }).waitFor()
  await page.getByText('2 / 12', { exact: true }).waitFor()
  await page.getByText('3 / 20', { exact: true }).waitFor()
  await capture(page, 'quota-detail.png')
  const header = page.locator('header.app-header')
  await header.getByRole('button', { name: /编辑 · fixture-admin/ }).click()
  assert.equal(await page.getByRole('dialog', { name: '编辑用户额度' }).count(), 0)
  const images = page.getByLabel('图片额度', { exact: true })
  await images.fill('13')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  const discard = page.getByRole('dialog', { name: '放弃未保存的更改？' })
  await discard.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await images.inputValue(), '13')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('2 / 13', { exact: true }).waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑 · fixture-admin')
  assert.equal(writes.filter(item => item.kind === 'account').length, 1)
  assert.equal(writes[0].body.quotaImages, 13)
  assert.equal(writes[0].body.quotaVideoSeconds, 20); assert.equal(writes[0].body.quotaAudioRequests, 30)
  assert.deepEqual(writes[0].body.models, ['fixture-model'])
  await page.goto(origin + '/#/app/plugins/model-services/keys')
  const keyCard = page.locator('.gateway-key-cards > li').first(); await keyCard.waitFor()
  await keyCard.hover(); await verifyCompactCard(keyCard)
  assert.equal(await keyCard.locator('.gateway-upstream-header .gateway-item-icon').count(), 1)
  await keyCard.getByRole('button', { name: '编辑 · 家庭服务' }).click()
  await page.getByLabel('名称', { exact: true }).fill('家庭服务更新')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('家庭服务更新', { exact: true }).waitFor()
  assert.deepEqual(keys[0].models, ['fish-mcp-tts'])
  assert.equal(Object.hasOwn(writes.find(item => item.kind === 'key-edit').body, 'models'), false)
  await page.getByRole('button', { name: '创建访问密钥', exact: true }).click()
  assert.equal(await page.getByRole('dialog', { name: '创建访问密钥' }).count(), 0)
  await page.getByLabel('名称', { exact: true }).fill('新密钥')
  await page.goBack()
  await page.getByRole('dialog', { name: '放弃未保存的更改？' }).getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '新密钥')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const issued = page.getByRole('dialog', { name: '访问密钥已创建' })
  await issued.waitFor(); await issued.getByText('cgk_fixture_one_time_only').waitFor()
  assert.equal(await issued.evaluate(element => element.contains(document.activeElement)), true)
  await issued.getByRole('button', { name: '完成' }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '创建访问密钥')
  assert.equal(writes.filter(item => item.kind === 'key').length, 1)
  const mobile = await setup({ width: 320, height: 700 }, true)
  await mobile.goto(origin + '/#/app/plugins/model-services/accounts')
  const mobileCard = mobile.locator('.gateway-account-cards > li').first(); await mobileCard.waitFor()
  await verifyCompactCard(mobileCard)
  const controls = await mobileCard.locator('.gateway-card-actions button').evaluateAll(nodes => nodes.map(node => {
    const rect = node.getBoundingClientRect(); return { width: rect.width, height: rect.height }
  }))
  assert(controls.every(item => item.width >= 44 && item.height >= 44))
  await mobileCard.getByRole('link', { name: /查看用户额度/ }).click()
  await mobile.locator('header.app-header').getByRole('button', { name: /编辑 · fixture-admin/ }).click()
  const footer = mobile.locator('.gateway-editor-footer'), before = await footer.boundingBox()
  await mobile.locator('.gateway-editor-scroll').evaluate(node => { node.scrollTop = node.scrollHeight })
  const after = await footer.boundingBox()
  assert(before && after && Math.abs(before.y - after.y) < 1)
  await capture(mobile, 'quota-mobile-editor.png')
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false)
  await mobile.goto(origin + '/#/app/plugins/model-services/keys')
  const mobileKey = mobile.locator('.gateway-key-cards > li').first(); await mobileKey.waitFor()
  await verifyCompactCard(mobileKey)
  assert.deepEqual(errors, [])
})
