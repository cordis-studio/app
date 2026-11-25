import assert from 'node:assert/strict'
import test from 'node:test'
import { usagePage } from '../plugins/model-services/usage-history.js'
import { usageDateRange, usageParts } from '../plugins/model-services/usage-format.js'

test('usage history pages the authorized records, filters and resolves only recorded sources', () => {
  const root = {
    upstreams: [{ id: 'a', name: 'Provider A' }, { id: 'b', name: 'Provider B' }],
    keys: [{ id: 'ka', name: 'First key' }, { id: 'kb', name: 'Second key' }],
    jobs: [{ recordId: 'id-002', sourceId: 'b', ownerId: 'alice' },
      { recordId: 'id-003', sourceId: 'a' }, { recordId: 'id-003', sourceId: 'b' }],
    records: Array.from({ length: 260 }, (_, index) => ({ id: `id-${String(index).padStart(3, '0')}`,
      ownerId: index < 230 ? 'alice' : 'bob', keyId: index < 230 ? 'ka' : 'kb',
      model: index % 2 ? 'model-a' : 'model-b', sourceId: index === 1 ? 'deleted' : index < 4 ? undefined : 'a',
      createdAt: new Date(Date.UTC(2026, 10, 1) + Math.floor(index / 2) * 60000).toISOString(), secret: 'not returned' })),
  }
  const sanitizeRecord = ({ id, model, createdAt }) => ({ id, model, createdAt })
  const options = { ownerId: 'alice', canManage: false, sanitizeRecord }
  const page = query => usagePage(root, new URLSearchParams(query), options)
  const first = page('limit=50&order=asc')
  assert.equal(first.total, 230); assert.equal(first.records.length, 50); assert(first.hasMore)
  assert.equal(first.records[0].id, 'id-000')
  assert.equal(first.records[1].sourceName, null)
  assert.equal(first.records[2].sourceName, 'Provider B')
  assert.equal(first.records[3].sourceName, null)
  assert.equal(Object.hasOwn(first.records[0], 'secret'), false)
  const ids = [...first.records.map(item => item.id)]
  let cursor = first.nextCursor
  while (cursor) {
    const next = page(`limit=50&order=asc&cursor=${cursor}`)
    ids.push(...next.records.map(item => item.id)); cursor = next.nextCursor
  }
  assert.equal(ids.length, 230); assert.equal(new Set(ids).size, 230)
  assert(!ids.includes('id-230'))
  assert.equal(page('model=model-a&order=desc').total, 115)
  assert.equal(page('q=second%20key').total, 0)
  assert.equal(page('q=provider%20b').total, 1)
  assert.equal(page('from=2026-11-01T00%3A01%3A00Z&until=2026-11-01T00%3A02%3A00Z').total, 2)
  const before = page('limit=2&order=desc')
  root.records.push({ id: 'new', ownerId: 'alice', keyId: 'ka', model: 'model-a', sourceId: 'a', createdAt: '2026-12-01T00:00:00Z' })
  const after = page(`limit=2&order=desc&cursor=${before.nextCursor}`)
  assert(!after.records.some(item => item.id === 'new' || before.records.some(previous => previous.id === item.id)))
  assert.throws(() => page('cursor=invalid'))
  assert.throws(() => page('limit=101'))
  assert.throws(() => page('from=2026-11-02T00%3A00%3A00Z&until=2026-11-01T00%3A00%3A00Z'))
})

test('usage display excludes reservations and preserves independently settled units', () => {
  const t = (key, { count }) => `${key}:${count}`
  assert.deepEqual(usageParts({ status: 'pending', totalTokens: 100, reservedTokens: 500, reservedImages: 3 }, t, 'en'), [])
  assert.deepEqual(usageParts({ status: 'unknown', imageUnits: 2, reservedTokens: 500 }, t, 'en'), ['modelUsageImages:2'])
  assert.deepEqual(usageParts({ status: 'completed', service: 'videos', totalTokens: null, videoSeconds: 8, toolRequests: 1 }, t, 'en'),
    ['modelUsageVideo:8', 'modelUsageTools:1'])
  assert.deepEqual(usageParts({ status: 'reconciled', totalTokens: 0 }, t, 'en'), ['modelUsageTokens:0'])
  assert.equal(usageDateRange('2026-11-23', '2026-11-23').valid, true)
  assert.equal(usageDateRange('2026-11-24', '2026-11-23').valid, false)
  assert.equal(usageDateRange('2026-02-30', '').valid, false)
})
