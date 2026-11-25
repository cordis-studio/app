import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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

test('sync task pages follow the current location and account', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-sync-page-'))
  const admin = { username: 'sync-admin', password: 'fixture-admin-password' }
  const other = { username: 'sync-other', password: 'fixture-other-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const session = await identity.login(admin)
  const group = identity.createGroup(session.principal, { name: 'Backup users',
    permissions: ['storage:access', 'storage:read', 'tasks:start', 'identity:keys:self'] })
  const viewer = await identity.createSubject(session.principal, { ...other, kind: 'user', groupIds: [group.id] })
  const otherSession = await identity.login(other)
  const ownerKey = identity.createKey(session.principal, { name: 'synthetic backup', permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  const otherKey = identity.createKey(otherSession.principal, { name: 'synthetic backup', permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  identity.close()
  const source = (id, label, subjects, grantId) => ({ id, label, type: 'google-drive', subjects, revision: 1,
    google: { clientId: 'synthetic', refreshToken: 'synthetic', accessToken: 'synthetic', expiresAt: Date.now() + 3_600_000, grantId } })
  const shared = source('gdrive-shared', 'Google 示例', [owner.id, viewer.id], 'grant-current')
  const second = source('gdrive-second', '第二位置', [owner.id], 'grant-second')
  const privateSource = source('gdrive-private', '其他用户位置', [viewer.id], 'grant-private')
  const plan = (id, ownerId, src, grant, key, name) => ({ id, ownerId, folderId: randomUUID(), name, sourceId: src, sourceGrant: grant,
    intervalHours: 24, enabled: false, nextAt: Date.now() + 86_400_000, lastStatus: null, lastFinishedAt: null,
    token: key.token, keyId: key.key.id })
  const current = plan(randomUUID(), owner.id, shared.id, 'grant-current', ownerKey, '当前目录')
  current.lastStatus = 'authorization_required'
  const old = plan(randomUUID(), owner.id, shared.id, 'grant-old-account', ownerKey, '旧账号目录')
  const secondPlan = plan(randomUUID(), owner.id, second.id, 'grant-second', ownerKey, '另一位置目录')
  const otherPlan = plan(randomUUID(), viewer.id, shared.id, 'grant-current', otherKey, '其他用户目录')
  const pluginState = await openPluginState(dir)
  pluginState.forPlugin('external-storage').update(state => Object.assign(state, { version: 1, overrides: [shared, second, privateSource],
    removed: [], cloudBackupPlans: [current, old, secondPlan, otherPlan] }))
  pluginState.close()
  const originalFetch = globalThis.fetch, providerRequests = []
  globalThis.fetch = (input, options = {}) => {
    const target = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (target.hostname === 'www.googleapis.com') {
      providerRequests.push(options.method ?? 'GET')
      assert.equal(options.method ?? 'GET', 'GET')
      const parent = target.searchParams.get('q')?.match(/^'([^']+)'/)?.[1]
      return Promise.resolve(Response.json({ files: parent === 'root' ?
        [{ id: 'remote-folder', name: '云端目录', mimeType: 'application/vnd.google-apps.folder' }] : [] }))
    }
    if (!['127.0.0.1', 'localhost'].includes(target.hostname)) throw new Error('Unexpected external request')
    return originalFetch(input, options)
  }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function login(credentials, options = {}) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, ...options })
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    return page
  }
  const page = await login(admin)
  let loseNextAction = false
  await page.route('**/v1/actions/external-storage.set-location-backup-plan', async route => {
    const response = await route.fetch()
    if (loseNextAction) { loseNextAction = false; return route.abort('failed') }
    return route.fulfill({ response })
  })
  const sidebar = page.locator('#module-list'), banner = page.getByRole('banner'), main = page.getByRole('main')
  const sourceLink = sidebar.getByRole('link', { name: 'Google 示例', exact: true })
  await sourceLink.waitFor()
  assert.equal(await sourceLink.locator('svg[data-cloud-provider="google-drive"]').count(), 1)
  await sourceLink.click()
  await main.getByRole('button', { name: '云端目录', exact: true }).dblclick()
  await banner.getByRole('button', { name: '上一级' }).waitFor()
  const returnUrl = page.url()
  await banner.getByRole('button', { name: '同步任务', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/remote-tasks/gdrive-shared')
  await main.getByText('当前目录', { exact: true }).waitFor()
  assert.equal(await main.getByText('旧账号目录', { exact: true }).count(), 1)
  assert.equal(await main.getByText('另一位置目录', { exact: true }).count(), 0)
  assert.equal(await main.getByText('其他用户目录', { exact: true }).count(), 0)
  assert.equal(await main.getByText('位置授权已变更，旧计划不会使用此账号。').count(), 1)
  assert.equal(await main.getByRole('button', { name: '继续 · 旧账号目录' }).isDisabled(), true)
  await main.locator('.resource-card').filter({ hasText: '当前目录' }).hover()
  await main.getByRole('button', { name: '继续 · 当前目录' }).click()
  await main.getByRole('button', { name: '暂停 · 当前目录' }).waitFor()
  await main.getByRole('button', { name: '暂停 · 当前目录' }).click()
  await main.getByRole('button', { name: '继续 · 当前目录' }).waitFor()
  loseNextAction = true
  await main.getByRole('button', { name: '继续 · 当前目录' }).click()
  await page.getByText('无法确认操作结果，请先查看当前资源状态。').waitFor()
  await main.getByRole('button', { name: '暂停 · 当前目录' }).waitFor()
  await main.getByRole('button', { name: '暂停 · 当前目录' }).click()
  await main.getByRole('button', { name: '继续 · 当前目录' }).waitFor()
  await banner.getByRole('button', { name: '搜索同步任务' }).click()
  await page.getByRole('searchbox', { name: '搜索同步任务' }).fill('旧账号')
  await page.waitForURL(/q=/)
  await page.reload()
  assert.equal(await page.getByRole('searchbox', { name: '搜索同步任务' }).inputValue(), '旧账号')
  assert.equal(await main.getByText('当前目录', { exact: true }).count(), 0)
  await page.getByRole('button', { name: '清除搜索' }).click()
  await page.keyboard.press('Escape')
  await banner.getByRole('button', { name: 'Google 示例 · Google Drive', exact: true }).first().click()
  await page.waitForURL(returnUrl)
  await sidebar.getByRole('link', { name: '第二位置', exact: true }).click()
  await banner.getByRole('button', { name: '同步任务' }).click()
  await main.getByText('另一位置目录', { exact: true }).waitFor()
  assert.equal(await main.getByText('当前目录', { exact: true }).count(), 0)
  const revokedDelegate = await openPluginState(dir)
  revokedDelegate.forPlugin('external-storage').update(state => {
    state.cloudBackupPlans.find(item => item.id === secondPlan.id).token = 'synthetic-revoked'
  })
  revokedDelegate.close()
  await page.reload()
  await main.getByText('另一位置目录', { exact: true }).waitFor()
  assert.equal(await main.getByRole('button', { name: '继续 · 另一位置目录' }).isDisabled(), true)
  assert.ok(await main.getByText('需要重新授权', { exact: true }).count() > 0)
  assert.equal(await main.getByText('位置授权已变更，旧计划不会使用此账号。').count(), 0)
  await page.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-private')
  await main.getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await main.getByText('其他用户目录', { exact: true }).count(), 0)
  await page.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-shared')
  await main.getByText('当前目录', { exact: true }).waitFor()
  const reauthorized = await openPluginState(dir)
  reauthorized.forPlugin('external-storage').update(state => { state.overrides.find(item => item.id === shared.id).google.grantId = 'grant-replaced' })
  reauthorized.close()
  await page.reload()
  await main.getByText('当前目录', { exact: true }).waitFor()
  assert.equal(await main.getByRole('button', { name: '继续 · 当前目录' }).isDisabled(), true)
  assert.equal(await main.getByText('位置授权已变更，旧计划不会使用此账号。').count(), 2)
  await page.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-shared?return-to=' + encodeURIComponent('https://outside.invalid/'))
  await main.getByText('当前目录', { exact: true }).waitFor()
  await banner.getByRole('button', { name: 'Google 示例 · Google Drive', exact: true }).first().click()
  await page.waitForURL(url => url.origin === origin && url.pathname === '/app/plugins/storage/remote/gdrive-shared')
  const mobile = await login(other, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await mobile.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-shared')
  await mobile.getByText('其他用户目录', { exact: true }).waitFor()
  assert.equal(await mobile.getByText('当前目录', { exact: true }).count(), 0)
  const mobileAction = mobile.getByRole('button', { name: '继续 · 其他用户目录' })
  assert.equal(await mobileAction.isVisible(), true)
  const mobileBox = await mobileAction.boundingBox()
  assert.ok(mobileBox.width >= 44 && mobileBox.height >= 44)
  const mobileSearch = await mobile.getByRole('banner').getByRole('button', { name: '搜索同步任务' }).boundingBox()
  assert.ok(mobileSearch.width >= 44 && mobileSearch.height >= 44)
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await mobile.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-private')
  await mobile.getByText('此位置暂无定时备份。').waitFor()
  assert.ok(providerRequests.every(method => method === 'GET'), 'The fixture must not write to any cloud provider')
})
