import assert from 'node:assert/strict'
import { execFile as runFile } from 'node:child_process'
import { createHash, randomBytes, randomInt, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as requestHttp } from 'node:http'
import { createServer } from 'node:https'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const project = process.env.CORDISS_PROJECT ?? fileURLToPath(new URL('../', import.meta.url))
const usePackage = createRequire(join(project, 'package.json'))
const { chromium } = usePackage('playwright-core')
const { openIdentityStore } = await import(pathToFileURL(usePackage.resolve('@personal-platform/identity-plugin')))
const { startApplication } = await import(pathToFileURL(join(project, 'src/application.js')))
const { administratorPermissions } = await import(pathToFileURL(join(project, 'src/configuration.js')))
const { createVaultClient } = await import(pathToFileURL(join(project, 'plugins/private-vault/client.js')))
const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? join(project, 'dist')) + '/')
const execFile = promisify(runFile)
const hostname = 'cordiss-vault.test'
const chromePath = process.env.CORDISS_CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const vaultPath = '/v1/plugins/private-vault/objects'
const vaultPage = '/#/app/plugins/private-vault'
const vaultPermission = 'private-vault:use'
const permissions = ['storage:access', 'storage:read', 'storage:write', 'storage:delete', vaultPermission,
  'storage:read:plugin:private-vault', 'storage:write:plugin:private-vault', 'storage:delete:plugin:private-vault']
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
const exact = (scope, value) => scope.getByText(value, { exact: true })
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const chinese = { movement: '移动到', menu: '更多', item: '移动到私密空间',
  insecure: '请切换至 HTTPS 后使用私密空间', crypto: '此浏览器无法使用私密空间加密功能。',
  gatedButtons: ['解锁', '创建空间', '恢复访问', '解锁并移动', '使用键盘输入'] }
const english = { movement: 'Move to', menu: 'More', item: 'Move to Private Vault',
  insecure: 'Please switch to HTTPS to use Private Vault.', crypto: 'This browser cannot use Private Vault encryption.',
  gatedButtons: ['Unlock', 'Create vault', 'Recover access', 'Unlock and move', 'Use keyboard input'] }

async function createTlsServer(directory) {
  const keyPath = join(directory, 'key.pem')
  const certPath = join(directory, 'certificate.pem')
  await execFile('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=' + hostname, '-addext', 'subjectAltName=DNS:' + hostname, '-keyout', keyPath, '-out', certPath])
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)])
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  let upstreamPort
  const server = createServer({ key, cert }, (request, response) => {
    if (!upstreamPort) { response.writeHead(503).end(); return }
    const upstream = requestHttp({ hostname: '127.0.0.1', port: upstreamPort, method: request.method,
      path: request.url, headers: request.headers }, result => {
      response.writeHead(result.statusCode, result.headers)
      pipeline(result, response, () => {})
    })
    upstream.on('error', () => {
      if (response.headersSent) response.destroy()
      else response.writeHead(502).end()
    })
    request.on('aborted', () => upstream.destroy())
    response.on('close', () => { if (!response.writableEnded) upstream.destroy() })
    request.pipe(upstream)
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const port = server.address().port
  return { origin: `https://${hostname}:${port}`, port, spki,
    attach(port) { upstreamPort = port },
    close() { return new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }) } }
}

async function confirmPortClosed(port) {
  const socket = createConnection({ host: '127.0.0.1', port })
  try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }) }
  finally { socket.destroy() }
}

async function fixture(t, secure) {
  await access(new URL('index.html', webRoot))
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-vault-secure-context-'))
  let browser, manager, app, tls
  t.after(async () => {
    const cleanup = [async () => {
      await browser?.close()
      if (browser) assert.equal(browser.isConnected(), false)
    }, async () => {
      await tls?.close()
      if (tls) await confirmPortClosed(tls.port)
    }, async () => {
      await app?.close()
      if (app) await confirmPortClosed(app.address.port)
    }, () => manager?.close(), async () => {
      await rm(dataDirectory, { recursive: true, force: true })
      await assert.rejects(access(dataDirectory), { code: 'ENOENT' })
    }]
    const errors = []
    for (const finish of cleanup) {
      try { await finish() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Fixture teardown failed')
  })
  const adminLogin = { username: 'vault-secure-fixture-admin', password: randomBytes(24).toString('base64url') }
  const userLogin = { username: 'vault-secure-fixture-user', password: randomBytes(24).toString('base64url') }
  manager = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  await manager.bootstrapAdministrator({ ...adminLogin, permissions: administratorPermissions })
  const administrator = await manager.login(adminLogin)
  const group = manager.createGroup(administrator.principal, { name: 'Synthetic secure-context fixture', permissions })
  await manager.createSubject(administrator.principal, { ...userLogin, kind: 'user', groupIds: [group.id] })
  const session = await manager.login(userLogin)
  const userId = session.principal.id
  if (secure) tls = await createTlsServer(dataDirectory)
  app = await startApplication({ port: 0, dataDirectory, plugins: [], pluginStore: [], ...(tls && { origin: tls.origin }) }, { webRoot })
  assert.equal(app.address.address, '127.0.0.1')
  tls?.attach(app.address.port)
  const upstream = `http://127.0.0.1:${app.address.port}`
  const origin = tls?.origin ?? `http://${hostname}:${app.address.port}`
  const cookieName = secure ? '__Host-cordiss-session' : 'cordiss-session'
  const canonicalOrigin = tls?.origin ?? upstream
  const source = '/v1/plugins/storage/user/' + userId
  const sourcePath = entry => source + '/entries/' + entry.id + '/content'
  const trashPath = entry => source + '/entries/' + entry.id + '/transfer-trash'

  async function call(path, options = {}, status = 200) {
    const response = await fetch(upstream + path, { ...options, headers: {
      Cookie: cookieName + '=' + session.token, Origin: canonicalOrigin, ...options.headers,
    } })
    assert.equal(response.status, status, `fixture request ${options.method ?? 'GET'} ${path.split('?')[0]}`)
    return response
  }
  const documents = (await (await call(source + '/entries')).json()).find(entry => entry.name === '文档')
  assert.ok(documents?.id)
  async function addSource(name, bytes) {
    const request = await call(source + '/files?' + new URLSearchParams({ name, parentId: documents.id }), {
      method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
    }, 201)
    return { entry: await request.json(), hash: digest(bytes) }
  }
  const trash = async () => (await (await call(source + '/trash')).json()).entries
  const originalHash = async entry => digest(Buffer.from(await (await call(sourcePath(entry))).arrayBuffer()))
  function revokeVault() {
    manager.updateGroup(administrator.principal, {
      id: group.id, permissions: permissions.filter(permission => permission !== vaultPermission),
    })
  }

  browser = await chromium.launch({ headless: true, executablePath: chromePath, args: ['--no-proxy-server',
    `--host-resolver-rules=MAP ${hostname} 127.0.0.1, MAP localhost 127.0.0.1, MAP * ~NOTFOUND`,
    ...(tls ? ['--ignore-certificate-errors-spki-list=' + tls.spki] : []),
  ] })
  async function openPage({ locale = 'zh-CN', fixtureSession = false, crypto } = {}) {
    const context = await browser.newContext({ locale, viewport: { width: 1343, height: 895 }, serviceWorkers: 'block',
      acceptDownloads: true })
    await context.addInitScript(mode => {
      // Use the normal verified Blob download path in headless Chrome.
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined })
      if (mode === 'missing') Object.defineProperty(window.crypto, 'subtle', { value: undefined })
      if (mode === 'partial') Object.defineProperty(window.crypto.subtle, 'importKey', { value: undefined })
    }, crypto ?? null)
    if (fixtureSession) await context.addCookies([{
      name: cookieName, value: session.token, url: origin, secure, httpOnly: true, sameSite: 'Strict',
    }])
    const page = await context.newPage()
    page.setDefaultTimeout(9000)
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.name))
    return { page, context, pageErrors }
  }
  const vault = createVaultClient({
    async request(input, { signal } = {}) {
      return (await call(vaultPath, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, expectedPrincipalId: userId }), signal })).json()
    },
  })
  return { origin, filesPage: '/#/app/plugins/storage/home/' + documents.id, source, sourcePath, trashPath, addSource,
    call, trash, originalHash, revokeVault, openPage, userLogin, vault }
}

async function openMove(page, fixture, source, labels) {
  await page.goto(fixture.origin + fixture.filesPage)
  const tile = page.getByRole('main').locator('[data-file-entry]').filter({ has: exact(page, source.name) })
  await tile.click({ button: 'right' })
  const row = role(page, 'dialog', labels.menu + ' · ' + source.name)
  await role(row, 'button', labels.movement).click()
  const submenu = role(page, 'dialog', labels.movement)
  await role(submenu, 'button', labels.item).click()
  return role(page, 'dialog', labels.item)
}

const webCryptoState = page => page.evaluate(() => ({ hostname: location.hostname, secure: window.isSecureContext,
  subtle: Boolean(window.crypto?.subtle), importKey: typeof window.crypto?.subtle?.importKey === 'function' }))

async function assertNoCredentials(main, labels) {
  assert.equal(await main.locator('.vault-page form, input[type=password], input[name=password], input[type=file]').count(), 0)
  assert.equal(await role(main, 'button', '0').count(), 0)
  for (const name of labels.gatedButtons) assert.equal(await role(main, 'button', name).count(), 0)
}

async function assertBlocked(fixture, original, labels, { secure, subtle, importKey, crypto, locale } = {}) {
  const { page, context, pageErrors } = await fixture.openPage({ locale, fixtureSession: true, crypto })
  try {
    const forbidden = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      const mutatesStorage = path.startsWith(fixture.source) && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())
      if (path === vaultPath || path.startsWith('/v1/actions/private-vault.') || mutatesStorage ||
          path === fixture.sourcePath(original.entry)) forbidden.push(path)
    })
    await page.goto(fixture.origin + vaultPage)
    assert.deepEqual(await webCryptoState(page), { hostname, secure, subtle, importKey })
    const message = secure ? labels.crypto : labels.insecure
    const main = page.getByRole('main')
    await exact(main, message).waitFor()
    await assertNoCredentials(main, labels)
    const dialog = await openMove(page, fixture, original.entry, labels)
    await exact(dialog, message).waitFor()
    assert.equal(await dialog.locator('input[type=password], button[type=submit]').count(), 0)
    assert.deepEqual(forbidden, [])
    assert.deepEqual(pageErrors, [])
    assert.equal(await fixture.originalHash(original.entry), original.hash)
    assert.deepEqual(await fixture.trash(), [])
  } finally { await context.close() }
}

test('non-loopback HTTP origin gates both vault pages without issuing vault, source or trash requests', { timeout: 60000 }, async t => {
  const f = await fixture(t, false)
  const original = await f.addSource('http-original.bin', randomBytes(73))
  const insecure = { secure: false, subtle: false, importKey: false }
  await assertBlocked(f, original, chinese, insecure)
  await assertBlocked(f, original, english, { ...insecure, locale: 'en' })
  const { page, context } = await f.openPage()
  try {
    await page.goto(f.origin.replace(hostname, 'localhost') + vaultPage)
    assert.deepEqual(await webCryptoState(page), { hostname: 'localhost', secure: true, subtle: true, importKey: true })
  } finally { await context.close() }
})

test('HTTPS with missing or incomplete WebCrypto gates both vault pages', { timeout: 60000 }, async t => {
  const f = await fixture(t, true)
  const original = await f.addSource('https-crypto-unavailable.bin', randomBytes(79))
  await assertBlocked(f, original, chinese, { secure: true, subtle: false, importKey: false, crypto: 'missing' })
  await assertBlocked(f, original, english, { secure: true, subtle: true, importKey: false, crypto: 'partial', locale: 'en' })
})

test('HTTPS notices WebCrypto disappearing while the initial vault request is in flight', { timeout: 60000 }, async t => {
  const f = await fixture(t, true)
  const created = await f.vault.createOuter(String(randomInt(100000, 1000000)))
  created.layer.lock()
  const { page, context, pageErrors } = await f.openPage({ fixtureSession: true })
  const releaseRoot = Promise.withResolvers()
  let rootPaused = false
  const vaultTraffic = []
  const isRootRead = request => new URL(request.url()).pathname === vaultPath && request.method() === 'POST' &&
    request.postDataJSON()?.op === 'get' && request.postDataJSON()?.id === 'root'
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === vaultPath) {
      const input = request.postDataJSON()
      vaultTraffic.push({ op: input?.op, id: input?.id })
    } else if (path.startsWith('/v1/actions/private-vault.')) vaultTraffic.push({ path })
  })
  await page.route('**' + vaultPath, async route => {
    if (!rootPaused && isRootRead(route.request())) {
      rootPaused = true
      await releaseRoot.promise
    }
    await route.continue()
  })
  try {
    const sent = page.waitForRequest(isRootRead)
    const received = page.waitForResponse(response => isRootRead(response.request()))
    await page.goto(f.origin + vaultPage, { waitUntil: 'commit' })
    await sent
    assert.deepEqual(await webCryptoState(page), { hostname, secure: true, subtle: true, importKey: true })
    await page.evaluate(() => {
      function trackCredentials() {
        if (document.querySelector('.vault-page form, .vault-page input[type=password]')) {
          window.__fixtureSawVaultCredentials = true
        }
      }
      trackCredentials()
      new MutationObserver(trackCredentials).observe(document.body, { childList: true, subtree: true })
      Object.defineProperty(window.crypto, 'subtle', { value: undefined })
    })
    assert.equal(rootPaused, true)
    releaseRoot.resolve()
    const inspection = await received
    assert.equal(inspection.status(), 200)
    const encrypted = await inspection.json()
    assert.equal(typeof encrypted.data, 'string')
    assert.equal(typeof encrypted.version, 'string')
    assert.deepEqual(await webCryptoState(page), { hostname, secure: true, subtle: false, importKey: false })
    const main = page.getByRole('main')
    await exact(main, chinese.crypto).waitFor()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await assertNoCredentials(main, chinese)
    assert.equal(await page.evaluate(() => Boolean(window.__fixtureSawVaultCredentials)), false)
    assert.deepEqual(vaultTraffic, [{ op: 'get', id: 'root' }])
    assert.deepEqual(pageErrors, [])
  } finally {
    releaseRoot.resolve()
    await context.close()
  }
})

test('HTTPS with native WebCrypto preserves vault encryption, download and transfer authorization', { timeout: 90000 }, async t => {
  const f = await fixture(t, true)
  const allowed = await f.addSource('https-approved.bin', randomBytes(87))
  const denied = await f.addSource('https-revoked.bin', randomBytes(91))

  const { page, context, pageErrors } = await f.openPage()
  const requests = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === vaultPath && request.method() === 'POST') requests.push(request.postDataJSON())
  })
  await page.goto(f.origin + vaultPage)
  assert.deepEqual(await webCryptoState(page), { hostname, secure: true, subtle: true, importKey: true })
  const main = page.getByRole('main')
  await main.getByLabel('用户名', { exact: true }).fill(f.userLogin.username)
  await main.getByLabel('密码', { exact: true }).fill(f.userLogin.password)
  const login = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/identity/login')
  await role(main, 'button', '登录').click()
  assert.equal((await login).status(), 200)
  assert.equal((await context.cookies(f.origin)).find(cookie => cookie.name === '__Host-cordiss-session')?.secure, true)

  const pin = String(randomInt(100000, 1000000))
  async function enterPin(value) {
    for (const digit of value) await role(main, 'button', digit).click()
  }
  await enterPin(pin + pin)
  await role(main, 'button', '创建空间').click()
  await role(main, 'heading', '保存恢复码').waitFor()
  await role(main, 'button', '已保存').click()
  await exact(main, '没有文件').waitFor()
  await role(page.getByRole('banner'), 'button', '锁定').click()
  await enterPin(pin)
  await role(main, 'button', '解锁').click()
  await exact(main, '没有文件').waitFor()

  const fileName = 'secure-vault-upload.bin'
  const bytes = randomBytes(257)
  await main.locator('input[type=file]').setInputFiles({ name: fileName, mimeType: 'application/octet-stream', buffer: bytes })
  await role(main, 'button', fileName).click({ button: 'right' })
  const fileMenu = role(page, 'dialog', '文件操作')
  const download = page.waitForEvent('download')
  await role(fileMenu, 'button', '下载').click()
  const saved = await download
  assert.equal(saved.suggestedFilename(), fileName)
  assert.deepEqual(await readFile(await saved.path()), bytes)
  const staged = requests.filter(input => input.op === 'stage').map(input => input.data)
  assert.ok(staged.length > 0)
  assert.ok(staged.every(data => typeof data === 'string' && !Buffer.from(data, 'base64url').includes(bytes)),
    'the plaintext bytes are absent from staged objects')
  assert.ok(requests.every(input => !JSON.stringify(input).includes(fileName)))

  async function move(original) {
    const dialog = await openMove(page, f, original.entry, chinese)
    await dialog.locator('input[name=password]').fill(pin)
    const settled = page.waitForResponse(response => new URL(response.url()).pathname === f.trashPath(original.entry))
    await role(dialog, 'button', '解锁并移动').click()
    return { dialog, response: await settled }
  }
  const passed = await move(allowed)
  assert.equal(passed.response.status(), 201)
  assert.equal((await passed.response.json()).id, allowed.entry.id)
  await exact(passed.dialog, '已移入私密空间，原件已移入回收站。').waitFor()
  assert.deepEqual((await f.trash()).map(item => item.id), [allowed.entry.id])
  assert.equal((await f.call(f.sourcePath(allowed.entry), {}, 404)).status, 404)
  await role(passed.dialog, 'button', '关闭').click()
  const layer = await f.vault.unlockOuter(pin)
  try {
    const moved = (await layer.list()).find(item => item.name === allowed.entry.name)
    assert.ok(moved)
    const movedContent = new Response(await layer.download(moved.id))
    assert.equal(digest(Buffer.from(await movedContent.arrayBuffer())), allowed.hash)
  } finally { layer.lock() }

  // Browser preflight has finished before this interception. Forward the same request
  // to the production route only after the temporary SQLite permission is revoked.
  await page.route('**' + f.trashPath(denied.entry), async route => {
    f.revokeVault()
    await route.continue()
  }, { times: 1 })
  const refused = await move(denied)
  assert.equal(refused.response.status(), 403)
  assert.deepEqual(await refused.response.json(), { error: 'forbidden' })
  await exact(refused.dialog, '加密副本已保存，但原件未移入回收站。').waitFor()
  assert.equal(await f.originalHash(denied.entry), denied.hash)
  assert.deepEqual((await f.trash()).map(item => item.id), [allowed.entry.id])
  assert.deepEqual(pageErrors, [])
})
