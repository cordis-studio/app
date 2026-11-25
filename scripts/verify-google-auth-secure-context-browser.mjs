import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const google = { id: 'gdrive-fixture', type: 'google-drive', label: 'Google Drive · 示例', editable: true, configured: true }
const dav = { id: 'dav-fixture', type: 'webdav', label: '合成 WebDAV', editable: true, configured: true }

test('Google authorization requires trusted capability and browser context, while other location actions work', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-google-secure-context-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ username: 'fixture-admin', password: 'fixture-password', permissions: administratorPermissions }); identity.close()
  let app, browser, overrideBrowser, tlsServer, ipv6Server
  t.after(async () => { await browser?.close(); await overrideBrowser?.close(); if (tlsServer) await new Promise(done => tlsServer.close(done))
    if (ipv6Server) await new Promise(done => ipv6Server.close(done)); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const port = app.address.port
  const key = join(dir, 'test-key.pem'), cert = join(dir, 'test-cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=nas-fixture.test',
    '-keyout', key, '-out', cert], { stdio: 'ignore' })
  tlsServer = https.createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    const upstream = http.request({ host: '127.0.0.1', port, method: request.method, path: request.url, headers: request.headers }, value => {
      response.writeHead(value.statusCode, value.headers); value.pipe(response)
    })
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end() })
    request.pipe(upstream)
  })
  await new Promise(done => tlsServer.listen(0, '127.0.0.1', done))
  ipv6Server = net.createServer(socket => {
    const upstream = net.connect(port, '127.0.0.1')
    socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy())
    socket.pipe(upstream).pipe(socket)
  })
  await new Promise((done, reject) => { ipv6Server.once('error', reject); ipv6Server.listen(0, '::1', done) })
  const origins = { insecure: `http://nas-fixture.test:${port}`, secure: `https://nas-fixture.test:${tlsServer.address().port}`,
    loopback: `http://127.0.0.1:${port}`, localhost: `http://localhost:${port}`, ipv6: `http://[::1]:${ipv6Server.address().port}` }
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true,
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP nas-fixture.test 127.0.0.1, EXCLUDE localhost'] })
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
  async function open(origin, path, locale = 'zh-CN', instance = browser, options = {}) {
    const context = await instance.newContext({ locale, ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 850 } })
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'))
    await context.route('**/v1/plugins/identity/me', route => route.fulfill({ json: { principal: {
      id: 'fixture-user', kind: 'user', credential: { kind: 'session' }, permissions: administratorPermissions, groupIds: [],
    }, profile: null } }))
    await context.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: [google, dav] }))
    let capabilityCalls = 0, releaseCapability, capabilityStarted
    const capabilityReady = new Promise(resolveStarted => { capabilityStarted = resolveStarted })
    const capabilityGate = new Promise(resolveGate => { releaseCapability = resolveGate })
    await context.route('**/v1/plugins/external-storage/google/capabilities', async route => {
      const call = ++capabilityCalls
      const response = Array.isArray(options.capability) ? options.capability[Math.min(call - 1, options.capability.length - 1)] : options.capability ?? false
      if (call === 1) capabilityStarted()
      if (call === 1 && options.holdCapability) await capabilityGate
      if (response === 'missing' || response === 'error') return route.fulfill({ status: response === 'missing' ? 404 : 503, json: { error: 'synthetic' } }).catch(() => {})
      if (response === 'absent') return route.fulfill({ json: {} }).catch(() => {})
      return route.fulfill({ json: { authorizationAvailable: response === 'malformed' ? 'true' : response } }).catch(() => {})
    })
    await context.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries: [], truncated: false } }))
    await context.route('**/v1/plugins/external-storage/thumbnail-cache-context?*', route => route.fulfill({ json: {
      thumbnailCache: { namespace: 'fixture-account-namespace', key: Buffer.alloc(32, 7).toString('base64url') },
    } }))
    await context.route('**/v1/plugins/external-storage/account-avatar?*', route => route.fulfill({ json: {
      status: 'connected', image: { mime: 'image/png', data: image }, validForMs: 60_000,
    } }))
    await context.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: {
      quota: { kind: 'unknown' }, account: null, cached: false, stale: false, refreshing: false, validForMs: 60_000,
    } }))
    await context.route('**/v1/actions/external-storage.google-details', route => route.fulfill({ json: { result: {
      ...google, clientId: 'synthetic.apps.googleusercontent.com', hasClientSecret: true, connected: true, revision: 1,
    } } }))
    const calls = []
    for (const action of ['google-start', 'google-finish', 'google-update', 'test-source', 'save-source']) {
      await context.route(`**/v1/actions/external-storage.${action}`, route => {
        calls.push({ action, body: route.request().postDataJSON() })
        if (action === 'google-finish' && options.finish === 'error') {
          return route.fulfill({ status: 503, json: { error: 'synthetic' } }).catch(() => {})
        }
        const result = action === 'google-start' ? { flowId: 'fixture-flow', authorizationUrl: 'https://authorization.fixture.invalid/' } :
          action === 'google-finish' ? { status: options.finish ?? 'connected', source: google } :
            action === 'google-update' ? google : action === 'save-source' ? dav : { ok: true }
        return route.fulfill({ json: { result } }).catch(() => {})
      })
    }
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + path); await page.locator('.app-shell').waitFor()
    return { page, context, calls, capabilityReady, releaseCapability, capabilityCalls: () => capabilityCalls }
  }
  const editor = '/app/plugins/storage?location-editor=new'
  async function chooseGoogle(page, blocked = false) {
    await page.getByRole('combobox', { name: '位置类型' }).click()
    await page.getByRole('option', { name: 'Google Drive', exact: true }).click()
    await page.getByLabel('名称', { exact: true }).fill('合成 Google 位置')
    const id = page.getByLabel('OAuth 客户端 ID', { exact: true }), secret = page.getByLabel('OAuth 客户端密钥', { exact: true })
    if (!blocked) for (let i = 0; i < 80 && !await id.isEnabled(); i++) await page.waitForTimeout(50)
    assert.equal(await id.isDisabled(), blocked); assert.equal(await secret.isDisabled(), blocked)
    if (!blocked) {
      await id.fill('synthetic.apps.googleusercontent.com')
      await secret.fill('synthetic-secret-not-real')
    }
  }
  const untrusted = await open(origins.insecure, editor)
  assert.equal(await untrusted.page.evaluate(() => isSecureContext), false)
  await chooseGoogle(untrusted.page, true)
  await untrusted.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).waitFor()
  await untrusted.page.getByLabel('名称', { exact: true }).press('Enter')
  await untrusted.page.locator('form.webdav-form').evaluate(form => form.requestSubmit())
  await untrusted.page.locator('form.webdav-form').dispatchEvent('submit')
  const blockedSave = untrusted.page.getByRole('banner').getByRole('button', { name: '保存', exact: true })
  assert.equal(await blockedSave.isDisabled(), true)
  await blockedSave.dispatchEvent('click')
  await untrusted.page.getByRole('banner').getByRole('button', { name: '取消', exact: true }).click()
  const guard = untrusted.page.getByRole('dialog', { name: '保存未保存的更改？' }); await guard.waitFor()
  await guard.getByRole('button', { name: '保存并离开' }).click()
  assert.equal(await guard.isVisible(), true)
  await guard.getByRole('button', { name: '继续编辑' }).click()
  await untrusted.page.waitForTimeout(2300)
  assert.equal(untrusted.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
  assert.equal(await untrusted.page.getByRole('link', { name: '前往 Google 授权' }).count(), 0)
  await untrusted.context.close()

  const english = await open(origins.insecure, editor, 'en-US')
  await english.page.getByRole('combobox', { name: 'Location type' }).click()
  await english.page.getByRole('option', { name: 'Google Drive', exact: true }).click()
  await english.page.getByText('Complete cloud authorization over HTTPS.', { exact: true }).waitFor()
  assert.equal(english.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
  await english.context.close()
  const englishUnavailable = await open(origins.secure, editor, 'en-US', browser, { capability: false })
  await englishUnavailable.page.getByRole('combobox', { name: 'Location type' }).click()
  await englishUnavailable.page.getByRole('option', { name: 'Google Drive', exact: true }).click()
  await englishUnavailable.page.getByText('Cloud authorization is temporarily unavailable.', { exact: true }).waitFor()
  assert.equal(await englishUnavailable.page.getByText('Complete cloud authorization over HTTPS.', { exact: true }).count(), 0)
  await englishUnavailable.context.close()

  overrideBrowser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true,
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP nas-fixture.test 127.0.0.1, EXCLUDE localhost',
      `--unsafely-treat-insecure-origin-as-secure=${origins.insecure}`] })
  const overridden = await open(origins.insecure, editor, 'zh-CN', overrideBrowser, { capability: true })
  assert.deepEqual(await overridden.page.evaluate(() => ({ secure: isSecureContext, protocol: location.protocol, host: location.hostname })),
    { secure: true, protocol: 'http:', host: 'nas-fixture.test' })
  await chooseGoogle(overridden.page, true)
  await overridden.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).waitFor()
  assert.equal(await overridden.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
  await overridden.page.locator('form.webdav-form').evaluate(form => form.requestSubmit())
  await overridden.page.locator('form.webdav-form').dispatchEvent('submit')
  assert.equal(overridden.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
  await overridden.context.close()

  const edit = await open(origins.insecure, `/app/plugins/storage/remote/${google.id}?location-editor=${google.id}`)
  const reconnect = edit.page.getByRole('button', { name: '重新授权', exact: true })
  await reconnect.waitFor(); assert.equal(await reconnect.isDisabled(), true)
  assert.equal(await edit.page.getByLabel('OAuth 客户端 ID', { exact: true }).isDisabled(), true)
  assert.equal(await edit.page.getByLabel('OAuth 客户端密钥', { exact: true }).isDisabled(), true)
  await reconnect.dispatchEvent('click')
  await edit.page.waitForTimeout(2300)
  assert.equal(edit.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
  assert.equal(await edit.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 1)
  await edit.context.close()

  const update = await open(origins.insecure, `/app/plugins/storage/remote/${google.id}?location-editor=${google.id}`)
  await update.page.getByLabel('OAuth 客户端 ID', { exact: true }).waitFor()
  assert.equal(await update.page.getByLabel('OAuth 客户端 ID', { exact: true }).isDisabled(), true)
  assert.equal(await update.page.getByLabel('OAuth 客户端密钥', { exact: true }).isDisabled(), true)
  await update.page.getByLabel('名称', { exact: true }).fill('只改位置名称')
  await update.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
  await update.page.waitForFunction(() => !new URL(location.href).searchParams.has('location-editor'))
  assert.equal(update.calls.filter(call => call.action === 'google-update').length, 1)
  assert.equal(update.calls.filter(call => call.action === 'google-start').length, 0)
  await update.context.close()

  const webdav = await open(origins.insecure, editor)
  await webdav.page.getByLabel('名称', { exact: true }).fill('合成 WebDAV')
  await webdav.page.getByLabel('服务器地址', { exact: true }).fill('https://dav.fixture.invalid/')
  await webdav.page.getByLabel('用户名（可选）', { exact: true }).fill('synthetic-user')
  await webdav.page.getByLabel('密码或应用密码（可选）', { exact: true }).fill('synthetic-dav-password')
  await webdav.page.getByRole('button', { name: '测试连接', exact: true }).click()
  await webdav.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
  await webdav.page.waitForFunction(() => !new URL(location.href).searchParams.has('location-editor'))
  assert.equal(webdav.calls.filter(call => call.action === 'test-source').length, 1)
  assert.equal(webdav.calls.filter(call => call.action === 'save-source').length, 1)
  await webdav.context.close()

  const browse = await open(origins.insecure, `/app/plugins/storage/remote/${google.id}`)
  await browse.page.locator('.storage-breadcrumbs').waitFor()
  await browse.page.locator('#module-list').getByRole('link', { name: google.label, exact: true }).locator('.drive-location-avatar img').waitFor()
  assert.equal(browse.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
  await browse.context.close()

  // false also models a valid HTTPS listener without a configured callback.
  for (const capability of [false, 'absent', 'missing', 'error', 'malformed']) {
    const failed = await open(origins.secure, editor, 'zh-CN', browser, { capability })
    await chooseGoogle(failed.page, true); await failed.capabilityReady
    await failed.page.waitForTimeout(150)
    assert.equal(await failed.page.getByLabel('OAuth 客户端 ID', { exact: true }).isDisabled(), true)
    assert.equal(await failed.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
    await failed.page.getByText('云盘授权暂不可用', { exact: true }).waitFor()
    assert.equal(await failed.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 0)
    await failed.page.locator('form.webdav-form').evaluate(form => form.requestSubmit())
    await failed.page.locator('form.webdav-form').dispatchEvent('submit')
    assert.equal(failed.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
    await failed.context.close()
  }
  const stale = await open(origins.secure, editor, 'zh-CN', browser, { capability: [true, false], holdCapability: true })
  await chooseGoogle(stale.page, true); await stale.capabilityReady
  await stale.page.getByRole('combobox', { name: '位置类型' }).click()
  await stale.page.getByRole('option', { name: 'WebDAV', exact: true }).click()
  await stale.page.getByRole('combobox', { name: '位置类型' }).click()
  await stale.page.getByRole('option', { name: 'Google Drive', exact: true }).click()
  for (let i = 0; i < 80 && stale.capabilityCalls() < 2; i++) await stale.page.waitForTimeout(50)
  assert.equal(stale.capabilityCalls(), 2)
  stale.releaseCapability(); await stale.page.waitForTimeout(200)
  assert.equal(await stale.page.getByLabel('OAuth 客户端 ID', { exact: true }).isDisabled(), true)
  await stale.page.getByText('云盘授权暂不可用', { exact: true }).waitFor()
  await stale.page.locator('form.webdav-form').evaluate(form => form.requestSubmit())
  assert.equal(stale.calls.filter(call => call.action === 'google-start').length, 0)
  await stale.context.close()

  for (const key of ['loopback', 'localhost', 'ipv6']) {
    const local = await open(origins[key], editor)
    assert.deepEqual(await local.page.evaluate(() => ({ secure: isSecureContext, protocol: location.protocol })),
      { secure: true, protocol: 'http:' })
    await chooseGoogle(local.page, true)
    await local.page.getByText('云盘授权暂不可用', { exact: true }).waitFor()
    assert.equal(await local.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 0)
    assert.equal(await local.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
    await local.page.getByLabel('名称', { exact: true }).press('Enter')
    await local.page.locator('form.webdav-form').evaluate(form => form.requestSubmit())
    await local.page.locator('form.webdav-form').dispatchEvent('submit')
    assert.equal(local.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
    await local.context.close()
    const localEdit = await open(origins[key], `/app/plugins/storage/remote/${google.id}?location-editor=${google.id}`)
    const localReconnect = localEdit.page.getByRole('button', { name: '重新授权', exact: true })
    await localReconnect.waitFor(); assert.equal(await localReconnect.isDisabled(), true)
    assert.equal(await localEdit.page.getByLabel('OAuth 客户端 ID', { exact: true }).isDisabled(), true)
    assert.equal(await localEdit.page.getByLabel('OAuth 客户端密钥', { exact: true }).isDisabled(), true)
    await localReconnect.dispatchEvent('click')
    await localEdit.page.getByLabel('名称', { exact: true }).fill('回环位置重命名')
    await localEdit.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
    await localEdit.page.waitForFunction(() => !new URL(location.href).searchParams.has('location-editor'))
    assert.equal(localEdit.calls.filter(call => call.action === 'google-update').length, 1)
    assert.equal(localEdit.calls.filter(call => call.action === 'google-start' || call.action === 'google-finish').length, 0)
    await localEdit.context.close()
    const localDev = await open(origins[key], editor, 'zh-CN', browser, { capability: true })
    await chooseGoogle(localDev.page)
    assert.equal(await localDev.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 0)
    assert.equal(await localDev.page.getByText('云盘授权暂不可用', { exact: true }).count(), 0)
    await localDev.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
    await localDev.page.getByRole('link', { name: '前往 Google 授权' }).waitFor()
    for (let i = 0; i < 80 && !localDev.calls.some(call => call.action === 'google-finish'); i++) await localDev.page.waitForTimeout(50)
    assert.equal(localDev.calls.filter(call => call.action === 'google-start').length, 1)
    assert.equal(localDev.calls.filter(call => call.action === 'google-finish').length, 1)
    await localDev.context.close()
  }
  const trusted = await open(origins.secure, editor, 'zh-CN', browser, { capability: true, holdCapability: true })
  assert.equal(await trusted.page.evaluate(() => isSecureContext && location.protocol === 'https:'), true)
  await chooseGoogle(trusted.page, true); await trusted.capabilityReady
  assert.equal(await trusted.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 0)
  assert.equal(await trusted.page.getByText('云盘授权暂不可用', { exact: true }).count(), 0)
  await trusted.page.locator('form.webdav-form').evaluate(form => form.requestSubmit())
  assert.equal(trusted.calls.filter(call => call.action === 'google-start').length, 0)
  trusted.releaseCapability()
  const trustedId = trusted.page.getByLabel('OAuth 客户端 ID', { exact: true })
  for (let i = 0; i < 80 && !await trustedId.isEnabled(); i++) await trusted.page.waitForTimeout(50)
  assert.equal(await trustedId.isEnabled(), true)
  await trustedId.fill('synthetic.apps.googleusercontent.com')
  await trusted.page.getByLabel('OAuth 客户端密钥', { exact: true }).fill('synthetic-secret-not-real')
  assert.equal(await trusted.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 0)
  assert.equal(await trusted.page.getByText('云盘授权暂不可用', { exact: true }).count(), 0)
  await trusted.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
  await trusted.page.getByRole('link', { name: '前往 Google 授权' }).waitFor()
  for (let i = 0; i < 80 && !trusted.calls.some(call => call.action === 'google-finish'); i++) await trusted.page.waitForTimeout(50)
  assert.equal(trusted.calls.filter(call => call.action === 'google-start').length, 1)
  assert.equal(trusted.calls.filter(call => call.action === 'google-finish').length, 1)
  await trusted.context.close()
  const trustedEdit = await open(origins.secure, `/app/plugins/storage/remote/${google.id}?location-editor=${google.id}`, 'zh-CN', browser, { capability: true })
  const trustedReconnect = trustedEdit.page.getByRole('button', { name: '重新授权', exact: true })
  await trustedReconnect.waitFor()
  for (let i = 0; i < 80 && !await trustedReconnect.isEnabled(); i++) await trustedEdit.page.waitForTimeout(50)
  assert.equal(await trustedReconnect.isEnabled(), true)
  assert.equal(await trustedEdit.page.getByLabel('OAuth 客户端 ID', { exact: true }).isEnabled(), true)
  assert.equal(await trustedEdit.page.getByLabel('OAuth 客户端密钥', { exact: true }).isEnabled(), true)
  await trustedReconnect.click()
  await trustedEdit.page.getByRole('link', { name: '前往 Google 授权' }).waitFor()
  assert.equal(trustedEdit.calls.filter(call => call.action === 'google-start').length, 1)
  await trustedEdit.context.close()
  for (const [finish, expected] of [['denied', '授权已取消。'], ['error', '授权未完成，请重试。']]) {
    const provider = await open(origins.secure, editor, 'zh-CN', browser, { capability: true, finish })
    await chooseGoogle(provider.page)
    await provider.page.getByRole('banner').getByRole('button', { name: '保存', exact: true }).click()
    await provider.page.getByText(expected, { exact: true }).waitFor()
    assert.equal(provider.calls.filter(call => call.action === 'google-finish').length, 1)
    assert.equal(await provider.page.getByText('请通过 HTTPS 完成云盘授权', { exact: true }).count(), 0)
    assert.equal(await provider.page.getByText('云盘授权暂不可用', { exact: true }).count(), 0)
    await provider.context.close()
  }
})
