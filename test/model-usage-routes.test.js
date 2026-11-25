import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

test('paged usage endpoints enforce manager and owner boundaries', async () => {
  let root = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [], upstreams: [{ id: 'source', name: 'Known provider' }],
    keys: [{ id: 'key-a', name: 'Alice key' }, { id: 'key-b', name: 'Bob key' }],
    accounts: [{ userId: 'alice', enabled: true }, { userId: 'bob', enabled: true }], jobs: [], oauthSessions: [], modelScopes: [],
    records: Array.from({ length: 260 }, (_, index) => ({ id: `record-${index}`, keyId: index < 230 ? 'key-a' : 'key-b',
      ownerId: index < 230 ? 'alice' : 'bob', model: 'model', status: 'completed', sourceId: 'source',
      createdAt: new Date(Date.UTC(2026, 10, 1) + index * 1000).toISOString(), totalTokens: index })),
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const routes = new Map()
  const ctx = { credentials: { subject: id => id === 'alice' ? { id, kind: 'user', permissions: ['device:read'], groupIds: [] } : null }, route: (path, _options, handler) => routes.set(path, handler), effect: () => {},
    respond: (status, body) => ({ status, body }), pluginState: { read: () => structuredClone(root), update: fn => {
      const next = structuredClone(root), result = fn(next); root = next; return result
    } } }
  registerModelGateway(ctx, { isActiveUser: id => id === 'alice' })
  const alice = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read'] }
  const admin = { ...alice, id: 'admin', permissions: ['device:read', 'plugins:develop'] }
  const personal = (query, principal = alice) => routes.get('gateway/my/usage')({ url: '/usage' + query }, { principal })
  const first = await personal('?limit=50&order=asc')
  assert.equal(first.total, 230); assert.equal(first.records.length, 50)
  assert.equal(first.records[0].sourceName, 'Known provider')
  let cursor = first.nextCursor, count = first.records.length
  while (cursor) {
    const next = await personal('?limit=50&order=asc&cursor=' + cursor)
    count += next.records.length; cursor = next.nextCursor
  }
  assert.equal(count, 230)
  assert.equal((await personal('?q=Bob')).total, 0)
  assert.equal((await personal('?limit=101')).status, 400)
  assert.equal((await personal('?limit=10', { ...alice, id: 'bob' })).status, 403)
  const manager = routes.get('gateway/usage')
  assert.equal((await manager({ url: '/usage?limit=10' }, { principal: alice })).status, 403)
  assert.equal((await manager({ url: '/usage?limit=10' }, { principal: admin })).total, 260)
})
