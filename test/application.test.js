import { originCookieName } from '../plugins/identity/src/origins.js'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const identityPath = '/v1/plugins/identity'
const actionPath = '/v1/actions'
const cli = fileURLToPath(new URL('../packages/ai-client/bin/cordiss.mjs', import.meta.url))

async function callCli(origin, apiKey, dataDirectory, ...args) {
  const env = {
    ...process.env,
    CORDISS_API_KEY: apiKey,
    CORDISS_BASE_URL: origin,
    XDG_CONFIG_HOME: dataDirectory,
  }
  delete env.CORDISS_CONFIG
  const child = spawn(process.execPath, [cli, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    signal: AbortSignal.timeout(5000),
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const [code] = await once(child, 'close')
  assert.ok(!stdout.includes(apiKey) && !stderr.includes(apiKey), 'The CLI output must not contain the API key')
  return { code, stdout, stderr }
}

test('runs identity, files, vault, device and API key actions in the same application', { timeout: 15_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'c-app-'))
  let application
  t.after(async () => {
    try {
      await application?.close()
    } finally {
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })

  const username = 'fixture-admin'
  const password = randomBytes(24).toString('base64url')
  const identityStore = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let administrator
  try {
    administrator = await identityStore.bootstrapAdministrator({ username, password, permissions: administratorPermissions })
  } finally {
    identityStore.close()
  }
  application = await startApplication({
    port: 0,
    dataDirectory,
    device: { docker: { socketPath: join(dataDirectory, 'absent-engine.sock'), requestTimeoutMs: 1000 } },
    exampleMessage: 'CordisS composition fixture',
    plugins: [],
    pluginHmr: true,
  })
  assert.equal(application.address.address, '127.0.0.1')
  const origin = `http://127.0.0.1:${application.address.port}`
  const differentOrigin = `http://localhost:${application.address.port}`
  const request = (path, options) => fetch(origin + path, { ...options, signal: AbortSignal.timeout(5000) })

  const guest = await request(identityPath + '/me')
  assert.equal(guest.status, 200)
  assert.deepEqual(await guest.json(), { principal: null })
  const loginBody = JSON.stringify({ username, password })
  const loginHeaders = { 'Content-Type': 'application/json' }
  const rejectedLogin = await request(identityPath + '/login', {
    method: 'POST', headers: { ...loginHeaders, Origin: differentOrigin }, body: loginBody,
  })
  assert.equal(rejectedLogin.status, 403)
  assert.deepEqual(await rejectedLogin.json(), { error: 'origin_forbidden' })
  assert.ok(!rejectedLogin.headers.has('set-cookie'))
  const login = await request(identityPath + '/login', {
    method: 'POST', headers: { ...loginHeaders, Origin: origin }, body: loginBody,
  })
  assert.equal(login.status, 200, 'An administrator initialized in SQLite can sign in at the exact origin')
  const { principal } = await login.json()
  assert.equal(principal.id, administrator.id)
  assert.equal(principal.credential.kind, 'session')
  const cookie = login.headers.get('set-cookie')
  assert.ok(cookie?.startsWith(originCookieName(origin, 'session') + '=') && cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict'),
    'Loopback login must set a host-bound HttpOnly session cookie')
  const session = cookie.split(';', 1)[0]
  const browser = (path, { method = 'GET', input, headers = {}, body } = {}) => {
    if (input !== undefined) {
      body = JSON.stringify(input)
      headers = { 'Content-Type': 'application/json', ...headers }
    }
    return request(path, { method, body, headers: { Cookie: session, Origin: origin, ...headers } })
  }

  const developmentPath = '/v1/plugins/development/connection'
  assert.equal((await request(developmentPath)).status, 401)
  assert.equal((await request('/_cordiss/dev/plugins')).status, 401)
  const development = await browser(developmentPath)
  assert.equal(development.status, 200)
  assert.equal(development.headers.get('cache-control'), 'no-store')
  const { token: developmentToken } = await development.json()
  assert.equal(typeof developmentToken, 'string')
  assert.equal(developmentToken.length, 43)
  const stream = await request('/_cordiss/dev/plugins', {
    headers: { Authorization: 'Bearer ' + developmentToken },
  })
  assert.equal(stream.status, 200)
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/)
  await stream.body.cancel()
  const invoke = (id, input = {}, headers) => browser(actionPath + '/' + id, { method: 'POST', input: { input }, headers })
  const current = await browser(identityPath + '/me')
  assert.equal(current.status, 200)
  assert.equal((await current.json()).principal.id, administrator.id)

  const otherNamespace = '/v1/plugins/storage/user/' + randomUUID()
  const denied = await browser(otherNamespace + '/entries')
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { error: 'forbidden' })

  const storagePath = '/v1/plugins/storage/user/' + administrator.id
  const home = await browser(storagePath + '/entries')
  assert.equal(home.status, 200)
  const homeEntries = await home.json()
  assert.equal(homeEntries.length, 5)
  assert.deepEqual(new Set(homeEntries.map(({ name }) => name)), new Set(['图库', '音乐', '文档', '视频', '下载']))
  assert.ok(homeEntries.every(entry => entry.kind === 'directory' && entry.parentId === null))
  const directory = await browser(storagePath + '/entries', {
    method: 'POST', input: { parentId: null, name: 'Fixture directory' },
  })
  assert.equal(directory.status, 201)
  const folder = await directory.json()
  assert.equal(folder.kind, 'directory')
  const bytes = new Uint8Array([0, 37, 255, 10])
  const upload = await browser(storagePath + '/files?' + new URLSearchParams({
    parentId: folder.id, name: 'Fixture.bin',
  }), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Size': String(bytes.length) },
    body: bytes,
  })
  assert.equal(upload.status, 201)
  const file = await upload.json()
  assert.equal(file.size, bytes.length)
  const list = await browser(storagePath + '/entries?' + new URLSearchParams({ parentId: folder.id }))
  assert.equal(list.status, 200)
  assert.deepEqual((await list.json()).map(({ id, name }) => ({ id, name })), [{ id: file.id, name: 'Fixture.bin' }])
  const download = await browser(storagePath + '/entries/' + file.id + '/content')
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.equal(download.headers.get('cache-control'), 'no-store')
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes)

  const vault = await browser('/v1/plugins/private-vault/objects', { method: 'POST', input: { op: 'get', id: 'root' } })
  assert.equal(vault.status, 200)
  assert.deepEqual(await vault.json(), { object: null })
  const device = await invoke('device.docker-status')
  assert.equal(device.status, 503)
  assert.deepEqual(await device.json(), { error: 'engine_unavailable' })

  const issued = await invoke('identity.create-key', {
    name: 'Fixture reader', permissions: ['actions:discover', 'example:read'],
  })
  assert.equal(issued.status, 200)
  assert.equal(issued.headers.get('cache-control'), 'no-store')
  const { result: key } = await issued.json()
  assert.ok(key && typeof key.token === 'string' && key.token.length > 20, 'Issue a one-time API key')
  assert.ok(typeof key.key?.id === 'string', 'Issue non-secret key metadata for revocation')
  const bearer = { Authorization: 'Bearer ' + key.token }
  const discovery = await request(actionPath, { headers: bearer })
  assert.equal(discovery.status, 200)
  assert.deepEqual((await discovery.json()).actions.map(({ id }) => id), ['example.hello'])
  const run = await callCli(origin, key.token, dataDirectory, 'actions', 'run', 'example.hello')
  assert.equal(run.code, 0, 'The real CLI runs the authorized action')
  assert.ok(run.stderr.length === 0, 'A successful CLI invocation does not write to stderr')
  assert.deepEqual(JSON.parse(run.stdout), { ok: true, data: { message: 'CordisS composition fixture' } })

  const entered = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  let writes = 0
  const empty = { type: 'object', additionalProperties: false }
  const unmount = await application.host.mountPlugin('integration-probe', {
    inject: ['platformActions'],
    apply(ctx) {
      ctx.platformActions.register('queued', {
        title: 'Fixture queued write',
        description: 'Check that a queued operation can only write with current authorization.',
        permission: 'example:read',
        readOnly: false,
        exposeToAi: true,
        inputSchema: empty,
        outputSchema: { ...empty, properties: { approved: { type: 'boolean' } }, required: ['approved'] },
      }, async ({ reauthorize }) => {
        entered.resolve()
        await proceed.promise
        const approved = await reauthorize()
        if (approved) writes += 1
        return { approved }
      })
    },
  })
  const queued = request(actionPath + '/integration-probe.queued', {
    method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: '{"input":{}}',
  })
  try {
    await Promise.race([
      entered.promise,
      queued.then(response => assert.fail(`The queued action did not enter its handler (status ${response.status})`)),
    ])
    const revoked = await invoke('identity.revoke-key', { id: key.key.id })
    assert.equal(revoked.status, 200)
    assert.ok(Number.isSafeInteger((await revoked.json()).result.revokedAt))
    proceed.resolve()
    const finished = await queued
    assert.equal(finished.status, 200)
    assert.deepEqual(await finished.json(), { result: { approved: false } })
    assert.equal(writes, 0)
    const deniedDiscovery = await request(actionPath, { headers: bearer })
    assert.equal(deniedDiscovery.status, 401)
    const retry = await callCli(origin, key.token, dataDirectory, 'actions', 'run', 'example.hello')
    assert.equal(retry.code, 3, 'The real CLI rejects the revoked key')
    assert.equal(JSON.parse(retry.stderr).error.code, 'authentication_required')
    assert.ok(retry.stdout.length === 0)
  } finally {
    proceed.resolve()
    await queued.catch(() => {})
    await unmount()
  }

  const rejectedLogout = await browser(identityPath + '/logout', {
    method: 'POST', headers: { Origin: differentOrigin },
  })
  assert.equal(rejectedLogout.status, 403)
  const logout = await browser(identityPath + '/logout', { method: 'POST' })
  assert.equal(logout.status, 200)
  assert.ok(logout.headers.get('set-cookie')?.includes('Max-Age=0'), 'Logout clears the session cookie')
  assert.deepEqual(await logout.json(), { ok: true })
  const afterLogout = await browser(identityPath + '/me')
  assert.deepEqual(await afterLogout.json(), { principal: null })
  assert.equal((await browser(storagePath + '/entries')).status, 401)
})
