import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import { Context, Service } from 'cordis'
import { createMemoryVaultStorage } from '../demo-storage.js'
import { ACTION_PERMISSION, MAX_OBJECT_BYTES, ROOT_ID } from '../protocol.js'
import plugin, { createVaultActionHandler } from '../server.js'

const session = { kind: 'session' }
const alice = { kind: 'user', id: 'vault-test-alice', credential: session }
const bob = { kind: 'user', id: 'vault-test-bob', credential: session }
const first = 'af'.repeat(32)
const second = 'cd'.repeat(32)
const third = '12'.repeat(32)
const bytes = (...data) => Buffer.from(data).toString('base64url')
const absent = { object: null }

function fixture(t, options) {
  const store = createMemoryVaultStorage(options)
  t.after(() => store.close())
  const handler = createVaultActionHandler(store)
  return (input, principal = alice) => handler({ input, principal })
}

test('publishes staged bytes and a compare-and-swap head atomically', async t => {
  const call = fixture(t)
  const { transaction } = await call({ op: 'begin' })
  const staged = { op: 'stage', transaction, id: first, data: bytes(3, 4, 5) }
  assert.deepEqual(await call(staged), {})
  assert.deepEqual(await call(staged), {})
  assert.deepEqual(await call({ ...staged, data: bytes(5, 4, 3) }), { error: 'conflict' })
  assert.deepEqual(await call({ op: 'get', id: first }), absent)
  assert.deepEqual(await call({ op: 'get', id: ROOT_ID }), absent)

  const published = await call({ op: 'commit', transaction, id: ROOT_ID, expected: null, data: bytes(1, 2) })
  assert.equal(typeof published.version, 'string')
  assert.deepEqual(await call({ op: 'get', id: ROOT_ID }), { ...published, data: bytes(1, 2) })
  assert.equal((await call({ op: 'get', id: first })).data, bytes(3, 4, 5))
  assert.deepEqual(await call({ op: 'abort', transaction }), {})
  assert.equal((await call({ op: 'get', id: first })).data, bytes(3, 4, 5))
})

test('a failed commit leaves old head and removals intact, with the losing stage invisible', async t => {
  const call = fixture(t)
  const { transaction: enrollment } = await call({ op: 'begin' })
  await call({ op: 'stage', transaction: enrollment, id: first, data: bytes(14) })
  const { version } = await call({
    op: 'commit', transaction: enrollment, id: ROOT_ID, expected: null, data: bytes(13),
  })

  const { transaction: a } = await call({ op: 'begin' })
  const { transaction: b } = await call({ op: 'begin' })
  await call({ op: 'stage', transaction: a, id: second, data: bytes(15) })
  await call({ op: 'stage', transaction: b, id: third, data: bytes(16) })
  assert.deepEqual(await call({
    op: 'commit', transaction: b, id: ROOT_ID, expected: version, data: bytes(17), remove: [second],
  }), { error: 'conflict' })
  assert.equal((await call({ op: 'get', id: ROOT_ID })).version, version)
  assert.equal((await call({ op: 'get', id: first })).data, bytes(14))

  const contenders = [
    { op: 'commit', transaction: a, id: ROOT_ID, expected: version, data: bytes(21), remove: [first] },
    { op: 'commit', transaction: b, id: ROOT_ID, expected: version, data: bytes(22), remove: [first] },
  ]
  const decisions = await Promise.all(contenders.map(entry => call(entry)))
  assert.equal(decisions.filter(decision => decision.error === 'conflict').length, 1)
  const winnerIndex = decisions.findIndex(decision => decision.version)
  assert.notEqual(winnerIndex, -1)
  assert.deepEqual(await call({ op: 'get', id: first }), absent)
  assert.equal((await call({ op: 'get', id: ROOT_ID })).data, contenders[winnerIndex].data)
  assert.equal((await call({ op: 'get', id: winnerIndex === 0 ? second : third })).data,
    winnerIndex === 0 ? bytes(15) : bytes(16))
  assert.deepEqual(await call({ op: 'get', id: winnerIndex === 0 ? third : second }), absent)
  await call({ op: 'abort', transaction: contenders[1 - winnerIndex].transaction })
})

test('staging reserves per-owner capacity and expiry and abort reclaim it', async t => {
  let time = 100
  const call = fixture(t, { quotaBytes: 6, maxTransactions: 2, transactionTtlMs: 500, now: () => time })
  const { transaction: a } = await call({ op: 'begin' })
  const { transaction: b } = await call({ op: 'begin' })
  assert.deepEqual(await call({ op: 'begin' }), { error: 'capacity' })

  await call({ op: 'stage', transaction: a, id: first, data: bytes(0, 0, 0, 0, 0) })
  const staged = { op: 'stage', transaction: b, id: second, data: bytes(2, 2, 2) }
  assert.deepEqual(await call(staged), { error: 'capacity' })

  time += 300
  await call({ op: 'stage', transaction: b, id: third, data: bytes(3) })
  time += 201
  assert.deepEqual(await call({ op: 'get', id: first }), absent)
  assert.deepEqual(await call({
    op: 'commit', transaction: a, id: ROOT_ID, expected: null, data: bytes(1),
  }), { error: 'conflict' })
  assert.deepEqual(await call(staged), {})
  assert.deepEqual(await call({ op: 'abort', transaction: b }), {})
  assert.deepEqual(await call({ op: 'abort', transaction: b }), {})

  const { transaction: retry } = await call({ op: 'begin' })
  const commit = { op: 'commit', transaction: retry, id: ROOT_ID, expected: null }
  await call({ op: 'stage', transaction: retry, id: first, data: bytes(1, 1, 1, 1, 1) })
  assert.deepEqual(await call({ ...commit, data: bytes(4, 4) }), { error: 'capacity' })
  assert.deepEqual(await call({ op: 'get', id: first }), absent)
  assert.ok((await call({ ...commit, data: bytes(4) })).version)
})

test('owner and transaction scope come from the authenticated user for each call', async t => {
  const call = fixture(t)
  assert.deepEqual(await call({ op: 'begin' }, { ...alice, kind: 'service' }), { error: 'forbidden' })
  assert.deepEqual(await call({ op: 'begin' }, { ...alice, id: undefined }), { error: 'forbidden' })
  assert.deepEqual(await call({ op: 'begin' }, { ...alice, credential: { kind: 'api-key' } }), { error: 'forbidden' })
  assert.deepEqual(await call({ op: 'begin' }, { ...alice, credential: undefined }), { error: 'forbidden' })
  assert.deepEqual(await call({ op: 'begin', ownerId: alice.id }, bob), { error: 'invalid_request' })

  const { transaction } = await call({ op: 'begin' })
  const stage = { op: 'stage', transaction, id: first, data: bytes(13) }
  const commit = { op: 'commit', transaction, id: ROOT_ID, expected: null, data: bytes(14) }
  assert.deepEqual(await call(stage, bob), { error: 'conflict' })
  assert.deepEqual(await call(commit, bob), { error: 'conflict' })
  assert.deepEqual(await call({ op: 'abort', transaction }, bob), {})
  assert.deepEqual(await call(stage), {})
  assert.ok((await call(commit)).version)

  for (const id of [ROOT_ID, first]) assert.deepEqual(await call({ op: 'get', id }, bob), absent)
  const own = await call({ op: 'begin' }, bob)
  assert.ok((await call({ ...commit, ...own, data: bytes(15) }, bob)).version)
  assert.equal((await call({ op: 'get', id: ROOT_ID }, bob)).data, bytes(15))
  assert.equal((await call({ op: 'get', id: ROOT_ID })).data, bytes(14))
})

test('the storage capability binds the same user and copies incoming and outgoing bytes', t => {
  const storage = createMemoryVaultStorage()
  t.after(() => storage.close())
  assert.throws(() => storage.open({ ownerId: alice.id, principal: bob }), { message: 'forbidden' })
  const scope = storage.open({ ownerId: alice.id, principal: alice })
  const transaction = scope.begin()
  const staged = Uint8Array.of(27)
  const head = Uint8Array.of(15)
  scope.stage({ transaction, id: first, data: staged })
  staged[0] = 52
  scope.commit({ transaction, id: ROOT_ID, expected: null, data: head })
  head[0] = 83
  scope.get(first).data[0] = 29
  scope.get(ROOT_ID).data[0] = 119
  assert.equal(scope.get(first).data[0], 27)
  assert.equal(scope.get(ROOT_ID).data[0], 15)
})

test('rejects malformed and oversized payloads and sanitizes provider failures', async t => {
  const call = fixture(t)
  const { transaction } = await call({ op: 'begin' })
  const stage = { op: 'stage', transaction, id: first, data: bytes(1) }
  const commit = { op: 'commit', transaction, id: ROOT_ID, expected: null, data: bytes(1) }
  for (const value of [
    null, [], { op: 'list' }, { op: 'get', id: '../root' }, { ...stage, id: ROOT_ID },
    { ...stage, data: 'AQ==' }, { ...stage, data: 'AR' }, { ...stage, data: '' }, { ...stage, password: 'fixture' },
    { ...commit, expected: '' }, { ...commit, remove: [ROOT_ID] }, { ...commit, remove: [first, first] },
  ]) {
    assert.deepEqual(await call(value), { error: 'invalid_request' })
  }
  const oversized = Buffer.alloc(MAX_OBJECT_BYTES + 1).toString('base64url')
  assert.deepEqual(await call({ ...stage, data: oversized }), { error: 'body_too_large' })

  const providerFailure = createVaultActionHandler({
    version: 1,
    open: () => { throw new Error('fixture provider detail must stay private') },
  })
  assert.deepEqual(await providerFailure({ input: { op: 'begin' }, principal: alice }), { error: 'unavailable' })

  const expiredProviderTransaction = createVaultActionHandler({
    version: 1,
    open: () => ({
      stage() {
        throw Object.assign(new Error('internal fixture transaction address'), { code: 'not_found' })
      },
    }),
  })
  assert.deepEqual(await expiredProviderTransaction({ input: stage, principal: alice }), { error: 'conflict' })
})

test('request cancellation prevents an operation reaching the storage capability', async () => {
  let opened = false
  const handler = createVaultActionHandler({
    version: 1,
    open() { opened = true },
  })
  const signal = AbortSignal.abort()
  assert.deepEqual(await handler({ input: { op: 'begin' }, principal: alice, signal }), { error: 'unavailable' })
  assert.equal(opened, false)
})

test('registers both protected entry points on Cordis and blocks a stalled request on unload', async t => {
  const context = new Context()
  t.after(() => context.fiber.dispose())
  const registrations = new Map()
  const openStarted = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  let storeReads = 0

  class TestActions extends Service {
    constructor(ctx) { super(ctx, 'platformActions') }
    register(id, descriptor, handler) {
      this.ctx.effect(() => {
        registrations.set('action', { id, descriptor, handler })
        return () => registrations.delete('action')
      })
    }
  }
  class TestRoutes extends Service {
    constructor(ctx) { super(ctx, 'platformRoutes') }
    register(path, access, handler) {
      this.ctx.effect(() => {
        registrations.set('route', { path, access, handler })
        return () => registrations.delete('route')
      })
    }
  }
  await context.use(TestRoutes)
  await context.use(TestActions)
  await context.use(ctx => ctx.provide('platformVaultStorage', {
    version: 1,
    async open({ ownerId, principal, signal }) {
      openStarted.resolve({ ownerId, principal, signal })
      await unblock.promise
      return {
        get() {
          storeReads += 1
          return null
        },
      }
    },
  }))

  const mounted = context.use(plugin)
  await mounted
  const action = registrations.get('action')
  const route = registrations.get('route')
  assert.equal(action.id, 'objects')
  assert.equal(action.descriptor.permission, ACTION_PERMISSION)
  assert.equal(action.descriptor.exposeToAi, false)
  assert.equal(route.path, 'objects')
  assert.equal(route.access.method, 'POST')
  assert.equal(route.access.permission, ACTION_PERMISSION)
  assert.equal(route.access.maxBodyBytes, 3 * 1024 * 1024)

  const request = { input: { op: 'get', id: ROOT_ID }, principal: alice }
  const expectedOwner = id => ({ ...request, input: { ...request.input, expectedPrincipalId: id } })
  assert.deepEqual(await route.handler({}, expectedOwner(bob.id)), { error: 'forbidden' })
  const pending = route.handler({}, expectedOwner(alice.id))
  const { ownerId, principal, signal } = await openStarted.promise
  assert.equal(ownerId, alice.id)
  assert.equal(principal, alice)
  assert.equal(signal.aborted, false)
  try {
    await mounted.dispose()
    assert.equal(registrations.size, 0)
    assert.equal(signal.aborted, true)
    assert.deepEqual(await action.handler(request), { error: 'unavailable' })
  } finally {
    unblock.resolve()
  }
  assert.deepEqual(await pending, { error: 'unavailable' })
  assert.equal(storeReads, 0)
})
