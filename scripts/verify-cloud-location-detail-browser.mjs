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

test('location details are scoped to the signed-in account and preserve navigation', { timeout: 75_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-detail-page-'))
  const admin = { username: 'detail-admin', password: 'synthetic-admin-password' }
  const viewer = { username: 'detail-viewer', password: 'synthetic-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const session = await identity.login(admin)
  const group = identity.createGroup(session.principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
  const other = await identity.createSubject(session.principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()

  const google = (id, label, subjects, refreshToken) => ({ id, label, type: 'google-drive', subjects, revision: 1,
    google: { clientId: 'synthetic.apps.googleusercontent.com', clientSecret: 'synthetic-client-secret', refreshToken,
      accessToken: 'synthetic-access-token', expiresAt: Date.now() + 3_600_000, grantId: 'synthetic-grant' } })
  const shared = google('gdrive-shared', 'Google 示例', [owner.id, other.id], 'synthetic-refresh-token')
  const missing = google('gdrive-missing', '尚无凭据', [owner.id], '')
  const privateSource = google('gdrive-private', '私有示例', [owner.id], 'synthetic-refresh-token')
  const webdav = { id: 'dav-shared', label: 'WebDAV 示例', subjects: [owner.id, other.id], revision: 1,
    url: 'https://synthetic.invalid/dav/', username: 'synthetic-account', password: 'synthetic-dav-secret' }
  const state = await openPluginState(dir)
  state.forPlugin('external-storage').update(root => Object.assign(root, { version: 1,
    overrides: [shared, missing, privateSource, webdav], removed: [], cloudBackupPlans: [] }))
  state.close()

  const originalFetch = globalThis.fetch, providerRequests = []
  globalThis.fetch = (input, options = {}) => {
    const target = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (target.hostname === 'www.googleapis.com') {
      providerRequests.push([target.pathname, options.method ?? 'GET'])
      assert.equal(options.method ?? 'GET', 'GET')
      const parent = target.searchParams.get('q')?.match(/^'([^']+)'/)?.[1]
      return Promise.resolve(Response.json({ files: parent === 'root'
        ? [{ id: 'synthetic-folder', name: '示例目录', mimeType: 'application/vnd.google-apps.folder' }] : [] }))
    }
    if (!['127.0.0.1', 'localhost'].includes(target.hostname)) throw new Error('Unexpected external request')
    return originalFetch(input, options)
  }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  async function login(credentials, options = {}) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, ...options })
    const page = await context.newPage(); page.setDefaultTimeout(8_000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.app-shell').waitFor()
    return page
  }
  async function assertMobileName(page) {
    const geometry = await page.locator('.workspace-breadcrumbs li:first-child .workspace-breadcrumb-item > span').evaluate(element => {
      const label = element.getBoundingClientRect(), list = element.closest('ol').getBoundingClientRect()
      const back = element.closest('nav').querySelector('button').getBoundingClientRect()
      const detail = element.closest('ol').querySelector('li:last-child .workspace-breadcrumb-item > span').getBoundingClientRect()
      return { text: element.textContent, labelLeft: label.left, labelRight: label.right, listLeft: list.left, listRight: list.right,
        backRight: back.right, detailLeft: detail.left, detailRight: detail.right,
        itemWidth: element.parentElement.clientWidth, itemScrollWidth: element.parentElement.scrollWidth }
    })
    assert.equal(geometry.text, 'WebDAV 示例')
    assert.ok(geometry.labelLeft >= geometry.listLeft - 0.5 && geometry.labelLeft >= geometry.backRight - 0.5, JSON.stringify(geometry))
    assert.ok(geometry.labelRight <= geometry.listRight + 0.5 && geometry.itemScrollWidth <= geometry.itemWidth + 0.5, JSON.stringify(geometry))
    assert.ok(geometry.detailLeft >= geometry.listLeft - 0.5 && geometry.detailRight <= geometry.listRight + 0.5, JSON.stringify(geometry))
  }

  const page = await login(admin)
  const sidebar = page.locator('#module-list'), banner = page.getByRole('banner'), main = page.getByRole('main')
  const aboutFixtures = new Map(), aboutRequests = []
  await page.route(url => url.pathname === '/v1/plugins/external-storage/quota', async route => {
    const url = new URL(route.request().url()), sourceId = url.searchParams.get('source')
    aboutRequests.push({ sourceId, refresh: url.searchParams.get('refresh') })
    const fixture = aboutFixtures.get(sourceId) ?? { status: 403, body: { error: 'forbidden' } }
    if (fixture.wait) await fixture.wait
    return fixture.abort ? route.abort('failed') : route.fulfill({ status: fixture.status, json: fixture.body })
  })
  await sidebar.getByRole('link', { name: 'Google 示例', exact: true }).click()
  await main.getByRole('button', { name: '示例目录', exact: true }).dblclick()
  await page.waitForURL(url => url.pathname.startsWith('/app/plugins/storage/remote/gdrive-shared/'))
  await banner.getByRole('button', { name: '上一级' }).waitFor()
  await banner.getByRole('button', { name: '同步任务', exact: true }).waitFor()
  const directoryUrl = page.url()
  await banner.getByRole('button', { name: '位置详情', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/remote-details/gdrive-shared')
  await main.getByText('Google Drive', { exact: true }).waitFor()
  await banner.getByRole('button', { name: '配置', exact: true }).waitFor()
  await banner.getByRole('button', { name: '同步任务', exact: true }).waitFor()
  assert.equal(await main.getByText('已配置 · 尚未验证', { exact: true }).count(), 1)
  assert.equal(await banner.getByRole('button', { name: '配置', exact: true }).count(), 1)
  assert.equal(await banner.getByRole('button', { name: '同步任务', exact: true }).count(), 1)
  assert.equal(await main.getByText(/synthetic-(client-secret|refresh-token|access-token)/).count(), 0)
  if (process.env.CORDISS_DETAIL_SCREENSHOTS) await page.screenshot({ path: join(process.env.CORDISS_DETAIL_SCREENSHOTS, 'cloud-detail-desktop.png') })
  const detailsUrl = page.url()
  await banner.getByRole('button', { name: '同步任务', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/remote-tasks/gdrive-shared')
  await main.getByText('此位置暂无定时备份。').waitFor()
  await banner.getByRole('button', { name: 'Google 示例 · Google Drive', exact: true }).first().click()
  await page.waitForURL(detailsUrl)
  await banner.getByRole('button', { name: 'Google 示例 · Google Drive', exact: true }).first().click()
  await page.waitForURL(directoryUrl)
  await page.goBack()
  await page.waitForURL(detailsUrl)
  await page.goForward()
  await page.waitForURL(directoryUrl)
  await page.goto(detailsUrl)
  await banner.getByRole('button', { name: '配置', exact: true }).click()
  await page.getByLabel('名称', { exact: true }).fill('Google 示例更名')
  await banner.getByRole('button', { name: '保存', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/remote-details/gdrive-shared' && !url.searchParams.has('location-editor'))
  await banner.getByText('Google 示例更名', { exact: true }).waitFor()
  await page.reload()
  await main.getByText('Google Drive', { exact: true }).waitFor()

  const response = await page.request.get(origin + '/v1/plugins/external-storage/sources')
  const sourceJson = await response.json()
  assert.equal(sourceJson.find(item => item.id === shared.id).configured, true)
  assert.equal(sourceJson.find(item => item.id === missing.id).configured, false)
  assert.doesNotMatch(JSON.stringify(sourceJson), /synthetic-(client-secret|refresh-token|access-token|dav-secret)/)
  await page.goto(origin + '/app/plugins/storage/remote-details/dav-shared')
  await main.getByText('WebDAV', { exact: true }).waitFor()
  await main.getByText('synthetic-account', { exact: true }).waitFor()
  assert.equal(await main.getByText('https://synthetic.invalid/dav/', { exact: true }).count(), 1)
  assert.equal(await main.getByText('synthetic-dav-secret', { exact: true }).count(), 0)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-missing')
  await main.getByText('尚未验证', { exact: true }).waitFor()
  assert.equal(await main.getByText('已配置', { exact: true }).count(), 0)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-shared?return-to=' + encodeURIComponent('https://outside.invalid/'))
  await main.getByText('Google Drive', { exact: true }).waitFor()
  await banner.getByRole('button', { name: 'Google 示例更名 · Google Drive', exact: true }).first().click()
  await page.waitForURL(url => url.origin === origin && url.pathname === '/app/plugins/storage/remote/gdrive-shared')
  await page.goto(origin + '/app/plugins/storage/remote-tasks/gdrive-shared?return-to=' +
    encodeURIComponent('/app/plugins/storage/remote-details/gdrive-private'))
  await main.getByText('此位置暂无定时备份。').waitFor()
  await banner.getByRole('button', { name: 'Google 示例更名 · Google Drive', exact: true }).first().click()
  await page.waitForURL(url => url.pathname === '/app/plugins/storage/remote/gdrive-shared')

  const mobile = await login(viewer, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await mobile.goto(origin + '/app/plugins/storage/remote-details/dav-shared')
  await mobile.getByRole('main').getByText('WebDAV', { exact: true }).waitFor()
  await assertMobileName(mobile)
  assert.equal(await mobile.getByRole('banner').getByRole('button', { name: '配置', exact: true }).count(), 0)
  assert.equal(await mobile.getByText('synthetic-account', { exact: true }).count(), 0)
  const sync = mobile.getByRole('banner').getByRole('button', { name: '同步任务', exact: true })
  await sync.waitFor()
  const box = await sync.boundingBox()
  assert.ok(box.width >= 44 && box.height >= 44)
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  if (process.env.CORDISS_DETAIL_SCREENSHOTS) await mobile.screenshot({ path: join(process.env.CORDISS_DETAIL_SCREENSHOTS, 'cloud-detail-mobile.png') })
  await sync.click()
  await mobile.waitForURL(url => url.pathname === '/app/plugins/storage/remote-tasks/dav-shared')
  await mobile.getByRole('main').getByText('此位置暂无定时备份。').waitFor()
  await mobile.goto(origin + '/app/plugins/storage/remote-details/dav-shared?location-editor=dav-shared')
  await mobile.getByRole('main').getByText('暂不可用', { exact: true }).waitFor()
  await mobile.goto(origin + '/app/plugins/storage/remote-details/gdrive-private')
  await mobile.getByRole('main').getByText('暂不可用', { exact: true }).waitFor()
  assert.equal(await mobile.getByText('私有示例', { exact: true }).count(), 0)
  const mobileAdmin = await login(admin, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await mobileAdmin.goto(origin + '/app/plugins/storage/remote-details/dav-shared')
  await mobileAdmin.getByRole('main').getByText('synthetic-account', { exact: true }).waitFor()
  const configure = mobileAdmin.getByRole('banner').getByRole('button', { name: '配置', exact: true })
  await configure.waitFor()
  const configureBox = await configure.boundingBox()
  assert.ok(configureBox.width >= 44 && configureBox.height >= 44)
  assert.equal(await mobileAdmin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  if (process.env.CORDISS_DETAIL_SCREENSHOTS) await mobileAdmin.screenshot({ path: join(process.env.CORDISS_DETAIL_SCREENSHOTS, 'cloud-detail-mobile-admin.png') })
  await assertMobileName(mobileAdmin)

  const fresh = account => ({ status: 200, body: { quota: null, account, cached: false, stale: false, refreshing: false, validForMs: 86400000 } })
  const cached = (account, refreshing) => ({ status: 200, body: { quota: null, account, cached: true, stale: !refreshing, refreshing, validForMs: 86400000 } })
  const firstAccount = { displayName: '示例用户甲', emailAddress: 'alpha@example.invalid' }
  const secondAccount = { displayName: '示例用户乙', emailAddress: 'beta@example.invalid' }
  aboutFixtures.set(shared.id, fresh(firstAccount))
  aboutFixtures.set(privateSource.id, fresh(secondAccount))
  const firstRequest = aboutRequests.length
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-shared')
  await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).waitFor()
  assert.equal(aboutRequests[firstRequest].refresh, '1')
  await main.getByText('已配置 · 连接成功。', { exact: true }).waitFor()
  assert.equal(await main.getByText('正在显示上次读取的内容。', { exact: true }).count(), 0)
  const waiting = Promise.withResolvers()
  aboutFixtures.set(shared.id, { ...fresh(firstAccount), wait: waiting.promise })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('正在显示上次读取的内容。', { exact: true }).waitFor()
  await main.getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  waiting.resolve()
  await main.getByText('已配置 · 连接成功。', { exact: true }).waitFor()
  aboutFixtures.set(shared.id, cached(firstAccount, true))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('正在显示上次读取的内容。', { exact: true }).waitFor()
  await main.getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  aboutFixtures.set(shared.id, fresh(secondAccount))
  await main.getByText('示例用户乙 · beta@example.invalid', { exact: true }).waitFor()
  assert.ok(aboutRequests.slice(firstRequest + 1).every(request => request.refresh === null))
  await main.getByText('已配置 · 连接成功。', { exact: true }).waitFor()
  aboutFixtures.set(shared.id, cached(secondAccount, false))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('正在显示上次读取的内容。', { exact: true }).waitFor()
  await main.getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  aboutFixtures.set(shared.id, { status: 403, body: { error: 'forbidden' } })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('示例用户乙 · beta@example.invalid', { exact: true }).waitFor({ state: 'hidden' })
  assert.equal(await main.getByText('账号', { exact: true }).count(), 0)
  assert.equal(await main.getByText('已配置 · 连接成功。', { exact: true }).count(), 0)
  aboutFixtures.set(shared.id, fresh({ displayName: '仅名称' }))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('仅名称', { exact: true }).waitFor()
  aboutFixtures.set(shared.id, fresh(null))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('仅名称', { exact: true }).waitFor({ state: 'hidden' })
  assert.equal(await main.getByText('账号', { exact: true }).count(), 0)
  aboutFixtures.set(shared.id, fresh(firstAccount))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).waitFor()
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-private')
  await main.getByText('示例用户乙 · beta@example.invalid', { exact: true }).waitFor()
  assert.equal(await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).count(), 0)
  aboutFixtures.set(privateSource.id, { abort: true })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('示例用户乙 · beta@example.invalid', { exact: true }).waitFor({ state: 'hidden' })
  await main.getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  const expiring = fresh(firstAccount)
  expiring.body.validForMs = 500
  aboutFixtures.set(shared.id, expiring)
  await page.goto(origin + '/app/plugins/storage/remote-details/gdrive-shared')
  await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).waitFor()
  const afterExpiry = Promise.withResolvers()
  aboutFixtures.set(shared.id, { ...fresh(secondAccount), wait: afterExpiry.promise })
  const expireRequestIndex = aboutRequests.length
  await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).waitFor({ state: 'hidden' })
  await main.getByText('已配置 · 尚未验证', { exact: true }).waitFor()
  afterExpiry.resolve()
  await main.getByText('示例用户乙 · beta@example.invalid', { exact: true }).waitFor()
  assert.equal(aboutRequests[expireRequestIndex]?.refresh, '1')
  aboutFixtures.set(shared.id, fresh(firstAccount))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).waitFor()
  const previousRequest = Promise.withResolvers()
  aboutFixtures.set(shared.id, { ...fresh(firstAccount), wait: previousRequest.promise })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main.getByText('正在显示上次读取的内容。', { exact: true }).waitFor()
  const notifier = await page.context().newPage()
  await notifier.goto(origin + '/manifest.webmanifest')
  await notifier.evaluate(() => {
    const channel = new BroadcastChannel('cordiss.external-storage.changed.v1')
    channel.postMessage({ changed: true })
    setTimeout(() => channel.close(), 1000)
  })
  await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    const target = document.querySelector('.cloud-location-detail')
    window.staleAccountReturned = false
    new MutationObserver(() => { if (target.textContent.includes('alpha@example.invalid')) window.staleAccountReturned = true })
      .observe(target, { subtree: true, childList: true, characterData: true })
  })
  aboutFixtures.set(shared.id, fresh(secondAccount))
  const crossTabRequests = aboutRequests.length
  previousRequest.resolve()
  await main.getByText('示例用户乙 · beta@example.invalid', { exact: true }).waitFor()
  assert.ok(aboutRequests.slice(crossTabRequests).some(request => request.refresh === '1'))
  assert.equal(await main.getByText('示例用户甲 · alpha@example.invalid', { exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => window.staleAccountReturned), false)
  await notifier.close()
  assert.ok(providerRequests.every(([, method]) => method === 'GET'))
})
