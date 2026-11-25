import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { chmod, chown, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { startApplication } from '../src/application.js'
import { openIdentityStore } from '../plugins/identity/src/store.js'

const chrome = process.env.CORDISS_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

test('real Host shows and downloads its pinned synthetic CA from both login origins', { timeout: 120_000 }, async t => {
  const groups = [...new Set(process.getgroups?.().filter(group => group > 0) ?? [])]
  if (groups.length < 2) return t.skip('Two supplementary groups are required')
  const root = await mkdtemp(join(await realpath('/tmp'), 'cordiss-ca-browser-'))
  let browser, app, httpServer, httpsServer
  t.after(async () => {
    await browser?.close()
    await Promise.all([httpServer, httpsServer].filter(Boolean).map(server => new Promise(resolveClose => server.close(resolveClose))))
    await app?.close()
    await rm(root, { recursive: true, force: true })
  })
  for (const [name, group] of [['http', groups[0]], ['https', groups[1]]]) {
    const dir = join(root, name)
    await mkdir(dir)
    await chown(dir, process.getuid(), group)
    await chmod(dir, 0o2710)
  }
  const certificatePath = join(root, 'synthetic-ca.crt'), keyPath = join(root, 'synthetic.key')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certificatePath,
    '-days', '1', '-subj', '/CN=fixture.test', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'subjectAltName=DNS:fixture.test,IP:127.0.0.1'], { stdio: 'ignore' })
  const [pem, key] = await Promise.all([readFile(certificatePath), readFile(keyPath)])
  const cert = new X509Certificate(pem)
  const expectedSha256 = createHash('sha256').update(cert.raw).digest('hex')
  const outDir = join(root, 'web')
  await build({ root: resolve('web'), configFile: resolve('web/vite.config.js'), logLevel: 'error',
    build: { outDir, emptyOutDir: true } })
  let listeners
  function gateway(index) {
    return (incoming, outgoing) => {
      const upstream = http.request({ socketPath: listeners[index].socketPath, path: incoming.url, method: incoming.method,
        headers: { ...incoming.headers, 'x-cordiss-client-ip': '127.0.0.1' } }, result => {
        outgoing.writeHead(result.statusCode, result.headers)
        result.pipe(outgoing)
      })
      upstream.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end() })
      incoming.pipe(upstream)
    }
  }
  httpServer = http.createServer(gateway(0))
  httpsServer = https.createServer({ cert: pem, key }, gateway(1))
  httpServer.listen(0, '127.0.0.1'); httpsServer.listen(0, '127.0.0.1')
  await Promise.all([once(httpServer, 'listening'), once(httpsServer, 'listening')])
  const httpOrigin = `http://127.0.0.1:${httpServer.address().port}`
  const httpsOrigin = `https://fixture.test:${httpsServer.address().port}`
  listeners = [
    { socketPath: join(root, 'http', 'app.sock'), protocol: 'http', gid: groups[0], origins: [httpOrigin] },
    { socketPath: join(root, 'https', 'app.sock'), protocol: 'https', gid: groups[1], origins: [httpsOrigin] },
  ]
  const databasePath = join(root, 'data', 'identity', 'identity.sqlite')
  const store = openIdentityStore({ databasePath })
  try { await store.bootstrapAdministrator({ username: 'fixture', password: 'Synthetic password 123!' }) }
  finally { store.close() }
  app = await startApplication({ dataDirectory: join(root, 'data'), trustedListeners: listeners, passkeyOrigins: [], oidcOrigins: [],
    pluginStore: [], httpsCertificate: { certificatePath, expectedSha256, httpsUrl: httpsOrigin } },
  { webRoot: pathToFileURL(outDir + '/') })
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP fixture.test 127.0.0.1'] })
  // This test uses an isolated synthetic CA and bypasses Chrome's TLS trust
  // checks solely to exercise the UI; it does not establish system trust.
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-CN', acceptDownloads: true })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  for (const [origin, viewport] of [[httpOrigin, { width: 390, height: 720 }], [httpsOrigin, { width: 1280, height: 800 }]]) {
    await page.setViewportSize(viewport)
    await page.goto(origin + '/')
    await page.getByLabel('用户名', { exact: true }).waitFor()
    await page.getByText('安装 HTTPS 证书', { exact: true }).click()
    const download = page.getByRole('link', { name: '下载证书', exact: true })
    await download.waitFor()
    assert.equal(await page.getByText(cert.fingerprint256, { exact: true }).isVisible(), true)
    assert.equal(await page.getByText('浏览器无法替你完成系统信任', { exact: true }).isVisible(), true)
    assert.equal(await page.getByText('请通过已信任的渠道核对证书指纹。HTTP 页面上的证书和指纹都可能被篡改。', { exact: true }).isVisible(), true)
    const [file] = await Promise.all([page.waitForEvent('download'), download.click()])
    assert.deepEqual(await readFile(await file.path()), cert.raw)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  }
  assert.deepEqual(errors, [])
})
