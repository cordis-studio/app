import assert from 'node:assert/strict'
import test from 'node:test'
import { createModelCredentialUsage } from '../plugins/model-services/model-personal-usage.js'

const principal = id => ({ id, kind: 'user', credential: { kind: 'session' }, permissions: [] })
const credential = (id, subjectId = 'alice') => ({ id, type: 'model-api', subjectId, resourceId: id, issuer: 'model-services',
  name: 'Synthetic key', disabled: false, revokedAt: null, generation: 1 })
const subject = (id, values = {}) => ({ id, kind: 'user', disabled: false, ...values })
const record = (id, overrides = {}) => ({ id, keyId: 'key-a', ownerId: 'alice', model: 'model-a', service: 'chat',
  status: 'completed', createdAt: '2026-11-23T00:00:00.000Z', totalTokens: 1, ...overrides })
function fixture(records) {
  let root = { accounts: [{ userId: 'alice', enabled: true }, { userId: 'bob', enabled: true }],
    keys: [{ id: 'key-a', ownerId: 'alice', digest: 'synthetic-secret-digest', usedTokens: 400, reservedTokens: 99 },
      { id: 'key-b', ownerId: 'alice' }, { id: 'key-c', ownerId: 'bob' }, { id: 'unbound', ownerId: null }],
    records, jobs: [], upstreams: [{ id: 'source', name: 'Synthetic provider', credential: 'synthetic-upstream-secret' }] }
  const read = () => structuredClone(root)
  const callback = createModelCredentialUsage({ read, activeSubject: id => ['alice', 'bob'].includes(id) ? subject(id) : null })
  return { callback, change(fn) { fn(root) } }
}

test('personal usage includes only the owned credential and settled values', () => {
  const { callback } = fixture([
    record('settled', { sourceId: 'source', totalTokens: 7, promptTokens: 4, completionTokens: 3, prompt: 'synthetic-prompt-secret' }),
    record('partial', { status: 'unknown', service: 'images', totalTokens: null, imageUnits: 2, reservedTokens: 5000 }),
    record('waiting', { status: 'pending', totalTokens: 9000, imageUnits: 9, reservedTokens: 5000 }),
    record('other-key', { keyId: 'key-b', totalTokens: 100 }),
    record('other-user', { ownerId: 'bob', totalTokens: 300 }),
    record('unowned-old', { ownerId: null, totalTokens: 400 }),
  ])
  const result = callback({ principal: principal('alice'), credential: credential('key-a') })
  assert.equal(result.summary.total, 3)
  assert.equal(result.summary.totalTokens, 7)
  assert.equal(result.summary.inputTokens, 4)
  assert.equal(result.summary.outputTokens, 3)
  assert.equal(result.summary.images, 2)
  assert.equal(Object.hasOwn(result.summary, 'videoSeconds'), false)
  assert.equal(result.summary.requests, 3)
  assert.equal(result.events.length, 3)
  assert.equal(result.events.find(item => item.id === 'partial').status, 'unknown')
  assert.equal(result.events.find(item => item.id === 'partial').images, 2)
  assert.equal(Object.hasOwn(result.events.find(item => item.id === 'waiting'), 'totalTokens'), false)
  assert.equal(Object.hasOwn(result.events.find(item => item.id === 'waiting'), 'images'), false)
  assert.equal(result.events.find(item => item.id === 'settled').pluginId, 'model-services')
  const summaryFields = new Set(['total', 'lastUsedAt', 'requests', 'inputTokens', 'outputTokens', 'totalTokens',
    'images', 'videoSeconds', 'audioRequests', 'toolRequests'])
  const eventFields = new Set(['id', 'time', 'pluginId', 'operation', 'model', 'status', 'durationMs',
    'inputTokens', 'outputTokens', 'totalTokens', 'images', 'videoSeconds', 'audioRequests', 'toolRequests'])
  assert(Object.keys(result.summary).every(field => summaryFields.has(field)))
  assert(result.events.every(event => Object.keys(event).every(field => eventFields.has(field))))
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret-digest|synthetic-upstream-secret|synthetic-prompt-secret|5000|9000/)
})

test('owner, scope, active account and legacy ownership fail closed', () => {
  const data = fixture([record('one')]), call = data.callback
  const request = { principal: principal('alice'), credential: credential('key-a') }
  assert.throws(() => call({ ...request, principal: principal('bob') }), { status: 404 })
  assert.throws(() => call({ ...request, credential: { ...credential('key-a'), type: 'identity-api' } }), { status: 404 })
  assert.throws(() => call({ ...request, credential: credential('unbound') }), { status: 404 })
  assert.throws(() => call({ ...request, principal: { ...principal('alice'), credential: { kind: 'api-key' } } }), { status: 403 })
  assert.throws(() => call({ ...request, principal: { ...principal('alice'), kind: 'service' } }), { status: 403 })
  assert.equal(call({ ...request, principal: { ...principal('alice'), permissions: [] } }).summary.total, 1)
  data.change(root => { root.keys[0].enabled = false; root.keys[0].revokedAt = '2026-11-23T00:00:00Z' })
  assert.equal(call({ ...request, credential: { ...request.credential, disabled: true, revokedAt: 100, generation: 2 } }).summary.total, 1)
  data.change(root => { root.accounts[0].enabled = false })
  assert.equal(call(request).summary.total, 1)
  data.change(root => { root.accounts = [] })
  assert.throws(() => call(request), { status: 403 })
  const unavailable = createModelCredentialUsage({ read: () => { throw new Error('sensitive underlying error') }, activeSubject: id => subject(id) })
  assert.throws(() => unavailable(request), { status: 503, message: 'unavailable' })
})

test('trusted activeSubject controls identity and ignores claimed permissions', () => {
  const root = { accounts: [{ userId: 'alice', enabled: true }], keys: [{ id: 'key-a', ownerId: 'alice' }],
    records: [record('one')], jobs: [], upstreams: [] }
  const request = { principal: { ...principal('alice'), permissions: ['device:read'] }, credential: credential('key-a') }
  const denied = createModelCredentialUsage({ read: () => structuredClone(root), activeSubject: () => null })
  assert.throws(() => denied(request), { status: 403 })
  const disabled = createModelCredentialUsage({ read: () => structuredClone(root), activeSubject: id => subject(id, { disabled: true }) })
  assert.throws(() => disabled(request), { status: 403 })
  const wrongId = createModelCredentialUsage({ read: () => structuredClone(root), activeSubject: () => subject('bob') })
  assert.throws(() => wrongId(request), { status: 403 })
  const service = createModelCredentialUsage({ read: () => structuredClone(root), activeSubject: id => subject(id, { kind: 'service' }) })
  assert.throws(() => service(request), { status: 403 })
  const broken = createModelCredentialUsage({ read: () => structuredClone(root), activeSubject: () => { throw new Error('synthetic-sensitive') } })
  assert.throws(() => broken(request), { status: 503, message: 'unavailable' })
  let checkedId
  const allowed = createModelCredentialUsage({ read: () => structuredClone(root), activeSubject: id => {
    checkedId = id; return { id, kind: 'user', permissions: [], groupIds: [] }
  } })
  assert.equal(allowed({ ...request, principal: principal('alice') }).summary.total, 1)
  assert.equal(checkedId, 'alice')
  assert.throws(() => createModelCredentialUsage({ read: () => root }), TypeError)
})

test('stable keyset pagination keeps legacy ids and never mixes other keys', () => {
  const records = Array.from({ length: 230 }, (_, index) => record('id-' + String(index).padStart(3, '0'), {
    createdAt: new Date(Date.UTC(2026, 10, 23) + Math.floor(index / 2) * 1000).toISOString(),
  }))
  records.push(record('other', { keyId: 'key-b' }))
  const data = fixture(records), request = { principal: principal('alice'), credential: credential('key-a') }
  let result = data.callback({ ...request, input: { limit: 50 } })
  const ids = result.events.map(event => event.id)
  assert.equal(result.summary.total, 230)
  data.change(root => root.records.push(record('newer', { createdAt: '2027-01-01T00:00:00Z' })))
  while (result.nextCursor) {
    result = data.callback({ ...request, input: { limit: 50, cursor: result.nextCursor } })
    ids.push(...result.events.map(event => event.id))
  }
  assert.equal(ids.length, 230); assert.equal(new Set(ids).size, 230)
  assert(!ids.includes('other')); assert(!ids.includes('newer'))
})

test('malformed pagination, ambiguous attribution and overflow remain explicit', () => {
  const data = fixture([
    record('one', { totalTokens: Number.MAX_SAFE_INTEGER, sourceId: undefined }),
    record('two', { totalTokens: 2, sourceId: undefined }),
  ])
  data.change(root => { root.jobs.push({ recordId: 'one', sourceId: 'source', ownerId: 'alice' },
    { recordId: 'one', sourceId: 'different', ownerId: 'alice' }) })
  const request = { principal: principal('alice'), credential: { ...credential('key-a'), revokedAt: 100 } }
  const result = data.callback(request)
  assert.equal(Object.hasOwn(result.summary, 'totalTokens'), false)
  assert.equal(Object.hasOwn(result.events.find(item => item.id === 'one'), 'sourceName'), false)
  assert.throws(() => data.callback({ ...request, input: { limit: 101 } }), { status: 400 })
  assert.throws(() => data.callback({ ...request, input: { cursor: 'not a cursor!' } }), { status: 400 })
  assert.throws(() => data.callback({ ...request, input: { ownerId: 'bob' } }), { status: 400 })
})

test('missing event times stay explicitly unknown and are never synthesized', () => {
  const data = fixture([record('old', { createdAt: null }), record('bad', { createdAt: 'not-a-date' })])
  const result = data.callback({ principal: principal('alice'), credential: credential('key-a') })
  assert.equal(Object.hasOwn(result.summary, 'lastUsedAt'), false)
  assert(result.events.every(event => event.time === null))
  const filtered = data.callback({ principal: principal('alice'), credential: credential('key-a'),
    input: { from: '2026-11-23T00:00:00Z' } })
  assert.equal(filtered.summary.total, 0)
})

test('model, time and plugin filters apply before summary and pagination', () => {
  const data = fixture([
    record('first', { model: 'alpha', createdAt: '2026-11-23T00:00:00Z', totalTokens: 1 }),
    record('second', { model: 'beta', createdAt: '2026-11-23T01:00:00Z', totalTokens: 2 }),
    record('third', { model: 'beta-plus', createdAt: '2026-11-23T02:00:00Z', totalTokens: 3 }),
    record('fourth', { model: 'beta', createdAt: '2026-11-23T03:00:00Z', totalTokens: 4 }),
  ])
  const request = { principal: principal('alice'), credential: credential('key-a') }
  const result = data.callback({ ...request, input: { pluginId: 'model-services', model: 'BETA',
    from: '2026-11-23T01:00:00Z', until: '2026-11-23T03:00:00Z', limit: 1 } })
  assert.equal(result.summary.total, 2); assert.equal(result.summary.totalTokens, 5)
  assert.equal(result.events.length, 1); assert.equal(result.events[0].id, 'third')
  assert(result.nextCursor)
  const second = data.callback({ ...request, input: { pluginId: 'model-services', model: 'beta',
    from: '2026-11-23T01:00:00Z', until: '2026-11-23T03:00:00Z', limit: 1, cursor: result.nextCursor } })
  assert.equal(second.events[0].id, 'second')
  const other = data.callback({ ...request, input: { pluginId: 'other-plugin' } })
  assert.deepEqual(other, { summary: { total: 0, requests: 0 }, events: [], nextCursor: null })
  assert.throws(() => data.callback({ ...request, credential: credential('unbound'), input: { pluginId: 'other-plugin' } }), { status: 404 })
  assert.throws(() => data.callback({ ...request, input: { from: '2026-11-23' } }), { status: 400 })
  assert.throws(() => data.callback({ ...request, input: { from: '2026-11-24T00:00:00Z', until: '2026-11-23T00:00:00Z' } }), { status: 400 })
})
