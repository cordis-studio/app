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
import { chromium } from 'playwright-core'
import { build } from 'vite'

const exec = promisify(execFile)
const chrome = process.env.CORDISS_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

test('actual Host sign-in shell obtains and renders synthetic certificate metadata before login', { timeout: 120_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-dual-host-'))
  let browser, httpServer, httpsServer
  t.after(async () => {
    await browser?.close()
    await Promise.all([httpServer, httpsServer].filter(Boolean).map(server => new Promise(resolve => server.close(resolve))))
    await rm(temporary, { recursive: true, force: true })
  })
  const certPath = join(temporary, 'fixture-ca.crt')
  const keyPath = join(temporary, 'fixture-key.pem')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=fixture.test', '-addext', 'subjectAltName=DNS:fixture.test,IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', keyPath, '-out', certPath])
  const cert = await readFile(certPath), key = await readFile(keyPath)
  const fingerprint = new X509Certificate(cert).fingerprint256
  const outDir = join(temporary, 'web')
  await build({ root: resolve('web'), configFile: resolve('web/vite.config.js'), logLevel: 'error',
    build: { outDir, emptyOutDir: true } })
  let httpsPort, signedIn = false
  const requests = []
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
  function json(response, value) { response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)) }
  async function handle(request, response) {
    const url = new URL(request.url, 'http://fixture.test')
    const path = url.pathname
    requests.push(path)
    if (path === '/_cordiss/plugins') return json(response, { plugins: [] })
    if (path === '/v1/status') return json(response, { status: 'ok' })
    if (path === '/v1/plugins/identity/me') return json(response, { principal: signedIn
      ? { id: '12345678-1234-1234-1234-123456789abc', kind: 'user', credential: { kind: 'session' }, permissions: [] } : null })
    if (path === '/v1/plugins/identity/login-options') return json(response, {
      origin: `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`, passkeys: true, providers: [],
    })
    if (path === '/v1/system/https-certificate/info') return json(response, {
      downloadUrl: '/v1/system/https-certificate', fingerprint, httpsUrl: `https://fixture.test:${httpsPort}`,
    })
    if (path === '/v1/system/https-certificate') {
      response.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="fixture-ca.crt"' })
      response.end(cert); return
    }
    const file = resolve(outDir, '.' + (path === '/' ? '/index.html' : path))
    if (!file.startsWith(outDir + '/')) { response.writeHead(404); response.end(); return }
    try { const bytes = await readFile(file); response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }); response.end(bytes) }
    catch { response.writeHead(404); response.end() }
  }
  httpServer = http.createServer((req, res) => { void handle(req, res) })
  httpsServer = https.createServer({ cert, key }, (req, res) => { void handle(req, res) })
  httpServer.listen(0, '127.0.0.1'); httpsServer.listen(0, '127.0.0.1')
  await Promise.all([once(httpServer, 'listening'), once(httpsServer, 'listening')])
  httpsPort = httpsServer.address().port
  const httpOrigin = `http://127.0.0.1:${httpServer.address().port}`
  const httpsOrigin = `https://fixture.test:${httpsPort}`
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP fixture.test 127.0.0.1'] })
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => { errors.push(error.message); console.error('Browser fixture error:', error.message) })
  for (const [origin, viewport] of [[httpOrigin, { width: 360, height: 700 }], [httpsOrigin, { width: 1343, height: 895 }]]) {
    await page.setViewportSize(viewport)
    await page.goto(origin + '/')
    await page.getByLabel('用户名', { exact: true }).waitFor()
    assert.equal(await page.getByText('HTTP 未加密，请勿在不可信网络输入密码', { exact: true }).count(), origin === httpOrigin ? 1 : 0)
    await page.getByText('安装 HTTPS 证书', { exact: true }).click()
    await page.getByRole('link', { name: '下载证书', exact: true }).waitFor()
    assert.equal(await page.getByText(fingerprint, { exact: true }).isVisible(), true)
    assert.equal(await page.getByText('浏览器无法替你完成系统信任', { exact: true }).isVisible(), true)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  }
  signedIn = true
  for (const [origin, viewport] of [[httpOrigin, { width: 360, height: 700 }], [httpsOrigin, { width: 1343, height: 895 }]]) {
    await page.setViewportSize(viewport)
    await page.goto(origin + '/')
    await page.locator('.app-shell').waitFor()
    const warning = page.getByText('HTTP 未加密，密码、会话和密钥可能被读取。', { exact: true })
    assert.equal(await warning.count(), origin === httpOrigin ? 1 : 0, 'Workspace warning follows the current protocol')
    const install = page.getByRole('button', { name: '安装 HTTPS 证书', exact: true })
    await install.waitFor()
    assert.ok((await install.boundingBox()).width >= (viewport.width < 720 ? 44 : 36))
    await install.click()
    const dialog = page.getByRole('dialog', { name: '安装 HTTPS 证书', exact: true })
    await dialog.getByRole('link', { name: '下载证书', exact: true }).waitFor()
    assert.equal(await dialog.getByText(fingerprint, { exact: true }).isVisible(), true)
    await dialog.getByRole('link', { name: '打开 HTTPS 地址', exact: true }).scrollIntoViewIfNeeded()
    assert.equal(await dialog.getByRole('link', { name: '打开 HTTPS 地址', exact: true }).isVisible(), true)
    const box = await dialog.boundingBox()
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
      'Certificate dialog remains within the viewport')
    const focus = await page.evaluate(() => ({ tag: document.activeElement?.tagName,
      label: document.activeElement?.getAttribute('aria-label'), inDialog: !!document.activeElement?.closest('[role="dialog"]') }))
    assert.equal(focus.inDialog, true, `Focus should enter the certificate dialog: ${JSON.stringify(focus)}`)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '安装 HTTPS 证书')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    if (origin === httpOrigin) assert.equal(await warning.isVisible(), true, 'Workspace warning remains after closing the guide')
  }
  assert.ok(requests.filter(path => path === '/v1/system/https-certificate/info').length >= 2, 'Both actual Host sign-in pages request metadata')
  assert.deepEqual(errors, [])
})
