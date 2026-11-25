import assert from 'node:assert/strict'
import test from 'node:test'
import { initializePixaiLoraPolicy, pixaiJobDependenciesAllowed, pixaiLoraDependenciesAllowed, pixaiLoraRegistered,
  registerVerifiedPixaiLora, scopedPixaiJob } from '../plugins/model-services/pixai-lora-policy.js'
import { modelEntitlementAllows, modelExplicitScopeAllows, resolveModelEntitlements } from '../plugins/model-services/model-entitlements.js'

const source = (id, changes = {}) => ({ id, provider: 'pixai', baseUrl: 'https://api.pixai.art/v2/', credential: 'fixture-secret',
  enabled: true, capabilities: ['images', 'videos'], models: ['base'], ...changes })
const version = (id, changes = {}) => ({ id, modelId: '17', name: `LoRA ${id}`, modelType: 'SDXL_LORA', status: 'available', ...changes })
const base = () => ({ accounts: [{ userId: 'alice', enabled: true, models: null, scopeIds: ['scope'], period: 'monthly', timeZone: 'UTC',
  quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }],
  modelScopes: [{ id: 'scope', items: [{ sourceId: 'a', model: 'base' }, { sourceId: 'b', model: 'base' }, { sourceId: 'b', model: '200' }] }],
  modelGroupPolicies: [], legacyModelSnapshot: {}, upstreams: [source('a'), source('b')], jobs: [] })
const key = (changes = {}) => ({ id: 'key-a', ownerId: 'alice', models: null, ...changes })
const subject = { id: 'alice', kind: 'user', permissions: ['device:read'], groupIds: [] }
function callbacks(root, credential) {
  const policy = resolveModelEntitlements({ root, key: credential, subject })
  return {
    modelAclAllowed: (_root, item, model) => (item.models == null || item.models.includes(model)) &&
      (policy.account?.models == null || policy.account.models.includes(model)),
    sourceAllowed: (_root, item, upstream, model) => modelEntitlementAllows(policy, item, {
      sourceId: upstream.id, model, routingKey: upstream.routingKey ?? upstream.id,
    }),
    sourceExplicitAllowed: (_root, item, upstream, model) => modelExplicitScopeAllows(policy, item, {
      root: _root, subject, sourceId: upstream.id, model, routingKey: upstream.routingKey ?? upstream.id,
    }),
  }
}

test('only explicitly verified official LoRA versions enter the separate registry', () => {
  const upstream = source('a'), originalModels = [...upstream.models]
  assert.deepEqual(registerVerifiedPixaiLora(upstream, version('200')), { id: '200', modelId: '17', name: 'LoRA 200' })
  assert(pixaiLoraRegistered(upstream, '200'))
  registerVerifiedPixaiLora(upstream, version('200', { name: 'Renamed' }))
  assert.equal(upstream.pixaiLoraVersions.length, 1)
  assert.equal(upstream.pixaiLoraVersions[0].name, 'Renamed')
  assert.equal(pixaiLoraRegistered({ ...upstream, credential: 'another-account' }, '200'), false)
  assert.deepEqual(upstream.models, originalModels)
  for (const bad of [version('x'), version('201', { modelType: 'SDXL_MODEL' }), version('201', { status: 'deleted' }),
    version('201', { name: 'contains fixture-secret' }), version('201', { modelId: 'not-numeric' })]) {
    assert.throws(() => registerVerifiedPixaiLora(upstream, bad), { code: 'unsupported_lora' })
  }
  for (const invalid of [source('a', { baseUrl: 'https://other.example/v2/' }), source('a', { enabled: false }),
    source('a', { credential: null }), source('a', { baseUrl: 'https://api.pixai.art/v2/?redirect=1' })]) {
    assert.throws(() => registerVerifiedPixaiLora(invalid, version('201')), { code: 'upstream_unconfigured' })
  }
})

test('generation needs both the exact selected source and explicit LoRA collection grant', () => {
  const root = base(), a = source('a'), b = source('b'), credential = key()
  registerVerifiedPixaiLora(a, version('200')); registerVerifiedPixaiLora(b, version('200'))
  const checks = callbacks(root, credential)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: [], ...checks }), false)
  initializePixaiLoraPolicy(root)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: a, dependencies: ['200'], ...checks }), false)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: ['200'], ...checks }), true)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: ['201'], ...checks }), false)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: [], ...checks }), true)
  const narrowed = key({ models: ['base'] })
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: narrowed, source: b, dependencies: ['200'], ...callbacks(root, narrowed) }), false)
  root.accounts[0].models = ['base']
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: ['200'], ...callbacks(root, credential) }), false)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: ['200'],
    modelAclAllowed: () => true, sourceAllowed: () => Promise.resolve(true), sourceExplicitAllowed: () => true }), false)
  assert.throws(() => pixaiLoraDependenciesAllowed({ root, key: credential, source: b, dependencies: ['200'],
    modelAclAllowed: () => true, sourceAllowed: () => { throw new Error('credentials unavailable') }, sourceExplicitAllowed: () => true }), /credentials unavailable/)
})

test('migration marks only already-present PixAI jobs and does not invent missing dependencies', () => {
  const root = { jobs: [{ id: 'old-known', kind: 'pixai_image', modelDependencies: ['200'] },
    { id: 'old-unknown', kind: 'pixai_image' }, { id: 'fish', kind: 'fish_mcp_media' }] }
  initializePixaiLoraPolicy(root)
  assert.equal(root.pixaiLoraPolicyVersion, 1)
  assert.equal(root.jobs[0].pixaiLoraAccess, 'legacy-v1')
  assert.equal(root.jobs[1].pixaiLoraAccess, 'legacy-v1')
  assert.equal(Object.hasOwn(root.jobs[1], 'modelDependencies'), false)
  assert.equal(Object.hasOwn(root.jobs[2], 'pixaiLoraAccess'), false)
  root.jobs.push({ id: 'unmarked-after-upgrade', kind: 'pixai_image' })
  initializePixaiLoraPolicy(root)
  assert.equal(Object.hasOwn(root.jobs[3], 'pixaiLoraAccess'), false)
  assert.equal(scopedPixaiJob(root, { id: 'new', kind: 'pixai_image', modelDependencies: ['200'] }).pixaiLoraAccess, 'scoped-v1')
  assert.throws(() => scopedPixaiJob(root, { id: 'new', kind: 'pixai_image' }), { code: 'lora_state_invalid' })
  const inconsistent = { jobs: [{ kind: 'pixai_image' }, { kind: 'pixai_image', pixaiLoraAccess: 'scoped-v1' }] }
  assert.throws(() => initializePixaiLoraPolicy(inconsistent), { code: 'lora_state_invalid' })
  assert.equal(Object.hasOwn(inconsistent.jobs[0], 'pixaiLoraAccess'), false)
  assert.throws(() => initializePixaiLoraPolicy({ jobs: [], pixaiLoraPolicyVersion: 2 }), { code: 'lora_state_invalid' })
})

test('legacy read remains same-key or same-owner while unknown dependencies cannot be reused', () => {
  const root = base(), upstream = source('a'), credential = key()
  root.jobs = [{ id: 'known', kind: 'pixai_image', sourceId: 'a', keyId: 'key-a', ownerId: 'alice', modelDependencies: ['200'] },
    { id: 'unknown', kind: 'pixai_image', sourceId: 'a', keyId: 'key-a', ownerId: 'alice' }]
  initializePixaiLoraPolicy(root)
  const check = (job, mode, activeKey = credential, checks = callbacks(root, activeKey)) =>
    pixaiJobDependenciesAllowed({ root, key: activeKey, source: upstream, job, mode, ...checks })
  assert(check(root.jobs[0], 'read'))
  assert(check(root.jobs[1], 'read'))
  assert(check(root.jobs[1], 'read', key({ id: 'key-b' }))) // old same-owner semantics
  assert.equal(check(root.jobs[1], 'reuse'), false)
  assert.equal(check(root.jobs[0], 'reuse'), false) // no explicit source-scoped collection yet
  assert.equal(check(root.jobs[0], 'read', key({ models: ['base'] })), false)
  assert.equal(check(root.jobs[1], 'read', key({ id: 'other', ownerId: 'bob' }),
    { modelAclAllowed: () => true, sourceAllowed: () => true }), false)
  assert.equal(pixaiJobDependenciesAllowed({ root, key: credential, source: source('b'), job: root.jobs[0], mode: 'read',
    modelAclAllowed: () => true, sourceAllowed: () => true }), false)
})

test('legacy reference reuse and new-job reads require current source-scoped authorization', () => {
  const root = base(), upstream = source('b'), credential = key()
  root.jobs = [{ id: 'old', kind: 'pixai_image', sourceId: 'b', keyId: 'key-a', ownerId: 'alice', modelDependencies: ['200'] }]
  initializePixaiLoraPolicy(root)
  registerVerifiedPixaiLora(upstream, version('200'))
  const fresh = scopedPixaiJob(root, { id: 'new', kind: 'pixai_image', sourceId: 'b', keyId: 'key-a', ownerId: 'alice', modelDependencies: ['200'] })
  const check = (job, mode) => pixaiJobDependenciesAllowed({ root, key: credential, source: upstream, job, mode, ...callbacks(root, credential) })
  assert(check(root.jobs[0], 'read')); assert(check(root.jobs[0], 'reuse')); assert(check(fresh, 'read')); assert(check(fresh, 'reuse'))
  root.modelScopes[0].items = root.modelScopes[0].items.filter(item => item.model !== '200')
  assert(check(root.jobs[0], 'read')) // compatibility is read-only
  assert.equal(check(root.jobs[0], 'reuse'), false)
  assert.equal(check(fresh, 'read'), false); assert.equal(check(fresh, 'reuse'), false)
  assert.equal(check({ ...fresh, pixaiLoraAccess: undefined }, 'read'), false)
  assert.equal(check({ ...fresh, modelDependencies: undefined }, 'read'), false)
})

test('removing an effective group stops new LoRA use and scoped reads without erasing legacy output access', () => {
  const root = base(), upstream = source('b'), credential = key()
  root.modelScopes = [
    { id: 'scope', items: [{ sourceId: 'b', model: 'base' }] },
    { id: 'team-scope', groupIds: ['team'], items: [{ sourceId: 'b', model: '200' }] },
  ]
  root.jobs = [{ id: 'old', kind: 'pixai_image', sourceId: 'b', keyId: 'key-a', ownerId: 'alice', modelDependencies: ['200'] }]
  initializePixaiLoraPolicy(root)
  registerVerifiedPixaiLora(upstream, version('200'))
  const fresh = scopedPixaiJob(root, { id: 'new', kind: 'pixai_image', sourceId: 'b', keyId: 'key-a', ownerId: 'alice', modelDependencies: ['200'] })
  const predicates = groups => {
    const actor = { ...subject, groupIds: groups }
    const access = resolveModelEntitlements({ root, key: credential, subject: actor })
    return { modelAclAllowed: () => true, sourceAllowed: (_root, item, current, model) => modelEntitlementAllows(access, item,
      { sourceId: current.id, model, routingKey: current.routingKey ?? current.id }),
      sourceExplicitAllowed: (_root, item, current, model) => modelExplicitScopeAllows(access, item,
        { root: _root, subject: actor, sourceId: current.id, model, routingKey: current.routingKey ?? current.id }) }
  }
  const allowed = groups => pixaiLoraDependenciesAllowed({ root, key: credential, source: upstream, dependencies: ['200'], ...predicates(groups) })
  const mayRead = (job, groups) => pixaiJobDependenciesAllowed({ root, key: credential, source: upstream, job, mode: 'read', ...predicates(groups) })
  assert(allowed(['team'])); assert(mayRead(fresh, ['team']))
  assert.equal(allowed([]), false); assert.equal(mayRead(fresh, []), false)
  assert(mayRead(root.jobs[0], []))
})

test('registered LoRA in a legacy snapshot is not an explicit new-generation grant', () => {
  const root = base(), upstream = source('a'), credential = key()
  root.accounts[0].scopeIds = null
  root.modelScopes = []
  root.legacyModelSnapshot = { a: ['base', '200'] }
  root.jobs = [{ id: 'old', kind: 'pixai_image', sourceId: 'a', keyId: 'key-a', ownerId: 'alice', modelDependencies: ['200'] }]
  initializePixaiLoraPolicy(root)
  registerVerifiedPixaiLora(upstream, version('200'))
  const checks = callbacks(root, credential)
  assert.equal(checks.sourceAllowed(root, credential, upstream, '200'), true)
  assert.equal(checks.sourceExplicitAllowed(root, credential, upstream, '200'), false)
  assert.equal(pixaiLoraDependenciesAllowed({ root, key: credential, source: upstream, dependencies: ['200'], ...checks }), false)
  assert.equal(pixaiJobDependenciesAllowed({ root, key: credential, source: upstream, job: root.jobs[0], mode: 'read', ...checks }), true)
  assert.equal(pixaiJobDependenciesAllowed({ root, key: credential, source: upstream, job: root.jobs[0], mode: 'reuse', ...checks }), false)
})
