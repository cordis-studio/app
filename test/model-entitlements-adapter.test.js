import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'
import { createModelCredentialAdapter } from '../plugins/model-services/model-credentials.js'
import { modelEntitlementAllows, modelHasExplicitScope, resolveModelEntitlements } from '../plugins/model-services/model-entitlements.js'

const digest = token => createHash('sha256').update(token).digest('hex')
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }

test('unified new user/service keys work without device:read while imported cgk retains its old check', () => {
  const subjects = new Map(['alice', 'bot', 'empty'].map(id => [id, { id, kind: id === 'bot' ? 'service' : 'user',
    permissions: [], groupIds: id === 'bot' ? ['team'] : [] }]))
  const rows = new Map()
  const view = row => row && ({ id: row.id, type: row.type, issuer: 'model-services', subjectId: row.subjectId, resourceId: row.resourceId,
    name: row.name, disabled: row.disabled, revokedAt: row.revokedAt, expiresAt: row.expiresAt, createdAt: row.createdAt })
  const central = {
    adoptLegacy(entries) { for (const entry of entries) if (!rows.has(entry.id)) rows.set(entry.id, { ...entry }) },
    get(type, id) { const row = rows.get(id); return row?.type === type ? view(row) : null },
    subject(id) { return subjects.get(id) ?? null },
    resolve(type, raw, options = {}) {
      const row = [...rows.values()].find(item => item.type === type && item.digest === digest(raw) &&
        (!options.id || options.id === item.id) && (!options.resourceId || options.resourceId === item.resourceId))
      if (!row || row.disabled || row.revokedAt !== null) return null
      return { ...view(row), subject: row.subjectId === null ? null : subjects.get(row.subjectId) ?? null }
    },
    issue(input) {
      const token = 'ckey_' + randomBytes(32).toString('base64url')
      const row = { ...input, digest: digest(token), disabled: false, revokedAt: null,
        expiresAt: input.expiresAt ?? null, createdAt: Date.now() }
      rows.set(row.id, row); return { credential: view(row), token }
    },
    revoke(type, id) { const row = rows.get(id); if (row?.type === type) row.revokedAt = Date.now(); return view(row) },
  }
  const legacyToken = 'cgk_' + 'a'.repeat(43)
  const account = (userId, scopeIds) => ({ userId, enabled: true, models: null, scopeIds, period: 'lifetime', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} })
  let root = { keys: [{ id: 'legacy', name: 'legacy', ownerId: 'alice', digest: digest(legacyToken), enabled: true,
    models: null, quotaTokens: null, usedTokens: 2, reservedTokens: 1, createdAt: '2026-01-01T00:00:00.000Z' }],
  accounts: [account('alice', ['direct']), account('bot', []), account('empty', [])],
  upstreams: [{ id: 'upstream', enabled: true }], legacyModelSnapshot: {},
  modelScopes: [{ id: 'direct', items: [{ sourceId: 'upstream', model: 'model' }] },
    { id: 'group', groupIds: ['team'], items: [{ sourceId: 'upstream', model: 'model' }] }],
  modelGroupPolicies: [], jobs: [], records: [] }
  const state = { read: () => structuredClone(root), update: fn => {
    const next = structuredClone(root), result = fn(next); root = next; return result
  } }
  const adapter = createModelCredentialAdapter({ getCredentials: () => central, ...state, fail, isActiveUser: () => false,
    sanitizeKey: item => ({ id: item.id, ownerId: item.ownerId }) })
  adapter.initialize()
  assert.equal(state.read().keys[0].legacyDeviceReadRequired, true)
  assert.throws(() => adapter.requireKey(state.read(), legacyToken), { status: 403 })

  function provisionAccount(stateRoot, actor) {
    const prospective = { ownerId: actor.id, models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0 }
    const policy = resolveModelEntitlements({ root: stateRoot, key: prospective, subject: actor })
    if (!modelHasExplicitScope(policy, prospective, { root: stateRoot, subject: actor })) return false
    if (policy.provision) stateRoot.accounts.push(policy.provision)
    return true
  }
  for (const ownerId of ['alice', 'bot']) {
    const issued = adapter.create({ name: 'synthetic', ownerId, models: null, quotaTokens: null }, { provisionAccount })
    const current = state.read(), accepted = adapter.requireKey(current, issued.token)
    assert.equal(accepted.legacyDeviceReadRequired, false)
    const policy = resolveModelEntitlements({ root: current, key: accepted, subject: accepted.credentialSubject })
    assert(modelEntitlementAllows(policy, accepted, { sourceId: 'upstream', model: 'model' }))
  }
  assert.throws(() => adapter.create({ name: 'no-grant', ownerId: 'empty', models: null, quotaTokens: null }, { provisionAccount }),
    { status: 403, code: 'model_entitlement_required' })
})
