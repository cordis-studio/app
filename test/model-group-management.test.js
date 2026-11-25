import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGroupManagement } from '../plugins/model-services/model-group-management.js'
import { modelEntitlementAllows, modelQuotaDecision, resolveModelEntitlements } from '../plugins/model-services/model-entitlements.js'

class GatewayError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code }
}
const fail = (status, code) => { throw new GatewayError(status, code) }
const policy = (groupId, changes = {}) => ({ groupId, enabled: true, priority: 1, period: 'monthly', timeZone: 'UTC',
  quotaTokens: 100, quotaImages: null, quotaVideoSeconds: 10, quotaAudioRequests: 1, quotaToolRequests: 0, ...changes })

function harness(initial = {}, groupReader = id => ({ id, name: 'Fixture group' })) {
  let root = structuredClone(initial), commits = 0
  const routes = new Map()
  const withErrors = fn => async (...args) => {
    try { return await fn(...args) } catch (error) {
      if (error instanceof GatewayError) return { status: error.status, error: error.code }
      throw error
    }
  }
  const checkManager = principal => { if (!principal?.manager) fail(403, 'forbidden') }
  const mutation = fn => withErrors(async (request, context) => {
    checkManager(context.principal)
    if (!await context.reauthorize()) fail(403, 'forbidden')
    return fn(request, context)
  })
  const credentials = groupReader === null ? null : { group: id => groupReader(id) }
  registerModelGroupManagement({ route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, { options, handler }),
    read: () => structuredClone(root), update: fn => {
      const next = structuredClone(root), result = fn(next)
      root = next; commits++; return result
    }, withErrors, mutation, checkManager, fail, credentials, maxRequestBytes: 4096 })
  const call = (method, path, { input, id, manager = true, allowed = true } = {}) => routes.get(`${method} ${path}`).handler({}, {
    principal: { manager }, input, params: { id }, reauthorize: async () => allowed,
  })
  return { call, routes, state: () => structuredClone(root), commits: () => commits }
}

test('manager routes are scoped, bounded and disclose only policy fields', async () => {
  const h = harness({ modelGroupPolicies: [policy('g2', { internalPrivateValue: 'not returned' }), policy('g1')] },
    id => id === 'g2' ? null : { id, name: 'Active' })
  assert.deepEqual(await h.call('GET', 'gateway/group-policies', { manager: false }), { status: 403, error: 'forbidden' })
  const result = await h.call('GET', 'gateway/group-policies')
  assert.deepEqual(result.policies.map(item => item.groupId), ['g1', 'g2'])
  assert.equal(Object.hasOwn(result.policies[1], 'internalPrivateValue'), false)
  assert.equal(h.routes.get('POST gateway/group-policies').options.maxBodyBytes, 4096)
  assert.equal(h.routes.get('GET gateway/group-policies').options.permission, 'device:read')
  assert.deepEqual(await h.call('POST', 'gateway/group-policies', { input: policy('g3'), allowed: false }), { status: 403, error: 'forbidden' })
  assert.equal(h.commits(), 0)
})

test('create and edit validate fields, active groups and preserve unrelated account ledgers', async () => {
  const accounts = [{ userId: 'user', periods: { '2026-11': { usedTokens: 12, reservedTokens: 5 } } }]
  const records = [{ id: 'pending', accountPeriod: '2026-11', reservedTokens: 5 }]
  const h = harness({ accounts, records, modelGroupPolicies: [policy('old', { internalPrivateValue: 'keep internally' })] })
  const created = await h.call('POST', 'gateway/group-policies', { input: policy('new', { priority: 0 }) })
  assert.equal(created.policy.groupId, 'new')
  assert.equal(created.policy.priority, 0)
  assert.deepEqual(await h.call('POST', 'gateway/group-policies', { input: policy('new') }), { status: 409, error: 'conflict' })
  const changed = await h.call('PUT', 'gateway/group-policies/:id', { id: 'old', input: policy('old', { period: 'lifetime', priority: 2 }) })
  assert.equal(changed.policy.period, 'lifetime')
  assert.equal(Object.hasOwn(changed.policy, 'internalPrivateValue'), false)
  assert.equal(h.state().modelGroupPolicies[0].internalPrivateValue, 'keep internally')
  assert.deepEqual(h.state().accounts, accounts); assert.deepEqual(h.state().records, records)
  assert.deepEqual(await h.call('PUT', 'gateway/group-policies/:id', { id: 'old', input: policy('new') }), { status: 400, error: 'invalid_input' })
  assert.deepEqual(await h.call('PUT', 'gateway/group-policies/:id', { id: 'missing', input: policy('missing') }), { status: 404, error: 'not_found' })
  for (const invalid of [
    policy('g', { enabled: 'yes' }), policy('g', { priority: -1 }), policy('g', { priority: 1.5 }),
    policy('g', { priority: Number.MAX_SAFE_INTEGER + 1 }), policy('g', { quotaTokens: -1 }),
    policy('g', { quotaImages: 0.5 }), policy('g', { quotaVideoSeconds: Number.MAX_SAFE_INTEGER + 1 }),
    policy('g', { timeZone: 'No/Such_Timezone' }), policy('g', { period: 'week' }),
    policy('g', { unexpected: 'private' }), policy('invalid id'),
    Object.fromEntries(Object.entries(policy('g')).filter(([field]) => field !== 'quotaToolRequests')),
  ]) assert.deepEqual(await h.call('POST', 'gateway/group-policies', { input: invalid }), { status: 400, error: 'invalid_input' })
})

test('disabled or missing groups cannot be created or edited but existing entries can be removed', async () => {
  const h = harness({ accounts: [{ userId: 'user', periods: { lifetime: { usedTokens: 7 } } }],
    modelScopes: [{ id: 'scope', groupIds: ['inactive'], items: [{ sourceId: 'upstream', model: 'model' }] }],
    records: [{ id: 'pending', reservedTokens: 3 }], modelGroupPolicies: [policy('inactive')] },
    id => id === 'inactive' || id === 'missing' ? null : { id, name: 'Active' })
  assert.equal((await h.call('GET', 'gateway/group-policies')).policies[0].groupId, 'inactive')
  assert.deepEqual(await h.call('POST', 'gateway/group-policies', { input: policy('missing') }), { status: 400, error: 'invalid_group' })
  assert.deepEqual(await h.call('PUT', 'gateway/group-policies/:id', { id: 'inactive', input: policy('inactive') }),
    { status: 400, error: 'invalid_group' })
  assert.deepEqual(await h.call('DELETE', 'gateway/group-policies/:id', { id: 'inactive' }), { ok: true })
  assert.equal(h.state().modelGroupPolicies.length, 0)
  assert.equal(h.state().accounts[0].periods.lifetime.usedTokens, 7)
  assert.deepEqual(h.state().modelScopes[0].groupIds, ['inactive'])
  assert.equal(h.state().records[0].reservedTokens, 3)
})

test('credential outage, malformed service data and group loss during a write fail closed', async () => {
  const missing = harness({}, null)
  assert.deepEqual(await missing.call('GET', 'gateway/group-policies'), { status: 503, error: 'credentials_unavailable' })
  assert.deepEqual(await missing.call('POST', 'gateway/group-policies', { input: policy('g') }), { status: 503, error: 'credentials_unavailable' })
  const broken = harness({ modelGroupPolicies: [policy('g')] }, () => { throw new Error('private error') })
  assert.deepEqual(await broken.call('GET', 'gateway/group-policies'), { status: 503, error: 'credentials_unavailable' })
  assert.deepEqual(await broken.call('DELETE', 'gateway/group-policies/:id', { id: 'g' }), { status: 503, error: 'credentials_unavailable' })
  assert.equal(broken.commits(), 0)
  for (const group of [undefined, { id: 'wrong', name: 'Group' }, { id: 'g' }, Promise.resolve({ id: 'g', name: 'Group' })]) {
    const invalid = harness({}, () => group)
    assert.deepEqual(await invalid.call('POST', 'gateway/group-policies', { input: policy('g') }),
      { status: 503, error: 'credentials_unavailable' })
  }
  let calls = 0
  const race = harness({ accounts: [{ userId: 'user', periods: {} }] }, id => ++calls === 1 ? { id, name: 'Active' } : null)
  const before = race.state()
  assert.deepEqual(await race.call('POST', 'gateway/group-policies', { input: policy('g') }), { status: 400, error: 'invalid_group' })
  assert.equal(race.commits(), 0); assert.deepEqual(race.state(), before)
})

test('policy cap and corrupted duplicate state fail without changing the ledger', async () => {
  const accounts = [{ userId: 'user', periods: { lifetime: { usedTokens: 7, reservedTokens: 2 } } }]
  const full = harness({ accounts, modelGroupPolicies: Array.from({ length: 1000 }, (_, index) => policy(`g${index}`)) })
  assert.deepEqual(await full.call('POST', 'gateway/group-policies', { input: policy('new') }), { status: 400, error: 'limit_reached' })
  assert.equal(full.commits(), 0); assert.deepEqual(full.state().accounts, accounts)
  const duplicate = harness({ modelGroupPolicies: [policy('g'), policy('g')] })
  assert.deepEqual(await duplicate.call('GET', 'gateway/group-policies'), { status: 503, error: 'gateway_unavailable' })
  assert.deepEqual(await duplicate.call('DELETE', 'gateway/group-policies/:id', { id: 'g' }), { status: 503, error: 'gateway_unavailable' })
  assert.equal(duplicate.commits(), 0)
})

test('saved group policy feeds entitlement resolution without changing existing reservations', async () => {
  const ledger = { usedTokens: 2, reservedTokens: 1 }
  const h = harness({ accounts: [{ userId: 'alice', enabled: true, models: null, scopeIds: [], quotaOverrides: {},
    period: 'monthly', timeZone: 'UTC', periods: { '2026-11': ledger } }],
    modelScopes: [{ id: 'scope', groupIds: ['g'], items: [{ sourceId: 'upstream', model: 'model' }] }] })
  assert.equal((await h.call('POST', 'gateway/group-policies', { input: policy('g', { quotaTokens: 4 }) })).policy.groupId, 'g')
  const key = { id: 'key', ownerId: 'alice', models: null, quotaTokens: null }
  const subject = { id: 'alice', kind: 'user', permissions: ['device:read'], groupIds: ['g'] }
  const resolve = () => resolveModelEntitlements({ root: h.state(), key, subject })
  let access = resolve()
  assert(modelEntitlementAllows(access, key, { sourceId: 'upstream', model: 'model' }))
  assert.deepEqual(modelQuotaDecision(access, key, { ledger, requested: { tokens: 1 } }), { allowed: true })
  assert.deepEqual(modelQuotaDecision(access, key, { ledger, requested: { tokens: 2 } }),
    { allowed: false, reason: 'quota_exceeded', field: 'quotaTokens' })
  assert.deepEqual(await h.call('DELETE', 'gateway/group-policies/:id', { id: 'g' }), { ok: true })
  access = resolve()
  assert.deepEqual(modelQuotaDecision(access, key, { ledger, requested: { tokens: 1 } }),
    { allowed: false, reason: 'quota_not_configured', field: 'quotaTokens' })
  assert.deepEqual(h.state().accounts[0].periods['2026-11'], ledger)
})
