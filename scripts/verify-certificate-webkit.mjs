import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import tailwindcss from '@tailwindcss/vite'
import { webkit } from 'playwright-core'
import { build } from 'vite'

const exec = promisify(execFile)
test('mobile-emulated WebKit downloads a synthetic public CA from the direct user action', { timeout: 60_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-webkit-ca-'))
  let browser, server
  t.after(async () => {
    await browser?.close()
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(temporary, { recursive: true, force: true })
  })
  const certFile = join(temporary, 'public.cer'), keyFile = join(temporary, 'synthetic.key')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=fixture.test', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', keyFile, '-out', certFile])
  const certificate = await readFile(certFile)
  const fingerprint = new X509Certificate(certificate).fingerprint256
  const outDir = join(temporary, 'web')
  await build({ root: resolve('web'), configFile: false, plugins: [tailwindcss()], logLevel: 'error',
    build: { outDir, emptyOutDir: true, rollupOptions: { input: resolve('web/dual-origin-fixture.html') } } })
  let downloadRequests = 0
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
  server = http.createServer((request, response) => { void (async () => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    if (path === '/v1/system/https-certificate/info') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ downloadUrl: '/v1/system/https-certificate', fingerprint, httpsUrl: 'https://fixture.test' })); return
    }
    if (path === '/v1/system/https-certificate') {
      downloadRequests++
      response.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'cache-control': 'no-store' }); response.end(certificate); return
    }
    const file = resolve(outDir, '.' + path)
    if (!file.startsWith(outDir + '/')) { response.writeHead(404); response.end(); return }
    try { const bytes = await readFile(file); response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' }); response.end(bytes) }
    catch { response.writeHead(404); response.end() }
  })() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  browser = await webkit.launch({ headless: true })
  const context = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 750 }, locale: 'zh-CN', acceptDownloads: true })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${server.address().port}/dual-origin-fixture.html`)
  const guide = page.locator('details.cordiss-identity__certificate')
  await guide.locator('summary').tap()
  const link = page.getByRole('link', { name: '下载证书', exact: true })
  await link.waitFor()
  assert.equal(downloadRequests, 1, 'Opening the guide prepares the CA before the user activates download')
  const blobUrl = await link.getAttribute('href')
  const [download] = await Promise.all([page.waitForEvent('download'), link.tap()])
  assert.equal(download.suggestedFilename(), 'cordiss-ca.cer')
  assert.equal(new X509Certificate(await readFile(await download.path())).fingerprint256, fingerprint)
  await guide.locator('summary').tap()
  await page.waitForFunction(async url => { try { await fetch(url); return false } catch { return true } }, blobUrl)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual(errors, [])
})
