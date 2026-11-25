import { randomUUID } from 'node:crypto'

const type = 'model-api'
const migrationVersion = 1
const digestPattern = /^[a-f0-9]{64}$/

// The host service owns all credential status and verification. The model
// state retains only its policy and quota ledger, indexed by the same ID.
export function createModelCredentialAdapter({ getCredentials, read, update, fail, isActiveUser, sanitizeKey }) {
  let initialized = false
  function call(method, ...args) {
    let service
    try { service = getCredentials() } catch { fail(503, 'credentials_unavailable') }
    if (!service || typeof service[method] !== 'function') fail(503, 'credentials_unavailable')
    let value
    try { value = service[method](...args) } catch (error) {
      if ([400, 403, 404, 409].includes(error?.status)) fail(error.status, 'credential_operation_failed')
      fail(503, 'credentials_unavailable')
    }
    if (value && typeof value.then === 'function') fail(503, 'credentials_unavailable')
    return value
  }
  function millis(value, optional = false) {
    if (value == null && optional) return null
    const result = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
    if (!Number.isSafeInteger(result) || result < 0) fail(503, 'credential_migration_invalid')
    return result
  }
  function owner(credential) {
    return Object.hasOwn(credential, 'subjectId') ? credential.subjectId : credential.subject?.id ?? null
  }
  function sameSubject(first, second) {
    const sameValues = (a, b) => {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length ||
          !a.every(value => typeof value === 'string') || !b.every(value => typeof value === 'string')) return false
      const left = [...a].sort(), right = [...b].sort()
      return left.every((value, index) => value === right[index])
    }
    return Boolean(first && second && first.id === second.id && first.kind === second.kind &&
      first.disabled !== true && second.disabled !== true && sameValues(first.groupIds, second.groupIds) &&
      sameValues(first.permissions, second.permissions))
  }
  function validate(key, credential) {
    if (!credential || credential.type !== type || credential.issuer !== 'model-services' || credential.id !== key.id || credential.resourceId !== key.id || owner(credential) !== (key.ownerId ?? null) ||
        typeof credential.disabled !== 'boolean' || !(credential.revokedAt === null || Number.isSafeInteger(credential.revokedAt)) ||
        !(credential.expiresAt === null || Number.isSafeInteger(credential.expiresAt))) fail(503, 'credential_state_mismatch')
    return credential
  }
  function legacyEntry(key) {
    if (!digestPattern.test(key.digest ?? '') || typeof key.id !== 'string' || typeof key.name !== 'string' ||
        typeof key.enabled !== 'boolean') fail(503, 'credential_migration_invalid')
    return { type, id: key.id, subjectId: key.ownerId ?? null, resourceId: key.id, name: key.name, permissions: [],
      createdAt: millis(key.createdAt), expiresAt: null, disabled: !key.enabled,
      revokedAt: millis(key.revokedAt, true), digest: key.digest }
  }
  function recoverPending(root, targetId) {
    root.modelCredentialPending ??= []
    // Under the single-host synchronous contract a create operation cannot
    // overlap initialization. Every pre-existing pending row is an orphan.
    const selected = root.modelCredentialPending.filter(item => targetId === undefined || item.id === targetId)
    for (const key of selected) {
      const credential = call('get', type, key.id)
      if (credential && validate(key, credential).revokedAt === null) call('revoke', type, key.id)
    }
    const ids = new Set(selected.map(item => item.id))
    root.modelCredentialPending = root.modelCredentialPending.filter(item => !ids.has(item.id))
  }
  function initialize() {
    if (initialized) return
    update(root => {
      if (root.modelCredentialsVersion === undefined) {
        const entries = root.keys.map(legacyEntry)
        call('adoptLegacy', entries)
        for (const key of root.keys) {
          const credential = validate(key, call('get', type, key.id))
          // A central denial may be newer than the imported snapshot, never the reverse.
          if (key.revokedAt && credential.revokedAt === null || key.enabled === false && !credential.disabled && credential.revokedAt === null) {
            fail(503, 'credential_state_mismatch')
          }
          if (key.ownerId) key.legacyDeviceReadRequired = true
          delete key.digest
        }
        root.modelCredentialsVersion = migrationVersion
      } else if (root.modelCredentialsVersion !== migrationVersion || root.keys.some(key => Object.hasOwn(key, 'digest'))) {
        // Old code may have issued local credentials after a downgrade. Never adopt
        // them under the new authority without an explicit migration decision.
        fail(503, 'credential_migration_invalid')
      }
      recoverPending(root)
    })
    initialized = true
  }
  function requireKey(root, token) {
    if (!initialized || root.modelCredentialsVersion !== migrationVersion) fail(503, 'credentials_unavailable')
    if (typeof token !== 'string' || !token) fail(401, 'invalid_api_key')
    const credential = call('resolve', type, token)
    if (!credential) fail(401, 'invalid_api_key')
    const key = root.keys.find(item => item.id === credential.id)
    if (!key) fail(401, 'invalid_api_key')
    validate(key, credential)
    if (credential.disabled || credential.revokedAt !== null || credential.expiresAt !== null && credential.expiresAt <= Date.now()) {
      fail(401, 'invalid_api_key')
    }
    if (key.ownerId) {
      if (!credential.subject || credential.subject.id !== key.ownerId ||
          !['user', 'service'].includes(credential.subject.kind) || credential.subject.disabled === true) fail(403, 'account_disabled')
      const account = root.accounts.find(item => item.userId === key.ownerId)
      if (key.legacyDeviceReadRequired !== false) {
        if (!account?.enabled || typeof isActiveUser !== 'function' || !isActiveUser(key.ownerId)) fail(403, 'account_disabled')
      } else if (account?.enabled === false) fail(403, 'account_disabled')
    } else if (credential.subject !== null) fail(503, 'credential_state_mismatch')
    Object.defineProperty(key, 'credentialSubject', { value: credential.subject, configurable: true, enumerable: false })
    return key
  }
  // This recognizes a central credential before model policy checks. It must
  // never be used as model authorization, and audit callers must catch errors.
  function auditCredentialId(token) {
    initialize()
    if (typeof token !== 'string' || !token) return null
    const credential = call('resolve', type, token)
    return credential?.type === type && typeof credential.id === 'string' && credential.id ? credential.id : null
  }
  function viewKey(key) {
    const credential = call('get', type, key.id)
    if (!credential) return null
    validate(key, credential)
    if (credential.revokedAt !== null) return null
    const enabled = !credential.disabled && (credential.expiresAt === null || credential.expiresAt > Date.now())
    return sanitizeKey({ ...key, name: credential.name ?? key.name, enabled })
  }
  function viewKeys(root, subjectId) {
    initialize()
    return root.keys.filter(key => subjectId === undefined || key.ownerId === subjectId).map(viewKey).filter(Boolean)
  }
  function create(fields, { provisionAccount, expiresAt = null } = {}) {
    initialize()
    if (!fields.ownerId) fail(400, 'credential_owner_required')
    if (typeof provisionAccount !== 'function') fail(403, 'model_entitlement_required')
    if (typeof fields.name !== 'string' || !fields.name || fields.name.trim() !== fields.name || fields.name.length > 100 ||
        /[\p{Cc}\p{Cf}\p{Cs}]/u.test(fields.name) ||
        !(expiresAt === null || Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) ||
        !(fields.quotaTokens === null || Number.isSafeInteger(fields.quotaTokens) && fields.quotaTokens >= 0) ||
        !(fields.models === null || Array.isArray(fields.models) && new Set(fields.models).size === fields.models.length &&
          fields.models.every(model => typeof model === 'string' && model.length > 0 && model.length <= 512 &&
            model.trim() === model && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(model)))) fail(400, 'invalid_input')
    const id = randomUUID(), createdAt = new Date().toISOString()
    if (call('get', type, id)) fail(409, 'credential_id_conflict')
    update(root => {
      recoverPending(root)
      let account = root.accounts.find(item => item.userId === fields.ownerId)
      if (account?.enabled === false) fail(403, 'account_disabled')
      const subject = call('subject', fields.ownerId)
      if (!subject || subject.id !== fields.ownerId || !['user', 'service'].includes(subject.kind) || subject.disabled === true) fail(403, 'account_disabled')
      if (provisionAccount(root, subject) !== true) fail(403, 'model_entitlement_required')
      account = root.accounts.find(item => item.userId === fields.ownerId)
      if (!account?.enabled) fail(403, 'account_disabled')
      if (root.keys.length + root.modelCredentialPending.length >= 1000) fail(400, 'invalid_input')
      root.modelCredentialPending.push({ id, ...fields, enabled: true, legacyDeviceReadRequired: false,
        usedTokens: 0, reservedTokens: 0, createdAt })
    })
    let issued
    try {
      issued = call('issue', { type, id, subjectId: fields.ownerId, resourceId: id, name: fields.name, permissions: [], expiresAt })
      if (!issued || typeof issued.token !== 'string' || !issued.token || !issued.credential) fail(503, 'credentials_unavailable')
      const key = update(root => {
        const pending = root.modelCredentialPending?.find(item => item.id === id)
        if (!pending) fail(503, 'credential_state_mismatch')
        const credential = validate(pending, call('get', type, id))
        if (credential.disabled || credential.revokedAt !== null) fail(503, 'credential_state_mismatch')
        const resolved = call('resolve', type, issued.token, { id, resourceId: id })
        if (!resolved || validate(pending, resolved).subject?.id !== fields.ownerId) fail(503, 'credential_state_mismatch')
        if (!Array.isArray(resolved.subject.groupIds) || !Array.isArray(resolved.subject.permissions)) fail(503, 'credential_state_mismatch')
        const subject = Object.freeze({ ...resolved.subject, groupIds: Object.freeze([...resolved.subject.groupIds]),
          permissions: Object.freeze([...resolved.subject.permissions]) })
        if (!['user', 'service'].includes(subject.kind) || subject.disabled === true || provisionAccount(root, subject) !== true ||
            !root.accounts.some(account => account.userId === fields.ownerId && account.enabled === true)) fail(403, 'model_entitlement_required')
        const verified = call('resolve', type, issued.token, { id, resourceId: id })
        if (!verified || !sameSubject(subject, validate(pending, verified).subject) ||
            resolved.generation !== undefined && verified.generation !== resolved.generation) fail(403, 'model_entitlement_changed')
        root.modelCredentialPending = root.modelCredentialPending.filter(item => item.id !== id)
        root.keys.push(pending)
        return viewKey(pending)
      })
      return { key, token: issued.token }
    } catch (error) {
      // Recovery is conservative: if central status is unavailable the pending
      // row remains non-usable and the next initialization can revoke it.
      try { update(root => {
        if (!issued && error?.status === 409) root.modelCredentialPending = root.modelCredentialPending.filter(item => item.id !== id)
        else recoverPending(root, id)
      }) } catch { /* fail closed */ }
      throw error
    }
  }
  function revoke(id, subjectId) {
    initialize()
    const root = read(), key = root.keys.find(item => item.id === id &&
      (subjectId === undefined || item.ownerId === subjectId))
    if (!key) fail(404, 'not_found')
    const credential = call('get', type, id)
    if (!credential || validate(key, credential).revokedAt !== null) fail(404, 'not_found')
    call('revoke', type, id)
    return { ok: true }
  }
  function getCredential(id, subjectId) {
    initialize()
    const key = read().keys.find(item => item.id === id && (subjectId === undefined || item.ownerId === subjectId))
    if (!key) fail(404, 'not_found')
    const credential = call('get', type, id)
    if (!credential) fail(404, 'not_found')
    return validate(key, credential)
  }
  function setDisabled(id, disabled, subjectId) {
    if (typeof disabled !== 'boolean') fail(400, 'invalid_input')
    const credential = getCredential(id, subjectId)
    if (credential.revokedAt !== null) fail(409, 'credential_revoked')
    call('setDisabled', type, id, disabled)
    return getCredential(id, subjectId)
  }
  function rotate(id, subjectId) {
    const credential = getCredential(id, subjectId)
    if (credential.revokedAt !== null) fail(409, 'credential_inactive')
    const key = read().keys.find(item => item.id === id)
    if (!key) fail(404, 'not_found')
    let issued
    try { issued = call('rotate', type, id) }
    catch (error) {
      if (error?.status !== 503) throw error
      try { call('setDisabled', type, id, true) } catch { /* Outcome remains unknown. */ }
      fail(503, 'credential_rotation_unconfirmed')
    }
    try {
      if (!issued || typeof issued.token !== 'string' || issued.token.length > 4096 ||
          !/^[A-Za-z0-9._~+/-]+=*$/.test(issued.token) || !issued.credential ||
          validate(key, issued.credential).disabled !== credential.disabled || issued.credential.revokedAt !== null ||
          issued.credential.expiresAt !== credential.expiresAt) throw new Error('invalid_rotation')
    } catch {
      try { call('setDisabled', type, id, true) } catch { /* Outcome remains unknown. */ }
      fail(503, 'credential_rotation_unconfirmed')
    }
    return { credential: issued.credential, token: issued.token }
  }
  function change(id, fields) {
    initialize()
    const initial = read(), key = initial.keys.find(item => item.id === id)
    if (!key) fail(404, 'not_found')
    const credential = call('get', type, id)
    if (!credential || validate(key, credential).revokedAt !== null) fail(404, 'not_found')
    if (fields.ownerId !== (key.ownerId ?? null)) fail(409, 'key_owner_fixed')
    // Disabling takes effect before policy edits; enabling occurs only after
    // the model policy transaction succeeds, so partial failures fail closed.
    if (!fields.enabled && !credential.disabled) call('setDisabled', type, id, true)
    if (fields.name !== credential.name) call('rename', type, id, fields.name)
    update(root => {
      const target = root.keys.find(item => item.id === id)
      if (!target || fields.ownerId !== (target.ownerId ?? null)) fail(409, 'credential_state_mismatch')
      if (fields.ownerId && !root.accounts.some(item => item.userId === fields.ownerId && item.enabled)) fail(400, 'invalid_user')
      Object.assign(target, { name: fields.name, quotaTokens: fields.quotaTokens, models: fields.models })
    })
    if (fields.enabled && credential.disabled) call('setDisabled', type, id, false)
    return viewKey(read().keys.find(item => item.id === id))
  }
  return Object.freeze({ initialize, requireKey, auditCredentialId, viewKeys, create, revoke, change, getCredential, setDisabled, rotate })
}
