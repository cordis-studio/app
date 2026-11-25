import assert from 'node:assert/strict'
import test from 'node:test'
import { createModelAuthorizationSnapshot } from '../plugins/model-services/model-authorization-snapshot.js'

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
function fixture() {
  let time = 0, revision = 0, value = { enabled: true, scopes: ['group'] }, badRevision = false, corrupt = false,
    snapshotReads = 0, centralResolves = 0, invalidations = 0, centralOnline = true, activeGroups = ['group']
  const state = { revision() { if (badRevision) throw new Error('state unavailable'); return String(revision) },
    readWithRevision() { snapshotReads++; if (corrupt) throw new Error('authentication failure');
      return { state: structuredClone(value), revision: String(revision) } }, read: () => structuredClone(value) }
  const authorize = createModelAuthorizationSnapshot({ pluginState: state, initialize: () => {}, read: state.read,
    normalize: root => { if (!root || typeof root !== 'object') throw new Error('invalid'); return root },
    fail, now: () => time, onInvalidate: () => { invalidations++ } })
  function check() {
    let seen
    authorize(root => {
      centralResolves++
      if (!centralOnline) fail(503, 'credentials_unavailable')
      if (!root.enabled || !root.scopes.some(group => activeGroups.includes(group))) fail(403, 'model_forbidden')
      seen = root
    })
    return seen
  }
  return { state, check, time: value => { time = value }, update: fn => { const next = structuredClone(value); fn(next); value = next; revision++ },
    corrupt: value => { corrupt = value }, revisionFail: value => { badRevision = value }, centralOnline: value => { centralOnline = value },
    groups: value => { activeGroups = value }, stats: () => ({ snapshotReads, centralResolves, invalidations, revision }) }
}

test('all streams share one full validation per second and retain compiled snapshot', () => {
  const f = fixture(), original = f.check(), initial = f.stats()
  for (let i = 0; i < 12; i++) assert.equal(f.check(), original)
  assert.equal(f.stats().snapshotReads, 1)
  f.time(999); for (let i = 0; i < 12; i++) assert.equal(f.check(), original)
  assert.equal(f.stats().snapshotReads, 1)
  f.time(1000); for (let i = 0; i < 12; i++) assert.equal(f.check(), original)
  assert.equal(f.stats().snapshotReads, 2)
  assert.equal(f.stats().invalidations, initial.invalidations)
  assert.equal(f.stats().centralResolves, 37)
  f.time(1999); f.check(); assert.equal(f.stats().snapshotReads, 2)
  f.time(2000); f.check(); assert.equal(f.stats().snapshotReads, 3)
})

test('cache hits never extend the deadline for full validation', () => {
  const f = fixture()
  f.check()
  for (const now of [100, 400, 800, 999]) { f.time(now); f.check() }
  assert.equal(f.stats().snapshotReads, 1)
  f.time(1000); f.check(); assert.equal(f.stats().snapshotReads, 2)
})

test('an authorization that becomes too old during the central check is revalidated', () => {
  let time = 0, reads = 0, decisions = 0
  const state = { revision: () => '1', readWithRevision() { reads++; return { state: {}, revision: '1' } } }
  const authorize = createModelAuthorizationSnapshot({ pluginState: state, initialize: () => {}, read: () => ({}),
    normalize: root => root, fail, now: () => time })
  authorize(() => {})
  time = 900
  authorize(() => { decisions++; if (decisions === 1) time = 1001 })
  assert.equal(decisions, 2)
  assert.equal(reads, 2)
})

test('continuously slow authorization fails closed after bounded retries', () => {
  let time = 0, reads = 0
  const state = { revision: () => '1', readWithRevision() { reads++; return { state: {}, revision: '1' } } }
  const authorize = createModelAuthorizationSnapshot({ pluginState: state, initialize: () => {}, read: () => ({}),
    normalize: root => root, fail, now: () => time })
  assert.throws(() => authorize(() => { time += 1001 }), { status: 503 })
  assert.equal(reads, 2)
})

test('unchanged metadata cannot expose ciphertext damage until the next full validation', () => {
  const f = fixture()
  f.check()
  f.corrupt(true)
  f.time(999); f.check()
  assert.equal(f.stats().snapshotReads, 1)
  f.time(1000)
  assert.throws(() => f.check(), { status: 503, code: 'authorization_state_unavailable' })
  assert.equal(f.stats().snapshotReads, 2)
  f.corrupt(false); f.check()
  assert.equal(f.stats().snapshotReads, 3)
})

test('revision and central failures deny immediately before validation deadline', () => {
  const f = fixture()
  f.check(); f.time(100); f.revisionFail(true)
  assert.throws(() => f.check(), { status: 503 })
  f.revisionFail(false); f.check(); f.centralOnline(false)
  assert.throws(() => f.check(), { status: 503 })
})

test('group and account changes apply on the next authorization before the deadline', () => {
  const f = fixture()
  f.check(); f.time(100); f.groups([])
  assert.throws(() => f.check(), { status: 403 })
  f.groups(['group']); f.check()
  f.update(root => { root.enabled = false })
  assert.throws(() => f.check(), { status: 403 })
})

test('identity is re-resolved even on the chunk that triggers timed validation', () => {
  const f = fixture()
  f.check(); f.time(1000); f.groups([])
  assert.throws(() => f.check(), { status: 403 })
  assert.equal(f.stats().snapshotReads, 2)
  assert.equal(f.stats().centralResolves, 2)
})

test('a state update during timed full validation discards the old snapshot', () => {
  const f = fixture()
  f.check(); f.time(1000)
  const original = f.state.readWithRevision.bind(f.state)
  let changed = false
  f.state.readWithRevision = () => {
    const snapshot = original()
    if (!changed) { changed = true; f.update(root => { root.enabled = false }) }
    return snapshot
  }
  assert.throws(() => f.check(), { status: 403 })
  assert.equal(f.stats().revision, 1)
})

test('full validation fails closed for malformed snapshots or a non-monotonic clock', () => {
  const f = fixture()
  f.check(); f.time(1000)
  f.state.readWithRevision = () => ({ state: null, revision: '0' })
  assert.throws(() => f.check(), { status: 503 })
  const g = fixture()
  g.time(100); g.check(); g.time(99)
  assert.throws(() => g.check(), { status: 503 })
  const h = fixture()
  h.time(Number.NaN)
  assert.throws(() => h.check(), { status: 503 })
})
