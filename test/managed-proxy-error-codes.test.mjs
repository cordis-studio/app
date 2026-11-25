import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

test('managed recovery, shutdown, and protected-field errors reach callers as bounded status codes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-managed-errors-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(directory, { recursive: true, force: true }) })
  let root = { version: 1, upstreams: [{ id: 'managed', managed: true, enabled: true, provider: 'cli-proxy',
    baseUrl: 'https://127.0.0.1:8443/v1/', managementUrl: 'https://127.0.0.1:8443/v8/management/',
    credential: 'synthetic-api', managementCredential: 'synthetic-management', models: [], capabilities: ['chat'] }],
  managedProxy: { sourceId: 'managed', enabled: true }, keys: [], records: [], jobs: [], oauthSessions: [],
  accounts: [], modelScopes: [], modelGroupPolicies: [], totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), value = fn(next); root = next; return value } }
  const failure = code => Object.assign(new Error('internal synthetic details'), { code })
  let egressCode = 'managed_proxy_protected_field'
  const manager = { restore: async () => {}, close: async () => {}, assertReady: () => 'generation',
    enable: async () => { throw failure('managed_proxy_recovery_required') },
    disable: async () => { throw failure('managed_proxy_shutdown_unconfirmed') },
    fetchFor: async () => { throw failure(egressCode) } }
  const routes = new Map(), ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState: state,
    effect: () => {}, route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler),
    respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { dataDirectory: directory, managedProxyFactory: () => manager, fetcher: async () => { throw new Error('unexpected network') } })
  const principal = { id: 'admin', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const invoke = (method, path, input = {}) => routes.get(`${method} ${path}`)({}, { principal, input,
    params: { id: 'managed' }, reauthorize: async () => true, signal: AbortSignal.timeout(1000) })
  let response = await invoke('POST', 'gateway/managed-proxy')
  assert.deepEqual(response, { status: 503, body: { error: 'managed_proxy_recovery_required' } })
  response = await invoke('DELETE', 'gateway/managed-proxy')
  assert.deepEqual(response, { status: 503, body: { error: 'managed_proxy_shutdown_unconfirmed' } })
  response = await invoke('POST', 'gateway/management/:id/request', { method: 'PUT', path: 'config/server', body: {} })
  assert.deepEqual(response, { status: 409, body: { error: 'managed_proxy_protected_field' } })
  egressCode = 'managed_proxy_unavailable'
  response = await invoke('POST', 'gateway/management/:id/request', { method: 'GET', path: 'config' })
  assert.deepEqual(response, { status: 503, body: { error: 'managed_proxy_unavailable' } })
})
