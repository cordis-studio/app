import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as connectTls } from 'node:tls'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { chromium } from 'playwright-core'
import { parseProxySource, readPrivateProfile } from '../plugins/proxy-services/proxy-source.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const preview = process.env.CORDISS_PROXY_PREVIEW_DIR
const engine = process.env.CORDISS_TEST_PROXY_ENGINE

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function proxyProbe(proxy) {
  const signal = AbortSignal.timeout(20_000)
  const [response, socket] = await new Promise((resolve, reject) => {
    const req = request({
      host: proxy.server, port: proxy.port, method: 'CONNECT', path: '1.1.1.1:443', agent: false, signal,
      headers: { 'Proxy-Authorization': 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64') },
    })
    req.once('error', reject)
    req.once('connect', (...args) => resolve(args))
    req.end()
  })
  if (response.statusCode !== 200) { socket.destroy(); return false }
  const tls = connectTls({ socket, servername: 'one.one.one.one' })
  const stop = () => tls.destroy(new Error('probe_timeout'))
  signal.addEventListener('abort', stop, { once: true })
  const result = await new Promise((resolve, reject) => {
    let buffer = ''
    tls.once('error', reject)
    tls.once('close', () => resolve(false))
    tls.once('secureConnect', () => tls.write('GET /dns-query?name=example.com&type=A HTTP/1.1\r\nHost: one.one.one.one\r\nAccept: application/dns-json\r\nConnection: close\r\n\r\n'))
    tls.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (buffer.includes('\r\n')) resolve(/^HTTP\/1\.[01] 200 /.test(buffer))
      if (buffer.length > 8192) resolve(false)
    })
  }).catch(() => false)
  signal.removeEventListener('abort', stop)
  tls.destroy()
  return result
}

test('CordisS renders the private copied inventory and can probe egress with one local account', { skip: !preview, timeout: 90_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-product-'))
  const appPort = await freePort()
  const gatewayPort = engine ? await freePort() : undefined
  const origin = 'http://127.0.0.1:' + appPort
  const profile = join(preview, 'config.yaml')
  const controller = JSON.parse(await readPrivateProfile(join(preview, 'controller.json')))
  assert(Number.isInteger(controller.port) && controller.port > 0 && controller.port < 65536)
  assert(typeof controller.secret === 'string' && /^[!-~]{1,1024}$/.test(controller.secret))
  const env = { CORDISS_PROXY_BOOTSTRAP_FILE: profile, CORDISS_PROXY_PREVIEW_SECRET: controller.secret,
    CORDISS_PROXY_SUBSCRIPTION_ORIGIN: origin, CORDISS_PROXY_CONTROLLERS_FILE: undefined,
    CORDISS_PROXY_GATEWAY_URL: gatewayPort ? 'http://127.0.0.1:' + gatewayPort : undefined,
    CORDISS_PROXY_ENGINE: engine, CORDISS_PROXY_BIND_HOST: '127.0.0.1', CORDISS_PROXY_BIND_PORT: undefined,
    CORDISS_PROXY_TLS_CERT_FILE: undefined, CORDISS_PROXY_TLS_KEY_FILE: undefined,
  }
  const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
  function setEnvironment(values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  setEnvironment(env)
  let app, browser
  t.after(async () => {
    try { await browser?.close() }
    finally {
      try { await app?.close() }
      finally {
        setEnvironment(saved)
        await rm(directory, { force: true, recursive: true })
      }
    }
  })
  const login = { username: 'proxy-preview-owner', password: 'local-fixture-password-only' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  let owner
  try { owner = await identity.bootstrapAdministrator({ ...login, permissions: administratorPermissions }) }
  finally { identity.close() }
  const pluginRoot = new URL('../plugins/proxy-services/', import.meta.url)
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT
    ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  app = await startApplication({
    port: appPort, origin, dataDirectory: directory, plugins: [{
      trusted: true, directory: pluginRoot.pathname, permissions: ['device:read', 'plugins:develop'],
      config: { services: [{
        id: 'inventory', label: '隔离预览', url: 'http://127.0.0.1:' + controller.port,
        secretEnv: 'CORDISS_PROXY_PREVIEW_SECRET', subjects: [owner.id], managed: false,
      }] },
    }],
  }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH ??
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1300, height: 850 } })
  page.setDefaultTimeout(8_000)
  await page.goto(origin + '/')
  await page.getByLabel('用户名', { exact: true }).fill(login.username)
  await page.getByLabel('密码', { exact: true }).fill(login.password)
  const authenticated = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/identity/login' &&
    response.request().method() === 'POST')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  assert.equal((await authenticated).status(), 200)
  async function call(action, input = {}) {
    const result = await page.request.post(origin + '/v1/actions/proxy-services.' + action, {
      data: { input }, headers: { Origin: origin },
    })
    const payload = await result.json().catch(() => null)
    return { status: result.status(), result: payload?.result }
  }
  const read = await call('status', { service: 'inventory' })
  assert.equal(read.status, 200)
  assert.equal(read.result.state, 'ready')
  assert(read.result.groups.length > 0)
  assert(read.result.groups.every(group => !group.switchable))
  const upstream = await call('sources')
  assert.equal(upstream.status, 200)
  const expected = parseProxySource(await readFile(profile, 'utf8'), { previewOnly: true }).nodes.length
  assert.equal(upstream.result.nodes.length, expected)
  assert(upstream.result.nodes.every(node => !node.assignable))
  const base = origin + '/#/app/plugins/proxy-services'
  await page.goto(base)
  await page.getByRole('link', { name: '节点', exact: true }).click()
  await page.getByRole('searchbox', { name: '搜索节点' }).waitFor()
  await page.goto(base + '/aggregate')
  await page.getByText(new RegExp(expected + ' 个节点')).first().waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(base + '/runtime')
  await page.getByText('代理模式', { exact: true }).waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  t.diagnostic('Copied inventory rendered in CordisS desktop and mobile. Nodes: ' + expected +
    '. Read-only controller groups: ' + read.result.groups.length + '.')

  if (engine && process.env.CORDISS_PROXY_PREVIEW_EGRESS === '1') {
    // This local probe uses a routable literal from the copy so it is independent of the original client's fake-IP DNS.
    const candidates = parseProxySource(await readPrivateProfile(profile)).nodes.filter(node => isIP(node.proxy.server)).slice(0, 3)
    assert(candidates.length > 0, 'No safe egress candidate in the copied profile')
    const imported = await call('source-save', { kind: 'inline', label: 'Private local probe',
      content: JSON.stringify({ proxies: candidates.map(node => ({ ...node.proxy, name: node.name })) }) })
    assert.equal(imported.status, 200)
    const catalog = (await call('sources')).result
    const nodeIds = catalog.nodes.filter(node => node.sourceId === imported.result.id && node.assignable).map(node => node.id)
    assert.equal(nodeIds.length, candidates.length)
    const grant = await call('share-save', { accountId: owner.id, label: 'Private local probe', nodeIds })
    assert.equal(grant.status, 200)
    let link
    for (let attempt = 0; attempt < 50; attempt++) {
      link = await call('subscription', { id: grant.result.id })
      if (link.status === 200) break
      await delay(250)
    }
    assert.equal(link.status, 200, 'Local gateway did not provision the copied egress candidates')
    const download = await fetch(link.result.url, { redirect: 'error' })
    assert.equal(download.status, 200)
    const configuration = await download.json()
    let reachable = false
    try { reachable = await proxyProbe(configuration.proxies[0]) } catch {}
    const revoke = await call('share-revoke', { id: grant.result.id })
    assert.equal(revoke.status, 200)
    assert.equal((await fetch(link.result.url)).status, 404)
    assert(reachable, 'The selected copied routes did not complete the remote HTTPS probe')
    t.diagnostic('The local temporary account reached a public HTTPS test destination through the copied configuration. The local grant was then revoked.')
  }
})
