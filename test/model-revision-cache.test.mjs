import assert from 'node:assert/strict'
import test from 'node:test'
import { createModelAuthorizationSnapshot } from '../plugins/model-services/model-authorization-snapshot.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
function snapshotFixture() {
  let value = { allowed: true }, version = 0, reads = 0, snapshots = 0, revisions = 0
  const state = { read: () => { reads++; return structuredClone(value) },
    revision: () => { revisions++; return String(version) },
    readWithRevision: () => { snapshots++; return { state: value, revision: String(version) } } }
  const auth = createModelAuthorizationSnapshot({ pluginState: state, initialize: () => {}, read: state.read,
    normalize: root => { if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('bad state'); return root }, fail })
  return { state, auth, change: next => { value = next; version++ }, counts: () => ({ reads, snapshots, revisions }), get: () => value }
}

test('stable revisions reuse one detached read-only authorization snapshot', () => {
  const f = snapshotFixture(), seen = []
  f.auth((root, versioned) => { seen.push(root); assert.equal(versioned, true); assert.equal(root.allowed, true) })
  f.auth((root, versioned) => { seen.push(root); assert.equal(versioned, true) })
  assert.equal(seen[0], seen[1])
  assert.notEqual(seen[0], f.get())
  assert.equal(f.counts().snapshots, 1)
  assert.equal(f.counts().revisions, 4)
  f.change({ allowed: false })
  f.auth(root => assert.equal(root.allowed, false))
  assert.equal(f.counts().snapshots, 2)
})

test('old hosts without revision methods read on every authorization', () => {
  let reads = 0
  const state = { read: () => ({ number: ++reads }) }
  const auth = createModelAuthorizationSnapshot({ pluginState: state, initialize: () => {}, read: state.read, normalize: x => x, fail })
  auth((root, versioned) => { assert.equal(root.number, 1); assert.equal(versioned, false) })
  auth((root, versioned) => { assert.equal(root.number, 2); assert.equal(versioned, false) })
})

test('partial, failing, asynchronous and malformed version APIs fail closed', () => {
  const variants = [
    { revision: () => '1' }, { readWithRevision: () => ({ state: {}, revision: '1' }) },
    { revision: 1, readWithRevision: () => ({ state: {}, revision: '1' }) },
    { revision: () => { throw new Error('db offline') }, readWithRevision: () => ({ state: {}, revision: '1' }) },
    { revision: () => '', readWithRevision: () => ({ state: {}, revision: '1' }) },
    { revision: () => Promise.resolve('1'), readWithRevision: () => ({ state: {}, revision: '1' }) },
    { revision: () => '1', readWithRevision: () => { throw new Error('db offline') } },
    { revision: () => '1', readWithRevision: () => ({ state: {}, revision: '' }) },
    { revision: () => '1', readWithRevision: () => ({ state: null, revision: '1' }) },
  ]
  for (const pluginState of variants) {
    const auth = createModelAuthorizationSnapshot({ pluginState, initialize: () => {}, read: () => ({}),
      normalize: value => { if (!value || typeof value !== 'object') throw new Error('invalid'); return value }, fail })
    assert.throws(() => auth(() => assert.fail('must not authorize')), { status: 503 })
  }
})

test('snapshot and revision mismatch retries without returning stale policy', () => {
  const f = snapshotFixture(), original = f.state.readWithRevision
  let changed = false
  f.state.readWithRevision = () => { if (!changed) { changed = true; f.change({ allowed: false }) }; return original() }
  let checked = 0
  f.auth(root => { checked++; assert.equal(root.allowed, false) })
  assert.equal(checked, 1)
})

test('a commit after readWithRevision but before authorization is caught and retried', () => {
  const f = snapshotFixture(), original = f.state.readWithRevision
  let changed = false
  f.state.readWithRevision = () => {
    const snapshot = original()
    if (!changed) { changed = true; f.change({ allowed: false }) }
    return snapshot
  }
  const seen = []
  f.auth(root => { seen.push(root.allowed) })
  assert.deepEqual(seen, [true, false])
})

test('a synchronous state change inside authorization is retried, and continuous changes fail closed', () => {
  const f = snapshotFixture(), seen = []
  f.auth(root => { seen.push(root.allowed); if (root.allowed) f.change({ allowed: false }) })
  assert.deepEqual(seen, [true, false])
  assert.throws(() => f.auth(() => f.change({ allowed: false })), { status: 503 })
})

function fixture({ versioned = true, oldKey = false } = {}) {
  const access = { credential: true, groups: ['group'], permissions: ['device:read'], kind: 'user', hook: null, calls: 0 }
  let value = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    upstreams: [{ id: 'source', name: 'Fixture', provider: 'openai-compatible', enabled: true,
      baseUrl: 'https://example.invalid/v1/', credential: 'synthetic', models: ['model'], capabilities: ['chat'] }],
    keys: [{ id: 'key', ownerId: 'user', name: 'Fixture', enabled: true, models: null,
      quotaTokens: null, usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: oldKey }],
    accounts: [{ userId: 'user', enabled: true, models: null, scopeIds: [], period: 'lifetime', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    modelScopes: [{ id: 'scope', groupIds: ['group'], items: [{ sourceId: 'source', model: 'model' }] }],
    modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  let revision = 0, reads = 0, snapshots = 0, revisionCalls = 0, controller, canceled = false
  const pluginState = { read: () => { reads++; return structuredClone(value) }, update(fn) {
    const draft = structuredClone(value), result = fn(draft); value = draft; revision++; return result
  } }
  if (versioned) {
    pluginState.revision = () => { revisionCalls++; return String(revision) }
    pluginState.readWithRevision = () => { snapshots++; return { state: structuredClone(value), revision: String(revision) } }
  }
  const credentials = { resolve() {
    access.calls++
    if (access.hook) { const hook = access.hook; access.hook = null; hook() }
    if (!access.credential) return null
    return { type: 'model-api', issuer: 'model-services', id: 'key', resourceId: 'key', subjectId: 'user', name: 'Fixture',
      disabled: false, revokedAt: null, expiresAt: null,
      subject: { id: 'user', kind: access.kind, permissions: [...access.permissions], groupIds: [...access.groups] } }
  }, get: () => null, recordUsage() {} }
  const routes = new Map(), ctx = { credentials, pluginState, route: (path, _options, handler) => routes.set(path, handler),
    effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => access.kind === 'user' && access.permissions.includes('device:read'),
    fetcher: async () => new Response(new ReadableStream({ start(value) { controller = value }, cancel() { canceled = true } }), { status: 200 }) })
  const open = () => routes.get('v1/chat/completions')({ bearerToken: 'synthetic' }, {
    input: { model: 'model', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream: true },
    signal: new AbortController().signal })
  const change = fn => pluginState.update(fn)
  return { access, pluginState, open, change, push: text => controller.enqueue(new TextEncoder().encode(`data: ${text}\n\n`)),
    close: () => controller.close(), stats: () => ({ revision, reads, snapshots, revisionCalls, canceled, state: value }) }
}

async function activeStream(f) {
  const response = await f.open()
  assert.equal(response.status, 200)
  return response.body[Symbol.asyncIterator]()
}

test('stable catalog reuses the snapshot while each chunk re-resolves the central credential', async () => {
  const f = fixture(), iterator = await activeStream(f), first = f.stats(), calls = f.access.calls
  f.push('FIRST'); assert.match((await iterator.next()).value.toString(), /FIRST/)
  f.push('SECOND'); assert.match((await iterator.next()).value.toString(), /SECOND/)
  assert.equal(f.stats().snapshots, first.snapshots)
  assert.ok(f.access.calls >= calls + 2)
  assert.ok(f.stats().revisionCalls >= first.revisionCalls + 4)
  f.close(); await iterator.next()
})

test('compiled scope policy is reused only for an identical current subject', async () => {
  const original = Intl.DateTimeFormat
  let compilations = 0
  Intl.DateTimeFormat = function (...args) { compilations++; return new original(...args) }
  try {
    const f = fixture(), iterator = await activeStream(f), firstCount = compilations
    f.push('ONE'); assert.match((await iterator.next()).value.toString(), /ONE/)
    f.push('TWO'); assert.match((await iterator.next()).value.toString(), /TWO/)
    assert.equal(compilations, firstCount)
    f.access.permissions = ['device:read', 'extra']
    f.push('THREE'); assert.match((await iterator.next()).value.toString(), /THREE/)
    assert.ok(compilations > firstCount)
    const afterPermissions = compilations
    f.access.kind = 'service'
    f.push('FOUR'); assert.match((await iterator.next()).value.toString(), /FOUR/)
    assert.ok(compilations > afterPermissions)
    f.close(); await iterator.next()
  } finally { Intl.DateTimeFormat = original }
})

test('subject group changes invalidate compiled quota calendar even when scope remains granted', async () => {
  const f = fixture()
  f.change(root => {
    root.accounts[0].quotaOverrides = {}
    root.modelScopes[0].groupIds.push('other')
    const limits = { quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }
    root.modelGroupPolicies = [
      { groupId: 'group', enabled: true, priority: 1, period: 'lifetime', timeZone: 'UTC', ...limits },
      { groupId: 'other', enabled: true, priority: 1, period: 'monthly', timeZone: 'UTC', ...limits },
    ]
  })
  const iterator = await activeStream(f)
  f.access.groups = ['other']
  f.push('PRIVATE')
  await assert.rejects(iterator.next())
  assert.equal(f.stats().canceled, true)
})

for (const revoked of ['credential', 'group']) {
  test(`cached catalog cannot hide ${revoked} revocation`, async () => {
    const f = fixture(), iterator = await activeStream(f)
    if (revoked === 'credential') f.access.credential = false
    else f.access.groups = []
    f.push('PRIVATE')
    await assert.rejects(iterator.next())
    assert.equal(f.stats().canceled, true)
  })
}

for (const changed of ['scope', 'account']) {
  test(`authorization retries if ${changed} changes inside central resolve`, async () => {
    const f = fixture(), iterator = await activeStream(f)
    f.access.hook = () => f.change(root => {
      if (changed === 'scope') root.modelScopes[0].groupIds = []
      else root.accounts[0].enabled = false
    })
    const calls = f.access.calls
    f.push('PRIVATE')
    await assert.rejects(iterator.next())
    assert.ok(f.access.calls >= calls + 2)
    assert.equal(f.stats().canceled, true)
  })
}

for (const changed of ['key models', 'account models', 'source disabled', 'source credential']) {
  test(`a committed ${changed} change invalidates the cached authorization`, async () => {
    const f = fixture(), iterator = await activeStream(f), before = f.stats().snapshots
    f.change(root => {
      if (changed === 'key models') root.keys[0].models = []
      if (changed === 'account models') root.accounts[0].models = []
      if (changed === 'source disabled') root.upstreams[0].enabled = false
      if (changed === 'source credential') root.upstreams[0].credential = 'changed'
    })
    f.push('PRIVATE')
    await assert.rejects(iterator.next())
    assert.ok(f.stats().snapshots > before)
    assert.equal(f.stats().canceled, true)
  })
}

test('a stale denial is retried if the account is restored during central resolve', async () => {
  const f = fixture(), iterator = await activeStream(f)
  f.change(root => { root.accounts[0].enabled = false })
  f.access.hook = () => f.change(root => { root.accounts[0].enabled = true })
  const calls = f.access.calls
  f.push('ALLOWED')
  assert.match((await iterator.next()).value.toString(), /ALLOWED/)
  assert.ok(f.access.calls >= calls + 2)
  f.close(); await iterator.next()
})

for (const changed of ['permissions', 'kind']) {
  test(`legacy key revalidates ${changed} even with unchanged catalog revision`, async () => {
    const f = fixture({ oldKey: true }), iterator = await activeStream(f), rev = f.stats().revision
    if (changed === 'permissions') f.access.permissions = []
    else f.access.kind = 'service'
    f.push('PRIVATE')
    await assert.rejects(iterator.next())
    assert.equal(f.stats().revision, rev + 1) // interrupted stream records an unknown reservation
    assert.equal(f.stats().canceled, true)
  })
}

test('revision failure closes a started stream and preserves the reservation for reconciliation', async () => {
  const f = fixture(), iterator = await activeStream(f)
  f.pluginState.revision = () => { throw new Error('state unavailable') }
  f.push('PRIVATE')
  await assert.rejects(iterator.next())
  assert.equal(f.stats().state.records[0].status, 'unknown')
  assert.equal(f.stats().canceled, true)
})

for (const missing of ['revision', 'readWithRevision']) {
  test(`losing only ${missing} fails closed during a cached stream`, async () => {
    const f = fixture(), iterator = await activeStream(f)
    delete f.pluginState[missing]
    f.push('PRIVATE')
    await assert.rejects(iterator.next())
    assert.equal(f.stats().state.records[0].status, 'unknown')
    assert.equal(f.stats().canceled, true)
  })
}

test('central identity outage closes a started stream even with a cached catalog', async () => {
  const f = fixture(), iterator = await activeStream(f)
  f.access.hook = () => { throw new Error('identity unavailable') }
  f.push('PRIVATE')
  await assert.rejects(iterator.next())
  assert.equal(f.stats().state.records[0].status, 'unknown')
  assert.equal(f.stats().canceled, true)
})

test('old hosts without version APIs still check scope changes on every chunk', async () => {
  const f = fixture({ versioned: false }), iterator = await activeStream(f), before = f.stats().reads
  f.change(root => { root.modelScopes[0].groupIds = [] })
  f.push('PRIVATE')
  await assert.rejects(iterator.next())
  assert.ok(f.stats().reads > before)
  assert.equal(f.stats().canceled, true)
})
