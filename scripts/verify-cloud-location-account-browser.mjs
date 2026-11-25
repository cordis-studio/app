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
import { openPluginState } from '../src/plugin-state.js'

test('Google account details follow the locally authorized current grant', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-account-page-'))
  const admin = { username: 'account-admin', password: 'synthetic-admin-password' }
  const viewer = { username: 'account-viewer', password: 'synthetic-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const session = await identity.login(admin)
  const group = identity.createGroup(session.principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
  const other = await identity.createSubject(session.principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()
  const source = (id, label, subjects, token, grantId) => ({ id, label, type: 'google-drive', subjects, revision: 1,
    google: { clientId: 'synthetic.apps.googleusercontent.com', clientSecret: 'synthetic-client-secret',
      refreshToken: 'synthetic-refresh-token', accessToken: token, expiresAt: Date.now() + 3_600_000, grantId } })
  const first = source('gdrive-one', '自定义一', [owner.id], 'synthetic-token-a', 'synthetic-grant-a')
  const second = source('gdrive-two', '自定义二', [owner.id, other.id], 'synthetic-token-b', 'synthetic-grant-b')
  const initial = await openPluginState(dir)
  initial.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, overrides: [first, second], removed: [], cloudBackupPlans: [] }))
  initial.close()

  const originalFetch = globalThis.fetch, requests = []
  let providerMode = 'online', blockedAbout = null
  globalThis.fetch = (input, options = {}) => {
    const target = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (target.hostname === 'www.googleapis.com') {
      const token = new Headers(options.headers).get('Authorization')
      requests.push({ path: target.pathname, fields: target.searchParams.get('fields'), method: options.method ?? 'GET' })
      assert.equal(options.method ?? 'GET', 'GET')
      if (target.pathname === '/drive/v3/about') {
        if (providerMode === 'offline') return Promise.reject(new Error('synthetic offline'))
        if (providerMode === 'denied') return Promise.resolve(Response.json({ error: 'synthetic denied' }, { status: 403 }))
        const user = token === 'Bearer synthetic-token-a' ? { displayName: '示例甲', emailAddress: 'alpha@example.invalid' }
          : token === 'Bearer synthetic-token-b' ? { displayName: '示例乙', emailAddress: 'beta@example.invalid' } : null
        assert.ok(user)
        const respond = () => Response.json({ user, storageQuota: { usage: '512', limit: '1024' } })
        return blockedAbout && token === 'Bearer synthetic-token-b' ? blockedAbout.then(respond) : Promise.resolve(respond())
      }
      return Promise.resolve(Response.json({ files: [] }))
    }
    if (!['127.0.0.1', 'localhost'].includes(target.hostname)) throw new Error('Unexpected external request')
    return originalFetch(input, options)
  }

  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  const start = async () => startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  app = await start()
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function login(credentials) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1200, height: 800 } })
    const page = await context.newPage(); page.setDefaultTimeout(10_000)
    const origin = `http://127.0.0.1:${app.address.port}`
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    return { page, origin }
  }
  let { page, origin } = await login(admin)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await page.getByRole('main').getByText('示例甲 · alpha@example.invalid', { exact: true }).waitFor()
  await page.getByRole('main').getByText('已配置 · 连接成功。', { exact: true }).waitFor()
  const response = await page.request.get(origin + '/v1/plugins/external-storage/quota?source=gdrive-one')
  assert.doesNotMatch(JSON.stringify(await response.json()), /synthetic-(client-secret|refresh-token|token-a)/)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-two')
  await page.getByRole('main').getByText('示例乙 · beta@example.invalid', { exact: true }).waitFor()
  assert.equal(await page.getByText('alpha@example.invalid').count(), 0)
  const limited = await login(viewer)
  await limited.page.goto(limited.origin + '/app/plugins/storage/remote-details/gdrive-one')
  await limited.page.getByRole('main').getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await limited.page.getByText('alpha@example.invalid').count(), 0)
  await limited.page.goto(limited.origin + '/app/plugins/storage/remote-details/gdrive-two')
  await limited.page.getByRole('main').getByText('示例乙 · beta@example.invalid', { exact: true }).waitFor()

  // Recreate only this temporary fixture service to exercise its protected persistent cache.
  await page.context().close(); await limited.page.context().close(); await app.close()
  providerMode = 'offline'; app = await start()
  ;({ page, origin } = await login(admin))
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await page.getByRole('main').getByText('示例甲 · alpha@example.invalid', { exact: true }).waitFor()
  await page.getByRole('main').getByText('正在显示上次读取的内容。', { exact: true }).waitFor()
  await page.getByRole('main').getByText('已配置 · 尚未验证', { exact: true }).waitFor()

  await page.context().close(); await app.close()
  providerMode = 'online'; app = await start()
  ;({ page, origin } = await login(admin))
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await page.getByRole('main').getByText('示例甲 · alpha@example.invalid', { exact: true }).waitFor()
  const secondTab = await page.context().newPage(); secondTab.setDefaultTimeout(10_000)
  await secondTab.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await secondTab.getByRole('banner').getByRole('button', { name: '配置', exact: true }).click()
  await secondTab.getByLabel('名称', { exact: true }).fill('自定义一更名')
  const allowNewAbout = Promise.withResolvers()
  blockedAbout = allowNewAbout.promise
  const changed = await openPluginState(dir)
  changed.forPlugin('external-storage').update(root => {
    const entry = root.overrides.find(item => item.id === first.id)
    entry.google.grantId = 'synthetic-grant-changed'; entry.google.accessToken = 'synthetic-token-b'
  })
  changed.close()
  await secondTab.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
  await page.getByRole('main').getByText('示例甲 · alpha@example.invalid', { exact: true }).waitFor({ state: 'hidden' })
  await page.getByRole('main').getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  allowNewAbout.resolve(); blockedAbout = null
  await page.getByRole('main').getByText('示例乙 · beta@example.invalid', { exact: true }).waitFor()
  assert.equal(await page.getByText('alpha@example.invalid').count(), 0)
  await page.context().close(); await app.close()
  const expired = await openPluginState(dir)
  expired.forPlugin('external-storage').update(root => {
    for (const record of Object.values(root.quotaCache ?? {})) {
      if (record.sourceId === first.id) record.readAt = Date.now() - 8 * 24 * 60 * 60 * 1000
    }
  })
  expired.close()
  providerMode = 'offline'; app = await start()
  ;({ page, origin } = await login(admin))
  const expiredResponse = page.waitForResponse(async response => {
    if (!response.url().includes('/v1/plugins/external-storage/quota?source=gdrive-one') || response.status() !== 200) return false
    const value = await response.json()
    return value.refreshing === false && value.stale === true && value.account === null
  })
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await expiredResponse
  assert.equal(await page.getByRole('main').getByText('账号', { exact: true }).count(), 0)
  assert.equal(await page.getByText('beta@example.invalid').count(), 0)
  await page.getByRole('main').getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  await page.context().close(); await app.close()
  providerMode = 'online'; app = await start()
  ;({ page, origin } = await login(admin))
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await page.getByRole('main').getByText('示例乙 · beta@example.invalid', { exact: true }).waitFor()
  await page.context().close(); await app.close()
  providerMode = 'denied'; app = await start()
  ;({ page, origin } = await login(admin))
  const denied = page.waitForResponse(response => response.url().includes('/v1/plugins/external-storage/quota?source=gdrive-one') && response.status() === 403)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-one')
  await denied
  await page.getByRole('main').getByText('示例乙 · beta@example.invalid', { exact: true }).waitFor({ state: 'hidden' })
  assert.equal(await page.getByRole('main').getByText('账号', { exact: true }).count(), 0)
  assert.ok(requests.some(item => item.path === '/drive/v3/about' && /user\(displayName,emailAddress\)/.test(item.fields)))
  assert.ok(requests.every(item => item.method === 'GET'))
})
