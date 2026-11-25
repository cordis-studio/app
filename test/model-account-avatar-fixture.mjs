import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cp, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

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
const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
const ids = { photo: '00000000-0000-4000-8000-000000000101', blank: '00000000-0000-4000-8000-000000000102',
  blocked: '00000000-0000-4000-8000-000000000103', hostile: '00000000-0000-4000-8000-000000000104',
  service: '00000000-0000-4000-8000-000000000105', malformed: '00000000-0000-4000-8000-000000000106',
  svg: '00000000-0000-4000-8000-000000000107', unknown: '00000000-0000-4000-8000-000000000108' }


async function fixture(t, { locale = 'zh-CN', mobile = false, groupsUnavailable = false, noObserver = false } = {}) {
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
  state.managementAllowed = true
  state.subjectsAllowed = true
  state.activeProfiles = 0
  state.maxActiveProfiles = 0
  state.profileRequests = []
  state.profileResponses = {
    [ids.photo]: { status: 200, avatar }, [ids.blank]: { status: 200, avatar: null },
    [ids.blocked]: { status: 404 }, [ids.hostile]: { status: 200, avatar: 'https://attacker.invalid/private-image' },
    [ids.malformed]: { status: 200, avatar: 'data:image/png;base64,%%%%' },
    [ids.svg]: { status: 200, avatar: 'data:image/svg+xml;base64,PHN2Zz4=' },
  }
  state.users = [
    { id: ids.photo, username: 'photo-user', kind: 'user', disabled: false },
    { id: ids.blank, username: 'blank-user', kind: 'user', disabled: false },
    { id: ids.blocked, username: 'blocked-user', kind: 'user', disabled: false },
    { id: ids.hostile, username: 'hostile-user', kind: 'user', disabled: false },
    { id: ids.service, username: 'service-bot', kind: 'service', disabled: false },
    { id: ids.malformed, username: 'malformed-user', kind: 'user', disabled: false },
    { id: ids.svg, username: 'svg-user', kind: 'user', disabled: false },
  ]
  state.accounts = state.users.map(user => ({ userId: user.id, enabled: user.id !== ids.blank, models: null, scopeIds: [],
    period: 'monthly', timeZone: 'UTC', quotaTokens: 100, quotaImages: null, quotaVideoSeconds: null,
    quotaAudioRequests: null, quotaToolRequests: null, usage: { usedTokens: 0, images: 0, videoSeconds: 0, audioRequests: 0, toolRequests: 0 } }))
  state.accounts.push({ ...state.accounts[0], userId: ids.unknown })
  const page = await browser.newPage({ locale, viewport: mobile ? { width: 320, height: 700 } : { width: 1280, height: 850 },
    ...(mobile && { isMobile: true, hasTouch: true }) })
  page.setDefaultTimeout(7000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  if (noObserver) await page.addInitScript(() => { window.IntersectionObserver = undefined })
  page.on('pageerror', error => state.errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) { state.externalRequests.push(url.origin); return route.abort() }
    return route.continue()
  })
  await page.route('**/v1/actions/identity.list-subjects', route => state.subjectsAllowed ? route.fulfill({ json: { result: { subjects: state.users } } }) : route.fulfill({ status: 403, json: { error: 'forbidden' } }))
  await page.route('**/v1/actions/identity.list-groups', route => state.groupsUnavailable
    ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.fulfill({ json: { result: { groups: state.groups } } }))
  await page.route('**/v1/plugins/model-services/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/v1/plugins/model-services/', '')
    const method = request.method()
    if (method === 'GET') {
      if (path === 'gateway/overview') return state.managementAllowed ? route.fulfill({ json: { available: true, canManage: true, counts: {}, usage: {} } }) : route.fulfill({ status: 403, json: { error: 'forbidden' } })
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
  await page.route('**/v1/plugins/identity/profiles/*', async route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1))
    state.profileRequests.push(id)
    state.activeProfiles++
    state.maxActiveProfiles = Math.max(state.maxActiveProfiles, state.activeProfiles)
    try {
      if (state.heldAll) await state.heldAll
      if (state.heldProfile === id) await new Promise(resolve => { state.releaseProfile = resolve; (state.pendingProfileReleases ??= []).push(resolve) })
      const item = state.profileResponses[id] ?? { status: 404 }
      if (item.status === 200) await route.fulfill({ status: 200, json: { displayName: 'Synthetic only', avatar: item.avatar, published: true } })
      else await route.fulfill({ status: item.status, json: { error: 'profile_not_found' } })
    } catch { /* A navigation can abort a held request. */ }
    finally { state.activeProfiles-- }
  })
  await page.addInitScript(() => {
    const originalFetch = window.fetch
    window.__profileAborts = []
    window.fetch = function(input, init) {
      const url = typeof input === 'string' ? input : input?.url
      if (typeof url === 'string' && url.includes('/v1/plugins/identity/profiles/') && init?.signal) {
        init.signal.addEventListener('abort', () => window.__profileAborts.push(url), { once: true })
      }
      return originalFetch.call(this, input, init)
    }
  })
  assert.equal((await page.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })).status(), 200)
  assert.equal((await page.request.post(origin + '/v1/plugins/plugin-manager/install', {
    headers: { Origin: origin }, data: { id: 'model-services' },
  })).status(), 200)
  return { page, origin, state, principal }
}


const card = (page, name) => page.locator('.gateway-account-cards > li').filter({ has: page.locator('strong', { hasText: name }) })
async function until(predicate, description, ms = 8000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)) }
  throw new Error('Timed out: ' + description)
}
async function openAccounts(page, origin) {
  await page.goto(origin + '/#/app/plugins/model-services/accounts')
  await card(page, 'photo-user').waitFor()
}
async function triggerFocus(page) { await page.evaluate(() => window.dispatchEvent(new Event('focus'))) }


function releaseProfiles(state) {
  state.heldProfile = null
  for (const release of state.pendingProfileReleases ?? []) release()
  state.pendingProfileReleases = []
}

export { fixture, card, until, openAccounts, triggerFocus, ids, avatar, releaseProfiles }
