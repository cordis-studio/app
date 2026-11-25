export const MODEL_QUOTA_FIELDS = Object.freeze([
  'quotaTokens', 'quotaImages', 'quotaVideoSeconds', 'quotaAudioRequests', 'quotaToolRequests',
])

export class ModelEntitlementError extends Error {
  constructor(code) { super(code); this.code = code }
}
const fail = code => { throw new ModelEntitlementError(code) }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validLimit = value => value === null || Number.isSafeInteger(value) && value >= 0
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0)

function calendar(period, timeZone) {
  if (!['monthly', 'lifetime'].includes(period) || typeof timeZone !== 'string' || !timeZone || timeZone.length > 128) {
    fail('quota_calendar_invalid')
  }
  try { new Intl.DateTimeFormat('en', { timeZone }).format(0) } catch { fail('quota_calendar_invalid') }
  // Lifetime ledgers do not use a time zone; differing display preferences
  // must not turn otherwise compatible policies into a false conflict.
  return { period, timeZone: period === 'lifetime' ? 'UTC' : timeZone }
}

function verifiedGroups(key, subject, credentialGroupIds) {
  if (!key.ownerId) return []
  if (!subject || subject.id !== key.ownerId || !['user', 'service'].includes(subject.kind) ||
      subject.disabled === true || subject.active === false || !strings(subject.groupIds) ||
      !(Array.isArray(subject.permissions) || subject.permissions instanceof Set)) {
    fail('subject_unavailable')
  }
  if (credentialGroupIds !== undefined && credentialGroupIds !== null && !strings(credentialGroupIds)) fail('credential_groups_invalid')
  const ceiling = credentialGroupIds == null ? null : new Set(credentialGroupIds)
  return [...new Set(subject.groupIds)].filter(id => !ceiling || ceiling.has(id))
}

function addItems(map, items) {
  if (!Array.isArray(items)) fail('scope_invalid')
  for (const item of items) {
    if (!isObject(item) || typeof item.sourceId !== 'string' || !item.sourceId || typeof item.model !== 'string' || !item.model) {
      fail('scope_invalid')
    }
    if (!map.has(item.sourceId)) map.set(item.sourceId, new Set())
    map.get(item.sourceId).add(item.model)
  }
}

function scopeMap(root, key, account, groupIds) {
  const scopes = root.modelScopes ?? []
  if (!Array.isArray(scopes)) fail('scope_invalid')
  if (account?.scopeIds != null && !strings(account.scopeIds)) fail('scope_invalid')
  const map = new Map(), groupSet = new Set(groupIds)
  // An absent account for a group-only user is NOT a legacy account.
  if (!key.ownerId || account && !Array.isArray(account.scopeIds)) {
    const legacy = root.legacyModelSnapshot ?? {}
    if (!isObject(legacy)) fail('scope_invalid')
    for (const [sourceId, models] of Object.entries(legacy)) {
      if (!strings(models)) fail('scope_invalid')
      addItems(map, models.map(model => ({ sourceId, model })))
    }
  }
  const direct = account && Array.isArray(account.scopeIds) ? new Set(account.scopeIds) : new Set()
  for (const scope of scopes) {
    if (!isObject(scope) || typeof scope.id !== 'string') fail('scope_invalid')
    if (scope.groupIds !== undefined && !strings(scope.groupIds)) fail('scope_invalid')
    if (direct.has(scope.id) || (scope.groupIds ?? []).some(id => groupSet.has(id))) addItems(map, scope.items)
  }
  return map
}

function userOverrides(account) {
  if (!account) return {}
  if (!has(account, 'quotaOverrides')) {
    // Historical null and missing optional audio/tool fields mean unlimited.
    return Object.fromEntries(MODEL_QUOTA_FIELDS.map(field => [field, account[field] ?? null]))
  }
  if (!isObject(account.quotaOverrides) || Object.keys(account.quotaOverrides).some(key => !MODEL_QUOTA_FIELDS.includes(key))) {
    fail('quota_override_invalid')
  }
  const result = {}
  for (const field of MODEL_QUOTA_FIELDS) if (has(account.quotaOverrides, field)) {
    if (!validLimit(account.quotaOverrides[field])) fail('quota_override_invalid')
    result[field] = account.quotaOverrides[field]
  }
  return result
}

function selectedGroupPolicies(root, groupIds) {
  const policies = root.modelGroupPolicies ?? []
  if (!Array.isArray(policies)) fail('quota_policy_invalid')
  const groupSet = new Set(groupIds), matching = [], seen = new Set()
  for (const policy of policies) {
    if (!isObject(policy) || typeof policy.groupId !== 'string' || !policy.groupId) fail('quota_policy_invalid')
    if (!groupSet.has(policy.groupId) || policy.enabled === false) continue
    if (seen.has(policy.groupId) || !Number.isSafeInteger(policy.priority) ||
        policy.enabled !== undefined && typeof policy.enabled !== 'boolean') fail('quota_policy_invalid')
    seen.add(policy.groupId)
    matching.push(policy)
  }
  if (!matching.length) return []
  const priority = matching.reduce((highest, policy) => Math.max(highest, policy.priority), -Infinity)
  const selected = matching.filter(policy => policy.priority === priority)
  for (const policy of selected) for (const field of MODEL_QUOTA_FIELDS) {
    if (!has(policy, field) || !validLimit(policy[field])) fail('quota_policy_invalid')
  }
  return selected
}

function selectCalendar(account, selected) {
  const existing = account ? calendar(account.period, account.timeZone ?? 'UTC') : null
  let chosen = existing
  for (const policy of selected) {
    const candidate = calendar(policy.period, policy.timeZone)
    if (chosen && (chosen.period !== candidate.period || chosen.timeZone !== candidate.timeZone)) fail('quota_calendar_conflict')
    chosen = candidate
  }
  return chosen
}

/**
 * Resolve an immutable model-access snapshot. `subject` must be supplied by the
 * host credential service for this call; `credentialGroupIds` is an optional
 * credential-specific ceiling, not a caller-supplied list of grants.
 *
 * root.modelScopes entries may have groupIds in addition to existing items.
 * root.modelGroupPolicies entries contain groupId, priority, all five quota
 * fields and an explicit period/timeZone. Highest priority wins; ties take the
 * smallest finite limit separately for each field. An account's existing
 * period/timeZone anchors the ledger. A group-only account requires an
 * unambiguous period/timeZone in every selected highest-priority policy.
 *
 * `limits[field]` is a number, null for unlimited, or undefined for no policy;
 * only undefined means a consumption of that unit must be refused. `provision`
 * is an account template, never a mutation; commit it atomically with the
 * caller's key creation or reservation, after revalidating the subject.
 */
export function resolveModelEntitlements({ root, key, subject, credentialGroupIds } = {}) {
  if (!isObject(root) || !isObject(key) || !(key.ownerId == null || typeof key.ownerId === 'string' && key.ownerId)) fail('credential_invalid')
  if (!Array.isArray(root.accounts ?? [])) fail('account_invalid')
  const groupIds = verifiedGroups(key, subject, credentialGroupIds)
  const account = key.ownerId ? (root.accounts ?? []).find(item => item.userId === key.ownerId) ?? null : null
  if (account && account.enabled !== true) fail('account_disabled')
  const scopes = scopeMap(root, key, account, groupIds)
  const overrides = userOverrides(account)
  for (const field of MODEL_QUOTA_FIELDS) if (has(overrides, field) && !validLimit(overrides[field])) fail('quota_override_invalid')
  const needsGroups = Boolean(key.ownerId) && MODEL_QUOTA_FIELDS.some(field => !has(overrides, field))
  const selected = needsGroups ? selectedGroupPolicies(root, groupIds) : []
  const selectedCalendar = key.ownerId ? selectCalendar(account, selected) : null
  if (key.ownerId && !account && (!selected.length || !selectedCalendar || ![...scopes.values()].some(items => items.size))) {
    fail('group_account_unavailable')
  }
  const limits = {}, limitSources = {}
  for (const field of MODEL_QUOTA_FIELDS) {
    if (!key.ownerId) { limits[field] = null; limitSources[field] = 'legacy' }
    else if (has(overrides, field)) { limits[field] = overrides[field]; limitSources[field] = 'user' }
    else if (selected.length) {
      const finite = selected.map(item => item[field]).filter(value => value !== null)
      limits[field] = finite.length ? Math.min(...finite) : null
      limitSources[field] = 'group'
    } else { limits[field] = undefined; limitSources[field] = 'unconfigured' }
  }
  const provision = key.ownerId && !account ? {
    userId: key.ownerId, enabled: true, models: null, scopeIds: [], quotaOverrides: {},
    ...Object.fromEntries(MODEL_QUOTA_FIELDS.map(field => [field, null])), ...selectedCalendar, periods: {},
  } : null
  return { ownerId: key.ownerId ?? null, account, groupIds, scopes, limits, limitSources,
    quotaPriority: selected[0]?.priority ?? null, quotaGroupIds: selected.map(item => item.groupId),
    calendar: selectedCalendar, provision }
}

function allowedList(list, requested, model) {
  if (list == null) return true
  if (!strings(list)) return false
  return list.includes(requested) || requested !== model && list.includes(model)
}

// `model` is the original upstream ID; `requested` retains a qualified ID.
// Supply the source's routingKey if it differs from sourceId. Both existing
// account and key ceilings apply.
export function modelEntitlementAllows(policy, key, { sourceId, model, requested = model, routingKey = sourceId } = {}) {
  if (!policy || !isObject(key) || typeof sourceId !== 'string' || typeof model !== 'string' || typeof requested !== 'string') return false
  if (requested !== model && requested !== `cordiss:${routingKey}:${model}`) return false
  return Boolean(policy.scopes.get(sourceId)?.has(model)) && allowedList(policy.account?.models, requested, model) &&
    allowedList(key.models, requested, model)
}

function explicitScopeContext(policy, key, { root, subject, credentialGroupIds } = {}) {
  if (!isObject(root) || !Array.isArray(root.accounts ?? []) || !Array.isArray(root.upstreams) || !Array.isArray(root.modelScopes) || !policy || !isObject(key) ||
      !policy.ownerId || policy.ownerId !== key.ownerId || !(policy.scopes instanceof Map) || !strings(policy.groupIds) ||
      policy.account?.enabled === false) return null
  const currentAccount = (root.accounts ?? []).find(item => item.userId === key.ownerId) ?? null
  if (currentAccount !== policy.account) return null
  let currentGroups
  try { currentGroups = new Set(verifiedGroups(key, subject, credentialGroupIds)) } catch { return null }
  const direct = new Set(Array.isArray(policy.account?.scopeIds) ? policy.account.scopeIds : [])
  const groups = new Set(policy.groupIds.filter(id => currentGroups.has(id)))
  const sources = new Map(root.upstreams.filter(item => isObject(item) && typeof item.id === 'string' && item.enabled === true)
    .map(item => [item.id, item]))
  return { direct, groups, sources }
}

/** Exact direct/group scope grant; a frozen legacy snapshot is not sufficient. */
export function modelExplicitScopeAllows(policy, key, { root, subject, sourceId, model, requested = model, routingKey, credentialGroupIds } = {}) {
  const context = explicitScopeContext(policy, key, { root, subject, credentialGroupIds })
  if (!context || typeof sourceId !== 'string' || typeof model !== 'string' || !model || typeof requested !== 'string') return false
  const source = context.sources.get(sourceId)
  if (!source) return false
  const actualRoutingKey = source.routingKey ?? source.id
  if (typeof actualRoutingKey !== 'string' || !actualRoutingKey || routingKey !== undefined && routingKey !== actualRoutingKey) return false
  const explicit = root.modelScopes.some(scope => isRecordScope(scope) &&
    (context.direct.has(scope.id) || (scope.groupIds ?? []).some(id => context.groups.has(id))) &&
    scope.items.some(item => item?.sourceId === sourceId && item?.model === model))
  return explicit && modelEntitlementAllows(policy, key, { sourceId, model, requested, routingKey: actualRoutingKey })
}

/** New issuance requires at least one explicit direct/group scope item. The
 * frozen legacy snapshot is intentionally insufficient for issuing a new key. */
export function modelHasExplicitScope(policy, key, { root, subject, credentialGroupIds } = {}) {
  const context = explicitScopeContext(policy, key, { root, subject, credentialGroupIds })
  if (!context) return false
  for (const scope of root.modelScopes) {
    if (!isRecordScope(scope) || !(context.direct.has(scope.id) || (scope.groupIds ?? []).some(id => context.groups.has(id)))) continue
    for (const item of scope.items) {
      const source = context.sources.get(item?.sourceId)
      if (!source || typeof item.model !== 'string' || !item.model) continue
      const routingKey = source.routingKey ?? source.id
      if (typeof routingKey !== 'string' || !routingKey) continue
      if (modelEntitlementAllows(policy, key, { sourceId: source.id, model: item.model, routingKey }) ||
          modelEntitlementAllows(policy, key, { sourceId: source.id, model: item.model, routingKey,
            requested: `cordiss:${routingKey}:${item.model}` })) return true
    }
  }
  return false
}

function isRecordScope(scope) {
  return isObject(scope) && typeof scope.id === 'string' && Array.isArray(scope.items) &&
    (scope.groupIds === undefined || strings(scope.groupIds))
}

const quotaDimensions = Object.freeze([
  ['quotaTokens', 'tokens', 'usedTokens', 'reservedTokens'],
  ['quotaImages', 'images', 'images', 'reservedImages'],
  ['quotaVideoSeconds', 'videoSeconds', 'videoSeconds', 'reservedVideoSeconds'],
  ['quotaAudioRequests', 'audioRequests', 'audioRequests', 'reservedAudioRequests'],
  ['quotaToolRequests', 'toolRequests', 'toolRequests', 'reservedToolRequests'],
])

// Check per-user and per-key counters independently: taking min(limit) would
// be incorrect because those counters have different usage histories.
export function modelQuotaDecision(policy, key, { ledger, requested } = {}) {
  if (!policy || !isObject(key) || !isObject(requested) || policy.ownerId && !isObject(ledger)) fail('quota_input_invalid')
  ledger ??= {}
  if (!isObject(ledger) || Object.keys(requested).some(name => !quotaDimensions.some(([, requestField]) => requestField === name))) {
    fail('quota_input_invalid')
  }
  for (const [field, requestedField, usedField, reservedField] of quotaDimensions) {
    const amount = has(requested, requestedField) ? requested[requestedField] : 0
    if (!Number.isSafeInteger(amount) || amount < 0) fail('quota_input_invalid')
    if (!amount) continue
    if (policy.ownerId) {
      const limit = policy.limits[field]
      if (limit === undefined) return { allowed: false, reason: 'quota_not_configured', field }
      if (!validLimit(limit)) fail('quota_policy_invalid')
      const used = has(ledger, usedField) ? ledger[usedField] : 0, reserved = has(ledger, reservedField) ? ledger[reservedField] : 0
      if (![used, reserved, used + reserved + amount].every(value => Number.isSafeInteger(value) && value >= 0)) fail('quota_ledger_invalid')
      if (limit !== null && used + reserved + amount > limit) return { allowed: false, reason: 'quota_exceeded', field }
    }
    if (field === 'quotaTokens' && key.quotaTokens != null) {
      if (!validLimit(key.quotaTokens)) fail('quota_input_invalid')
      const used = has(key, 'usedTokens') ? key.usedTokens : 0, reserved = has(key, 'reservedTokens') ? key.reservedTokens : 0
      if (![used, reserved, used + reserved + amount].every(value => Number.isSafeInteger(value) && value >= 0)) fail('quota_ledger_invalid')
      if (used + reserved + amount > key.quotaTokens) return { allowed: false, reason: 'quota_exceeded', field, key: true }
    }
  }
  return { allowed: true }
}
