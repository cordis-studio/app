import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const pluginDirectory = process.env.CORDISS_MEDIA_PLUGIN_DIR ?? fileURLToPath(new URL('../plugins/media-subscriptions/', import.meta.url))
const root = '/app/plugins/media-subscriptions'
test('media editor pages, filter and pagination survive navigation and reload', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-media-pages-'))
  const credentials = { username: 'media-pages', password: 'media-pages-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [], plugins: [{ directory: pluginDirectory,
    trusted: true, permissions: ['storage:access'], config: { feedUrl: '', refreshMinutes: 15 } }] })
  const fixtureManifest = { id: 'media-long-form-fixture', version: '1.0.0', sdkVersion: '1.0.0', entries: { backend: 'backend.mjs' },
    permissions: [], requires: { 'media-sources': '1.0.0' } }
  const stopFixture = await mountServerPlugin(app.host, fixtureManifest, { id: 'media-long-form-fixture', setup(ctx) {
    const registry = ctx.service('media-sources')
    ctx.effect(() => registry.register({ type: 'long-form-fixture', title: '长字段来源',
      fields: Array.from({ length: 30 }, (_, index) => ({ name: `field${index}`, type: 'text', label: `字段 ${index + 1}` })),
      prepare: fields => ({ fields, secret: {} }), search: async () => ({ items: [], more: false }) }))
  } }, { grants: [] })
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await stopFixture(); await app.close(); await rm(dir, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  const origin = `http://127.0.0.1:${app.address.port}`
  assert.equal((await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })).status(), 200)
  async function create(label) {
    const response = await context.request.post(origin + '/v1/actions/media-subscriptions.source-save', { headers: { Origin: origin },
      data: { input: { type: 'bilibili', label, fields: [], shared: false, enabled: true } } })
    assert.equal(response.status(), 200); return (await response.json()).result.id
  }
  const first = await create('视频来源一'); await create('视频来源二')
  const requests = []
  await page.route('**/v1/plugins/media-subscriptions/search?*', route => {
    const url = new URL(route.request().url()), query = url.searchParams.get('q') || '全部', number = Number(url.searchParams.get('page'))
    const sourceId = url.searchParams.get('source'); requests.push({ query, page: number, sourceId })
    return route.fulfill({ json: { sources: [{ sourceId, label: sourceId, more: number < 3,
      items: [{ id: 'video-1', sourceId, sourceLabel: sourceId, title: `${query}-${number}`, kind: 'video' }] }] } })
  })
  await page.goto(origin + root)
  await page.getByText('全部-1', { exact: true }).first().waitFor()
  await page.getByRole('button', { name: '搜索影音', exact: true }).click()
  const filter = page.getByRole('combobox', { name: '影音来源' })
  await filter.click(); await page.getByRole('option', { name: '视频来源一', exact: true }).click()
  await page.waitForURL(url => url.searchParams.get('media-source') === first)
  const search = page.getByRole('searchbox', { name: '搜索影音' })
  await search.fill('猫')
  await page.getByText('猫-1', { exact: true }).waitFor()
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await page.getByText('猫-2', { exact: true }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('media-page'), '2')
  assert.equal(new URL(page.url()).searchParams.get('q'), '猫')
  await page.reload()
  await page.getByText('猫-2', { exact: true }).waitFor()
  assert.equal(await page.getByRole('searchbox', { name: '搜索影音' }).inputValue(), '猫')
  assert.equal(await page.getByRole('combobox', { name: '影音来源' }).getAttribute('data-value'), first)
  await page.goBack(); await page.getByText('猫-1', { exact: true }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('media-page'), null)
  await page.goForward(); await page.getByText('猫-2', { exact: true }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('media-source'), first)
  assert.ok(requests.some(item => item.query === '猫' && item.page === 2 && item.sourceId === first))

  await page.getByRole('button', { name: '添加来源', exact: true }).first().click()
  await page.waitForURL(url => url.pathname === root + '/sources/new')
  const form = page.getByRole('region', { name: '添加来源' })
  await form.getByLabel('来源名称').fill('新视频来源')
  if (process.env.CORDISS_MEDIA_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_MEDIA_SCREENSHOT + '-editor-desktop.png' })
  await form.getByRole('switch', { name: '共享给平台用户' }).click()
  assert.equal(await form.getByRole('switch', { name: '共享给平台用户' }).getAttribute('aria-checked'), 'true')
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(new URL(page.url()).searchParams.get('media-source'), first)
  assert.equal(new URL(page.url()).searchParams.get('media-page'), '2')
  assert.equal(page.url().includes('新视频来源'), false)
  await page.getByRole('button', { name: '返回影音', exact: true }).click()
  let guard = page.getByRole('dialog')
  await guard.getByText('保存未保存的更改？').waitFor()
  await guard.getByRole('button', { name: '继续编辑', exact: true }).click()
  assert.equal(await form.getByLabel('来源名称').inputValue(), '新视频来源')
  await page.getByRole('button', { name: '重置表单', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '重置表单', exact: true }).click()
  assert.equal(await form.getByLabel('来源名称').inputValue(), '哔哩哔哩')
  assert.equal(await form.getByRole('switch', { name: '共享给平台用户' }).getAttribute('aria-checked'), 'false')
  await form.getByLabel('来源名称').fill('新视频来源')
  await form.getByRole('switch', { name: '共享给平台用户' }).click()
  await page.getByRole('button', { name: '返回影音', exact: true }).click()
  guard = page.getByRole('dialog')
  await guard.getByRole('button', { name: '保存并离开', exact: true }).click()
  await page.waitForURL(url => url.pathname === root)
  await page.getByText('猫-2', { exact: true }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('media-page'), '2')
  const list = await (await context.request.get(origin + '/v1/plugins/media-subscriptions/sources')).json()
  assert.ok(list.sources.some(source => source.label === '新视频来源' && source.shared === true))

  await page.getByRole('button', { name: '管理来源', exact: true }).click()
  await page.getByRole('button', { name: '更多操作: 视频来源一' }).click()
  await page.getByRole('button', { name: '编辑来源', exact: true }).click()
  await page.waitForURL(url => url.pathname === root + '/sources/edit' && url.searchParams.get('media-edit') === first)
  await page.reload()
  const edit = page.getByRole('region', { name: '编辑来源' })
  assert.equal(await edit.getByLabel('来源名称').inputValue(), '视频来源一')
  await edit.getByLabel('来源名称').fill('临时修改')
  await page.goBack()
  guard = page.getByRole('dialog')
  await guard.getByText('保存未保存的更改？').waitFor()
  await guard.getByRole('button', { name: '放弃更改', exact: true }).click()
  await page.waitForURL(url => url.pathname === root)
  await page.getByText('猫-2', { exact: true }).waitFor()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '添加来源', exact: true }).first().click()
  await page.waitForURL(url => url.pathname === root + '/sources/new')
  await page.getByRole('region', { name: '添加来源' }).getByLabel('来源名称').waitFor()
  const save = page.getByRole('button', { name: '保存', exact: true })
  await page.waitForFunction(() => { const r = document.querySelector('button[aria-label="保存"]')?.getBoundingClientRect(); return r && r.width >= 44 && r.height >= 44 })
  const bounds = await save.boundingBox(); assert.ok(bounds.width >= 44 && bounds.height >= 44)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  if (process.env.CORDISS_MEDIA_SCREENSHOT) await page.screenshot({ path: process.env.CORDISS_MEDIA_SCREENSHOT + '-editor-mobile.png' })
  const mobileForm = page.getByRole('region', { name: '添加来源' })
  await mobileForm.getByRole('combobox', { name: '来源类型' }).click()
  await page.getByRole('option', { name: '长字段来源', exact: true }).click()
  const lastField = mobileForm.getByLabel('字段 30', { exact: true })
  await lastField.scrollIntoViewIfNeeded(); await lastField.focus()
  assert.equal(await lastField.evaluate(element => document.activeElement === element), true)
  assert.equal(await mobileForm.locator('form').evaluate(element => element.scrollHeight > element.clientHeight), true)
  assert.equal(await page.getByRole('navigation', { name: 'CordisS' }).isVisible(), true)
  assert.deepEqual(errors, [])
  await context.close()
})
