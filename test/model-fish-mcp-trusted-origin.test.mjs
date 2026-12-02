import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

function fixture() {
  const root = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [], keys: [], records: [], totals: {}, accounts: [], jobs: [], oauthSessions: [],
    modelScopes: [], modelGroupPolicies: [] }
  const routes = new Map(), registrations = []
  const ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, { options, handler }),
    effect: () => {}, respond: (status, body) => ({ status, body }),
    pluginState: { read: () => structuredClone(root), update: fn => fn(root) } }
  registerModelGateway(ctx, { fetcher: async (url, options) => {
    assert.equal(url, 'https://api.fish.audio/oauth/register')
    assert.equal(options.redirect, 'error')
    registrations.push(JSON.parse(options.body))
    return Response.json({ client_id: 'synthetic-client' })
  } })
  const principal = { id: 'synthetic-admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const start = (mode, trustedOrigin, headers = {}, changes = {}, path = mode === 'manual' ? 'manual' : 'start') =>
    routes.get(`POST gateway/fish-mcp/authorize/${path}`).handler({ headers }, {
    input: { mode }, principal, trustedTransport: 'https', reauthorize: async () => true, signal: AbortSignal.timeout(2000),
    ...(trustedOrigin === undefined ? {} : { trustedOrigin }), ...changes,
  })
  return { start, registrations, routes }
}

test('automatic authorization uses only the trusted listener origin', async () => {
  const f = fixture()
  assert.equal(f.routes.get('POST gateway/fish-mcp/authorize/start').options.requireHttps, true)
  assert.equal(f.routes.get('POST gateway/fish-mcp/authorize/start').options.allowLoopbackHttp, true)
  assert.equal(f.routes.get('POST gateway/fish-mcp/authorize/finish').options.requireHttps, true)
  assert.equal(f.routes.get('POST gateway/fish-mcp/authorize/finish').options.allowLoopbackHttp, true)
  assert.equal(f.routes.get('GET gateway/fish-mcp/callback').options.requireHttps, true)
  assert.equal(f.routes.get('GET gateway/fish-mcp/callback').options.allowLoopbackHttp, true)
  assert.notEqual(f.routes.get('POST gateway/fish-mcp/authorize/manual').options.requireHttps, true)
  const spoof = { origin: 'https://forged.example', host: 'forged.example',
    'x-forwarded-proto': 'https', 'x-forwarded-host': 'forged.example' }
  for (const origin of [undefined, 'http://192.168.10.2:3000', 'http://127.0.0.1:3000', 'https://user@secure.example', 'https://secure.example/path']) {
    const result = await f.start('automatic', origin, spoof)
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'invalid_origin')
  }
  assert.equal(f.registrations.length, 0)
  const trusted = await f.start('automatic', 'https://secure.example', spoof)
  assert.equal(trusted.redirectUri, 'https://secure.example/v1/plugins/model-services/gateway/fish-mcp/callback')
  assert.deepEqual(f.registrations[0].redirect_uris, [trusted.redirectUri])
  assert(!trusted.redirectUri.includes('forged.example'))
})

test('manual authorization remains available on HTTP and cannot start automatic mode', async () => {
  const f = fixture()
  const manual = await f.start('manual', 'http://192.168.10.2:3000', { origin: 'https://forged.example' })
  assert.equal(manual.redirectUri, 'http://127.0.0.1:14573/fish-mcp/callback')
  const absent = await f.start('manual', undefined, { origin: 'https://forged.example' })
  assert.equal(absent.redirectUri, manual.redirectUri)
  const local = await f.start('manual', 'http://127.0.0.1:3000', { origin: 'https://forged.example' })
  assert.equal(local.redirectUri, manual.redirectUri)
  const bypass = await f.start('automatic', 'https://secure.example', {}, {}, 'manual')
  assert.equal(bypass.status, 400); assert.equal(bypass.body.error, 'invalid_input')
  assert.equal(f.registrations.length, 3)
})

test('loopback automatic mode requires the host development transport, not a loopback hostname alone', async () => {
  const f = fixture()
  for (const trustedTransport of [undefined, null, 'http', 'https']) {
    const result = await f.start('automatic', 'http://127.0.0.1:3000', {}, { trustedTransport })
    assert.equal(result.status, 400); assert.equal(result.body.error, 'invalid_origin')
  }
  const forged = await f.start('automatic', 'http://192.168.10.2:3000', {}, { trustedTransport: 'loopback-development' })
  assert.equal(forged.status, 400)
  const local = await f.start('automatic', 'http://127.0.0.1:3000', {}, { trustedTransport: 'loopback-development' })
  assert.equal(local.redirectUri, 'http://127.0.0.1:3000/v1/plugins/model-services/gateway/fish-mcp/callback')
  assert.equal(f.registrations.length, 1)
})

test('trusted transport does not replace administrator authorization', async () => {
  const f = fixture()
  const viewer = { id: 'synthetic-viewer', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read'] }
  const denied = await f.start('automatic', 'https://secure.example', {}, { principal: viewer })
  assert.equal(denied.status, 403)
  const revoked = await f.start('manual', 'http://192.168.10.2:3000', {}, { reauthorize: async () => false })
  assert.equal(revoked.status, 403)
  assert.equal(f.registrations.length, 0)
})

test('manual completion cannot consume an automatic authorization flow', async () => {
  const f = fixture()
  const started = await f.start('automatic', 'https://secure.example')
  const state = new URL(started.authorizationUrl).searchParams.get('state')
  const handler = f.routes.get('POST gateway/fish-mcp/authorize/finish-manual').handler
  const principal = { id: 'synthetic-admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const result = await handler({}, { principal, input: { flowId: started.flowId,
    callbackUrl: `${started.redirectUri}?state=${state}&code=synthetic-code` },
    trustedOrigin: 'http://192.168.10.2:3000', trustedTransport: 'http', reauthorize: async () => true })
  assert.equal(result.status, 400); assert.equal(result.body.error, 'invalid_callback')
  const callback = f.routes.get('GET gateway/fish-mcp/callback').handler
  const accepted = await callback({ url: `/v1/plugins/model-services/gateway/fish-mcp/callback?state=${state}&code=synthetic-code` },
    { trustedOrigin: 'https://secure.example', trustedTransport: 'https' })
  assert.equal(accepted.status, 200)
})

test('automatic completion remains bound to the origin that started the flow', async () => {
  const f = fixture()
  const started = await f.start('automatic', 'https://secure.example')
  const handler = f.routes.get('POST gateway/fish-mcp/authorize/finish').handler
  const principal = { id: 'synthetic-admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const context = { principal, input: { flowId: started.flowId }, trustedTransport: 'https', reauthorize: async () => true }
  const other = await handler({}, { ...context, trustedOrigin: 'https://other.example' })
  assert.equal(other.status, 400); assert.equal(other.body.error, 'invalid_callback')
  assert.deepEqual(await handler({}, { ...context, trustedOrigin: 'https://secure.example' }), { status: 'waiting' })
  assert.equal(f.registrations.length, 1)
})

test('the public automatic callback accepts only a trusted HTTPS listener', async () => {
  const f = fixture()
  const started = await f.start('automatic', 'https://secure.example')
  const state = new URL(started.authorizationUrl).searchParams.get('state')
  const request = { url: `/v1/plugins/model-services/gateway/fish-mcp/callback?state=${state}&code=synthetic-code`,
    headers: { origin: 'https://secure.example', 'x-forwarded-proto': 'https' } }
  const callback = f.routes.get('GET gateway/fish-mcp/callback').handler
  for (const trustedOrigin of [undefined, 'http://192.168.10.2:3000', 'http://127.0.0.1:3000']) {
    const result = await callback(request, { trustedOrigin, trustedTransport: 'http' })
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'invalid_callback')
  }
  const otherSecureOrigin = await callback(request, { trustedOrigin: 'https://other.example', trustedTransport: 'https' })
  assert.equal(otherSecureOrigin.status, 400)
  const result = await callback(request, { trustedOrigin: 'https://secure.example', trustedTransport: 'https' })
  assert.equal(result.status, 200)
  assert(!result.body.toString().includes('synthetic-code'))
})

test('loopback callback requires the same explicitly trusted development listener', async () => {
  const f = fixture()
  const started = await f.start('automatic', 'http://127.0.0.1:3000', {}, { trustedTransport: 'loopback-development' })
  const state = new URL(started.authorizationUrl).searchParams.get('state')
  const request = { url: `/v1/plugins/model-services/gateway/fish-mcp/callback?state=${state}&code=synthetic-code` }
  const callback = f.routes.get('GET gateway/fish-mcp/callback').handler
  assert.equal((await callback(request, { trustedOrigin: 'http://127.0.0.1:3000', trustedTransport: 'http' })).status, 400)
  assert.equal((await callback(request, { trustedOrigin: 'http://localhost:3000', trustedTransport: 'loopback-development' })).status, 400)
  assert.equal((await callback(request, { trustedOrigin: 'http://127.0.0.1:3000', trustedTransport: 'loopback-development' })).status, 200)
})

test('the UI capability reflects the host trusted transport', async () => {
  const f = fixture()
  const handler = f.routes.get('GET gateway/overview').handler
  const principal = { id: 'synthetic-admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  for (const [trustedOrigin, trustedTransport, expected] of [
    ['https://secure.example', 'https', true],
    ['https://secure.example', 'http', false],
    ['http://127.0.0.1:3000', 'loopback-development', true],
    ['http://127.0.0.1:3000', 'http', false],
    ['http://192.168.10.2:3000', 'loopback-development', false],
    [undefined, undefined, false],
  ]) {
    const result = await handler({}, { principal, trustedOrigin, trustedTransport })
    assert.equal(result.fishMcpAutomaticAvailable, expected)
  }
})
