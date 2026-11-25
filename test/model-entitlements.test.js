import assert from 'node:assert/strict'
import test from 'node:test'
import { MODEL_QUOTA_FIELDS, modelEntitlementAllows, modelExplicitScopeAllows, modelHasExplicitScope, modelQuotaDecision, resolveModelEntitlements } from '../plugins/model-services/model-entitlements.js'

const owner = 'user-a'
const subject = groups => ({ id: owner, kind: 'user', permissions: ['device:read'], groupIds: groups })
const key = overrides => ({ id: 'key-a', ownerId: owner, models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0, ...overrides })
const group = (groupId, priority, limits = {}, extra = {}) => ({ groupId, enabled: true, priority, period: 'monthly', timeZone: 'UTC',
  quotaTokens: 100, quotaImages: 100, quotaVideoSeconds: 100, quotaAudioRequests: 100, quotaToolRequests: 100, ...limits, ...extra })
const account = overrides => ({ userId: owner, enabled: true, models: null, scopeIds: ['direct'], period: 'monthly', timeZone: 'UTC',
  quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {}, ...overrides })
const fixture = acct => ({ accounts: acct ? [acct] : [], upstreams: [{ id: 'a', enabled: true, routingKey: 'upstream-a' },
  { id: 'b', enabled: true, routingKey: 'upstream-b' }], legacyModelSnapshot: { a: ['old'] },
  modelScopes: [
    { id: 'direct', items: [{ sourceId: 'a', model: 'shared' }] },
    { id: 'g1scope', groupIds: ['g1'], items: [{ sourceId: 'b', model: 'shared' }] },
    { id: 'g2scope', groupIds: ['g2'], items: [{ sourceId: 'a', model: 'g2-model' }] },
  ], modelGroupPolicies: [group('g1', 3), group('g2', 3)] })
const resolve = (root, groups = ['g1', 'g2'], options = {}) => resolveModelEntitlements({ root, key: key(), subject: subject(groups), ...options })

test('scope grants union by source/model, while account and credential limits only narrow', () => {
  const root = fixture(account({ models: ['shared'] }))
  let policy = resolve(root)
  assert(modelEntitlementAllows(policy, key(), { sourceId: 'a', model: 'shared' }))
  assert(modelEntitlementAllows(policy, key(), { sourceId: 'b', model: 'shared' }))
  assert(!modelEntitlementAllows(policy, key(), { sourceId: 'a', model: 'g2-model' }))
  assert(!modelEntitlementAllows(policy, key(), { sourceId: 'c', model: 'shared' }))
  assert(!modelEntitlementAllows(policy, key(), { sourceId: 'a', model: 'newly-discovered' }))
  const restricted = key({ models: ['cordiss:upstream-b:shared'] })
  assert(modelEntitlementAllows(policy, restricted, { sourceId: 'b', routingKey: 'upstream-b', model: 'shared', requested: 'cordiss:upstream-b:shared' }))
  assert(!modelEntitlementAllows(policy, restricted, { sourceId: 'a', routingKey: 'upstream-a', model: 'shared', requested: 'cordiss:upstream-b:shared' }))
  assert(!modelEntitlementAllows(policy, restricted, { sourceId: 'b', routingKey: 'upstream-b', model: 'shared' }))
  policy = resolve(root, ['g1', 'g2'], { credentialGroupIds: ['g1'] })
  assert.deepEqual(policy.groupIds, ['g1'])
  assert(modelEntitlementAllows(policy, key(), { sourceId: 'b', model: 'shared' }))
  assert(!policy.scopes.get('a')?.has('g2-model'))
})

test('legacy snapshots and unlimited values are preserved without expanding ownerless keys', () => {
  const root = fixture(account({ scopeIds: null }))
  const policy = resolve(root)
  assert(policy.scopes.get('a').has('old'))
  assert(policy.scopes.get('b').has('shared'))
  assert(!policy.scopes.get('a').has('shared'))
  for (const field of MODEL_QUOTA_FIELDS) { assert.equal(policy.limits[field], null); assert.equal(policy.limitSources[field], 'user') }
  const ownerless = key({ ownerId: null, quotaTokens: 4, usedTokens: 3 })
  const legacy = resolveModelEntitlements({ root, key: ownerless, subject: subject(['g1']) })
  assert.deepEqual(legacy.groupIds, [])
  assert(legacy.scopes.get('a').has('old')); assert(!legacy.scopes.has('b'))
  assert.deepEqual(modelQuotaDecision(legacy, ownerless, { requested: { tokens: 2 } }),
    { allowed: false, reason: 'quota_exceeded', field: 'quotaTokens', key: true })
})

test('per-dimension overrides and highest group priority never add limits', () => {
  const root = fixture(account({ quotaOverrides: { quotaTokens: 7, quotaImages: null } }))
  root.modelGroupPolicies = [
    group('g1', 3, { quotaTokens: 90, quotaImages: 2, quotaVideoSeconds: 8, quotaAudioRequests: null, quotaToolRequests: 3 }),
    group('g2', 3, { quotaTokens: 20, quotaImages: 6, quotaVideoSeconds: null, quotaAudioRequests: 1, quotaToolRequests: 0 }),
    group('g3', 2, { quotaTokens: 1, quotaVideoSeconds: 1 }),
  ]
  const policy = resolve(root, ['g1', 'g2', 'g3'])
  assert.deepEqual(policy.limits, { quotaTokens: 7, quotaImages: null, quotaVideoSeconds: 8, quotaAudioRequests: 1, quotaToolRequests: 0 })
  assert.equal(policy.quotaPriority, 3); assert.deepEqual(policy.quotaGroupIds, ['g1', 'g2'])
  assert.equal(policy.limitSources.quotaImages, 'user')
  assert.deepEqual(modelQuotaDecision(policy, key(), { ledger: { usedTokens: 5, reservedTokens: 1 }, requested: { tokens: 2 } }),
    { allowed: false, reason: 'quota_exceeded', field: 'quotaTokens' })
  assert.deepEqual(modelQuotaDecision(policy, key(), { ledger: {}, requested: { images: 10000 } }), { allowed: true })
  assert.deepEqual(modelQuotaDecision(policy, key(), { ledger: {}, requested: { toolRequests: 1 } }),
    { allowed: false, reason: 'quota_exceeded', field: 'quotaToolRequests' })
})

test('missing inherited policy denies consumption, but never invents unlimited quota', () => {
  const root = fixture(account({ quotaOverrides: {} }))
  const policy = resolve(root, [])
  assert.equal(policy.limits.quotaTokens, undefined)
  assert.equal(policy.limitSources.quotaTokens, 'unconfigured')
  assert(modelEntitlementAllows(policy, key(), { sourceId: 'a', model: 'shared' }))
  assert.deepEqual(modelQuotaDecision(policy, key(), { ledger: {}, requested: { tokens: 1 } }),
    { allowed: false, reason: 'quota_not_configured', field: 'quotaTokens' })
  assert.deepEqual(modelQuotaDecision(policy, key(), { ledger: {}, requested: {} }), { allowed: true })
})

test('group-only user provisions an empty direct account with a deterministic calendar', () => {
  const root = fixture(null)
  const before = JSON.stringify(root)
  const policy = resolve(root, ['g1'])
  assert.deepEqual(policy.calendar, { period: 'monthly', timeZone: 'UTC' })
  assert.deepEqual(policy.provision.scopeIds, [])
  assert.deepEqual(policy.provision.quotaOverrides, {})
  assert.deepEqual(policy.provision.periods, {})
  assert(policy.scopes.get('b').has('shared'))
  assert(!policy.scopes.has('a')) // no legacy fallback for a new group-only user
  assert.equal(JSON.stringify(root), before) // resolution does not allocate or modify a ledger
  assert.throws(() => resolve(root, []), { code: 'group_account_unavailable' })
  root.modelGroupPolicies[0].timeZone = undefined
  assert.throws(() => resolve(root, ['g1']), { code: 'quota_calendar_invalid' })
})

test('conflicting calendars fail closed without touching historical ledgers or reservations', () => {
  const ledger = { usedTokens: 50, reservedTokens: 11, images: 2, reservedImages: 1 }
  const root = fixture(account({ quotaOverrides: {}, periods: { '2026-11': ledger } }))
  const before = JSON.stringify(root)
  root.modelGroupPolicies[1].timeZone = 'Asia/Shanghai'
  assert.throws(() => resolve(root), { code: 'quota_calendar_conflict' })
  root.modelGroupPolicies[1].timeZone = 'UTC'
  assert.equal(JSON.stringify(root), before)
  root.modelGroupPolicies[1].period = 'lifetime'
  assert.throws(() => resolve(root), { code: 'quota_calendar_conflict' })
  assert.deepEqual(root.accounts[0].periods['2026-11'], ledger)
  assert.throws(() => resolve(fixture(account({ enabled: false, quotaOverrides: {} }))), { code: 'account_disabled' })
})

test('lifetime policies do not conflict merely because their unused time zones differ', () => {
  const root = fixture(account({ period: 'lifetime', timeZone: 'Asia/Shanghai', quotaOverrides: {} }))
  root.modelGroupPolicies = [group('g1', 3, {}, { period: 'lifetime', timeZone: 'UTC' }),
    group('g2', 3, {}, { period: 'lifetime', timeZone: 'America/New_York' })]
  assert.deepEqual(resolve(root).calendar, { period: 'lifetime', timeZone: 'UTC' })
})

test('user and key counters constrain independently and shared user reservations cannot be bypassed', () => {
  const root = fixture(account({ quotaOverrides: { quotaTokens: 10 } }))
  const policy = resolve(root, [])
  const ledger = { usedTokens: 5, reservedTokens: 3 }
  const first = key({ id: 'key-a', quotaTokens: 8, usedTokens: 1, reservedTokens: 0 })
  const second = key({ id: 'key-b', quotaTokens: 8, usedTokens: 0, reservedTokens: 0 })
  assert.deepEqual(modelQuotaDecision(policy, first, { ledger, requested: { tokens: 2 } }), { allowed: true })
  assert.deepEqual(modelQuotaDecision(policy, second, { ledger, requested: { tokens: 3 } }),
    { allowed: false, reason: 'quota_exceeded', field: 'quotaTokens' })
  assert.deepEqual(modelQuotaDecision(policy, key({ quotaTokens: 2, usedTokens: 1 }), { ledger: {}, requested: { tokens: 2 } }),
    { allowed: false, reason: 'quota_exceeded', field: 'quotaTokens', key: true })
})

test('invalid or inactive identity, malformed group policies and overflow fail closed', () => {
  const root = fixture(account({ quotaOverrides: {} }))
  assert.throws(() => resolve(root, ['g1'], { subject: null }), { code: 'subject_unavailable' })
  assert.throws(() => resolve(root, ['g1'], { subject: { ...subject(['g1']), disabled: true } }), { code: 'subject_unavailable' })
  assert.throws(() => resolve(root, ['g1'], { subject: { ...subject(['g1']), kind: 'unknown' } }), { code: 'subject_unavailable' })
  assert.throws(() => resolve(root, ['g1'], { credentialGroupIds: 'g1' }), { code: 'credential_groups_invalid' })
  delete root.modelGroupPolicies[0].quotaTokens
  assert.throws(() => resolve(root, ['g1']), { code: 'quota_policy_invalid' })
  root.modelGroupPolicies[0].quotaTokens = 100
  const policy = resolve(root, ['g1'])
  assert.throws(() => modelQuotaDecision(policy, key(), { ledger: { usedTokens: Number.MAX_SAFE_INTEGER }, requested: { tokens: 1 } }),
    { code: 'quota_ledger_invalid' })
  assert.throws(() => modelQuotaDecision(policy, key(), { ledger: { usedTokens: null }, requested: { tokens: 1 } }),
    { code: 'quota_ledger_invalid' })
  assert.throws(() => modelQuotaDecision(policy, key(), { ledger: {}, requested: { tokens: null } }), { code: 'quota_input_invalid' })
  assert.throws(() => modelQuotaDecision(policy, key(), { ledger: {}, requested: { image: 1 } }), { code: 'quota_input_invalid' })
  assert.throws(() => modelQuotaDecision(policy, key(), { requested: { tokens: 1 } }), { code: 'quota_input_invalid' })
  assert.throws(() => resolve(fixture(account({ quotaOverrides: null }))), { code: 'quota_override_invalid' })
  assert.throws(() => resolve(fixture(account({ scopeIds: 'invalid' }))), { code: 'scope_invalid' })
})

test('new model credentials support active user or service subjects without device:read', () => {
  const root = fixture(account({ quotaOverrides: {} }))
  for (const kind of ['user', 'service']) {
    const actor = { ...subject(['g1']), kind, permissions: [] }
    const policy = resolveModelEntitlements({ root, key: key(), subject: actor })
    assert(modelEntitlementAllows(policy, key(), { sourceId: 'a', model: 'shared' }))
    assert(modelEntitlementAllows(policy, key(), { sourceId: 'b', model: 'shared' }))
    assert(modelHasExplicitScope(policy, key(), { root, subject: actor }))
  }
})

test('new issuance requires an explicit applicable direct/group item, not just the legacy snapshot', () => {
  const actor = { ...subject(['g1']), permissions: [] }, credential = key()
  const legacyOnly = fixture(account({ scopeIds: null }))
  legacyOnly.modelScopes = []
  let policy = resolveModelEntitlements({ root: legacyOnly, key: credential, subject: actor })
  assert(policy.scopes.get('a').has('old'))
  assert.equal(modelHasExplicitScope(policy, credential, { root: legacyOnly, subject: actor }), false)

  const groupOnly = fixture(account({ scopeIds: [], quotaOverrides: {} }))
  groupOnly.modelScopes = [{ id: 'g1scope', groupIds: ['g1'], items: [{ sourceId: 'b', model: 'shared' }] }]
  policy = resolveModelEntitlements({ root: groupOnly, key: credential, subject: actor })
  assert(modelHasExplicitScope(policy, credential, { root: groupOnly, subject: actor }))
  const notYetProvisioned = fixture(null)
  notYetProvisioned.modelScopes = [{ id: 'g1scope', groupIds: ['g1'], items: [{ sourceId: 'b', model: 'shared' }] }]
  const preview = resolveModelEntitlements({ root: notYetProvisioned, key: credential, subject: actor })
  assert(preview.provision)
  assert(modelHasExplicitScope(preview, credential, { root: notYetProvisioned, subject: actor }))
  assert.equal(modelHasExplicitScope(policy, credential, { root: groupOnly, subject: { ...actor, groupIds: [] } }), false)
  assert.equal(modelHasExplicitScope(policy, credential, { root: groupOnly, subject: actor, credentialGroupIds: [] }), false)
  groupOnly.upstreams[1].enabled = false
  assert.equal(modelHasExplicitScope(policy, credential, { root: groupOnly, subject: actor }), false)
  groupOnly.upstreams[1].enabled = true
  groupOnly.accounts[0].models = ['other']
  assert.equal(modelHasExplicitScope(policy, credential, { root: groupOnly, subject: actor }), false)
  groupOnly.accounts[0].models = ['shared']
  const qualified = key({ models: ['cordiss:upstream-b:shared'] })
  const qualifiedPolicy = resolveModelEntitlements({ root: groupOnly, key: qualified, subject: actor })
  assert(modelHasExplicitScope(qualifiedPolicy, qualified, { root: groupOnly, subject: actor }))
  assert.equal(modelHasExplicitScope(qualifiedPolicy, key({ models: [] }), { root: groupOnly, subject: actor }), false)
  groupOnly.modelScopes[0].items = []
  assert.equal(modelHasExplicitScope(qualifiedPolicy, qualified, { root: groupOnly, subject: actor }), false)
})

test('exact scope checks reject legacy-only entries, other sources and revoked groups', () => {
  const root = fixture(account({ scopeIds: null })), actor = { ...subject(['g1']), permissions: [] }, credential = key()
  const policy = resolveModelEntitlements({ root, key: credential, subject: actor })
  assert(modelEntitlementAllows(policy, credential, { sourceId: 'a', model: 'old' }))
  assert.equal(modelExplicitScopeAllows(policy, credential, { root, subject: actor, sourceId: 'a', model: 'old' }), false)
  assert(modelExplicitScopeAllows(policy, credential, { root, subject: actor, sourceId: 'b', model: 'shared', routingKey: 'upstream-b' }))
  assert.equal(modelExplicitScopeAllows(policy, credential, { root, subject: actor, sourceId: 'a', model: 'shared' }), false)
  assert.equal(modelExplicitScopeAllows(policy, credential, { root, subject: actor, sourceId: 'b', model: 'shared', routingKey: 'upstream-a' }), false)
  assert.equal(modelExplicitScopeAllows(policy, credential, { root, subject: { ...actor, groupIds: [] }, sourceId: 'b', model: 'shared' }), false)
  assert.equal(modelExplicitScopeAllows(policy, credential, { root, subject: actor, sourceId: 'b', model: 'shared', credentialGroupIds: [] }), false)
  root.upstreams[1].enabled = false
  assert.equal(modelExplicitScopeAllows(policy, credential, { root, subject: actor, sourceId: 'b', model: 'shared' }), false)
})
