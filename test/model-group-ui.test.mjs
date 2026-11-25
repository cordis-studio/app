import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cp, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const project = process.env.CORDISS_PROJECT_ROOT ?? process.cwd()
const candidate = process.env.CORDISS_MODEL_TEST_PACKAGE ?? join(project, 'plugins/model-services')
const webRoot = process.env.CORDISS_TOOLBAR_TEST_WEB_ROOT ?? join(project, 'dist')
const require = createRequire(join(project, 'package.json'))
const { chromium } = require('playwright-core')
const { openIdentityStore } = await import(pathToFileURL(require.resolve('@personal-platform/identity-plugin')))
const { startApplication } = await import(pathToFileURL(join(project, 'src/application.js')))
const { administratorPermissions } = await import(pathToFileURL(join(project, 'src/configuration.js')))
const groupA = '00000000-0000-4000-8000-000000000001'
const groupExisting = '00000000-0000-4000-8000-000000000002'
const groupDisabled = '00000000-0000-4000-8000-000000000003'
const groupFree = '00000000-0000-4000-8000-000000000004'
const guestId = '00000000-0000-4000-8000-000000000005'
const quotaKeys = ['quotaTokens', 'quotaImages', 'quotaVideoSeconds', 'quotaAudioRequests', 'quotaToolRequests']

async function choose(select, value) {
  if (await select.evaluate(element => element.tagName === 'SELECT')) return select.selectOption(value)
  await select.click()
  await select.page().locator('[role="option"][data-option-value="' + value + '"]').click()
}

async function selected(select) {
  return select.evaluate(element => element.tagName === 'SELECT' ? element.value : element.getAttribute('data-value'))
}

async function fixture(t, { locale = 'zh-CN', mobile = false, groupsUnavailable = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-group-ui-'))
  const packageRoot = join(directory, 'model-services-package')
  await cp(join(candidate, 'dist'), join(packageRoot, 'dist'), { recursive: true })
  await Promise.all(['cordiss.plugin.json', 'THIRD_PARTY_LICENSES.txt'].map(name => copyFile(join(candidate, name), join(packageRoot, name))))
  const credentials = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  const { principal } = await identity.login(credentials); identity.close()
  const app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [{
    directory: packageRoot, trusted: true, label: { 'zh-CN': '模型服务', en: 'Model services' }, permissions: ['device:read'],
  }] }, { webRoot: pathToFileURL(resolve(webRoot) + '/') })
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:' + app.address.port
  const state = {
    groupsUnavailable,
    groups: [{ id: groupA, name: 'Group A', disabled: false }, { id: groupExisting, name: 'Existing Group', disabled: false },
      { id: groupDisabled, name: 'Disabled Group', disabled: true }, { id: groupFree, name: 'Free Group', disabled: false }],
    users: [{ id: principal.id, username: 'fixture-admin', kind: 'user', disabled: false },
      { id: guestId, username: 'fixture-guest', kind: 'user', disabled: false }],
    upstreams: [{ id: 'source-a', name: 'Source A', provider: 'openai-compatible', baseUrl: 'https://a.example.invalid/v1',
      enabled: true, hasCredential: true, models: ['shared'], capabilities: ['chat'], modelCapabilities: {} },
    { id: 'source-b', name: 'Source B', provider: 'openai-compatible', baseUrl: 'https://b.example.invalid/v1',
      enabled: true, hasCredential: true, models: ['shared'], capabilities: ['chat'], modelCapabilities: {} }],
    accounts: [{ userId: principal.id, enabled: true, models: null, scopeIds: ['scope-existing'], period: 'monthly', timeZone: 'UTC',
      quotaTokens: null, quotaImages: 12, quotaVideoSeconds: null, quotaAudioRequests: 30, quotaToolRequests: null,
      usage: { usedTokens: 0, images: 0, videoSeconds: 0, audioRequests: 0, toolRequests: 0 } }],
    scopes: [{ id: 'scope-existing', name: 'Fixture scope', items: [{ sourceId: 'source-a', model: 'shared' }],
      userIds: [principal.id], groupIds: [groupExisting, groupDisabled] }],
    policies: [{ groupId: groupExisting, priority: 1, enabled: true, period: 'monthly', timeZone: 'UTC',
      quotaTokens: 100, quotaImages: null, quotaVideoSeconds: 3, quotaAudioRequests: 4, quotaToolRequests: 5 },
    { groupId: groupDisabled, priority: 2, enabled: true, period: 'lifetime', timeZone: 'UTC',
      quotaTokens: 200, quotaImages: 10, quotaVideoSeconds: 6, quotaAudioRequests: 7, quotaToolRequests: 8 }],
    writes: [], errors: [], externalRequests: [],
  }
  const page = await browser.newPage({ locale, viewport: mobile ? { width: 320, height: 700 } : { width: 1280, height: 850 },
    ...(mobile && { isMobile: true, hasTouch: true }) })
  page.setDefaultTimeout(7000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  page.on('pageerror', error => state.errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) { state.externalRequests.push(url.origin); return route.abort() }
    return route.continue()
  })
  await page.route('**/v1/actions/identity.list-subjects', route => route.fulfill({ json: { result: { subjects: state.users } } }))
  await page.route('**/v1/actions/identity.list-groups', route => state.groupsUnavailable
    ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.fulfill({ json: { result: { groups: state.groups } } }))
  await page.route('**/v1/plugins/model-services/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/v1/plugins/model-services/', '')
    const method = request.method()
    if (method === 'GET') {
      if (path === 'gateway/overview') return route.fulfill({ json: { available: true, canManage: true, counts: {}, usage: {} } })
      if (path === 'gateway/upstreams') return route.fulfill({ json: { canManage: true, upstreams: state.upstreams } })
      if (path === 'gateway/accounts') return route.fulfill({ json: { accounts: state.accounts } })
      if (path === 'gateway/scopes') return route.fulfill({ json: { scopes: state.scopes } })
      if (path === 'gateway/group-policies') return route.fulfill({ json: { policies: state.policies } })
      if (path === 'services') return route.fulfill({ json: { services: [], canConfigure: false } })
    }
    const body = request.postDataJSON()
    if (method === 'PUT' && path.startsWith('gateway/scopes/')) {
      const id = decodeURIComponent(path.slice('gateway/scopes/'.length))
      const scope = state.scopes.find(item => item.id === id)
      state.writes.push({ kind: 'scope-update', id, body }); Object.assign(scope, body)
      return route.fulfill({ json: { scope } })
    }
    if (method === 'POST' && path === 'gateway/scopes') {
      const scope = { id: 'scope-new', ...body }; state.scopes.push(scope); state.writes.push({ kind: 'scope-create', body })
      return route.fulfill({ json: { scope } })
    }
    if (method === 'POST' && path === 'gateway/group-policies') {
      if (state.policies.some(item => item.groupId === body.groupId)) return route.fulfill({ status: 409, json: { error: 'conflict' } })
      const policy = { ...body }; state.policies.push(policy); state.writes.push({ kind: 'policy-create', body })
      return route.fulfill({ json: { policy } })
    }
    if (method === 'PUT' && path.startsWith('gateway/group-policies/')) {
      const id = decodeURIComponent(path.slice('gateway/group-policies/'.length))
      const policy = state.policies.find(item => item.groupId === id)
      state.writes.push({ kind: 'policy-update', id, body }); Object.assign(policy, body)
      return route.fulfill({ json: { policy } })
    }
    if (method === 'PUT' && path.startsWith('gateway/accounts/')) {
      const id = decodeURIComponent(path.slice('gateway/accounts/'.length))
      const account = state.accounts.find(item => item.userId === id)
      state.writes.push({ kind: 'account-update', id, body }); Object.assign(account, body)
      return route.fulfill({ json: { account } })
    }
    if (method === 'POST' && path === 'gateway/accounts') {
      const account = { ...body, scopeIds: [], usage: {} }; state.accounts.push(account); state.writes.push({ kind: 'account-create', body })
      return route.fulfill({ json: { account } })
    }
    return route.fulfill({ status: 404, json: { error: 'fixture_not_found' } })
  })
  assert.equal((await page.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })).status(), 200)
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })).status(), 200)
  return { page, origin, state, principal }
}

test('scope editing preserves source identity and explicit group selections', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await page.goto(origin + '/#/app/plugins/model-services/scopes')
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').click()
  const groups = page.locator('fieldset').filter({ has: page.getByText('分配用户组', { exact: true }) })
  const existing = groups.getByRole('checkbox', { name: 'Existing Group' })
  const disabled = groups.getByRole('checkbox', { name: 'Disabled Group' })
  await existing.waitFor()
  assert.equal(await existing.isChecked(), true); assert.equal(await disabled.isChecked(), true)
  await disabled.uncheck()
  assert.equal(await disabled.isDisabled(), true)
  await groups.getByRole('checkbox', { name: 'Group A' }).check()
  await choose(page.getByRole('combobox', { name: '上游服务' }), 'source-b')
  await page.getByRole('group', { name: '集合模型' }).getByRole('checkbox', { name: 'shared', exact: true }).check()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').waitFor()
  const write = state.writes.find(item => item.kind === 'scope-update')
  assert.deepEqual(new Set(write.body.groupIds), new Set([groupExisting, groupA]))
  assert.deepEqual(write.body.items, [{ sourceId: 'source-a', model: 'shared' }, { sourceId: 'source-b', model: 'shared' }])
  assert.equal(state.scopes[0].userIds[0], write.body.userIds[0])
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').click()
  await page.getByLabel('名称', { exact: true }).fill('Uncommitted')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '保存未保存的更改？' })
  await dialog.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), 'Uncommitted')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.getByRole('button', { name: '放弃更改' }).click()
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').waitFor()
  assert.equal(state.writes.filter(item => item.kind === 'scope-update').length, 1)
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('unavailable groups do not erase existing scope assignments', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t, { groupsUnavailable: true })
  await page.goto(origin + '/#/app/plugins/model-services/scopes')
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').click()
  await page.getByText('无法读取用户组', { exact: true }).waitFor()
  await page.getByLabel('名称', { exact: true }).fill('Renamed safely')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('Renamed safely', { exact: true }).waitFor()
  const write = state.writes.find(item => item.kind === 'scope-update')
  assert.equal(Object.hasOwn(write.body, 'groupIds'), false)
  assert.deepEqual(state.scopes[0].groupIds, [groupExisting, groupDisabled])
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('group quota forms avoid duplicates, preserve other groups and submit all units', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await page.goto(origin + '/#/app/plugins/model-services/group-quotas')
  await page.locator('[data-resource-id="' + groupDisabled + '"] .gateway-upstream-link').click()
  const group = page.getByRole('combobox', { name: '用户组', exact: true })
  await group.waitFor(); assert.equal(await group.isDisabled(), true); assert.equal(await selected(group), groupDisabled)
  await page.getByLabel('优先级', { exact: true }).fill('7')
  await page.getByLabel('Token 额度', { exact: true }).fill('220')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.locator('[data-resource-id="' + groupDisabled + '"] .gateway-upstream-link').waitFor()
  assert.equal(state.policies.find(item => item.groupId === groupExisting).quotaTokens, 100)
  assert.equal(state.policies.find(item => item.groupId === groupDisabled).quotaTokens, 220)
  assert.equal(state.policies.find(item => item.groupId === groupDisabled).priority, 7)
  await page.getByRole('button', { name: '新增用户组额度', exact: true }).click()
  const select = page.getByRole('combobox', { name: '用户组', exact: true })
  await select.click()
  const values = await page.locator('[role="option"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-option-value')))
  assert(values.includes(groupA)); assert(values.includes(groupFree))
  assert(!values.includes(groupExisting)); assert(!values.includes(groupDisabled))
  await page.locator('[role="option"][data-option-value="' + groupFree + '"]').click()
  await page.getByLabel('优先级', { exact: true }).fill('4')
  for (const [name, value] of [['Token 额度', '600'], ['图片额度', ''], ['视频秒数额度', '12'], ['音频请求额度', '13'], ['工具请求额度', '14']]) {
    await page.getByLabel(name, { exact: true }).fill(value)
  }
  const beforeSave = await page.getByLabel('图片额度', { exact: true }).inputValue()
  assert.equal(beforeSave, '', 'image quota input should be empty immediately before saving')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.locator('[data-resource-id="' + groupFree + '"] .gateway-upstream-link').waitFor()
  const created = state.writes.find(item => item.kind === 'policy-create').body
  assert.deepEqual(quotaKeys.map(key => created[key]), [600, null, 12, 13, 14],
    'input.value=' + JSON.stringify(beforeSave) + ', submitted=' + JSON.stringify(created))
  assert.equal(created.groupId, groupFree); assert.equal(created.priority, 4)
  assert.equal(state.policies.length, 3); assert.equal(state.policies.find(item => item.groupId === groupExisting).quotaTokens, 100)
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('legacy null is unlimited and explicit quota modes survive save and cancel', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await page.goto(origin + '/#/app/plugins/model-services/accounts')
  const card = page.locator('.gateway-account-cards > li').first()
  await card.waitFor(); await card.hover(); await card.getByRole('button', { name: '编辑 · fixture-admin' }).click()
  const tokenMode = page.getByRole('combobox', { name: 'Token 额度 · 额度模式' })
  const imageMode = page.getByRole('combobox', { name: '图片额度 · 额度模式' })
  const videoMode = page.getByRole('combobox', { name: '视频秒数额度 · 额度模式' })
  const audioMode = page.getByRole('combobox', { name: '音频请求额度 · 额度模式' })
  const toolMode = page.getByRole('combobox', { name: '工具请求额度 · 额度模式' })
  assert.equal(await selected(tokenMode), 'unlimited')
  assert.equal(await selected(imageMode), 'custom')
  assert.equal(await selected(videoMode), 'unlimited')
  assert.equal(await selected(audioMode), 'custom')
  assert.equal(await selected(toolMode), 'unlimited')
  await choose(tokenMode, 'inherit')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('dialog', { name: '保存未保存的更改？' }).getByRole('button', { name: '放弃更改' }).click()
  await card.waitFor(); assert.equal(state.writes.length, 0)
  await card.hover(); await card.getByRole('button', { name: '编辑 · fixture-admin' }).click()
  assert.equal(await selected(tokenMode), 'unlimited')
  await choose(tokenMode, 'inherit')
  await choose(videoMode, 'custom')
  await page.getByLabel('视频秒数额度', { exact: true }).fill('45')
  await choose(audioMode, 'unlimited')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await card.waitFor()
  const saved = state.writes.find(item => item.kind === 'account-update').body
  assert.deepEqual(saved.quotaOverrides, { quotaImages: 12, quotaVideoSeconds: 45, quotaAudioRequests: null, quotaToolRequests: null })
  assert.equal(Object.hasOwn(saved.quotaOverrides, 'quotaTokens'), false)
  assert.equal(saved.period, 'monthly'); assert.equal(saved.timeZone, 'UTC')
  await page.getByRole('button', { name: '添加用户额度', exact: true }).click()
  await choose(page.getByRole('combobox', { name: '用户', exact: true }), guestId)
  for (const name of ['Token 额度', '图片额度', '视频秒数额度', '音频请求额度', '工具请求额度']) {
    assert.equal(await selected(page.getByRole('combobox', { name: name + ' · 额度模式' })), 'inherit')
  }
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.locator('.gateway-account-properties').waitFor()
  const created = state.writes.find(item => item.kind === 'account-create').body
  assert.equal(created.userId, guestId); assert.deepEqual(created.quotaOverrides, {})
  assert.equal(state.accounts.find(item => item.userId !== guestId).quotaImages, 12)
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('group controls remain usable on a narrow English viewport', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t, { locale: 'en', mobile: true })
  await page.goto(origin + '/#/app/plugins/model-services/group-quotas')
  await page.getByRole('button', { name: 'New group quota', exact: true }).tap()
  const select = page.getByRole('combobox', { name: 'Group', exact: true })
  await select.waitFor(); await choose(select, groupA)
  assert((await select.boundingBox()).height >= 44)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  await page.getByRole('button', { name: 'Cancel', exact: true }).tap()
  await page.getByRole('dialog', { name: 'Save unsaved changes?' }).getByRole('button', { name: 'Discard changes' }).tap()
  await page.getByRole('button', { name: 'New group quota', exact: true }).waitFor()
  assert.equal(state.writes.length, 0)
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('mobile scope and quota editors keep actions visible and preserve unrelated assignments', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t, { mobile: true })
  await page.goto(origin + '/#/app/plugins/model-services/scopes')
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').tap()
  const groups = page.locator('fieldset').filter({ has: page.getByText('分配用户组', { exact: true }) })
  await groups.getByRole('checkbox', { name: 'Group A' }).check()
  const save = page.getByRole('button', { name: '保存', exact: true })
  const before = await save.boundingBox()
  await page.locator('.gateway-editor-scroll').evaluate(node => { node.scrollTop = node.scrollHeight })
  const after = await save.boundingBox()
  assert(before && after && before.height >= 44 && Math.abs(before.y - after.y) < 1)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  await save.tap()
  await page.locator('[data-resource-id="scope-existing"] .gateway-upstream-link').waitFor()
  assert.deepEqual(new Set(state.scopes[0].groupIds), new Set([groupExisting, groupDisabled, groupA]))
  const policyBefore = structuredClone(state.policies)
  await page.goto(origin + '/#/app/plugins/model-services/accounts')
  const card = page.locator('.gateway-account-cards > li').first()
  await card.getByRole('button', { name: '编辑 · fixture-admin' }).tap()
  await choose(page.getByRole('combobox', { name: '图片额度 · 额度模式' }), 'inherit')
  await choose(page.getByRole('combobox', { name: '工具请求额度 · 额度模式' }), 'custom')
  await page.getByLabel('工具请求额度', { exact: true }).fill('5')
  const mobileSave = page.getByRole('button', { name: '保存', exact: true })
  assert((await mobileSave.boundingBox()).height >= 44)
  await mobileSave.tap(); await card.waitFor()
  const update = state.writes.find(item => item.kind === 'account-update').body
  assert.deepEqual(update.quotaOverrides, { quotaTokens: null, quotaVideoSeconds: null, quotaAudioRequests: 30, quotaToolRequests: 5 })
  assert.deepEqual(state.policies, policyBefore)
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})
