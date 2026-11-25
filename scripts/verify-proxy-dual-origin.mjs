import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createServer as createHttp, request as requestHttp } from 'node:http'
import { createServer as createHttps, request as requestHttps } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkServerIdentity } from 'node:tls'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const hostname = 'cordiss-browser-fixture.test'
const loopback = '127.0.0.1'
const administrator = { username: 'proxy-fixture-owner', password: 'proxy-fixture-owner-password' }
const member = { username: 'proxy-fixture-reader', password: 'proxy-fixture-reader-password' }
const grantLabel = 'Browser fixture grant'
const viewLink = '查看订阅链接'
const linkLabel = '订阅链接'
const chrome = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const engine = process.env.CORDISS_TEST_PROXY_ENGINE
const uid = process.getuid?.()
const gids = [...new Set([process.getgid?.(), ...(process.getgroups?.() ?? [])])].filter(Number.isInteger)
const probePath = '/v1/plugins/fixture-ingress/peer'

async function fixtureServer(t, server) {
  server.listen(0, loopback)
  await once(server, 'listening')
  t.after(async () => {
    if (!server.listening) return
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

function forwardTo(socketPath) {
  return function forward(incoming, outgoing) {
    const headers = []
    for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
      if (incoming.rawHeaders[index].toLowerCase() === 'x-cordiss-client-ip') continue
      headers.push(incoming.rawHeaders[index], incoming.rawHeaders[index + 1])
    }
    headers.push('X-CordisS-Client-IP', incoming.socket.remoteAddress)
    const request = requestHttp({ socketPath, path: incoming.url, method: incoming.method, headers, agent: false }, response => {
      outgoing.writeHead(response.statusCode, response.headers)
      response.pipe(outgoing)
    })
    request.once('error', () => outgoing.destroy())
    incoming.once('error', () => request.destroy())
    outgoing.once('close', () => request.destroy())
    incoming.pipe(request)
  }
}

async function requestEdge(edge, path, { body, headers = {} } = {}) {
  const encoded = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const request = (edge.secure ? requestHttps : requestHttp)({
      hostname: loopback, port: edge.port, method: encoded ? 'POST' : 'GET', path, agent: false,
      signal: AbortSignal.timeout(8000),
      ...(edge.secure && { ca: edge.cert, rejectUnauthorized: true, servername: hostname,
        checkServerIdentity: (_host, certificate) => checkServerIdentity(hostname, certificate) }),
      headers: { Host: new URL(edge.origin).host,
        ...(encoded && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded), Origin: edge.origin }),
        ...headers },
    }, async response => {
      try {
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve({ status: response.statusCode, payload })
      } catch (error) { reject(error) }
    })
    request.once('error', reject)
    request.end(encoded)
  })
}

async function fixtureHost(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'cdo-chrome-')))
  const dataDirectory = join(directory, 'd')
  await mkdir(dataDirectory, { mode: 0o700 })
  let app, accountId
  t.after(async () => {
    try { await app?.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  const store = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  try {
    const owner = await store.bootstrapAdministrator({ ...administrator, permissions: administratorPermissions })
    const session = await store.login(administrator)
    assert.equal(session.principal.id, owner.id)
    const group = store.createGroup(session.principal, { name: 'Proxy fixture readers', permissions: ['device:read'] })
    const account = await store.createSubject(session.principal, { ...member, kind: 'user', groupIds: [group.id] })
    accountId = account.id
  } finally {
    store.close()
  }
  const paths = []
  for (const [index, name] of ['h', 's'].entries()) {
    const path = join(directory, name)
    await mkdir(path)
    await chown(path, uid, gids[index])
    await chmod(path, 0o2710)
    const info = await lstat(path)
    assert.equal(info.mode & 0o7777, 0o2710)
    assert.equal(info.gid, gids[index])
    paths.push(join(path, 'app.sock'))
  }
  const keyPath = join(directory, 'front.key'), certPath = join(directory, 'front.crt')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + hostname,
    '-addext', 'subjectAltName=DNS:' + hostname, '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' })
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)])
  const publicKey = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
  const trustedSpki = createHash('sha256').update(publicKey).digest('base64')
  const httpPort = await fixtureServer(t, createHttp(forwardTo(paths[0])))
  const httpsPort = await fixtureServer(t, createHttps({ key, cert }, forwardTo(paths[1])))
  const http = { origin: 'http://' + hostname + ':' + httpPort, port: httpPort, secure: false }
  const https = { origin: 'https://' + hostname + ':' + httpsPort, port: httpsPort, secure: true, cert }
  const reservation = createHttp()
  const gatewayPort = await fixtureServer(t, reservation)
  await new Promise(resolve => reservation.close(resolve))
  const names = ['CORDISS_PROXY_ENGINE', 'CORDISS_PROXY_GATEWAY_URL', 'CORDISS_PROXY_SUBSCRIPTION_ORIGIN',
    'CORDISS_PROXY_CONTROLLERS_FILE', 'CORDISS_PROXY_BOOTSTRAP_FILE', 'CORDISS_PROXY_MANAGED_ENGINE',
    'CORDISS_PROXY_BIND_HOST', 'CORDISS_PROXY_BIND_PORT', 'CORDISS_PROXY_TLS_CERT_FILE',
    'CORDISS_PROXY_TLS_KEY_FILE', 'CORDISS_PROXY_PRIVATE_TLS', 'CORDISS_PROXY_SUBSCRIPTION_EGRESS']
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
  for (const name of names) delete process.env[name]
  t.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })
  Object.assign(process.env, { CORDISS_PROXY_ENGINE: engine,
    CORDISS_PROXY_GATEWAY_URL: 'http://' + loopback + ':' + gatewayPort, CORDISS_PROXY_SUBSCRIPTION_ORIGIN: https.origin })
  app = await startApplication({
    origin: https.origin, origins: [http.origin, https.origin], passkeyOrigins: [], oidcOrigins: [], dataDirectory,
    trustedListeners: [http, https].map((edge, index) => ({
      protocol: edge.secure ? 'https' : 'http', socketPath: paths[index], origins: [edge.origin], gid: gids[index],
    })),
  })
  const sockets = await Promise.all(paths.map(path => lstat(path)))
  assert.ok(sockets.every((socket, index) => socket.isSocket() && socket.gid === gids[index] && (socket.mode & 0o777) === 0o660))
  await app.host.mountPlugin('fixture-ingress', {
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('peer', { public: true }, (request, context) => ({
        peer: request.remoteAddress,
        origin: context.trustedOrigin,
        transport: context.trustedTransport,
      }))
    },
  })
  return { http, https, trustedSpki, accountId }
}

async function post(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, payload: await response.json() }
  }, { path, body })
}

async function submit(page, path, body) {
  const { status, payload } = await post(page, path, body)
  assert.equal(status, 200, 'Synthetic host did not accept ' + path)
  return payload.result ?? payload
}

async function login(page, origin, account) {
  await page.goto(origin)
  await page.getByLabel('用户名', { exact: true }).fill(account.username)
  await page.getByLabel('密码', { exact: true }).fill(account.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.locator('.app-shell').waitFor()
}

async function provision(page, accountId) {
  await submit(page, '/v1/plugins/plugin-manager/install', { id: 'proxy-services' })
  await submit(page, '/v1/actions/proxy-services.source-save', { input: {
    label: 'Browser fixture upstream', kind: 'inline',
    content: JSON.stringify({ proxies: [{ name: 'Browser fixture node', type: 'http', server: '8.8.8.8', port: 443 }] }),
  } })
  const sources = await submit(page, '/v1/actions/proxy-services.sources', { input: {} })
  assert.equal(sources.nodes.length, 1)
  assert.equal(sources.nodes[0].assignable, true)
  return submit(page, '/v1/actions/proxy-services.share-save', { input: { accountId, label: grantLabel, nodeIds: [sources.nodes[0].id] } })
}

async function inspectCopy(page, secure) {
  await page.evaluate(({ secure }) => {
    window.cordissFixtureCopies = []
    // Capture actual Chrome user-gesture copy events on HTTP without touching the user's clipboard.
    if (!window.cordissFixtureWatchingCopy) {
      window.cordissFixtureWatchingCopy = true
      document.addEventListener('copy', event => {
        const input = document.activeElement
        window.cordissFixtureCopies.push({
          value: typeof input?.value === 'string' ? input.value.slice(input.selectionStart, input.selectionEnd) : '',
          trusted: event.isTrusted, method: 'selection',
        })
        event.preventDefault()
      })
    }
    if (!secure) return
    // This exercises the application's Clipboard API branch without writing to
    // any system clipboard the test browser may share with the desktop.
    navigator.clipboard.writeText = async value => {
      window.cordissFixtureCopies.push({ value, trusted: navigator.userActivation.isActive, method: 'native' })
    }
  }, { secure })
}

async function showLink(page, publication) {
  await page.getByRole('button', { name: viewLink, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: linkLabel, exact: true })
  const field = dialog.getByRole('textbox', { name: linkLabel, exact: true })
  await field.waitFor()
  assert.equal(await field.evaluate(input => input.readOnly), true)
  const value = await field.inputValue()
  assert.equal(new URL(value).origin, publication)
  return { dialog, field, value }
}

async function copyLink(page, view, secure, successText) {
  const count = await page.evaluate(() => window.cordissFixtureCopies.length)
  await view.dialog.getByRole('button', { name: '复制链接', exact: true }).click()
  const success = page.getByText(successText, { exact: true })
  const failed = page.getByText(/^(复制失败，请手动复制。|无法自动复制，请手动选中并复制链接。)$/)
  await success.or(failed).first().waitFor()
  assert.equal(await success.isVisible(), true, 'The application reported that copying the selected link failed')
  assert.equal(await page.evaluate(({ value, secure, count }) => {
    const rows = window.cordissFixtureCopies.slice(count)
    return rows.length === 1 && rows[0].value === value && rows[0].trusted &&
      rows[0].method === (secure ? 'native' : 'selection')
  }, { value: view.value, secure, count }), true, 'Clipboard event did not contain only the selected link')
}

async function assertGone(page, value) {
  assert.equal(await page.evaluate(secret => {
    const values = [...document.querySelectorAll('input')].map(input => input.value)
    return !values.includes(secret) && !window.location.href.includes(secret) &&
      [window.sessionStorage, window.localStorage].every(storage => !Object.values(storage).some(value => value.includes(secret)))
  }, value), true, 'A closed credential remained in a browser surface')
}

test('proxy and personal credentials through separate trusted Chrome origins', {
  skip: !engine ? 'Set CORDISS_TEST_PROXY_ENGINE to a loopback-only fixture wrapper.' :
    gids.length < 2 || uid === undefined ? 'Two permitted Unix groups are required.' : false,
  timeout: 90_000,
}, async t => {
  const server = await fixtureHost(t)
  // First verify the fixture certificate and its hostname with Node TLS. Chrome
  // gets an exact fixture-SPKI exception instead of a global certificate override.
  const secured = await requestEdge(server.https, probePath, { headers: { 'X-CordisS-Client-IP': '203.0.113.7' } })
  assert.deepEqual(secured, { status: 200, payload: { peer: loopback, origin: server.https.origin, transport: 'https' } })
  const args = ['--host-resolver-rules=MAP ' + hostname + ' ' + loopback, '--no-proxy-server',
    '--ignore-certificate-errors-spki-list=' + server.trustedSpki]
  const browser = await chromium.launch({ args, ...(chrome ? { executablePath: chrome } : { channel: 'chrome' }) })
  t.after(() => browser.close())
  async function makeContext(origin) {
    const context = await browser.newContext({ locale: 'zh-CN' })
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
    return context
  }
  const ownerContext = await makeContext(server.https.origin)
  const own = await ownerContext.newPage()
  await login(own, server.https.origin, administrator)
  const grant = await provision(own, server.accountId)
  const wrongOwner = await post(own, '/v1/plugins/identity/me/credentials/manage', {
    type: 'proxy-subscription', id: grant.id, operation: 'reveal',
  })
  assert.ok([403, 404].includes(wrongOwner.status), 'A different owner could reveal another credential')
  assert.equal(Object.hasOwn(wrongOwner.payload, 'url'), false)
  let earlierLink

  for (const edge of [server.http, server.https]) {
    const { secure, origin } = edge
    await t.test((secure ? 'HTTPS' : 'non-secure HTTP') + ' browser display, copy and cleanup', async t => {
      const protocol = secure ? 'https' : 'http'
      const peer = await requestEdge(edge, probePath, { headers: { 'X-CordisS-Client-IP': '203.0.113.8' } })
      assert.deepEqual(peer, { status: 200, payload: { peer: loopback, origin, transport: protocol } })
      const readerContext = await makeContext(origin)
      t.after(() => readerContext.close())
      const page = await readerContext.newPage()
      await login(page, origin, member)
      assert.equal(await page.evaluate(() => window.isSecureContext), secure)
      assert.equal(await page.evaluate(() => typeof navigator.clipboard?.writeText === 'function'), secure)
      page.setDefaultTimeout(7000)
      const cookie = (await readerContext.cookies()).map(item => item.name + '=' + item.value).join('; ')
      const forged = await requestEdge(edge, '/v1/actions/proxy-services.subscription', {
        body: { input: { id: grant.id } },
        headers: { Cookie: cookie, Origin: 'https://untrusted.fixture.invalid', 'X-CordisS-Client-IP': '203.0.113.9' },
      })
      assert.equal(forged.status, 403)
      assert.equal(Object.hasOwn(forged.payload, 'result'), false)

      await page.goto(origin + '/#/app/plugins/proxy-services')
      await page.locator('.proxy-services-page').waitFor()
      await page.goto(origin + '/#/app/plugins/proxy-services/subscriptions')
      await page.getByText(grantLabel, { exact: true }).waitFor({ timeout: 20000 })
      await inspectCopy(page, secure)
      const subscription = await showLink(page, server.https.origin)
      if (earlierLink) assert.equal(subscription.value === earlierLink, true)
      earlierLink = subscription.value
      const feed = await requestEdge(edge, new URL(subscription.value).pathname)
      assert.equal(feed.status, secure ? 200 : 404)
      if (secure) assert.equal(feed.payload.proxies?.length, 1)
      else assert.equal(Object.hasOwn(feed.payload, 'proxies'), false)

      await copyLink(page, subscription, secure, '已复制链接。')
      if (secure) {
        await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new DOMException('fixture denied', 'NotAllowedError')) })
        await copyLink(page, subscription, false, '已复制链接。')
      }
      const denied = await page.evaluate(() => {
        document.execCommand = () => false
        return window.cordissFixtureCopies.length
      })
      await subscription.dialog.getByRole('button', { name: '复制链接', exact: true }).click()
      await page.getByText('无法自动复制，请手动选中并复制链接。', { exact: true }).waitFor()
      assert.equal(await page.getByText('已复制链接。', { exact: true }).count(), 0)
      assert.equal(await page.evaluate(() => window.cordissFixtureCopies.length), denied)
      assert.equal(await subscription.field.evaluate(input => input.selectionStart === 0 && input.selectionEnd === input.value.length), true)
      await page.evaluate(() => { delete document.execCommand })
      await subscription.dialog.getByRole('button', { name: '关闭', exact: true }).click()
      await subscription.dialog.waitFor({ state: 'hidden' })
      await assertGone(page, subscription.value)

      if (!secure) {
        const action = '**/v1/actions/proxy-services.subscription'
        const received = Promise.withResolvers()
        const release = Promise.withResolvers()
        const completed = Promise.withResolvers()
        await page.route(action, async route => {
          received.resolve()
          await release.promise
          try { await route.fulfill({ json: { result: { url: subscription.value } } }) } catch {}
          finally { completed.resolve() }
        })
        await page.getByRole('button', { name: viewLink, exact: true }).click()
        await received.promise
        await subscription.dialog.getByRole('button', { name: '关闭', exact: true }).click()
        await subscription.dialog.waitFor({ state: 'hidden' })
        release.resolve()
        await completed.promise
        await page.unroute(action)
        await assertGone(page, subscription.value)
      }

      const unmounted = await showLink(page, server.https.origin)
      await page.goto(origin + '/#/app/plugins/identity/me?tab=credentials')
      await unmounted.dialog.waitFor({ state: 'hidden' })
      await assertGone(page, subscription.value)
      await page.getByText(grantLabel, { exact: true }).waitFor()
      await inspectCopy(page, secure)
      const credential = await showLink(page, server.https.origin)
      assert.equal(credential.value === subscription.value, true)
      await copyLink(page, credential, secure, '已复制')
      const beforeFailure = await page.evaluate(({ secure }) => {
        if (secure) navigator.clipboard.writeText = () => Promise.reject(new DOMException('fixture denied', 'NotAllowedError'))
        document.execCommand = () => false
        return window.cordissFixtureCopies.length
      }, { secure })
      await credential.dialog.getByRole('button', { name: '复制链接', exact: true }).click()
      await credential.dialog.getByText('复制失败，请手动复制。', { exact: true }).waitFor()
      assert.equal(await credential.field.evaluate(input => input.selectionStart === 0 && input.selectionEnd === input.value.length), true)
      assert.equal(await credential.dialog.getByText('已复制', { exact: true }).count(), 0)
      assert.equal(await page.evaluate(() => window.cordissFixtureCopies.length), beforeFailure)
      await page.evaluate(() => { delete document.execCommand })
      await page.goto(origin + '/#/app/plugins/proxy-services/overview')
      await credential.dialog.waitFor({ state: 'hidden' })
      await assertGone(page, subscription.value)
      t.diagnostic(protocol + ': trusted Unix ingress, proxy and identity display/copy, refusal and cleanup.')
    })
  }
})
