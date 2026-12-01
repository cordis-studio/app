import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'
import { modelGroups } from '../plugins/model-services/model-catalog.js'

test('upstream summaries preserve counts without returning large model catalogs or secrets', async () => {
  const models = Array.from({ length: 10000 }, (_, index) => `fixture-image-${index}`)
  const source = { id: 'large', name: 'Large fixture', provider: 'pixai', baseUrl: 'https://api.pixai.art/v2/',
    credential: 'synthetic-private-secret', models, enabled: true, capabilities: ['images'],
    modelCapabilities: Object.fromEntries(models.map(id => [id, ['images']])),
    modelNames: Object.fromEntries(models.map(id => [id, `Synthetic name ${id}`])),
    modelDescriptions: {}, createdAt: '2026-01-01T00:00:00.000Z' }
  let root = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [source, { ...source, id: 'hidden-local', models: ['fixture-image-0'], modelCapabilities: {}, modelNames: {},
      localModelService: true }, { ...source, id: 'disabled', models: [], modelCapabilities: {}, modelNames: {}, enabled: false },
      { ...source, id: 'managed', provider: 'cli-proxy', managed: true, models: [], modelCapabilities: {}, modelNames: {}, enabled: false }],
    managedProxy: { sourceId: 'managed' },
    keys: [], records: [], totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    accounts: [], jobs: [], oauthSessions: [], modelScopes: [], modelGroupPolicies: [] }
  const routes = new Map()
  const ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler), effect: () => {},
    respond: (status, body) => ({ status, body }), pluginState: { read: () => structuredClone(root), update: fn => {
      const next = structuredClone(root), value = fn(next); root = next; return value
    } } }
  registerModelGateway(ctx, { fetcher: async () => { throw new Error('unexpected upstream request') } })
  const principal = { id: 'admin', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read', 'plugins:develop'] }
  const context = { principal, signal: AbortSignal.timeout(5000), reauthorize: async () => true }
  const overview = await routes.get('GET gateway/overview')({}, context)
  assert.equal(overview.upstreamSummaryVersion, 1)
  assert.equal(overview.counts.visibleUpstreams, 2)
  assert.equal(overview.counts.enabledVisibleUpstreams, 1)
  const summary = await routes.get('GET gateway/upstreams-summary')({}, context)
  const full = await routes.get('GET gateway/upstreams')({}, context)
  assert.equal(summary.upstreams.length, full.upstreams.length)
  assert.deepEqual(summary.upstreams[0].modelGroupCounts, modelGroups(source).map(group => ({ category: group.category, count: group.ids.length })))
  assert.equal(Object.hasOwn(summary.upstreams[0], 'models'), false)
  assert.equal(full.upstreams[0].models.length, 10000)
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < Buffer.byteLength(JSON.stringify(full)) / 20)
  assert.equal(JSON.stringify(summary).includes('synthetic-private-secret'), false)
  const detail = await routes.get('GET gateway/upstreams/:id/detail')({}, { ...context, params: { id: 'large' } })
  assert.deepEqual(detail.duplicateModels, ['fixture-image-0'])
  assert.equal(detail.upstreams.length, 1)
  assert.equal(detail.upstreams[0].models.length, 10000)
  const smallDetail = await routes.get('GET gateway/upstreams/:id/detail')({}, { ...context, params: { id: 'disabled' } })
  assert.ok(Buffer.byteLength(JSON.stringify(smallDetail)) < Buffer.byteLength(JSON.stringify(full)) / 100)
  assert.equal((await routes.get('GET gateway/upstreams/:id/detail')({}, { ...context, params: { id: 'missing' } })).status, 404)
  root.upstreams.find(item => item.id === 'managed').enabled = true
  const changed = await routes.get('GET gateway/overview')({}, context)
  assert.equal(changed.counts.visibleUpstreams, 3)
  assert.equal(changed.counts.enabledVisibleUpstreams, 2)
  const forbidden = await routes.get('GET gateway/upstreams-summary')({}, { ...context, principal: { ...principal, permissions: ['device:read'] } })
  assert.equal(forbidden.status, 403)
  const forbiddenDetail = await routes.get('GET gateway/upstreams/:id/detail')({}, { ...context, params: { id: 'large' },
    principal: { ...principal, permissions: ['device:read'] } })
  assert.equal(forbiddenDetail.status, 403)
})
