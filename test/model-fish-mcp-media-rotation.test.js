import assert from 'node:assert/strict'
import test from 'node:test'
import { registerFishMcpMedia } from '../plugins/model-services/fish-mcp-media.js'

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const tick = () => new Promise(resolve => setImmediate(resolve))

test('media task remains idempotent after a credential rotates with the same ID', async () => {
  let state = { upstreams: [{ id: 'source', provider: 'fish-mcp', enabled: true, models: ['image-model'],
    fishMcpConnectionId: 'connection', fishWorkspaceId: 'workspace', fishMediaModels: [{ id: 'image-model', kind: 'image', capabilities: ['t2i'] }] }],
    fishMcpAuth: { connections: [{ id: 'connection', grantId: 'grant', status: 'ready' }] },
    keys: [{ id: 'same-key', ownerId: 'alice' }], records: [], jobs: [], fishMediaQuotes: [] }
  const read = () => structuredClone(state)
  const update = fn => { const next = structuredClone(state), result = fn(next); state = next; return result }
  const routes = new Map(), active = new AbortController()
  let reservations = 0, submissions = 0
  const h = { read, update, active, fail, send: (status, body) => ({ status, body }),
    errorPayload: code => ({ error: { code } }), publicError: error => ({ status: error.status ?? 502, body: { error: { code: error.code } } }),
    requireKey(root, value) { if (!['old-token', 'new-token'].includes(value)) fail(401, 'invalid_api_key'); return root.keys[0] },
    isActiveUser: () => true, modelAllowed: () => true, sourceAllowed: () => true, sourceSupports: () => true,
    resolveModel: (_root, model) => ({ model }), routingKey: source => source.id,
    reserveRequest(root, _token, options) {
      reservations++
      const id = 'record-' + reservations
      root.records.push({ id, status: 'pending', reservedImages: options.images, reservedVideoSeconds: 0 })
      return { source: root.upstreams[0], recordId: id, keyId: root.keys[0].id, ownerId: 'alice' }
    },
    settleMedia(_root, row) { row.imageUnits = row.reservedImages; row.reservedImages = 0 }, ledger: () => ({}), asUnknown() {},
    fishMcpAuth: { token: async () => 'synthetic-upstream-token' },
    openFishClient: async () => ({ async callTool({ name }) {
      if (name === 'estimate_image_generation') return { structuredContent: { credits: 1, pricing_version: 'v1', can_generate: true,
        summary: { model_id: 'image-model', workspace_id: 'workspace', parameters: {} } } }
      if (name === 'generate_image') { submissions++; return { structuredContent: { generation_id: 'synthetic-generation' } } }
      throw new Error('unexpected tool')
    }, async close() {} }), fetcher: async () => { throw new Error('unexpected fetch') } }
  registerFishMcpMedia({ route: (path, _options, handler) => routes.set(path, handler) }, h)
  const estimate = await routes.get('v1/fish-mcp/media/estimates')({ bearerToken: 'old-token' },
    { input: { model: 'image-model', operation: 't2i', prompt: 'test' } })
  assert.equal(estimate.can_generate, true)
  const input = { model: 'image-model', operation: 't2i', prompt: 'test', quote_id: estimate.quote_id, idempotency_key: 'request-unique-0001' }
  const first = await routes.get('v1/fish-mcp/media/tasks')({ bearerToken: 'old-token' }, { input })
  assert.equal(first.status, 202)
  await tick(); await tick()
  const repeated = await routes.get('v1/fish-mcp/media/tasks')({ bearerToken: 'new-token' }, { input })
  assert.equal(repeated.status, 200); assert.equal(repeated.body.id, first.body.id)
  assert.equal(reservations, 1); assert.equal(submissions, 1)
  const conflict = await routes.get('v1/fish-mcp/media/tasks')({ bearerToken: 'new-token' }, { input: { ...input, prompt: 'changed' } })
  assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'idempotency_conflict')
  update(root => { delete root.jobs[0].upstreamIdempotency })
  const uncertain = await routes.get('v1/fish-mcp/media/tasks')({ bearerToken: 'new-token' },
    { input: { ...input, idempotency_key: 'request-unique-0002' } })
  assert.equal(uncertain.status, 409); assert.equal(uncertain.body.error.code, 'idempotency_unconfirmed')
  assert.equal(reservations, 1); assert.equal(submissions, 1)
})
