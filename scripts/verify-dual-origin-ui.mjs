import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import tailwindcss from '@tailwindcss/vite'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const exec = promisify(execFile)
const chrome = process.env.CORDISS_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const exact = (page, role, name) => page.getByRole(role, { name, exact: true })

test('public CA guide and passkey eligibility on synthetic HTTP and HTTPS origins', { timeout: 120_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-dual-ui-'))
  let browser, httpServer, httpsServer
  t.after(async () => {
    await browser?.close()
    await Promise.all([httpServer, httpsServer].filter(Boolean).map(server => new Promise(resolve => server.close(resolve))))
    await rm(temporary, { recursive: true, force: true })
  })
  const certPath = join(temporary, 'fixture-ca.crt')
  const keyPath = join(temporary, 'fixture-key.pem')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=fixture.test', '-addext', 'subjectAltName=DNS:fixture.test,DNS:localhost,IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', keyPath, '-out', certPath])
  const certificate = await readFile(certPath)
  const key = await readFile(keyPath)
  const fingerprint = new X509Certificate(certificate).fingerprint256
  const outDir = join(temporary, 'web')
  await build({ root: resolve('web'), configFile: false, plugins: [tailwindcss()], logLevel: 'error',
    build: { outDir, emptyOutDir: true, rollupOptions: { input: resolve('web/dual-origin-fixture.html') } } })
  const state = { redirect: false, downloadRedirect: false, oversized: false, redirectedRequests: 0, infoRequests: 0, sentCookies: [] }
  let httpsPort
  const media = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
  async function handle(request, response) {
    const path = new URL(request.url, 'http://fixture.test').pathname
    if (path === '/v1/system/https-certificate/info') {
      state.sentCookies.push(Boolean(request.headers.cookie))
      state.infoRequests++
      if (state.redirect) { response.writeHead(302, { Location: '/redirect-target' }); response.end(); return }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ downloadUrl: '/v1/system/https-certificate', fingerprint,
        httpsUrl: `https://fixture.test:${httpsPort}` }))
      return
    }
    if (path === '/redirect-target') { state.redirectedRequests++; response.writeHead(500); response.end(); return }
    if (path === '/v1/system/https-certificate') {
      state.sentCookies.push(Boolean(request.headers.cookie))
      if (state.downloadRedirect) { response.writeHead(302, { Location: '/redirect-target' }); response.end(); return }
      if (state.oversized) { response.writeHead(200); response.end(Buffer.alloc(257 * 1024)); return }
      response.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="fixture-ca.crt"' })
      response.end(certificate)
      return
    }
    const file = resolve(outDir, '.' + path)
    if (!file.startsWith(outDir + '/')) { response.writeHead(404); response.end(); return }
    try {
      const bytes = await readFile(file)
      response.writeHead(200, { 'content-type': media[extname(file)] ?? 'application/octet-stream' })
      response.end(bytes)
    } catch { response.writeHead(404); response.end() }
  }
  httpServer = http.createServer((req, res) => { void handle(req, res) })
  httpsServer = https.createServer({ cert: certificate, key }, (req, res) => { void handle(req, res) })
  httpServer.listen(0, '127.0.0.1'); httpsServer.listen(0, '127.0.0.1')
  await Promise.all([once(httpServer, 'listening'), once(httpsServer, 'listening')])
  const httpPort = httpServer.address().port
  httpsPort = httpsServer.address().port
  const origins = {
    httpIp: `http://127.0.0.1:${httpPort}`, httpDomain: `http://fixture.test:${httpPort}`, httpLocalhost: `http://localhost:${httpPort}`,
    httpsIp: `https://127.0.0.1:${httpsPort}`, httpsDomain: `https://fixture.test:${httpsPort}`, httpsLocalhost: `https://localhost:${httpsPort}`,
  }
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP fixture.test 127.0.0.1, MAP localhost 127.0.0.1'] })
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1343, height: 895 }, locale: 'zh-CN' })
  await context.addCookies([{ name: 'synthetic-session', value: 'fixture', url: origins.httpIp }])
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const pageErrors = []
  page.on('pageerror', error => { pageErrors.push(error.message); console.error('Browser fixture error:', error.message) })
  const open = (origin, query = '') => page.goto(`${origin}/dual-origin-fixture.html${query}`)
  const guide = page.locator('details.cordiss-identity__certificate')
  const summary = guide.locator('summary')
  const warning = page.getByText('HTTP 未加密，请勿在不可信网络输入密码', { exact: true })

  await open(origins.httpIp, '?loading=1')
  await summary.waitFor()
  assert.equal(await warning.isVisible(), true, 'HTTP warning stays visible while the session is loading')
  for (let i = 0; i < 12 && !(await summary.evaluate(node => document.activeElement === node)); i++) await page.keyboard.press('Tab')
  assert.equal(await summary.evaluate(node => document.activeElement === node), true, 'The guide is reachable with Tab')
  await page.keyboard.press('Enter')
  assert.equal(await guide.evaluate(node => node.open), true, 'The guide opens with the keyboard')
  await exact(page, 'link', '下载证书').waitFor()
  assert.equal(await warning.isVisible(), true, 'Opening the guide never dismisses the HTTP warning')
  assert.equal(await page.getByText(fingerprint, { exact: true }).isVisible(), true)
  assert.equal(await page.getByText('请在系统证书详情中查看下载证书的 SHA-256 指纹，并与可信渠道提供的指纹比较。').isVisible(), true)
  assert.equal(await page.getByText('浏览器无法替你完成系统信任', { exact: true }).isVisible(), true)
  const [download] = await Promise.all([page.waitForEvent('download'), exact(page, 'link', '下载证书').click()])
  assert.equal(download.suggestedFilename(), 'cordiss-ca.cer')
  assert.equal(new X509Certificate(await readFile(await download.path())).fingerprint256, fingerprint, 'Downloaded public certificate matches the DER fingerprint')
  assert.equal(await warning.isVisible(), true)
  for (const success of ['证书安装成功', '证书已安装', '证书已信任']) {
    assert.equal(await page.getByText(success, { exact: true }).count(), 0)
  }

  await open(origins.httpIp, '?offline=1')
  await summary.waitFor()
  assert.equal(await warning.isVisible(), true, 'HTTP warning remains visible when the session service is offline')
  await open(origins.httpIp, '?locale=en')
  assert.equal(await page.getByText('HTTP is not encrypted. Do not enter your password on untrusted networks.', { exact: true }).isVisible(), true)
  assert.equal(await page.getByText('Install HTTPS certificate', { exact: true }).isVisible(), true)

  await page.setViewportSize({ width: 360, height: 680 })
  await open(origins.httpIp)
  await summary.click()
  await exact(page, 'link', '下载证书').waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Narrow view does not overflow horizontally')
  assert.ok((await summary.boundingBox()).height >= 44, 'Guide has a touch-sized target')
  await exact(page, 'link', '打开 HTTPS 地址').scrollIntoViewIfNeeded()
  assert.equal(await exact(page, 'link', '打开 HTTPS 地址').isVisible(), true, 'Last guide action remains reachable on a phone viewport')
  await page.setViewportSize({ width: 1343, height: 895 })

  for (const malicious of ['//evil.test/file', '/\\evil.test', '/safe%2f%2fevil', '/ok\n/evil', '/a/../evil', 'https://evil.test/file']) {
    await open(origins.httpIp, '?' + new URLSearchParams({ bad: malicious }))
    await summary.click()
    await page.getByText('证书暂不可用', { exact: true }).waitFor()
    assert.equal(await exact(page, 'link', '下载证书').count(), 0, `Rejected CA path ${JSON.stringify(malicious)}`)
  }
  for (const malicious of ['http://fixture.test/', 'https://user@fixture.test/', 'https://fixture.test/?x=1',
    'https://fixture.test/#x', 'https://fixture.test/%2f', 'https://fixture.test\\evil.test',
    'https://fixture.test/', 'https://fixture.test/path', 'https://FIXTURE.test', 'https://fixture.test:443']) {
    await open(origins.httpIp, '?' + new URLSearchParams({ badHttps: malicious }))
    await summary.click()
    await exact(page, 'link', '下载证书').waitFor()
    assert.equal(await exact(page, 'link', '打开 HTTPS 地址').count(), 0, `Rejected HTTPS address ${JSON.stringify(malicious)}`)
  }
  for (const invalid of [fingerprint.toLowerCase(), fingerprint.replaceAll(':', ''), 'A0:B1']) {
    await open(origins.httpIp, '?' + new URLSearchParams({ badFingerprint: invalid }))
    await summary.click()
    await page.getByText('证书暂不可用', { exact: true }).waitFor()
    assert.equal(await exact(page, 'link', '下载证书').count(), 0, 'Rejected noncanonical fingerprint')
  }
  state.redirect = true
  await open(origins.httpIp)
  await summary.click()
  await page.getByText('证书暂不可用', { exact: true }).waitFor()
  assert.equal(state.redirectedRequests, 0, 'Metadata fetch does not follow redirects')
  state.redirect = false
  state.downloadRedirect = true
  await open(origins.httpIp)
  await summary.click()
  await page.getByText('证书暂不可用', { exact: true }).waitFor()
  assert.equal(state.redirectedRequests, 0, 'Public certificate fetch does not follow redirects')
  state.downloadRedirect = false
  state.oversized = true
  await open(origins.httpIp)
  await summary.click()
  await page.getByText('证书暂不可用', { exact: true }).waitFor()
  state.oversized = false

  const devices = [
    { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', platform: 'iPhone', touch: 5, first: 'iPhone / iPad:' },
    { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', platform: 'macOS', touch: 5, first: 'iPhone / iPad:' },
    { ua: 'Mozilla/5.0 (Linux; Android 15)', platform: 'Android', touch: 5, first: 'Android：' },
    { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', platform: 'macOS', touch: 0, first: 'macOS:' },
    { ua: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Windows', touch: 5, first: 'Windows：' },
    { ua: 'UnrecognizedBrowser', platform: 'Unknown', touch: 0, first: 'macOS:' },
  ]
  for (const device of devices) {
    const devicePage = await context.newPage()
    await devicePage.addInitScript(({ ua, platform, touch }) => {
      Object.defineProperty(navigator, 'userAgent', { value: ua })
      Object.defineProperty(navigator, 'userAgentData', { value: { platform } })
      Object.defineProperty(navigator, 'platform', { value: platform })
      Object.defineProperty(navigator, 'maxTouchPoints', { value: touch })
    }, device)
    await devicePage.goto(`${origins.httpIp}/dual-origin-fixture.html`)
    const deviceGuide = devicePage.locator('details.cordiss-identity__certificate')
    await deviceGuide.locator('summary').click()
    const instructions = await deviceGuide.locator('li').allTextContents()
    assert.equal(instructions.length, 5, 'Every platform and generic fallback remains available')
    assert.ok(instructions[0].startsWith(device.first), `Preferred instruction for ${device.platform}`)
    assert.ok(instructions.some(text => text.startsWith('其他设备：')))
    await devicePage.close()
  }

  await open(origins.httpDomain, '?security=1')
  assert.equal(await page.evaluate(() => isSecureContext), false, 'Clipboard check uses a non-secure HTTP origin')
  assert.equal(await page.evaluate(() => navigator.clipboard === undefined), true)
  await exact(page, 'tab', '凭证').click()
  await exact(page, 'button', '查看订阅链接').click()
  const secret = page.getByRole('dialog', { name: '订阅链接' })
  const secretField = secret.getByLabel('订阅链接', { exact: true })
  const copy = exact(secret, 'button', '复制链接')
  await page.evaluate(() => {
    const original = document.execCommand.bind(document)
    document.execCommand = command => { const result = original(command); window.fixtureCopyResult = result; return result }
  })
  await copy.click()
  await secret.getByText('已复制', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.fixtureCopyResult), true, 'Successful native copy reports success')
  await page.evaluate(() => { document.execCommand = () => false })
  await copy.click()
  await secret.getByText('复制失败，请手动复制。', { exact: true }).waitFor()
  assert.equal(await secretField.evaluate(node => document.activeElement === node && node.selectionStart === 0 && node.selectionEnd === node.value.length), true,
    'Failed copy leaves the existing input selected for manual copying')
  await page.evaluate(() => { document.execCommand = undefined })
  await copy.click()
  assert.equal(await secret.getByText('复制失败，请手动复制。', { exact: true }).isVisible(), true, 'Unavailable fallback is reported honestly')

  for (const [name, origin] of Object.entries(origins)) {
    await open(origin)
    await page.waitForFunction(() => window.fixtureOptionsResolved === true)
    const eligible = name === 'httpsDomain' || name === 'httpsLocalhost'
    assert.equal(await page.evaluate(() => window.fixturePasskey()), eligible, `${name} eligibility`)
    assert.equal(await exact(page, 'button', '使用通行密钥').count(), eligible ? 1 : 0, `${name} login button`)
    assert.equal(await warning.count(), name.startsWith('https') ? 0 : 1, `${name} HTTP warning`)
    if (!eligible) assert.equal(await page.evaluate(() => window.fixturePerform()), 'NotAllowedError', `${name} refuses direct browser ceremony`)
    await open(origin, '?security=1')
    await page.waitForFunction(() => window.fixtureSecurityResolved === true)
    if (eligible) await exact(page, 'button', '添加通行密钥').waitFor()
    assert.equal(await exact(page, 'button', '添加通行密钥').count(), eligible ? 1 : 0, `${name} registration button`)
    assert.deepEqual(await page.evaluate(() => window.fixtureCalls), [], `${name} did not start a passkey request`)
  }

  await open(origins.httpsDomain)
  const login = exact(page, 'button', '使用通行密钥')
  await login.waitFor()
  await page.evaluate(() => Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true }))
  await login.click()
  assert.deepEqual(await page.evaluate(() => window.fixtureCalls), [], 'Login rechecks eligibility before requesting a challenge')
  await open(origins.httpsDomain, '?security=1')
  await exact(page, 'button', '添加通行密钥').click()
  await page.getByLabel('名称', { exact: true }).fill('fixture key')
  await page.getByLabel('当前密码', { exact: true }).fill('fixture-password')
  await page.evaluate(() => Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true }))
  await exact(page, 'button', '继续').click()
  await page.getByText('通行密钥操作已取消或超时。', { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.fixtureCalls), [], 'Registration rechecks eligibility before requesting a challenge')

  await open(origins.httpsDomain, '?unsupportedServer=1')
  await page.waitForFunction(() => window.fixtureOptionsResolved === true)
  assert.equal(await exact(page, 'button', '使用通行密钥').count(), 0, 'Server capability is required for login')
  await open(origins.httpsDomain, '?security=1&unsupportedServer=1')
  await page.waitForFunction(() => window.fixtureSecurityResolved === true)
  assert.equal(await exact(page, 'button', '添加通行密钥').count(), 0, 'Server capability is required for registration')

  const unsupported = await context.newPage()
  await unsupported.addInitScript(() => Object.defineProperty(window, 'PublicKeyCredential', { value: undefined }))
  await unsupported.goto(`${origins.httpsDomain}/dual-origin-fixture.html`)
  await unsupported.waitForFunction(() => window.fixtureOptionsResolved === true)
  assert.equal(await unsupported.evaluate(() => window.fixturePasskey()), false, 'Missing WebAuthn API is rejected')
  assert.equal(await exact(unsupported, 'button', '使用通行密钥').count(), 0)
  await unsupported.close()
  const noCredentialsApi = await context.newPage()
  await noCredentialsApi.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }))
  await noCredentialsApi.goto(`${origins.httpsDomain}/dual-origin-fixture.html`)
  await noCredentialsApi.waitForFunction(() => window.fixtureOptionsResolved === true)
  assert.equal(await noCredentialsApi.evaluate(() => window.fixturePasskey()), false, 'Missing credential methods are rejected')
  await noCredentialsApi.close()
  assert.ok(state.infoRequests > 0)
  assert.ok(state.sentCookies.length > 0 && state.sentCookies.every(sent => !sent), 'Public metadata and certificate requests omit session cookies')
  assert.deepEqual(pageErrors, [])
})
