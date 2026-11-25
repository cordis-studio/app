import assert from 'node:assert/strict'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import test from 'node:test'
import { createModelCredentialAdapter } from '../plugins/model-services/model-credentials.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

const digest = token => createHash('sha256').update(token).digest('hex')
const token = char => 'cgk_' + char.repeat(43)
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const explicitGrant = () => true
// Frozen verifier from 1.11.4: a migrated model record must not be usable by
// an old backend that bypasses the unified credential authority.
function tokenKeyFrom1114(root, raw) {
  if (typeof raw !== 'string' || !/^cgk_[A-Za-z0-9_-]{43}$/.test(raw)) return null
  const candidate = Buffer.from(digest(raw), 'hex')
  return root.keys.find(row => {
    const stored = typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest) ? Buffer.from(row.digest, 'hex') : null
    return stored && timingSafeEqual(candidate, stored) && row.enabled && !row.revokedAt
  }) ?? null
}
function credentialsFixture() {
  const rows = new Map(), subjects = new Map([['alice', { id: 'alice', kind: 'user', permissions: ['device:read'], groupIds: ['group'] }]])
  let available = true
  const check = () => { if (!available) throw new Error('offline') }
  const view = row => row && ({ id: row.id, type: row.type, issuer: 'model-services', subjectId: row.subjectId, resourceId: row.resourceId,
    name: row.name, disabled: row.disabled, revokedAt: row.revokedAt, expiresAt: row.expiresAt, createdAt: row.createdAt })
  return { rows, subjects, setAvailable: value => { available = value },
    adoptLegacy(entries) {
      check()
      for (const item of entries) {
        const current = rows.get(item.id)
        if (current && (current.originalDigest !== item.digest || current.subjectId !== item.subjectId || current.resourceId !== item.resourceId)) {
          throw Object.assign(new Error('conflict'), { status: 409 })
        }
      }
      for (const item of entries) if (!rows.has(item.id)) rows.set(item.id, { ...item, originalDigest: item.digest })
    },
    get(kind, id) { check(); const row = rows.get(id); return row?.type === kind ? view(row) : null },
    subject(id) { check(); return subjects.get(id) ?? null },
    resolve(kind, raw, options = {}) {
      check(); const row = [...rows.values()].find(item => item.type === kind && item.digest === digest(raw) &&
        (!options.id || item.id === options.id) && (!options.resourceId || item.resourceId === options.resourceId))
      if (!row || row.disabled || row.revokedAt !== null || row.expiresAt !== null && row.expiresAt <= Date.now()) return null
      const subject = row.subjectId === null ? null : subjects.get(row.subjectId)
      return subject === undefined ? null : { ...view(row), subject }
    },
    issue(input) {
      check(); if (rows.has(input.id) || !subjects.has(input.subjectId)) throw Object.assign(new Error('invalid'), { status: 409 })
      const raw = 'ckey_' + randomBytes(32).toString('base64url')
      const row = { ...input, digest: digest(raw), originalDigest: digest(raw), disabled: false, revokedAt: null,
        createdAt: Date.now(), expiresAt: input.expiresAt ?? null }
      rows.set(row.id, row)
      return { credential: view(row), token: raw }
    },
    revoke(kind, id) { check(); const row = rows.get(id); if (!row || row.type !== kind) throw Object.assign(new Error('missing'), { status: 404 }); row.revokedAt ??= Date.now(); return view(row) },
    setDisabled(kind, id, disabled) { check(); const row = rows.get(id); if (!row || row.type !== kind) throw Object.assign(new Error('missing'), { status: 404 }); row.disabled = disabled; return view(row) },
    rename(kind, id, name) { check(); const row = rows.get(id); if (!row || row.type !== kind) throw Object.assign(new Error('missing'), { status: 404 }); row.name = name; return view(row) },
    rotate(kind, id) { check(); const row = rows.get(id); if (!row || row.type !== kind || row.revokedAt !== null) throw Object.assign(new Error('missing'), { status: 404 });
      const raw = 'ckey_' + randomBytes(32).toString('base64url'); row.digest = digest(raw); return { credential: view(row), token: raw } },
  }
}
function stateFixture() {
  let root = { version: 1, upstreams: [{ id: 'source', name: 'fixture', enabled: true, provider: 'openai-compatible',
    baseUrl: 'https://example.invalid/v1/', credential: 'synthetic-upstream', models: ['m'], capabilities: ['chat'] }],
    keys: [{ id: 'old', name: 'old', ownerId: 'alice', digest: digest(token('a')), enabled: true, models: null,
      quotaTokens: null, usedTokens: 7, reservedTokens: 2, ownerLocked: true, createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'unowned', name: 'unowned', ownerId: null, digest: digest(token('b')), enabled: true, models: null,
      quotaTokens: null, usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
    accounts: [{ userId: 'alice', enabled: true, models: null, period: 'lifetime', scopeIds: null, periods: {} }],
    modelScopes: [], jobs: [], oauthSessions: [], records: [], legacyModelSnapshot: { source: ['m'] },
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  return { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), result = fn(next); root = next; return result } }
}
const sanitizeKey = key => ({ id: key.id, name: key.name, ownerId: key.ownerId, enabled: key.enabled,
  usedTokens: key.usedTokens, reservedTokens: key.reservedTokens })

test('imports old digests once without changing IDs, balances or owner semantics', async () => {
  const state = stateFixture(), central = credentialsFixture()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: id => id === 'alice', sanitizeKey })
  adapter.initialize()
  const migrated = state.read()
  assert.equal(migrated.modelCredentialsVersion, 1)
  assert(migrated.keys.every(key => !Object.hasOwn(key, 'digest')))
  assert.equal(migrated.keys[0].usedTokens, 7); assert.equal(migrated.keys[0].reservedTokens, 2)
  assert.equal(migrated.keys[0].legacyDeviceReadRequired, true)
  assert.equal(Object.hasOwn(migrated.keys[1], 'legacyDeviceReadRequired'), false)
  assert.equal(adapter.requireKey(migrated, token('a')).id, 'old')
  assert.equal(adapter.requireKey(migrated, token('a')).credentialSubject.id, 'alice')
  assert.equal(adapter.requireKey(migrated, token('b')).ownerId, null)
  central.revoke('model-api', 'old')
  assert.throws(() => adapter.requireKey(state.read(), token('a')), { status: 401 })
  const restarted = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  restarted.initialize()
  assert.throws(() => restarted.requireKey(state.read(), token('a')), { status: 401 })
  central.setAvailable(false)
  assert.throws(() => restarted.requireKey(state.read(), token('b')), { status: 503 })
  central.setAvailable(true)
  assert.equal(tokenKeyFrom1114(state.read(), token('b')), null)
})

test('failed import keeps original digest, and mismatched central records never overwrite it', () => {
  const state = stateFixture(), central = credentialsFixture()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  central.setAvailable(false); assert.throws(() => adapter.initialize(), { status: 503 })
  assert.equal(state.read().keys[0].digest, digest(token('a')))
  central.setAvailable(true)
  central.rows.set('old', { id: 'old', type: 'model-api', subjectId: 'alice', resourceId: 'old', originalDigest: digest('different'),
    digest: digest('different'), disabled: false, revokedAt: null, expiresAt: null })
  assert.throws(() => adapter.initialize(), { status: 409 })
  assert.equal(state.read().keys[0].digest, digest(token('a')))
  assert.equal(state.read().modelCredentialsVersion, undefined)
})

test('import retry after model-state failure does not revive a centrally revoked key', () => {
  const original = stateFixture(), central = credentialsFixture()
  let failCommit = true
  const state = { read: original.read, update(fn) { return original.update(root => {
    const result = fn(root)
    if (failCommit) throw new Error('synthetic commit failure')
    return result
  }) } }
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  assert.throws(() => adapter.initialize(), /synthetic commit failure/)
  assert.equal(state.read().keys[0].digest, digest(token('a')))
  central.revoke('model-api', 'old')
  failCommit = false
  adapter.initialize()
  assert.equal(state.read().keys[0].digest, undefined)
  assert.throws(() => adapter.requireKey(state.read(), token('a')), { status: 401 })
})

test('failed issuance revokes the orphan and fresh pending entries recover after central outage', () => {
  const original = stateFixture(), central = credentialsFixture()
  let rejectFinish = false
  const state = { read: original.read, update(fn) { return original.update(root => {
    const result = fn(root)
    if (rejectFinish && root.keys.some(key => key.name === 'pending-create')) {
      rejectFinish = false
      throw new Error('synthetic commit failure')
    }
    return result
  }) } }
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize(); rejectFinish = true
  assert.throws(() => adapter.create({ name: 'pending-create', ownerId: 'alice', quotaTokens: null, models: null },
    { provisionAccount: explicitGrant }), /synthetic commit failure/)
  const orphan = [...central.rows.values()].find(row => row.name === 'pending-create')
  assert(orphan && orphan.revokedAt !== null)
  assert.equal(state.read().keys.some(key => key.name === 'pending-create'), false)
  assert.deepEqual(state.read().modelCredentialPending, [])
  const id = 'stale-id'
  central.rows.set(id, { type: 'model-api', id, resourceId: id, subjectId: 'alice', name: 'stale', disabled: false,
    revokedAt: null, expiresAt: null, createdAt: Date.now(), digest: digest(token('c')) })
  state.update(root => root.modelCredentialPending.push({ id, name: 'stale', ownerId: 'alice', createdAt: new Date().toISOString() }))
  const restarted = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  central.setAvailable(false)
  assert.throws(() => restarted.initialize(), { status: 503 })
  assert.equal(state.read().modelCredentialPending.length, 1)
  assert.equal(central.rows.get(id).revokedAt, null)
  central.setAvailable(true)
  restarted.initialize()
  assert(central.rows.get(id).revokedAt !== null)
  assert.deepEqual(state.read().modelCredentialPending, [])
})

test('new issuance requires an owner and central state controls revocation and disable', () => {
  const state = stateFixture(), central = credentialsFixture()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize()
  assert.throws(() => adapter.create({ name: 'unowned', ownerId: null, quotaTokens: null, models: null }), { status: 400 })
  assert.throws(() => adapter.create({ name: 'no-policy', ownerId: 'alice', quotaTokens: null, models: null }), { status: 403 })
  assert.throws(() => adapter.create({ name: 'no-grant', ownerId: 'alice', quotaTokens: null, models: null },
    { provisionAccount: () => false }), { status: 403 })
  const issued = adapter.create({ name: 'new', ownerId: 'alice', quotaTokens: 20, models: ['m'] }, { provisionAccount: explicitGrant })
  assert.equal(state.read().keys.find(key => key.id === issued.key.id).legacyDeviceReadRequired, false)
  assert.equal(adapter.requireKey(state.read(), issued.token).id, issued.key.id)
  assert(!Object.hasOwn(state.read().keys.find(key => key.id === issued.key.id), 'digest'))
  adapter.change(issued.key.id, { name: 'new', ownerId: 'alice', quotaTokens: 20, models: ['m'], enabled: false })
  assert.throws(() => adapter.requireKey(state.read(), issued.token), { status: 401 })
  adapter.change(issued.key.id, { name: 'new', ownerId: 'alice', quotaTokens: 20, models: ['m'], enabled: true })
  assert.equal(adapter.requireKey(state.read(), issued.token).id, issued.key.id)
  assert.equal(adapter.change(issued.key.id, { name: 'renamed', ownerId: 'alice', quotaTokens: 20, models: ['m'], enabled: true }).name, 'renamed')
  assert.equal(central.get('model-api', issued.key.id).name, 'renamed')
  assert.throws(() => adapter.change(issued.key.id, { name: 'new', ownerId: null, quotaTokens: 20, models: ['m'], enabled: true }), { status: 409 })
  adapter.revoke(issued.key.id, 'alice')
  assert.throws(() => adapter.requireKey(state.read(), issued.token), { status: 401 })
})

test('issuance rechecks entitlement at final commit and compensates a group change', () => {
  const state = stateFixture(), central = credentialsFixture()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize()
  let checks = 0
  const provisionAccount = (_root, subject) => {
    checks++
    if (checks === 2) central.subjects.get('alice').groupIds = []
    return subject.groupIds.includes('group')
  }
  assert.throws(() => adapter.create({ name: 'racing-grant', ownerId: 'alice', quotaTokens: null, models: null },
    { provisionAccount }), { status: 403, code: 'model_entitlement_changed' })
  const orphan = [...central.rows.values()].find(row => row.name === 'racing-grant')
  assert(orphan && orphan.revokedAt !== null)
  assert.equal(state.read().keys.some(key => key.name === 'racing-grant'), false)
  assert.deepEqual(state.read().modelCredentialPending, [])
})

test('rotation returns the central result without a second service read', () => {
  const state = stateFixture(), central = credentialsFixture()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize()
  const originalRotate = central.rotate.bind(central)
  central.rotate = (...args) => { const result = originalRotate(...args); central.setAvailable(false); return result }
  const rotated = adapter.rotate('old', 'alice')
  assert.equal(rotated.credential.id, 'old'); assert.equal(typeof rotated.token, 'string')
  central.setAvailable(true)
  assert.throws(() => adapter.requireKey(state.read(), token('a')), { status: 401 })
  assert.equal(adapter.requireKey(state.read(), rotated.token).id, 'old')
})

test('untrusted rotation result is not returned and is disabled when possible', () => {
  const state = stateFixture(), central = credentialsFixture()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize()
  const originalRotate = central.rotate.bind(central)
  central.rotate = (...args) => { const result = originalRotate(...args); result.credential.resourceId = 'wrong'; return result }
  assert.throws(() => adapter.rotate('old', 'alice'), { status: 503, code: 'credential_rotation_unconfirmed' })
  assert.equal(central.get('model-api', 'old').disabled, true)
  assert.throws(() => adapter.requireKey(state.read(), token('a')), { status: 401 })
})

test('missing group account is not treated as an unbound legacy grant', async () => {
  const state = stateFixture(), central = credentialsFixture(), routes = new Map()
  const ctx = { credentials: central, pluginState: state, route: (path, _options, handler) => routes.set(path, handler),
    effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true })
  assert.equal((await routes.get('v1/models')({ bearerToken: token('a') })).data.length, 1)
  state.update(root => { root.accounts = [] })
  assert.equal((await routes.get('v1/models')({ bearerToken: token('a') })).status, 403)
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize()
  const created = adapter.create({ name: 'group-grant', ownerId: 'alice', quotaTokens: null, models: null },
    { provisionAccount(root, subject) {
      assert.deepEqual(subject.groupIds, ['group'])
      root.accounts.push({ userId: subject.id, enabled: true, models: null, period: 'lifetime', scopeIds: [], periods: {} })
      return true
    } })
  assert.equal(adapter.requireKey(state.read(), created.token).id, created.key.id)
  state.update(root => { root.accounts[0].enabled = false })
  assert.throws(() => adapter.requireKey(state.read(), created.token), { status: 403 })
})

test('legacy owned key without account stays denied while new group key can provision', async () => {
  const state = stateFixture(), central = credentialsFixture(), routes = new Map()
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => true, sanitizeKey })
  adapter.initialize()
  const created = adapter.create({ name: 'group-key', ownerId: 'alice', quotaTokens: null, models: null }, { provisionAccount: explicitGrant })
  state.update(root => {
    root.accounts = []
    root.modelScopes = [{ id: 'scope', groupIds: ['group'], items: [{ sourceId: 'source', model: 'm' }] }]
    root.modelGroupPolicies = [{ groupId: 'group', enabled: true, priority: 1, period: 'lifetime', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }]
  })
  assert.throws(() => adapter.requireKey(state.read(), token('a')), { status: 403 })
  const ctx = { credentials: central, pluginState: state, route: (path, _options, handler) => routes.set(path, handler),
    effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true, fetcher: async () => Response.json({ choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }) })
  const result = await routes.get('v1/chat/completions')({ bearerToken: created.token },
    { input: { model: 'm', messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1 }, signal: AbortSignal.timeout(1000) })
  assert.equal(result.usage.total_tokens, 3)
  assert.equal(state.read().accounts[0].userId, 'alice')
  assert.equal(state.read().accounts[0].periods.lifetime.usedTokens, 3)
})

test('only legacy owned keys require device:read; explicitly granted new service credentials do not', () => {
  const state = stateFixture(), central = credentialsFixture()
  central.subjects.set('worker', { id: 'worker', kind: 'service', permissions: [], groupIds: ['service-group'] })
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail,
    isActiveUser: () => false, sanitizeKey })
  adapter.initialize()
  assert.throws(() => adapter.requireKey(state.read(), token('a')), { status: 403 })
  assert.equal(adapter.requireKey(state.read(), token('b')).id, 'unowned')
  const created = adapter.create({ name: 'worker-key', ownerId: 'worker', quotaTokens: null, models: null },
    { provisionAccount(root, subject) {
      assert.equal(subject.kind, 'service')
      root.accounts.push({ userId: subject.id, enabled: true })
      return true
    } })
  assert.equal(adapter.requireKey(state.read(), created.token).id, created.key.id)
  state.update(root => { root.accounts.find(item => item.userId === 'worker').enabled = false })
  assert.throws(() => adapter.requireKey(state.read(), created.token), { status: 403 })
})

test('model routes use the central verifier for reads and quota reservations', async () => {
  const state = stateFixture(), central = credentialsFixture(), routes = new Map()
  const ctx = { credentials: central, pluginState: state, route: (path, _options, handler) => routes.set(path, handler),
    effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true, fetcher: async () => Response.json({ choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }) })
  const models = () => routes.get('v1/models')({ bearerToken: token('a') })
  assert.equal((await models()).data[0].id, 'm')
  const response = await routes.get('v1/chat/completions')({ bearerToken: token('a') }, {
    input: { model: 'm', messages: [{ role: 'user', content: 'hello' }], max_tokens: 1 }, signal: AbortSignal.timeout(1000),
  })
  assert.equal(response.usage.total_tokens, 3)
  assert.equal(state.read().keys[0].usedTokens, 10)
  central.revoke('model-api', 'old')
  assert.equal((await models()).status, 401)
  central.setAvailable(false)
  assert.equal((await models()).status, 503)
})
