import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { createModelServicesPlugin } from '../plugins/model-services/dist/backend.mjs'
import { ensureGatewayState } from '../plugins/model-services/gateway.js'

test('inconsistent managed state cannot reach automatic catalog sync or leak a synthetic credential', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-malformed-held-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  let received = 0
  const listener = createServer((_req, response) => { received++; response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}') })
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening')
  const effects = [], cleanup = []
  t.after(async () => { for (const close of cleanup.reverse()) await close?.(); identity.close(); listener.closeAllConnections();
    await new Promise(done => listener.close(done)); await rm(directory, { recursive: true, force: true }) })
  let root = { version: 1, upstreams: [{ id: 'managed', managed: true, enabled: true, provider: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${listener.address().port}/v1/`, credential: 'synthetic-api', models: ['m'], capabilities: ['chat'] }],
  managedProxy: { sourceId: 'managed', enabled: true }, keys: [], records: [],
  totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const pluginState = { read: () => structuredClone(root), update: fn => {
    const draft = structuredClone(root), value = fn(draft); root = draft; return value
  } }
  const ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState,
    effect: fn => effects.push(fn), route: () => {}, respond: (status, body) => ({ status, body }) }
  createModelServicesPlugin({ dataDirectory: directory }).setup(ctx, {})
  const errors = []
  for (const effect of effects) {
    try { const close = effect(); if (typeof close === 'function') cleanup.push(close) }
    catch (error) { errors.push(error) }
  }
  assert(errors.some(error => error.code === 'managed_proxy_state_invalid'))
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(received, 0)
  assert.equal(root.upstreams[0].provider, 'openai-compatible')
})


test('missing, nonboolean, duplicated, or orphaned managed identity fails closed', () => {
  const valid = () => ({ version: 1, upstreams: [{ id: 'managed', managed: true, provider: 'cli-proxy' }],
    managedProxy: { sourceId: 'managed' }, keys: [], records: [], totals: {} })
  for (const corrupt of [
    root => { root.upstreams[0].provider = 'openai-compatible' },
    root => { delete root.upstreams[0].managed },
    root => { root.upstreams[0].managed = 'true'; delete root.managedProxy },
    root => { delete root.managedProxy },
    root => { root.upstreams.push({ ...root.upstreams[0] }) },
    root => { root.managedProxy.sourceId = 'missing' },
  ]) {
    const root = valid(); corrupt(root)
    assert.throws(() => ensureGatewayState(root), { code: 'managed_proxy_state_invalid', status: 503 })
  }
  assert.doesNotThrow(() => ensureGatewayState(valid()))
  assert.doesNotThrow(() => ensureGatewayState({ version: 1, upstreams: [{ id: 'ordinary', provider: 'openai-compatible' }],
    keys: [], records: [], totals: {} }))
})
