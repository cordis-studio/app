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
import { verifyCompactCard, verifyLineTabs } from './card-test-helpers.mjs'

test('upstream cards, details, source logs and page editor use live fixture data', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-upstream-refine-'))
  const credentials = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory }, testWebRootOption())
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:' + app.address.port
  const upstreams = [
    { id: 'openai', name: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1/',
      enabled: true, hasCredential: true, models: ['gpt-4o-mini', 'gpt-image-1-mini', 'tts-1', 'whisper-1', 'mystery'],
      capabilities: ['chat', 'responses', 'images', 'audio'], modelCapabilities: {
        'gpt-4o-mini': ['chat', 'responses'], 'gpt-image-1-mini': ['images'], 'tts-1': ['audio'], 'whisper-1': ['audio'],
      } },
    { id: 'custom', name: '自定义接口', provider: 'openai-compatible', baseUrl: 'https://private.example/v1/',
      enabled: true, hasCredential: false, models: ['gpt-4o-mini'], capabilities: ['chat'], modelCapabilities: {} },
    { id: 'pixai', name: 'PixAI', provider: 'pixai', baseUrl: 'https://api.pixai.art/v2/',
      enabled: true, hasCredential: true, models: ['fixture-image'], capabilities: ['images'], modelCapabilities: { 'fixture-image': ['images'] } },
    { id: 'large', name: '长模型列表', provider: 'openai-compatible', baseUrl: 'https://large.example/v1/',
      enabled: true, hasCredential: false, models: Array.from({ length: 200 }, (_, index) => 'fixture-model-' + index),
      capabilities: ['chat'], modelCapabilities: Object.fromEntries(Array.from({ length: 200 }, (_, index) => ['fixture-model-' + index, ['chat']])) },
    { id: 'managed', name: '托管测试代理', provider: 'cli-proxy', baseUrl: 'http://127.0.0.1:8317/v1/',
      managed: true, enabled: false, hasCredential: true, models: [], capabilities: ['chat'], modelCapabilities: {} },
    { id: 'disabled', name: '普通停用上游', provider: 'openai-compatible', baseUrl: 'https://disabled.example/v1/',
      enabled: false, hasCredential: false, models: [], capabilities: ['chat'], modelCapabilities: {} },
  ]
  const errors = [], writes = []
  const capture = async (page, name) => {
    if (process.env.CORDISS_UPSTREAM_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_UPSTREAM_SCREENSHOT_DIR, name) })
  }
  async function prepare(viewport, mobile = false) {
    const page = await browser.newPage({ locale: 'zh-CN', viewport, isMobile: mobile, hasTouch: mobile })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/v1/plugins/model-services/gateway/overview', route => route.fulfill({
      json: { available: true, canManage: true, managedAvailable: true, counts: {}, usage: {} },
    }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { canManage: true, upstreams } })
      const body = route.request().postDataJSON(); writes.push({ type: 'create', body })
      const source = { ...body, id: 'created', hasCredential: Boolean(body.credential), createdAt: new Date().toISOString() }
      delete source.credential; upstreams.push(source)
      return route.fulfill({ json: { upstream: source } })
    })
    await page.route('**/v1/plugins/model-services/gateway/upstreams/*/usage**', route => {
      const isOpenai = route.request().url().includes('/openai/')
      const older = new URL(route.request().url()).searchParams.has('before'), start = older ? 80 : 0, end = older ? 120 : 80
      return route.fulfill({ json: { hasUnattributedHistory: true, hasMore: isOpenai && !older, nextCursor: isOpenai && !older ? 'log-79' : null,
        records: isOpenai ? Array.from({ length: end - start }, (_, offset) => {
          const index = start + offset
          return { id: 'log-' + index, keyId: 'key', model: 'fixture-log-' + index, status: 'completed',
            promptTokens: 2, completionTokens: 3, totalTokens: 5, ...(index === 0 && { audioRequests: 1 }), createdAt: '2026-11-21T00:00:00Z' }
        }) : [] } })
    })
    await page.route('**/v1/plugins/model-services/gateway/keys', route => route.fulfill({ json: { keys: [{ id: 'key', name: '家庭服务' }] } }))
    await page.route('**/v1/plugins/model-services/gateway/managed-proxy', route => {
      upstreams.find(item => item.id === 'managed').enabled = true
      return route.fulfill({ json: { upstream: upstreams.find(item => item.id === 'managed') } })
    })
    await page.route('**/v1/plugins/model-services/gateway/upstreams/*/discover', route => route.fulfill({
      json: { provider: 'pixai', kind: 'models', items: [], hasMore: false },
    }))
    await page.route('**/v1/plugins/model-services/gateway/upstreams/*', async route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      const id = route.request().url().split('/').at(-1), body = route.request().postDataJSON()
      writes.push({ type: 'edit', body })
      const source = upstreams.find(item => item.id === id)
      Object.assign(source, body); delete source.credential
      return route.fulfill({ json: { upstream: source } })
    })
    await page.goto(origin + '/#settings/plugins')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('button', { name: '登录', exact: true }).waitFor({ state: 'hidden' })
    return page
  }
  const page = await prepare({ width: 1280, height: 850 })
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })).status(), 200)
  await page.reload(); await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  const card = page.locator('.gateway-upstream-cards > li').filter({ hasText: 'OpenAI' })
  await card.waitFor()
  assert.equal(await page.locator('.gateway-upstream-cards').getByText('托管测试代理', { exact: true }).count(), 0)
  await page.locator('.gateway-upstream-cards').getByText('普通停用上游', { exact: true }).waitFor()
  await page.getByRole('button', { name: '启用本机订阅代理', exact: true }).waitFor()
  await page.getByRole('button', { name: '启用本机订阅代理', exact: true }).click()
  await page.locator('.gateway-upstream-cards').getByText('托管测试代理', { exact: true }).waitFor()
  upstreams.find(item => item.id === 'managed').enabled = false
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.locator('.gateway-upstream-cards').getByText('托管测试代理', { exact: true }).waitFor({ state: 'hidden' })
  await card.hover(); await verifyCompactCard(card)
  const customCard = page.locator('.gateway-upstream-cards > li').filter({ hasText: '自定义接口' })
  await customCard.hover(); await verifyCompactCard(customCard)
  assert(!await card.innerText().then(value => value.includes('api.openai.com')))
  await card.getByText('OpenAI 提供文本、图片、音频和向量模型 API。').waitFor()
  for (const label of ['文本 1', '图片 1', '语音合成 1', '语音转写 1', '未分类 1']) await card.getByText(label, { exact: true }).waitFor()
  assert.equal(await card.locator('.gateway-brand-icon').evaluate(node => getComputedStyle(node).borderWidth), '0px')
  await capture(page, 'upstream-list.png')
  await card.getByRole('link', { name: /查看上游详情/ }).click()
  const header = page.locator('header.app-header')
  await header.getByRole('heading', { name: 'OpenAI，已启用' }).waitFor()
  await header.getByRole('button', { name: '编辑 · OpenAI' }).waitFor()
  await header.getByRole('button', { name: '更多操作 · OpenAI' }).waitFor()
  assert.equal(await page.locator('main .gateway-detail-heading').count(), 0)
  assert.equal(await page.getByRole('heading', { name: '服务信息' }).count(), 0)
  assert.equal(await page.locator('dt').filter({ hasText: '接口地址' }).locator('svg').count(), 1)
  const tabs = page.getByRole('tablist').getByRole('tab')
  assert.equal(await tabs.count(), 2)
  for (const tab of await tabs.all()) assert.equal(await tab.locator('svg').count(), 1)
  await verifyLineTabs(page)
  await page.getByText('标准文本：输入 0.15 / 输出 0.60 美元 / 百万 Token').waitFor()
  await page.getByText('价格待确认', { exact: true }).waitFor()
  await capture(page, 'upstream-detail.png')
  upstreams[0].enabled = false
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await header.getByRole('heading', { name: 'OpenAI，已停用' }).waitFor()
  assert.equal(await header.locator('.gateway-breadcrumb-provider').getAttribute('data-enabled'), 'false')
  upstreams[0].enabled = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await header.getByRole('heading', { name: 'OpenAI，已启用' }).waitFor()
  await page.getByRole('tab', { name: '调用日志' }).click()
  await page.getByText('家庭服务', { exact: true }).first().waitFor()
  await page.getByText('5 Token · 1 次音频', { exact: true }).waitFor()
  await page.getByText('较早记录可能没有上游信息。').waitFor()
  const logBox = page.locator('.gateway-upstream-log-table')
  const tabBefore = await page.getByRole('tablist').boundingBox()
  await logBox.evaluate(node => { node.scrollTop = node.scrollHeight })
  await page.getByText('fixture-log-79', { exact: true }).scrollIntoViewIfNeeded()
  const tabAfter = await page.getByRole('tablist').boundingBox()
  assert(tabBefore && tabAfter && Math.abs(tabBefore.y - tabAfter.y) < 1)
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await page.getByText('fixture-log-119', { exact: true }).waitFor()
  await page.getByRole('button', { name: '上一页', exact: true }).click()
  await page.getByText('fixture-log-0', { exact: true }).waitFor()
  await capture(page, 'upstream-logs.png')
  await header.getByRole('button', { name: '编辑 · OpenAI' }).click()
  assert.equal(await page.getByRole('dialog', { name: '编辑上游' }).count(), 0)
  const name = page.getByLabel('名称', { exact: true })
  await name.fill('OpenAI changed')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  const discard = page.getByRole('dialog', { name: '放弃未保存的更改？' })
  await discard.waitFor(); await discard.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await name.inputValue(), 'OpenAI changed')
  await page.getByRole('link', { name: '访问密钥', exact: true }).click(); await discard.waitFor()
  await discard.getByRole('button', { name: '继续编辑' }).click()
  await header.getByRole('button', { name: '返回上游详情' }).click(); await discard.waitFor()
  await discard.getByRole('button', { name: '继续编辑' }).click()
  const unload = page.waitForEvent('dialog')
  const reload = page.reload({ waitUntil: 'domcontentloaded', timeout: 3000 }).catch(() => null)
  const unloadDialog = await unload
  assert.equal(unloadDialog.type(), 'beforeunload'); await unloadDialog.dismiss(); await reload
  assert.equal(await name.inputValue(), 'OpenAI changed')
  await page.goBack()
  await discard.waitFor({ timeout: 3000 })
  await discard.getByRole('button', { name: '放弃更改' }).click()
  await header.getByRole('heading', { name: 'OpenAI，已启用' }).waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑 · OpenAI')
  assert.equal(writes.filter(item => item.type === 'edit').length, 0)
  await header.getByRole('button', { name: '编辑 · OpenAI' }).click()
  await name.fill('OpenAI changed')
  await capture(page, 'upstream-editor.png')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await header.getByRole('heading', { name: 'OpenAI changed，已启用' }).waitFor()
  assert.equal(writes.filter(item => item.type === 'edit').length, 1)
  assert(!Object.hasOwn(writes.at(-1).body, 'credential'))
  await header.getByRole('button', { name: '返回上游列表' }).click()
  await page.getByRole('button', { name: '添加上游', exact: true }).click()
  await page.getByLabel('名称', { exact: true }).fill('New source')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await discard.getByRole('button', { name: '放弃更改' }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '添加上游')
  assert.equal(writes.filter(item => item.type === 'create').length, 0)
  await page.getByRole('button', { name: '添加上游', exact: true }).click()
  await page.getByLabel('名称', { exact: true }).fill('Pending source')
  let unexpectedUnload = false
  const suppressExtraDialog = dialog => { unexpectedUnload = dialog.type() === 'beforeunload'; void dialog.dismiss() }
  page.on('dialog', suppressExtraDialog)
  await page.getByRole('link', { name: '访问密钥', exact: true }).click()
  await discard.getByRole('button', { name: '放弃更改' }).click()
  await page.waitForURL(/#\/app\/plugins\/model-services\/keys/)
  assert.equal(new URL(page.url()).searchParams.has('model-upstream-editor'), false)
  page.off('dialog', suppressExtraDialog)
  assert.equal(unexpectedUnload, false, 'Confirmed discard must not show a second native confirmation')
  await page.goto(origin + '/#/app/plugins/model-services/upstreams')
  const custom = page.locator('.gateway-upstream-cards > li').filter({ hasText: '自定义接口' })
  await custom.getByRole('link', { name: /查看上游详情/ }).click()
  await page.getByText('价格待确认', { exact: true }).waitFor()
  assert.equal(await page.getByText('标准文本：输入 0.15 / 输出 0.60 美元 / 百万 Token').count(), 0)
  await page.getByRole('tab', { name: '调用日志' }).click()
  await page.getByText('暂无可关联此上游的调用记录').waitFor()
  await header.getByRole('button', { name: '返回上游列表' }).click()
  await page.locator('.gateway-upstream-cards > li').filter({ hasText: '长模型列表' }).getByRole('link', { name: /查看上游详情/ }).click()
  const modelScroll = page.locator('.gateway-detail-scroll')
  const modelTabBefore = await page.getByRole('tablist').boundingBox()
  await modelScroll.evaluate(node => { node.scrollTop = node.scrollHeight })
  await page.getByText('fixture-model-199', { exact: true }).scrollIntoViewIfNeeded()
  const modelTabAfter = await page.getByRole('tablist').boundingBox()
  assert(modelTabBefore && modelTabAfter && Math.abs(modelTabBefore.y - modelTabAfter.y) < 1)
  const mobile = await prepare({ width: 320, height: 700 }, true)
  await mobile.goto(origin + '/#/app/plugins/model-services/upstreams')
  const mobileCard = mobile.locator('.gateway-upstream-cards > li').filter({ hasText: 'OpenAI changed' })
  await verifyCompactCard(mobileCard)
  await mobileCard.getByRole('link', { name: /查看上游详情/ }).click()
  const mobileHeader = mobile.locator('header.app-header')
  await mobileHeader.getByRole('heading', { name: 'OpenAI changed，已启用' }).waitFor()
  await verifyLineTabs(mobile)
  const [mobileTrail, mobileIcon] = await Promise.all([
    mobileHeader.locator('.workspace-breadcrumbs ol').boundingBox(), mobileHeader.locator('.gateway-breadcrumb-provider').boundingBox(),
  ])
  assert(mobileTrail && mobileIcon && mobileIcon.x >= mobileTrail.x - 1 &&
    mobileIcon.x + mobileIcon.width <= mobileTrail.x + mobileTrail.width + 1, 'The provider icon remains visible in a narrow breadcrumb')
  await mobile.getByText('标准文本：输入 0.15 / 输出 0.60 美元 / 百万 Token').waitFor()
  await capture(mobile, 'upstream-mobile-detail.png')
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await mobile.getByRole('tab', { name: '调用日志' }).click()
  const mobileLog = mobile.locator('.gateway-upstream-log-table')
  const mobileTabBefore = await mobile.getByRole('tablist').boundingBox()
  await mobileLog.evaluate(node => { node.scrollTop = node.scrollHeight })
  await mobile.getByText('fixture-log-79', { exact: true }).scrollIntoViewIfNeeded()
  const mobileTabAfter = await mobile.getByRole('tablist').boundingBox()
  assert(mobileTabBefore && mobileTabAfter && Math.abs(mobileTabBefore.y - mobileTabAfter.y) < 1)
  await mobile.getByRole('button', { name: '下一页', exact: true }).click()
  await mobile.getByText('fixture-log-119', { exact: true }).waitFor()
  await mobileHeader.getByRole('button', { name: '返回上游列表' }).click()
  await mobile.locator('.gateway-upstream-cards > li').filter({ hasText: '长模型列表' }).getByRole('link', { name: /查看上游详情/ }).click()
  const mobileModels = mobile.locator('.gateway-detail-scroll'), mobileModelTabBefore = await mobile.getByRole('tablist').boundingBox()
  await mobileModels.evaluate(node => { node.scrollTop = node.scrollHeight })
  await mobile.getByText('fixture-model-199', { exact: true }).scrollIntoViewIfNeeded()
  const mobileModelTabAfter = await mobile.getByRole('tablist').boundingBox()
  assert(mobileModelTabBefore && mobileModelTabAfter && Math.abs(mobileModelTabBefore.y - mobileModelTabAfter.y) < 1)
  assert.deepEqual(errors, [])
})
