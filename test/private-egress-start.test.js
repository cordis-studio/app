import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

async function listen(t, handler, onConnect) {
  const server = createServer(handler)
  if (onConnect) server.on('connect', onConnect)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  return server.address().port
}

async function run(launcher, environment) {
  const child = spawn(process.execPath, [launcher], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', value => { stdout += value })
  child.stderr.setEncoding('utf8').on('data', value => { stderr += value })
  const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(8_000) })
  return { code, signal, stdout, stderr, pid: child.pid }
}

test('private egress pins its gateway, scopes child credentials and fails closed on unsafe input', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-private-egress-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'scripts'))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  const launcher = join(root, 'scripts', 'start-private-egress.mjs')
  await copyFile(new URL('../scripts/start-private-egress.mjs', import.meta.url), launcher)
  await copyFile(new URL('../scripts/private-egress-guard.mjs', import.meta.url), join(root, 'scripts', 'private-egress-guard.mjs'))
  await copyFile(new URL('./fixtures/private-egress-fixture.mjs', import.meta.url), join(root, 'src', 'main.js'))
  const username = 'g-' + randomBytes(12).toString('hex')
  const password = randomBytes(32).toString('base64url')
  const expectedAuthorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  const reservation = createTcpServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const gatewayPort = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const localPort = await listen(t, (_request, response) => response.end('direct loopback'))
  const credentialFile = join(root, 'credential.json')
  await writeFile(credentialFile, JSON.stringify({ username, password }), { mode: 0o600 })
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: root,
    CORDISS_PROXY_ENGINE: '/synthetic/mihomo', CORDISS_PROXY_BIND_HOST: '127.0.0.1',
    CORDISS_PROXY_BIND_PORT: String(gatewayPort), CORDISS_PROXY_GATEWAY_URL: `https://127.0.0.1:${gatewayPort}`,
    CORDISS_PROXY_SUBSCRIPTION_ORIGIN: 'https://cordiss.fixture.invalid',
    CORDISS_INTERNAL_EGRESS_FILE: credentialFile, CORDISS_EGRESS_NO_PROXY: 'nas.fixture.invalid',
    HTTP_PROXY: 'http://ignored.invalid:8000', HTTPS_PROXY: 'http://ignored.invalid:8000',
    http_proxy: 'http://ignored.invalid:8000', https_proxy: 'http://ignored.invalid:8000',
    ALL_PROXY: 'http://ignored.invalid:8000', all_proxy: 'http://ignored.invalid:8000',
    NO_PROXY: 'existing.fixture.invalid', no_proxy: 'other.fixture.invalid',
    FIXTURE_LOCAL: `http://127.0.0.1:${localPort}/local`,
    FIXTURE_AUTH_HASH: createHash('sha256').update(expectedAuthorization).digest('hex'),
  }
  const result = await run(launcher, env)
  assert.equal(result.code, 0, result.stderr)
  const app = JSON.parse(result.stdout)
  assert.notEqual(app.pid, result.pid)
  assert.equal(app.proxyHost, '127.0.0.1')
  assert.notEqual(app.proxyPort, gatewayPort)
  assert.equal(app.sameProxy, true)
  assert.equal(app.environmentProxy, '1')
  assert.equal(app.subscriptionMode, 'loopback')
  assert.equal(app.lowercaseGone, true)
  assert.equal(app.privateFileGone, true)
  assert.equal(app.temporaryCredential, true)
  assert.equal(app.trueCredentialAtGateway, true)
  assert.equal(app.httpCredentialAtGateway, true)
  assert.equal(app.listening, true)
  for (const host of ['localhost', '127.0.0.1', '::1', '[::1]', 'nas.fixture.invalid', 'existing.fixture.invalid', 'other.fixture.invalid']) {
    assert(app.noProxy.includes(host))
  }
  assert.equal(app.viaProxy, 'through synthetic gateway')
  assert.equal(app.viaHttp, 'through HTTP gateway')
  assert.equal(app.local, 'direct loopback')
  assert.equal(app.observedTarget, 'egress.fixture.invalid:80')
  assert(!result.stdout.includes(password) && !result.stderr.includes(password))

  const symbolic = join(root, 'link.json')
  await symlink(credentialFile, symbolic)
  const invalid = [
    { CORDISS_INTERNAL_EGRESS_FILE: join(root, 'missing') },
    { CORDISS_INTERNAL_EGRESS_FILE: symbolic },
    { CORDISS_PROXY_BIND_HOST: '0.0.0.0' },
    { CORDISS_PROXY_BIND_PORT: '80' },
    { CORDISS_PROXY_ENGINE: 'relative-engine' },
    { CORDISS_PROXY_GATEWAY_URL: 'http://outside.fixture.invalid:8000' },
    { CORDISS_PROXY_GATEWAY_URL: `https://127.0.0.1:${gatewayPort + 1}` },
    { CORDISS_PROXY_SUBSCRIPTION_ORIGIN: 'http://outside.fixture.invalid' },
    { CORDISS_PROXY_TLS_CERT_FILE: '/synthetic/cert' },
    { CORDISS_EGRESS_NO_PROXY: '*' },
    { NO_PROXY: 'localhost, 127.0.0.1' },
    { NODE_DEBUG: 'http' },
    { NODE_OPTIONS: '--trace-warnings' },
    { DEBUG: '*' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  ]
  for (const override of invalid) {
    const failed = await run(launcher, { ...env, ...override })
    assert.equal(failed.code, 1)
    assert.equal(failed.stdout, '')
    assert.match(failed.stderr, /Private egress setup failed\./)
    assert(!failed.stderr.includes(password) && !failed.stderr.includes(username))
  }
  await chmod(credentialFile, 0o644)
  assert.equal((await run(launcher, env)).code, 1)
  await chmod(credentialFile, 0o600)
  for (const body of [
    '{', JSON.stringify({ username }), JSON.stringify({ username, password, extra: true }),
    JSON.stringify({ username: 'bad:name', password }), JSON.stringify({ username, password: 'bad' }),
  ]) {
    await writeFile(credentialFile, body)
    const failed = await run(launcher, env)
    assert.equal(failed.code, 1)
    assert.equal(failed.stdout, '')
    assert(!failed.stderr.includes(password) && !failed.stderr.includes(username))
  }
  await writeFile(credentialFile, JSON.stringify({ username, password }))
  const intercepted = []
  const squatter = createTcpServer(socket => {
    socket.on('data', bytes => { intercepted.push(bytes); socket.end('HTTP/1.1 200 OK\r\n\r\n') })
  })
  squatter.listen(0, '127.0.0.1')
  await once(squatter, 'listening')
  const occupied = squatter.address().port
  const blocked = await run(launcher, { ...env, CORDISS_PROXY_BIND_PORT: String(occupied),
    CORDISS_PROXY_GATEWAY_URL: `https://127.0.0.1:${occupied}` })
  await new Promise(resolve => squatter.close(resolve))
  assert.equal(blocked.code, 0, blocked.stderr)
  const blockedApp = JSON.parse(blocked.stdout)
  assert.equal(blockedApp.listening, false)
  assert.equal(blockedApp.viaProxy, 'blocked')
  assert.equal(blockedApp.viaHttp, 'blocked')
  assert(intercepted.length > 0)
  const wire = Buffer.concat(intercepted).toString('latin1')
  assert(!wire.includes(username) && !wire.includes(password) && !wire.includes(expectedAuthorization))
})
