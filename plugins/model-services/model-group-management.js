const permission = 'device:read'
const maxPolicies = 1000
const quotaFields = ['quotaTokens', 'quotaImages', 'quotaVideoSeconds', 'quotaAudioRequests', 'quotaToolRequests']
const policyFields = ['groupId', 'enabled', 'priority', 'period', 'timeZone', ...quotaFields]
const groupIdShape = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validLimit = value => value === null || Number.isSafeInteger(value) && value >= 0
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

/** Register the global model-manager policy routes. Group membership and
 * caller authentication are owned by the host credential/identity service. */
export function registerModelGroupManagement({ route, read, update, withErrors, mutation, checkManager, fail, credentials, maxRequestBytes }) {
  function validId(id) {
    return typeof id === 'string' && groupIdShape.test(id)
  }

  function policy(value, persisted = false) {
    const invalid = () => fail(persisted ? 503 : 400, persisted ? 'gateway_unavailable' : 'invalid_input')
    if (!isRecord(value) || !policyFields.every(field => has(value, field)) ||
        !persisted && Object.keys(value).some(field => !policyFields.includes(field)) ||
        !validId(value.groupId) || typeof value.enabled !== 'boolean' || !Number.isSafeInteger(value.priority) || value.priority < 0 ||
        !['monthly', 'lifetime'].includes(value.period) || typeof value.timeZone !== 'string' ||
        !value.timeZone || value.timeZone.length > 128 || value.timeZone.trim() !== value.timeZone ||
        !quotaFields.every(field => validLimit(value[field]))) invalid()
    try { new Intl.DateTimeFormat('en', { timeZone: value.timeZone }).format(0) } catch { invalid() }
    // Never expose additional state fields, even if a later version stores them.
    return Object.fromEntries(policyFields.map(field => [field, value[field]]))
  }

  function list(root) {
    if (!isRecord(root) || root.modelGroupPolicies !== undefined && !Array.isArray(root.modelGroupPolicies)) fail(503, 'gateway_unavailable')
    const values = (root.modelGroupPolicies ?? []).map(value => policy(value, true))
    if (values.length > maxPolicies || new Set(values.map(value => value.groupId)).size !== values.length) fail(503, 'gateway_unavailable')
    return values
  }

  // The trusted group service is synchronous and returns only active groups.
  // Null means disabled/missing; an exception or malformed response means the
  // authority is unavailable and must not be treated as an empty group.
  function lookupGroup(id, requireActive) {
    if (!credentials || typeof credentials.group !== 'function') fail(503, 'credentials_unavailable')
    let group
    try { group = credentials.group(id) } catch { fail(503, 'credentials_unavailable') }
    if (group !== null && (!isRecord(group) || group.id !== id || typeof group.name !== 'string' || !group.name)) {
      fail(503, 'credentials_unavailable')
    }
    if (requireActive && group === null) fail(400, 'invalid_group')
    return group
  }

  route('gateway/group-policies', { permission }, withErrors((_request, { principal }) => {
    checkManager(principal)
    const values = list(read())
    if (!credentials || typeof credentials.group !== 'function') fail(503, 'credentials_unavailable')
    // Preserve policies for deleted or disabled groups, but never disclose a
    // partial result when the identity service fails during the read.
    for (const value of values) lookupGroup(value.groupId, false)
    return { policies: values.sort((a, b) => a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0) }
  }))

  route('gateway/group-policies', { permission, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input }) => {
    const next = policy(input)
    lookupGroup(next.groupId, true)
    return update(root => {
      // All functions here are synchronous, so no task boundary can appear
      // between the final group check and the state transaction.
      lookupGroup(next.groupId, true)
      const values = list(root)
      if (values.some(value => value.groupId === next.groupId)) fail(409, 'conflict')
      if (values.length >= maxPolicies) fail(400, 'limit_reached')
      root.modelGroupPolicies = [...(root.modelGroupPolicies ?? []), next]
      return { policy: { ...next } }
    })
  }))

  route('gateway/group-policies/:id', { permission, method: 'PUT', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input, params }) => {
    const id = params?.id, next = policy(input)
    if (!validId(id) || next.groupId !== id) fail(400, 'invalid_input')
    lookupGroup(id, true)
    return update(root => {
      lookupGroup(id, true)
      const values = list(root), index = values.findIndex(value => value.groupId === id)
      if (index < 0) fail(404, 'not_found')
      root.modelGroupPolicies = root.modelGroupPolicies.map((value, position) => position === index ? { ...value, ...next } : value)
      return { policy: { ...next } }
    })
  }))

  route('gateway/group-policies/:id', { permission, method: 'DELETE' }, mutation((_request, { params }) => {
    const id = params?.id
    if (!validId(id)) fail(400, 'invalid_input')
    lookupGroup(id, false)
    return update(root => {
      lookupGroup(id, false)
      const values = list(root), index = values.findIndex(value => value.groupId === id)
      if (index < 0) fail(404, 'not_found')
      root.modelGroupPolicies = root.modelGroupPolicies.filter((_value, position) => position !== index)
      return { ok: true }
    })
  }))
}
