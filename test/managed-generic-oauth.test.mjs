import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

async function fixture(t, { managed = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-generic-oauth-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(dir, { recursive: true, force: true }) })
  const source = { id: 'source', ...(managed && { managed: true }), enabled: true, provider: 'cli-proxy',
    baseUrl: 'https://127.0.0.1:8443/v1/', managementUrl: 'https://127.0.0.1:8443/v8/management/',
    credential: 'synthetic-api', managementCredential: 'synthetic-management', models: [], capabilities: ['chat'] }
  let root = { version: 1, upstreams: [source], ...(managed && { managedProxy: { sourceId: source.id, enabled: true } }),
    keys: [], records: [], jobs: [], oauthSessions: [], accounts: [], modelScopes: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), out = fn(next); root = next; return out } }
  const captured = []; let authorized = true, revokeAfter = false, pinned = 0, plain = 0
  const service = async (url, init) => {
    const parsed = new URL(url)
    captured.push({ path: parsed.pathname, webui: parsed.searchParams.getAll('is_webui'), method: init.method, body: init.body })
    if (revokeAfter) authorized = false
    return Response.json({ status: 'ok', url: 'https://example.invalid/authorize', state: 'synthetic-state' })
  }
  const manager = { assertReady: () => 'generation', fetchFor: async (_source, url, init) => { pinned++; return service(url, init) },
    restore: async () => {}, close: async () => {}, disable: async () => {} }
  const routes = new Map(), ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState: state,
    effect: () => {}, route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler), respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { dataDirectory: dir, managedProxyFactory: () => manager,
    fetcher: async (url, init) => { plain++; return service(url, init) } })
  const principal = { id: 'owner', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const call = input => routes.get('POST gateway/management/:id/request')({}, { input, principal, params: { id: 'source' },
    reauthorize: async () => authorized, signal: AbortSignal.timeout(1000) })
  return { call, captured, counts: () => ({ pinned, plain }), revokeAfter: () => { revokeAfter = true } }
}

test('managed generic auth disables the public forwarder for v8 and v0 aliases', async t => {
  const f = await fixture(t)
  const cases = [
    { method: 'GET', path: 'oauth/auth-url', query: { provider: 'plugin-provider', is_webui: 'true' } },
    { method: 'POST', path: 'oauth/auth-url', body: { provider: 'plugin-provider', is_webui: true }, query: { is_webui: 'true' } },
    { method: 'GET', path: 'codex-auth-url', apiVersion: 'v0', query: { is_webui: 'true' } },
    { method: 'GET', path: 'custom-plugin-auth-url', apiVersion: 'v0', query: { is_webui: 'true' } },
  ]
  for (const input of cases) assert.equal((await f.call(input)).status, 200)
  assert.equal(f.captured.length, 4)
  assert(f.captured.every(item => item.webui.length === 1 && item.webui[0] === 'false'))
  assert.equal(JSON.parse(f.captured[1].body).is_webui, true)
  assert.deepEqual(f.counts(), { pinned: 4, plain: 0 })
  const callback = { provider: 'plugin-provider', redirect_url: 'http://localhost:1455/callback?state=synthetic-state&code=synthetic' }
  assert.equal((await f.call({ method: 'POST', path: 'oauth/callback', body: callback })).status, 200)
  assert.deepEqual(JSON.parse(f.captured.at(-1).body), callback)
  assert.deepEqual(f.counts(), { pinned: 5, plain: 0 })
})

test('non-managed generic auth retains the requested mode', async t => {
  const f = await fixture(t, { managed: false })
  assert.equal((await f.call({ method: 'GET', path: 'oauth/auth-url', query: { provider: 'custom', is_webui: true } })).status, 200)
  assert.deepEqual(f.captured[0].webui, ['true']); assert.deepEqual(f.counts(), { pinned: 0, plain: 1 })
})

test('managed generic auth with revoked authorization withholds the result', async t => {
  const f = await fixture(t); f.revokeAfter()
  assert.equal((await f.call({ method: 'GET', path: 'oauth/auth-url', query: { provider: 'custom' } })).status, 403)
  assert.equal(f.captured.length, 1); assert.deepEqual(f.counts(), { pinned: 1, plain: 0 })
})
