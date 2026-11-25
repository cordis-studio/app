import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

const token = 'cgk_' + 'r'.repeat(43)
test('managed readiness is checked before reservations; later failures stay uncertain', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-ready-fixture-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(dir, { recursive: true, force: true }) })
  const managed = { id: 'managed', name: 'managed', managed: true, enabled: true, provider: 'cli-proxy',
    baseUrl: 'https://127.0.0.1:8443/v1/', credential: 'synthetic', models: ['m'], capabilities: ['chat'] }
  const ordinary = { id: 'ordinary', name: 'ordinary', enabled: true, provider: 'openai-compatible',
    baseUrl: 'https://ordinary.example.invalid/v1/', credential: 'synthetic-ordinary', models: ['m'], capabilities: ['chat'] }
  let root = { version: 1, upstreams: [managed, ordinary], managedProxy: { sourceId: 'managed', enabled: true },
    keys: [{ id: 'old', ownerId: null, name: 'old', enabled: true, models: ['m'], quotaTokens: 20000,
      digest: createHash('sha256').update(token).digest('hex'), usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
    records: [], jobs: [], oauthSessions: [], modelScopes: [], accounts: [], legacyModelSnapshot: { managed: ['m'], ordinary: ['m'] },
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const draft = structuredClone(root), out = fn(draft); root = draft; return out } }
  let mode = 'unavailable', managedCalls = 0, ordinaryCalls = 0, readyCalls = 0
  const manager = { restore: async () => {}, close: async () => {},
    assertReady(source, draft) {
      readyCalls++; assert.equal(draft.upstreams.find(item => item.id === source.id), source)
      if (mode === 'unavailable') throw new Error('not ready')
      if (mode === 'missing-generation') return undefined
      return 'generation-1'
    },
    async fetchFor() { managedCalls++; throw new Error('outcome unknown') } }
  const routes = new Map(), ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState: state, effect: () => {},
    route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler), respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { dataDirectory: dir, managedProxyFactory: () => manager,
    fetcher: async () => { ordinaryCalls++; return Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) } })
  await routes.get('GET v1/models')({ bearerToken: token }, {})
  const before = structuredClone(root)
  const chat = model => routes.get('POST v1/chat/completions')({ bearerToken: token }, { input: {
    model, messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1 }, signal: AbortSignal.timeout(1000) })
  for (const selected of ['unavailable', 'missing-generation']) {
    mode = selected; assert.equal((await chat('cordiss:managed:m')).status, 503)
    assert.deepEqual(root, before); assert.equal(managedCalls, 0); assert.equal(ordinaryCalls, 0)
  }
  const checksBeforeDenied = readyCalls
  assert.equal((await chat('not-allowed')).status, 403)
  assert.equal(readyCalls, checksBeforeDenied)
  mode = 'ready'
  assert.equal((await chat('cordiss:managed:m')).status, 502)
  assert.equal(managedCalls, 1); assert.equal(root.records.at(-1).status, 'unknown'); assert(root.keys[0].reservedTokens > 0)
  assert.equal((await chat('cordiss:ordinary:m')).usage.total_tokens, 2)
  assert.equal(ordinaryCalls, 1); assert.deepEqual(root.keys[0].models, ['m'])
})
