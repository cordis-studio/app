import { IdentityError } from './errors.js'

const platformType = 'platform-api'
const platformActions = ['rotate', 'disable', 'enable', 'revoke', 'delete']
const allowedActions = new Set([...platformActions, 'reveal'])
const safeId = /^[A-Za-z0-9_-]{1,128}$/
const safeText = /^(?!.*(?:https?:\/\/|(?:ckey_|cgk_|ccv1_|p-)[A-Za-z0-9_-]{43}))[\P{Cc}]{1,512}$/u
const outcome = new Set(['pending', 'unknown', 'completed', 'reconciled', 'failed', 'cancelled'])
const integers = ['inputTokens', 'outputTokens', 'totalTokens', 'images', 'videoSeconds', 'audioRequests', 'toolRequests']
const domainErrors = new Map([
  ['invalid_input', 400], ['invalid_cursor', 400], ['forbidden', 403], ['not_found', 404],
  ['key_not_found', 404], ['key_revoked', 409], ['key_expired', 409], ['account_disabled', 403],
  ['scope_exceeds_authority', 403], ['credential_conflict', 409], ['engine_unavailable', 503], ['unavailable', 503],
  ['credential_not_found', 404], ['credential_revoked', 409], ['credential_expired', 409],
  ['credential_disabled', 409], ['invalid_credential_input', 400], ['credential_storage_unavailable', 503],
])

function fail(code, status = 400) { throw new IdentityError(code, status) }

function checkedInput(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    fail('invalid_input')
  }
}

function scopeOf(type, center) {
  const descriptor = center.types().find(item => item.type === type && item.personal && item.type !== platformType)
  if (!descriptor) fail('credential_type_not_found', 404)
  return { descriptor, scope: center.forPlugin(descriptor.issuer, { approved: true }) }
}

function checkedId(id) {
  if (typeof id !== 'string' || !safeId.test(id)) fail('invalid_id')
  return id
}

function metric(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function projectUsage(data, fallbackPlugin) {
  if (!Array.isArray(data?.events) || data.events.length > 100) fail('credential_provider_unavailable', 503)
  const events = data.events.map(event => {
    if (typeof event?.id !== 'string' || !safeId.test(event.id) || !safeText.test(event.id) ||
        !(event.time === null || metric(event.time))) fail('credential_provider_unavailable', 503)
    const item = { id: event.id, time: event.time }
    const pluginId = event.pluginId ?? fallbackPlugin
    if (typeof pluginId === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(pluginId)) item.pluginId = pluginId
    for (const key of ['operation', 'model', 'route', 'method']) {
      if (typeof event[key] === 'string' && safeText.test(event[key])) item[key] = event[key]
    }
    if (event.status === null || outcome.has(event.status) || Number.isInteger(event.status) && event.status >= 100 && event.status <= 599) {
      item.status = event.status
    }
    for (const key of ['durationMs', ...integers]) if (metric(event[key])) item[key] = event[key]
    return item
  })
  const summary = {}
  for (const key of ['total', 'lastUsedAt', 'requests', ...integers]) {
    if (metric(data.summary?.[key]) || key === 'lastUsedAt' && data.summary?.[key] === null) summary[key] = data.summary[key]
  }
  const nextCursor = data.nextCursor ?? null
  if (nextCursor !== null && (typeof nextCursor !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(nextCursor) ||
      /^(?:ckey_|cgk_|ccv1_|p-)[A-Za-z0-9_-]{43}$/.test(nextCursor))) fail('credential_provider_unavailable', 503)
  return { summary, events, nextCursor }
}

function checkedLink(value, scope, credential) {
  if (typeof value !== 'string' || value.length > 512) fail('credential_provider_unavailable', 503)
  let url
  try { url = new URL(value) } catch { fail('credential_provider_unavailable', 503) }
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const path = /^\/v1\/plugins\/proxy-services\/subscription\/(p-[A-Za-z0-9_-]{43})$/.exec(url.pathname)
  if (url.protocol !== 'https:' && !loopback || url.username || url.password || url.search || url.hash || !path ||
      !scope.resolve(credential.type, path[1], { id: credential.id })) fail('credential_provider_unavailable', 503)
  return value
}

export function createPersonalCredentials({ center, platform, requireSession, canManagePlatform }) {
  function activeOwner(scope, type, id, actor) {
    const credential = scope.get(type, checkedId(id))
    if (!credential || credential.subjectId !== actor.id) fail('credential_not_found', 404)
    return credential
  }

  function active(type) {
    const contributor = center.personal(type)
    if (!contributor) fail('credential_provider_unavailable', 503)
    return contributor
  }

  async function delegate(type, contributor, method, principal, credential, input, validateAfter = true) {
    if (typeof contributor[method] !== 'function') fail('forbidden', 403)
    let value
    try {
      value = await contributor[method]({ principal, credential, input })
    } catch (error) {
      // Provider failures must not escape with provider-specific details.
      if (error?.status === 503 && ['engine_unavailable', 'unavailable'].includes(error.code)) {
        fail('credential_provider_unavailable', 503)
      }
      if (domainErrors.has(error?.code) && domainErrors.get(error.code) === error.status) fail(error.code, error.status)
      fail('credential_provider_unavailable', 503)
    }
    if (validateAfter) {
      requireSession(principal)
      if (center.personal(type) !== contributor) fail('credential_provider_unavailable', 503)
    }
    return value
  }

  function list(principal) {
    const actor = requireSession(principal)
    const types = []
    const credentials = []
    if (canManagePlatform(actor)) {
      types.push({ type: platformType, issuer: 'identity', canIssue: true, actions: platformActions })
      credentials.push(...platform.list(actor))
    }
    for (const { type, issuer, label, personal } of center.types()) {
      if (!personal || type === platformType) continue
      const rows = center.forPlugin(issuer, { approved: true }).list(type).filter(item => item.subjectId === actor.id)
      const contributor = center.personal(type)
      const actions = contributor && Array.isArray(contributor.actions)
        ? contributor.actions.filter(action => allowedActions.has(action) && (action !== 'reveal' || type === 'proxy-subscription')) : []
      let canIssue = false
      if (typeof contributor?.issue === 'function' && typeof contributor.canIssue === 'function') {
        try { canIssue = contributor.canIssue({ principal: actor, input: {} }) === true } catch { /* unavailable */ }
      }
      if (rows.length || canIssue) types.push({ type, issuer, ...(label && { label }), canIssue, actions, available: Boolean(contributor) })
      credentials.push(...rows)
    }
    credentials.sort((first, second) => second.createdAt - first.createdAt || first.id.localeCompare(second.id))
    return { types, credentials }
  }

  async function issue(principal, input) {
    checkedInput(input, ['type', 'name', 'permissions', 'expiresInDays', 'resourceId'])
    const actor = requireSession(principal)
    if (input.type === platformType) {
      const { type: _type, ...fields } = input
      return platform.issue(actor, fields)
    }
    const { scope } = scopeOf(input.type, center)
    const contributor = active(input.type)
    if (contributor.canIssue?.({ principal: actor, input }) !== true) fail('forbidden', 403)
    const notBefore = Date.now()
    const result = await delegate(input.type, contributor, 'issue', actor, undefined, input, false)
    const id = result?.credential?.id
    const token = result?.token
    try {
      requireSession(actor)
      if (center.personal(input.type) !== contributor || typeof id !== 'string' || !safeId.test(id)) {
        fail('credential_provider_unavailable', 503)
      }
      const credential = activeOwner(scope, input.type, id, actor)
      if (typeof token !== 'string' || !scope.resolve(input.type, token, { id: credential.id })) fail('credential_provider_unavailable', 503)
      return { credential, token }
    } catch (error) {
      if (typeof id === 'string' && typeof token === 'string') {
        center.compensateIssue({ type: input.type, id, subjectId: actor.id, token, notBefore })
      }
      throw error
    }
  }

  async function manage(principal, input) {
    checkedInput(input, ['type', 'id', 'operation', 'permissions'])
    const actor = requireSession(principal)
    if (input.type === platformType) return platform.manage(actor, input)
    const { scope } = scopeOf(input.type, center)
    const credential = activeOwner(scope, input.type, input.id, actor)
    const contributor = active(input.type)
    if (!allowedActions.has(input.operation) || input.operation === 'reveal' && input.type !== 'proxy-subscription' ||
        !contributor.actions?.includes(input.operation)) fail('forbidden', 403)
    if (input.operation === 'rotate' && credential.disabled) fail('credential_disabled', 409)
    const result = await delegate(input.type, contributor, 'manage', actor, credential, input)
    const now = scope.get(input.type, credential.id)
    if (now && now.subjectId !== actor.id) fail('credential_not_found', 404)
    if (input.operation === 'reveal' && input.type === 'proxy-subscription') {
      return { credential: now ?? credential, url: checkedLink(result?.url, scope, credential) }
    }
    if (input.operation === 'rotate') {
      if (typeof result?.token !== 'string' || !scope.resolve(input.type, result.token, { id: credential.id })) fail('credential_provider_unavailable', 503)
      return { credential: now, token: result.token }
    }
    return now ? { credential: now } : { ok: true }
  }

  async function usage(principal, type, id, input) {
    const actor = requireSession(principal)
    if (type === platformType) {
      const { credential, ...data } = platform.usage(actor, id, input)
      return { credential, ...projectUsage(data) }
    }
    const { descriptor, scope } = scopeOf(type, center)
    const credential = activeOwner(scope, type, id, actor)
    const contributor = active(type)
    const data = contributor.usage
      ? await delegate(type, contributor, 'usage', actor, credential, input)
      : scope.usage(type, id, input)
    return { credential: activeOwner(scope, type, id, actor), ...projectUsage(data, descriptor.issuer) }
  }

  return Object.freeze({ list, issue, manage, usage })
}
