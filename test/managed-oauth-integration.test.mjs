import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'
import { createManagedOAuthRelay } from '../plugins/model-services/managed-oauth-relay.js'

function redirect(ticket, state, code = 'synthetic-code') {
  const url = new URL(ticket.redirectUri)
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: url.port, path: `${url.pathname}?state=${state}&code=${code}`,
      headers: { host: url.host }, agent: false }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    req.on('error', reject); req.end()
  })
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-oauth-relay-test-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity.sqlite') })
  const source = { id: 'managed', managed: true, enabled: true, provider: 'cli-proxy', baseUrl: 'https://127.0.0.1:8443/v1/',
    managementUrl: 'https://127.0.0.1:8443/v8/management/', credential: 'synthetic-api', managementCredential: 'synthetic-manager', models: [], capabilities: ['chat'] }
  let root = { version: 1, upstreams: [source], managedProxy: { sourceId: 'managed', enabled: true, port: 8443 },
    keys: [], records: [], jobs: [], oauthSessions: [], accounts: [], modelScopes: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const draft = structuredClone(root), out = fn(draft); root = draft; return out } }
  const specs = { codex: { host: 'localhost', port: 0, path: '/auth/callback' },
    devin: { host: '127.0.0.1', port: 0, path: '/callback' } }
  const realRelay = createManagedOAuthRelay({ callbackSpecs: specs, timeoutMs: 3000 })
  let latestTicket, generation = 'generation-1', ready = true, authorized = true, callbacks = [], starts = 0, generic = 0, deletes = 0
  const relay = { ...realRelay, async reserve(provider, metadata) { const t = await realRelay.reserve(provider, metadata); latestTicket = t; return t } }
  const manager = { restore: async () => {}, close: async () => {}, disable: async () => {},
    assertReady(item, snapshot) {
      assert.equal(item.id, 'managed'); assert.equal(snapshot.managedProxy.sourceId, 'managed')
      if (!ready) throw new Error('not ready')
      return generation
    },
    async fetchFor(item, url, init) {
      assert.equal(item.id, 'managed')
      const requestUrl = new URL(url)
      if (requestUrl.pathname === '/v8/management/oauth/auth-url') {
        starts++; assert.equal(requestUrl.searchParams.get('is_webui'), 'false')
        const provider = requestUrl.searchParams.get('provider'), state = `state-${starts}`
        const target = provider === 'devin' ? 'http://127.0.0.1:8443/callback' : provider === 'codex' ? latestTicket?.redirectUri ?? 'http://localhost:1455/auth/callback' : undefined
        const auth = new URL('https://example.invalid/authorize')
        auth.searchParams.set('state', state)
        if (target) auth.searchParams.set('redirect_uri', target)
        return Response.json({ url: auth.href, state, ...(provider === 'xai' && { flow: 'device', user_code: 'fixture-code', expires_in: 600 }) })
      }
      if (requestUrl.pathname === '/v8/management/oauth/callback') { callbacks.push(JSON.parse(init.body)); return Response.json({ status: 'ok' }) }
      if (requestUrl.pathname === '/v8/management/oauth/session' && init.method === 'DELETE') { deletes++; return Response.json({ status: 'ok' }) }
      if (requestUrl.pathname === '/v8/management/oauth/status') return Response.json({ status: callbacks.length ? 'ok' : 'wait' })
      if (requestUrl.pathname === '/v1/models') return Response.json({ data: [] })
      throw new Error('unexpected fixture URL')
    } }
  const routes = new Map(), ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState: state,
    effect: () => {}, route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler), respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { dataDirectory: dir, managedProxyFactory: () => manager, managedOAuthRelayFactory: () => relay,
    fetcher: async () => { generic++; throw new Error('unexpected generic request') } })
  t.after(async () => { relay.close(); identity.close(); await rm(dir, { recursive: true, force: true }) })
  const principal = { id: 'owner', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const call = (method, path, { input = {}, params = { id: 'managed' }, actor = principal } = {}) =>
    routes.get(`${method} ${path}`)({}, { input, params, principal: actor, reauthorize: async () => authorized, signal: AbortSignal.timeout(2000) })
  return { call, ticket: () => latestTicket, starts: () => starts, callbacks: () => callbacks, deletes: () => deletes, generic: () => generic,
    changeGeneration: () => { generation = 'generation-2' }, setAuthorized: value => { authorized = value }, setReady: value => { ready = value }, root: () => root }
}

test('relay callback requires the initiating authorized manager and is submitted once', async t => {
  const f = await fixture(t)
  const started = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'codex', mode: 'automatic' } })
  assert(started.id, JSON.stringify(started)); assert.equal(f.starts(), 1)
  assert.equal((await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'codex', mode: 'automatic' } })).status, 503)
  assert.equal(await redirect(f.ticket(), 'state-1'), 200)
  assert.deepEqual(f.callbacks(), [])
  const params = { id: 'managed', session: started.id }
  const other = { id: 'other', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  assert.equal((await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params, actor: other })).status, 404)
  assert.equal((await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params })).status, 'ok')
  assert.equal(f.callbacks().length, 1); assert.equal(f.callbacks()[0].provider, 'codex')
  assert.equal((await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params })).status, 'ok')
  assert.equal(f.callbacks().length, 1); assert.equal(f.generic(), 0)
})

test('generation changes and cancellation prevent transfer and release listener', async t => {
  const f = await fixture(t)
  const first = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'codex', mode: 'automatic' } })
  assert.equal(await redirect(f.ticket(), 'state-1'), 200)
  f.changeGeneration()
  const params = { id: 'managed', session: first.id }
  // A fresh generation may start immediately even if the old listener was not consumed.
  const next = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'codex', mode: 'automatic' } })
  assert(next.id)
  assert.equal((await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params })).status, 409)
  assert.deepEqual(f.callbacks(), [])
  assert.equal((await f.call('DELETE', 'gateway/subscriptions/:id/session/:session', { params })).ok, true)
  assert.equal((await f.call('DELETE', 'gateway/subscriptions/:id/session/:session', { params: { id: 'managed', session: next.id } })).ok, true)
  assert.equal(f.deletes(), 1); assert.equal(f.generic(), 0)
})

test('Devin adapts only its expected local redirect; device flows need no listener', async t => {
  const f = await fixture(t)
  const devin = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'devin', mode: 'automatic' } })
  assert(devin.id); assert.equal(new URL(devin.url).searchParams.get('redirect_uri'), f.ticket().redirectUri)
  assert.equal(await redirect(f.ticket(), 'state-1'), 200)
  assert.equal((await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params: { id: 'managed', session: devin.id } })).status, 'ok')
  assert.equal(f.callbacks().length, 1)
  const device = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'xai' } })
  assert.equal(device.flow, 'device'); assert.equal(device.userCode, 'fixture-code'); assert.equal(f.generic(), 0)
})


test('manual and legacy requests do not bind a local callback port', async t => {
  for (const input of [{ provider: 'codex', mode: 'manual' }, { provider: 'codex' }]) {
    const f = await fixture(t)
    const started = await f.call('POST', 'gateway/subscriptions/:id/start', { input })
    assert(started.id, JSON.stringify(started)); assert.equal(f.ticket(), undefined)
    const redirectUri = new URL(started.url).searchParams.get('redirect_uri')
    assert.equal(redirectUri, 'http://localhost:1455/auth/callback')
    const callback = `${redirectUri}?state=state-1&code=synthetic`
    const params = { id: 'managed', session: started.id }
    assert.equal((await f.call('POST', 'gateway/subscriptions/:id/callback/:session', { params, input: { redirectUrl: callback } })).ok, true)
    assert.equal(f.callbacks().length, 1)
    assert.equal((await f.call('POST', 'gateway/subscriptions/:id/callback/:session', { params, input: { redirectUrl: callback } })).status, 409)
  }
})


test('revoked manager cannot submit and its relay is released', async t => {
  const f = await fixture(t)
  const started = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'codex', mode: 'automatic' } })
  assert.equal(await redirect(f.ticket(), 'state-1'), 200)
  f.setAuthorized(false)
  assert.equal((await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params: { id: 'managed', session: started.id } })).status, 403)
  assert.deepEqual(f.callbacks(), [])
  f.setAuthorized(true)
  const retry = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'codex', mode: 'automatic' } })
  assert(retry.id); assert.deepEqual(f.callbacks(), [])
})


test('a 600-second device flow remains available after five minutes', async t => {
  const f = await fixture(t)
  const session = await f.call('POST', 'gateway/subscriptions/:id/start', { input: { provider: 'xai' } })
  assert(session.id); assert.equal(session.flow, 'device')
  const originalNow = Date.now
  try {
    const started = originalNow()
    Date.now = () => started + 6 * 60 * 1000
    const result = await f.call('GET', 'gateway/subscriptions/:id/status/:session', { params: { id: 'managed', session: session.id } })
    assert.equal(result.status, 'wait')
  } finally { Date.now = originalNow }
})
