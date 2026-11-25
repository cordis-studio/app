import { createHash, randomUUID } from 'node:crypto'
import { hasPermission, isPermission } from './access.js'
import { hashPassword, newToken, passwordAcceptable, tokenDigest, verifyPassword } from './credentials.js'
import { openDatabase, transaction } from './database.js'
import { IdentityError } from './errors.js'
import { identityPermissions, isIdentityActionPermission } from './permissions.js'
import { getBio, getCover } from './profile-fields.js'
import { createCredentialCenter } from './credential-center.js'
import { createPersonalCredentials } from './personal-credentials.js'

const sessionPrefix = 'csess_'
const apiKeyPrefix = 'ckey_'
const platformApi = 'platform-api'
const usernameShape = /^[a-z][a-z0-9._-]{0,63}$/
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const day = 24 * 60 * 60 * 1000
const keyLifetimes = new Set([0, 7, 30, 90])
const p = identityPermissions
const maxAvatarBytes = 256 * 1024
const usageRetentionMs = 30 * day
const maxUsagePerKey = 1000
const maxUsageTotal = 50_000
const maxUsageQueue = 1024
const maxUsageInFlight = 2048
const usageBatchSize = 64
const auditMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const auditRoute = /^(?:registered-plugin-route|\/v1\/plugins\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/(?:[a-z0-9]+(?:-[a-z0-9]+)*|:[a-z][a-zA-Z0-9]*))+|\/v1\/actions(?:\/:id(?:\/verification)?)?|\/v1\/system(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+|action:[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*)$/
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const pngEnd = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130])

function reject(code, status = 400) {
  throw new IdentityError(code, status)
}

function validUsername(username) {
  return typeof username === 'string' && username.length <= 128 && usernameShape.test(username.trim().toLowerCase())
}

function getUsername(username) {
  if (!validUsername(username)) reject('invalid_username')
  return username.trim().toLowerCase()
}

function getName(name) {
  if (typeof name !== 'string') reject('invalid_name')
  const cleaned = name.normalize('NFC').trim()
  if (cleaned.length < 1 || cleaned.length > 96 || /[\p{Cc}\p{Cf}]/u.test(cleaned)) reject('invalid_name')
  return cleaned
}

function getGroupDescription(value) {
  if (typeof value !== 'string' || value.length > 400) reject('invalid_input')
  const normalized = value.replace(/\r\n?/g, '\n').normalize('NFC')
  if (/[\p{Cc}\p{Cs}]/u.test(normalized.replaceAll('\n', '')) || Array.from(normalized).length > 200) reject('invalid_input')
  return normalized.trim()
}

function getAvatar(avatar) {
  if (avatar === null) return null
  const prefix = 'data:image/png;base64,'
  if (typeof avatar !== 'string' || !avatar.startsWith(prefix) ||
      avatar.length > prefix.length + Math.ceil(maxAvatarBytes / 3) * 4) reject('invalid_avatar')
  const content = avatar.slice(prefix.length)
  const bytes = Buffer.from(content, 'base64')
  if (bytes.length < 45 || bytes.length > maxAvatarBytes || bytes.toString('base64') !== content ||
      !bytes.subarray(0, 8).equals(pngSignature) || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' || !bytes.subarray(-12).equals(pngEnd)) reject('invalid_avatar')
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (width < 1 || width > 256 || height < 1 || height > 256) reject('invalid_avatar')
  return avatar
}

function getId(id) {
  if (typeof id !== 'string' || !uuidShape.test(id)) reject('invalid_id')
  return id
}

function managedSessionId(digest) {
  return createHash('sha256').update('cordiss-session-control\0').update(digest).digest('base64url')
}

function getPermissions(value) {
  if (!Array.isArray(value) || value.length > 256 || !value.every(permission => isPermission(permission) && !isIdentityActionPermission(permission))) reject('invalid_permissions')
  return [...new Set(value)].sort()
}

function getGroupIds(value) {
  if (!Array.isArray(value) || value.length > 128) reject('invalid_groups')
  return [...new Set(value.map(getId))].sort()
}

function validateInput(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(field => !allowed.includes(field))) reject('invalid_input')
}

function requireSubset(requested, available) {
  const allowed = new Set(available)
  if (!requested.every(permission => allowed.has(permission))) reject('scope_exceeds_authority', 403)
}

function frozenPrincipal(subject, scope, kind, groupCeiling) {
  const permissions = scope === undefined
    ? subject.permissions
    : scope.filter(permission => subject.permissions.includes(permission))
  const groupIds = groupCeiling === undefined
    ? subject.groupIds
    : groupCeiling.filter(groupId => subject.groupIds.includes(groupId))
  return Object.freeze({
    id: subject.id,
    kind: subject.kind,
    username: subject.username,
    permissions: Object.freeze(permissions),
    groupIds: Object.freeze(groupIds),
    credential: Object.freeze({ kind }),
  })
}

const rememberedSessionTtlMs = 30 * day

export function openIdentityStore({ databasePath, sessionTtlMs = day / 2 } = {}) {
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1000 || sessionTtlMs > 7 * day) {
    throw new TypeError('sessionTtlMs must be from 1 second to 7 days')
  }
  const db = openDatabase(databasePath)
  const issued = new WeakMap()
  const statements = new Map()
  let closed = false
  const usageQueue = []
  let usageInFlight = 0
  let usageImmediate

  function sql(source) {
    if (closed) throw new Error('Identity store is closed')
    if (!statements.has(source)) statements.set(source, db.prepare(source))
    return statements.get(source)
  }

  function groupView(row) {
    return { id: row.id, name: row.name, permissions: JSON.parse(row.permissions),
      description: row.description, disabled: row.disabled === 1 }
  }

  function group(id) {
    const row = sql('SELECT * FROM groups WHERE id = ?').get(id)
    if (!row) reject('group_not_found', 404)
    return groupView(row)
  }

  function subjectGroups(id) {
    return sql(`
      SELECT groups.id, groups.permissions, groups.disabled FROM memberships
      JOIN groups ON memberships.group_id = groups.id
      WHERE memberships.subject_id = ? ORDER BY groups.id
    `).all(id)
  }

  function readGroupIds(id) {
    return subjectGroups(getId(id)).filter(entry => entry.disabled === 0).map(entry => entry.id)
  }

  function subjectView(row, { activeOnly = false, configuredPermissions = false } = {}) {
    const groups = subjectGroups(row.id)
    const active = groups.filter(entry => entry.disabled === 0)
    return {
      id: row.id,
      kind: row.kind,
      username: row.username,
      disabled: row.disabled === 1,
      groupIds: (activeOnly ? active : groups).map(entry => entry.id),
      permissions: [...new Set((configuredPermissions ? groups : active).flatMap(entry => JSON.parse(entry.permissions)))].sort(),
    }
  }

  function subject(id, options) {
    const row = sql('SELECT * FROM subjects WHERE id = ?').get(id)
    if (!row) reject('subject_not_found', 404)
    return subjectView(row, options)
  }

  function canReceiveNotice(id, permission) {
    try {
      const value = subject(getId(id))
      return value.kind === 'user' && !value.disabled && (!permission || value.permissions.includes(permission))
    } catch { return false }
  }

  // A host-only yes/no check; listing identities remains behind listSubjects.
  function canViewEligibleSubject(principal, id, permission) {
    sessionActor(principal, [p.subjects, p.allKeys])
    return id === undefined ? true : canReceiveNotice(id, permission)
  }

  function keyView(row) {
    const credential = platformAuthority.get(platformApi, row.id)
    if (!credential || credential.subjectId !== row.subject_id) reject('credential_storage_unavailable', 503)
    const { id, subjectId, name, permissions, createdAt, expiresAt, revokedAt, disabled } = credential
    return { id, subjectId, name, permissions, createdAt, expiresAt, rotatedAt: row.rotated_at, revokedAt, disabled }
  }

  function resolveCredential(kind, digest) {
    if (!digest || closed) return null
    const credential = kind === 'api-key' ? platformAuthority.resolveDigest(platformApi, digest) : null
    if (kind === 'api-key' && !credential) return null
    const row = kind === 'session'
      ? sql(`SELECT subjects.*, sessions.origin AS session_origin FROM sessions JOIN subjects ON sessions.subject_id = subjects.id
             WHERE sessions.digest = ? AND sessions.expires_at > ? AND subjects.disabled = 0`).get(digest, Date.now())
      : sql(`SELECT subjects.*, api_keys.group_ids AS groups FROM api_keys JOIN subjects ON api_keys.subject_id = subjects.id
             WHERE api_keys.id = ? AND subjects.id = ? AND subjects.disabled = 0`).get(credential.id, credential.subjectId)
    if (!row) return null
    const groupCeiling = credential ? JSON.parse(row.groups) : undefined
    const principal = frozenPrincipal(subjectView(row, { activeOnly: true }), credential?.permissions, kind, groupCeiling)
    issued.set(principal, { kind, digest, ...(kind === 'session' && { origin: row.session_origin }),
      ...(credential && { keyId: credential.id }) })
    return principal
  }

  function resolveSession(token, origin) {
    const principal = resolveCredential('session', tokenDigest(token, sessionPrefix))
    if (origin !== undefined && (!origin || issued.get(principal)?.origin !== origin)) return null
    return principal
  }

  function sessionMatchesOrigin(principal, origin) {
    return typeof origin === 'string' && issued.get(principal)?.kind === 'session' &&
      issued.get(principal)?.origin === origin
  }

  function resolveApiKey(token) {
    return resolveCredential('api-key', tokenDigest(token, apiKeyPrefix))
  }

  function refreshPrincipal(principal) {
    const credential = issued.get(principal)
    return credential ? resolveCredential(credential.kind, credential.digest) : null
  }

  function disableUnusableConnection() {
    closed = true
    clearInterval(usageCleanupTimer)
    if (usageImmediate) clearImmediate(usageImmediate)
    statements.clear()
    try { db.close() } catch { /* the store remains unavailable */ }
  }

  function releaseLockedTransaction() {
    try {
      // This read-only transaction has no second commit point after the rename.
      db.exec('ROLLBACK')
    } catch (error) {
      disableUnusableConnection()
      throw error
    }
  }

  // Bound directly to the trusted host, never to a plugin context. The host
  // synchronously publishes and releases this lease without yielding. No
  // caller-supplied callback is exposed to the identity provider.
  function acquireLockedSession(principal) {
    if (closed) throw new Error('Identity store is closed')
    let acquired = false
    try {
      // Do not block the entire Node process on another process's writer. The
      // host may retry this particular failure asynchronously with a deadline.
      db.exec('PRAGMA busy_timeout = 0')
      try {
        try {
          db.exec('BEGIN IMMEDIATE')
          acquired = true
        } catch (error) {
          if ((error?.errcode & 0xff) !== 5) throw error
          const busy = new Error('Identity database is busy')
          busy.code = 'identity_lock_busy'
          throw busy
        }
      } finally {
        try { db.exec('PRAGMA busy_timeout = 5000') } catch (error) {
          // Closing rolls back an acquired transaction, if any.
          disableUnusableConnection()
          acquired = false
          throw error
        }
      }
      const credential = issued.get(principal)
      const refreshed = credential?.kind === 'session' ? refreshPrincipal(principal) : null
      const current = refreshed?.kind === 'user' && refreshed.id === principal.id &&
        principal.kind === 'user' ? refreshed : null
      let open = true
      const lease = Object.freeze({
        principal: current,
        release() {
          if (!open) throw new Error('Identity lock was already released')
          open = false
          releaseLockedTransaction()
        },
      })
      acquired = false // The returned lease now owns the SQLite transaction.
      return lease
    } finally {
      if (acquired) releaseLockedTransaction()
    }
  }

  function sessionActor(principal, permissions = []) {
    const actor = refreshPrincipal(principal)
    if (!actor) reject('unauthenticated', 401)
    if (actor.credential.kind !== 'session' ||
        (permissions.length > 0 && !permissions.some(permission => hasPermission(actor, permission)))) {
      reject('forbidden', 403)
    }
    return actor
  }

  function sessionBinding(principal) {
    const actor = sessionActor(principal)
    return { subjectId: actor.id, username: actor.username, sessionId: issued.get(actor).digest }
  }

  async function confirmPassword(principal, password) {
    const actor = sessionActor(principal)
    const { verifier } = sql('SELECT verifier FROM subjects WHERE id = ?').get(actor.id)
    if (!await verifyPassword(password, verifier)) reject('incorrect_current_password')
    const binding = sessionBinding(principal)
    if (sql('SELECT verifier FROM subjects WHERE id = ?').get(actor.id)?.verifier !== verifier) {
      reject('password_changed', 409)
    }
    return binding
  }

  function profileFor(actor, summary = false) {
    const stored = sql(summary
      ? 'SELECT display_name, avatar FROM profiles WHERE subject_id = ?'
      : 'SELECT display_name, avatar, cover, bio FROM profiles WHERE subject_id = ?').get(actor.id)
    return {
      username: actor.username,
      displayName: stored?.display_name ?? null,
      avatar: stored?.avatar ?? null,
      ...(stored?.cover && { cover: stored.cover }),
      ...(stored?.bio && { bio: stored.bio }),
    }
  }

  function readProfile(principal, { summary = false } = {}) {
    return profileFor(sessionActor(principal), summary)
  }

  function readPublicProfile(principal, id) {
    if (typeof id !== 'string' || !uuidShape.test(id)) reject('profile_not_found', 404)
    const row = sql(`SELECT subjects.disabled, profiles.display_name, profiles.avatar, profiles.published
                     FROM subjects LEFT JOIN profiles ON profiles.subject_id = subjects.id
                     WHERE subjects.kind = 'user' AND subjects.id = ?`).get(id)
    if (!row) reject('profile_not_found', 404)
    const published = row.disabled === 0 && row.published === 1
    if (!published) {
      const actor = refreshPrincipal(principal)
      if (actor?.credential.kind !== 'session' || (actor.id !== id && !hasPermission(actor, p.subjects))) {
        reject('profile_not_found', 404)
      }
    }
    return { displayName: row.display_name ?? null, avatar: row.avatar ?? null, published }
  }

  function readProfileVisibility(principal) {
    const actor = sessionActor(principal)
    return { published: sql('SELECT published FROM profiles WHERE subject_id = ?').get(actor.id)?.published === 1 }
  }

  function updateProfileVisibility(principal, input) {
    validateInput(input, ['published'])
    if (typeof input.published !== 'boolean') reject('invalid_input')
    return transaction(db, () => {
      const actor = sessionActor(principal)
      sql(`INSERT INTO profiles (subject_id, published) VALUES (?, ?)
           ON CONFLICT (subject_id) DO UPDATE SET published = excluded.published`).run(actor.id, Number(input.published))
      return { published: input.published }
    })
  }

  function updateProfile(principal, input) {
    validateInput(input, ['displayName', 'avatar', 'cover', 'bio'])
    const displayName = input.displayName === undefined ? undefined
      : input.displayName === null || input.displayName === '' ? null : getName(input.displayName)
    const avatar = input.avatar === undefined ? undefined : getAvatar(input.avatar)
    const cover = input.cover === undefined ? undefined : getCover(input.cover)
    const bio = input.bio === undefined ? undefined : getBio(input.bio)
    return transaction(db, () => {
      const actor = sessionActor(principal)
      const profile = profileFor(actor)
      sql(`INSERT INTO profiles (subject_id, display_name, avatar, cover, bio) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (subject_id) DO UPDATE SET display_name = excluded.display_name,
             avatar = excluded.avatar, cover = excluded.cover, bio = excluded.bio`)
        .run(actor.id, displayName === undefined ? profile.displayName : displayName,
          avatar === undefined ? profile.avatar : avatar,
          cover === undefined ? profile.cover ?? null : cover,
          bio === undefined ? profile.bio ?? null : bio)
      return profileFor(actor)
    })
  }

  async function changePassword(principal, input) {
    const actor = sessionActor(principal)
    validateInput(input, ['currentPassword', 'newPassword'])
    const { currentPassword, newPassword } = input
    if (!passwordAcceptable(newPassword) || currentPassword === newPassword) reject('invalid_password')
    const { verifier: previous } = sql('SELECT verifier FROM subjects WHERE id = ?').get(actor.id)
    if (!await verifyPassword(currentPassword, previous)) reject('incorrect_current_password')
    const verifier = await hashPassword(newPassword)
    return transaction(db, () => {
      const current = sessionActor(principal)
      const changed = sql('UPDATE subjects SET verifier = ? WHERE id = ? AND verifier = ?')
        .run(verifier, current.id, previous)
      if (changed.changes !== 1) reject('password_changed', 409)
      sql('DELETE FROM sessions WHERE subject_id = ? AND digest <> ?').run(current.id, issued.get(current).digest)
      return { ok: true }
    })
  }

  function replaceMemberships(id, groupIds) {
    sql('DELETE FROM memberships WHERE subject_id = ?').run(id)
    for (const groupId of groupIds) {
      sql('INSERT INTO memberships (subject_id, group_id) VALUES (?, ?)').run(id, groupId)
    }
  }

  function constrainExistingKeys(subjectId) {
    // Suspension is reversible; only actual membership or permission removal
    // permanently narrows existing keys. Inactive groups never authorize use.
    const owner = subject(subjectId, { configuredPermissions: true })
    const ownerPermissions = new Set(owner.permissions)
    const ownerGroups = new Set(owner.groupIds)
    const keys = sql('SELECT id, group_ids FROM api_keys WHERE subject_id = ?').all(subjectId)
    for (const key of keys) {
      const credential = platformAuthority.get(platformApi, key.id)
      if (!credential || credential.revokedAt !== null) continue
      const current = credential.permissions
      const currentGroups = JSON.parse(key.group_ids)
      const narrowed = current.filter(permission => ownerPermissions.has(permission))
      const narrowedGroups = currentGroups.filter(groupId => ownerGroups.has(groupId))
      if (narrowed.length < current.length || narrowedGroups.length < currentGroups.length) {
        platformAuthority.narrow(platformApi, key.id, narrowed)
        sql('UPDATE api_keys SET group_ids = ? WHERE id = ?').run(JSON.stringify(narrowedGroups), key.id)
      }
    }
  }

  function isAdministrator(target) {
    return target.kind === 'user' && !target.disabled &&
      target.permissions.includes(p.subjects) && target.permissions.includes(p.groups)
  }

  function administrators() {
    return sql("SELECT * FROM subjects WHERE kind = 'user' AND disabled = 0").all()
      .map(row => subjectView(row)).filter(isAdministrator)
  }

  function hasDashboardAdministrator() {
    return administrators().some(admin => admin.permissions.includes('dashboard:manage'))
  }

  function requireAdministrator(protectDashboard = false) {
    const admins = administrators()
    if (!admins.length) reject('last_admin', 409)
    if (protectDashboard && !admins.some(admin => admin.permissions.includes('dashboard:manage'))) {
      reject('last_dashboard_manager', 409)
    }
  }

  function editableSubject(actor, id) {
    const target = subject(id, { configuredPermissions: true })
    requireSubset(target.permissions, actor.permissions)
    return target
  }

  function revokeSessions(id) {
    sql('DELETE FROM sessions WHERE subject_id = ?').run(id)
  }

  async function bootstrapAdministrator({ username, password, permissions = [] } = {}) {
    const handle = getUsername(username)
    if (!passwordAcceptable(password)) reject('invalid_password')
    const initialPermissions = getPermissions([...getPermissions(permissions), ...Object.values(p)])
    if (sql("SELECT 1 FROM identity_meta WHERE name = 'bootstrapped'").get()) reject('already_initialized', 409)
    const verifier = await hashPassword(password)
    return transaction(db, () => {
      if (sql("SELECT 1 FROM identity_meta WHERE name = 'bootstrapped'").get() || sql('SELECT 1 FROM subjects LIMIT 1').get()) {
        reject('already_initialized', 409)
      }
      const id = randomUUID()
      const groupId = randomUUID()
      sql('INSERT INTO groups (id, name, permissions) VALUES (?, ?, ?)').run(groupId, 'Administrators', JSON.stringify(initialPermissions))
      sql("INSERT INTO subjects (id, kind, username, verifier) VALUES (?, 'user', ?, ?)").run(id, handle, verifier)
      replaceMemberships(id, [groupId])
      sql("INSERT INTO identity_meta (name, value) VALUES ('bootstrapped', ?)").run(id)
      return subject(id)
    })
  }

  async function login({ username, password, rememberDevice = false, sessionOrigin = null }) {
    if (typeof rememberDevice !== 'boolean') reject('invalid_input', 400)
    const candidate = validUsername(username) ? getUsername(username) : ''
    const row = sql("SELECT * FROM subjects WHERE username = ? AND kind = 'user' AND disabled = 0").get(candidate)
    const verifier = row?.verifier
    if (!await verifyPassword(password, verifier)) return null
    return transaction(db, () => {
      const current = sql('SELECT verifier, disabled FROM subjects WHERE id = ?').get(row.id)
      if (!current || current.disabled || current.verifier !== verifier) return null
      return issueSession(row.id, 'password', rememberDevice, sessionOrigin)
    })
  }

  function issueSession(subjectId, method, rememberDevice = false, sessionOrigin = null) {
    if (typeof rememberDevice !== 'boolean' || (sessionOrigin !== null && typeof sessionOrigin !== 'string')) reject('invalid_input', 400)
    const row = sql("SELECT id FROM subjects WHERE id = ? AND kind = 'user' AND disabled = 0").get(subjectId)
    if (!row) return null
    const now = Date.now()
    const expiresAt = now + (rememberDevice ? rememberedSessionTtlMs : sessionTtlMs)
    const token = newToken(sessionPrefix)
    const digest = tokenDigest(token, sessionPrefix)
    sql('DELETE FROM sessions WHERE expires_at <= ?').run(now)
    sql('INSERT INTO sessions (digest, subject_id, expires_at, created_at, origin) VALUES (?, ?, ?, ?, ?)').run(digest, subjectId, expiresAt, now, sessionOrigin)
    sql('INSERT INTO login_history (id, subject_id, occurred_at, method) VALUES (?, ?, ?, ?)').run(randomUUID(), subjectId, now, method)
    sql(`DELETE FROM login_history WHERE sequence IN (
           SELECT sequence FROM login_history WHERE subject_id = ?
           ORDER BY occurred_at DESC, sequence DESC LIMIT -1 OFFSET 100
         )`).run(subjectId)
    return { token, expiresAt, principal: resolveCredential('session', digest) }
  }

  function logout(principal) {
    const credential = issued.get(principal)
    if (credential?.kind !== 'session') return false
    return sql('DELETE FROM sessions WHERE digest = ?').run(credential.digest).changes === 1
  }

  function sessionsFor(actor) {
    return sql(`SELECT digest, created_at, expires_at FROM sessions
                WHERE subject_id = ? AND expires_at > ? ORDER BY expires_at DESC, digest`).all(actor.id, Date.now())
  }

  function listSessions(principal) {
    const actor = sessionActor(principal)
    const digest = issued.get(actor).digest
    return sessionsFor(actor).map(row => ({
      id: managedSessionId(row.digest),
      current: row.digest === digest,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }))
  }

  function listLoginHistory(principal) {
    const actor = sessionActor(principal)
    return sql(`SELECT id, occurred_at AS occurredAt, method FROM login_history WHERE subject_id = ?
                ORDER BY occurred_at DESC, sequence DESC LIMIT 50`).all(actor.id)
  }

  function revokeSession(principal, input) {
    return transaction(db, () => {
      const actor = sessionActor(principal)
      validateInput(input, ['id'])
      if (typeof input.id !== 'string' || input.id.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(input.id)) {
        reject('invalid_id')
      }
      const target = sessionsFor(actor).find(row => managedSessionId(row.digest) === input.id)
      if (!target) reject('session_not_found', 404)
      if (target.digest === issued.get(actor).digest) reject('current_session_revoke', 409)
      sql('DELETE FROM sessions WHERE digest = ? AND subject_id = ?').run(target.digest, actor.id)
      return { ok: true }
    })
  }

  function revokeOtherSessions(principal, input) {
    return transaction(db, () => {
      const actor = sessionActor(principal)
      validateInput(input, [])
      const current = issued.get(actor).digest
      const { changes } = sql('DELETE FROM sessions WHERE subject_id = ? AND digest <> ? AND expires_at > ?')
        .run(actor.id, current, Date.now())
      return { revokedCount: Number(changes) }
    })
  }

  function listSubjects(principal) {
    const actor = sessionActor(principal, [p.subjects, p.allKeys])
    const subjects = sql(`
      SELECT subjects.*, (
        SELECT occurred_at FROM login_history WHERE login_history.subject_id = subjects.id
        ORDER BY occurred_at DESC, sequence DESC LIMIT 1
      ) AS last_login_at
      FROM subjects ORDER BY username
    `).all().map(row => ({ ...subjectView(row), lastLoginAt: row.last_login_at }))
    const administrators = subjects.filter(isAdministrator).length
    const canManage = hasPermission(actor, p.subjects)
    return subjects.map(target => ({
      ...target,
      canDelete: canManage && target.id !== actor.id && target.kind === 'user' &&
        administrators > Number(isAdministrator(target)) &&
        subject(target.id, { configuredPermissions: true }).permissions.every(permission => actor.permissions.includes(permission)),
    }))
  }

  async function createSubject(principal, input) {
    sessionActor(principal, [p.subjects])
    validateInput(input, ['kind', 'username', 'password', 'groupIds'])
    const { kind, password } = input
    const username = getUsername(input.username)
    const groupIds = getGroupIds(input.groupIds ?? [])
    if (kind !== 'user' && kind !== 'service') reject('invalid_subject_kind')
    if (kind === 'user' ? !passwordAcceptable(password) : password !== undefined) reject('invalid_password')
    const verifier = kind === 'user' ? await hashPassword(password) : null
    return transaction(db, () => {
      const actor = sessionActor(principal, [p.subjects])
      for (const groupId of groupIds) requireSubset(group(groupId).permissions, actor.permissions)
      if (sql('SELECT 1 FROM subjects WHERE username = ?').get(username)) reject('username_exists', 409)
      const id = randomUUID()
      sql('INSERT INTO subjects (id, kind, username, verifier) VALUES (?, ?, ?, ?)').run(id, kind, username, verifier)
      replaceMemberships(id, groupIds)
      return subject(id)
    })
  }

  async function updateSubject(principal, input) {
    sessionActor(principal, [p.subjects])
    validateInput(input, ['id', 'groupIds', 'disabled', 'password'])
    const id = getId(input.id)
    const { disabled, password } = input
    if (disabled !== undefined && typeof disabled !== 'boolean') reject('invalid_input')
    const groupIds = input.groupIds === undefined ? undefined : getGroupIds(input.groupIds)
    if (password !== undefined && !passwordAcceptable(password)) reject('invalid_password')
    const verifier = password === undefined ? undefined : await hashPassword(password)
    return transaction(db, () => {
      const actor = sessionActor(principal, [p.subjects])
      const protectDashboard = hasDashboardAdministrator()
      const target = editableSubject(actor, id)
      if (verifier !== undefined && target.kind !== 'user') reject('invalid_password')
      if (groupIds !== undefined) {
        for (const groupId of groupIds) requireSubset(group(groupId).permissions, actor.permissions)
        replaceMemberships(id, groupIds)
        constrainExistingKeys(id)
      }
      if (disabled !== undefined) sql('UPDATE subjects SET disabled = ? WHERE id = ?').run(Number(disabled), id)
      if (verifier !== undefined) sql('UPDATE subjects SET verifier = ? WHERE id = ?').run(verifier, id)
      if (disabled || verifier !== undefined) revokeSessions(id)
      if (disabled) {
        revokeSubjectPlatformKeys(id)
        sql('UPDATE profiles SET published = 0 WHERE subject_id = ?').run(id)
      }
      requireAdministrator(protectDashboard)
      return subject(id)
    })
  }

  function deleteSubject(principal, input) {
    return transaction(db, () => {
      const actor = sessionActor(principal, [p.subjects])
      const protectDashboard = hasDashboardAdministrator()
      validateInput(input, ['id'])
      const id = getId(input.id)
      const target = editableSubject(actor, id)
      if (actor.id === target.id || target.kind !== 'user') reject('forbidden', 403)

      revokeSessions(id)
      revokeSubjectPlatformKeys(id)
      sql('DELETE FROM api_keys WHERE subject_id = ?').run(id)
      sql('DELETE FROM memberships WHERE subject_id = ?').run(id)
      sql('DELETE FROM subjects WHERE id = ?').run(id)
      requireAdministrator(protectDashboard)
      return { ok: true }
    })
  }

  function listGroups(principal) {
    sessionActor(principal, [p.subjects, p.groups])
    return sql('SELECT * FROM groups ORDER BY name').all().map(groupView)
  }

  function createGroup(principal, input) {
    return transaction(db, () => {
      const actor = sessionActor(principal, [p.groups])
      validateInput(input, ['name', 'permissions', 'description'])
      const name = getName(input.name)
      const permissions = getPermissions(input.permissions)
      const description = getGroupDescription(input.description === undefined ? '' : input.description)
      requireSubset(permissions, actor.permissions)
      if (sql('SELECT 1 FROM groups WHERE name = ?').get(name)) reject('group_name_exists', 409)
      const id = randomUUID()
      sql('INSERT INTO groups (id, name, permissions, description) VALUES (?, ?, ?, ?)')
        .run(id, name, JSON.stringify(permissions), description)
      return group(id)
    })
  }

  function updateGroup(principal, input) {
    return transaction(db, () => {
      const actor = sessionActor(principal, [p.groups])
      const protectDashboard = hasDashboardAdministrator()
      validateInput(input, ['id', 'name', 'permissions', 'description', 'disabled'])
      const target = group(getId(input.id))
      const name = input.name === undefined ? target.name : getName(input.name)
      const permissions = input.permissions === undefined ? target.permissions : getPermissions(input.permissions)
      const description = input.description === undefined ? target.description : getGroupDescription(input.description)
      const disabled = input.disabled === undefined ? target.disabled : input.disabled
      if (typeof disabled !== 'boolean') reject('invalid_input')
      requireSubset(target.permissions, actor.permissions)
      requireSubset(permissions, actor.permissions)
      if (sql('SELECT 1 FROM groups WHERE name = ? AND id <> ?').get(name, target.id)) reject('group_name_exists', 409)
      sql('UPDATE groups SET name = ?, permissions = ?, description = ?, disabled = ? WHERE id = ?')
        .run(name, JSON.stringify(permissions), description, Number(disabled), target.id)
      if (input.permissions !== undefined) {
        const members = sql('SELECT subject_id FROM memberships WHERE group_id = ?').all(target.id)
        for (const member of members) constrainExistingKeys(member.subject_id)
      }
      requireAdministrator(protectDashboard)
      return group(target.id)
    })
  }

  function revokeSubjectPlatformKeys(id) {
    for (const key of sql('SELECT id FROM api_keys WHERE subject_id = ?').all(id)) platformAuthority.revoke(platformApi, key.id)
  }

  function keyActor(principal) {
    return sessionActor(principal, [p.ownKeys, p.allKeys])
  }

  function requireKeyOwner(actor, subjectId) {
    if (actor.id !== subjectId && !hasPermission(actor, p.allKeys)) reject('forbidden', 403)
  }

  function keyForActor(actor, id, selfOnly = false) {
    const query = !selfOnly && hasPermission(actor, p.allKeys)
      ? sql('SELECT * FROM api_keys WHERE id = ?').get(id)
      : sql('SELECT * FROM api_keys WHERE id = ? AND subject_id = ?').get(id, actor.id)
    if (!query) reject('key_not_found', 404)
    return keyView(query)
  }

  function getKeyScope(value, actor, owner) {
    if (owner.disabled) reject('subject_disabled', 409)
    const scope = getPermissions(value)
    if (scope.some(permission => permission.startsWith('identity:'))) reject('scope_exceeds_authority', 403)
    requireSubset(scope, owner.permissions)
    requireSubset(scope, actor.permissions)
    return scope
  }

  function listKeys(principal, { selfOnly = false } = {}) {
    const actor = keyActor(principal)
    const rows = !selfOnly && hasPermission(actor, p.allKeys)
      ? sql('SELECT * FROM api_keys ORDER BY created_at DESC, id').all()
      : sql('SELECT * FROM api_keys WHERE subject_id = ? ORDER BY created_at DESC, id').all(actor.id)
    return rows.map(keyView)
  }

  function createKey(principal, input, { selfOnly = false } = {}) {
    return transaction(db, () => {
      const actor = keyActor(principal)
      validateInput(input, selfOnly ? ['name', 'permissions', 'expiresInDays'] : ['name', 'subjectId', 'permissions', 'expiresInDays'])
      const name = getName(input.name)
      const subjectId = input.subjectId === undefined ? actor.id : getId(input.subjectId)
      requireKeyOwner(actor, subjectId)
      const owner = subject(subjectId, { activeOnly: true })
      const permissions = getKeyScope(input.permissions, actor, owner)
      const expiryDays = input.expiresInDays === undefined ? 0 : input.expiresInDays
      if (!keyLifetimes.has(expiryDays)) reject('invalid_expiry')
      const createdAt = Date.now()
      const expiresAt = expiryDays ? createdAt + expiryDays * day : null
      const id = randomUUID()
      const { token } = platformAuthority.issue({ type: platformApi, id, subjectId, resourceId: id, name, permissions, createdAt, expiresAt })
      sql(`INSERT INTO api_keys (id, subject_id, digest, name, permissions, group_ids, created_at, expires_at)
           VALUES (?, ?, lower(hex(randomblob(32))), ?, '[]', ?, ?, NULL)`).run(id, subjectId, name, JSON.stringify(owner.groupIds), createdAt)
      return { key: keyForActor(actor, id, selfOnly), token }
    })
  }

  function rotateKey(principal, input, { selfOnly = false } = {}) {
    return transaction(db, () => {
      const actor = keyActor(principal)
      validateInput(input, ['id', 'permissions'])
      const key = keyForActor(actor, getId(input.id), selfOnly)
      if (key.revokedAt !== null) reject('key_revoked', 409)
      const now = Date.now()
      if (key.expiresAt !== null && key.expiresAt <= now) reject('key_expired', 409)
      const permissions = getKeyScope(input.permissions ?? key.permissions, actor, subject(key.subjectId))
      requireSubset(permissions, key.permissions)
      const { token } = platformAuthority.rotate(platformApi, key.id, { permissions })
      sql('UPDATE api_keys SET rotated_at = ? WHERE id = ?').run(now, key.id)
      return { key: keyForActor(actor, key.id, selfOnly), token }
    })
  }

  function revokeKey(principal, input, { selfOnly = false } = {}) {
    return transaction(db, () => {
      const actor = keyActor(principal)
      validateInput(input, ['id'])
      const key = keyForActor(actor, getId(input.id), selfOnly)
      platformAuthority.revoke(platformApi, key.id)
      return keyForActor(actor, key.id, selfOnly)
    })
  }

  function setPersonalKeyDisabled(principal, input, disabled) {
    return transaction(db, () => {
      const actor = keyActor(principal)
      validateInput(input, ['id'])
      const key = keyForActor(actor, getId(input.id), true)
      if (key.revokedAt !== null) reject('key_revoked', 409)
      if (!disabled && key.expiresAt !== null && key.expiresAt <= Date.now()) reject('key_expired', 409)
      platformAuthority.setDisabled(platformApi, key.id, disabled)
      return keyForActor(actor, key.id, true)
    })
  }

  function deletePersonalKey(principal, input) {
    return transaction(db, () => {
      const actor = keyActor(principal)
      validateInput(input, ['id'])
      const key = keyForActor(actor, getId(input.id), true)
      platformAuthority.revoke(platformApi, key.id)
      // Cascades platform usage records. A replay cannot find the key or revive its secret.
      sql('DELETE FROM api_keys WHERE id = ? AND subject_id = ?').run(key.id, actor.id)
      return { ok: true }
    })
  }

  function pruneUsage(now, keyIds = []) {
    sql('DELETE FROM api_key_usage WHERE occurred_at < ?').run(now - usageRetentionMs)
    for (const keyId of keyIds) {
      sql(`DELETE FROM api_key_usage WHERE key_id = ? AND sequence NOT IN (
             SELECT sequence FROM api_key_usage WHERE key_id = ? ORDER BY sequence DESC LIMIT ?
           )`).run(keyId, keyId, maxUsagePerKey)
    }
    sql(`DELETE FROM api_key_usage WHERE sequence <= (
           SELECT sequence FROM api_key_usage ORDER BY sequence DESC LIMIT 1 OFFSET ?
         )`).run(maxUsageTotal)
  }

  function cleanExpiredUsage() {
    if (closed) return
    try {
      db.exec('PRAGMA busy_timeout = 0')
      transaction(db, () => pruneUsage(Date.now()))
    } catch {
      // Cleanup is retried later, and reads exclude expired events in the meantime.
    } finally {
      try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* store is unavailable */ }
    }
  }

  function scheduleUsage() {
    if (closed || usageImmediate || usageQueue.length === 0) return
    usageImmediate = setImmediate(() => {
      usageImmediate = undefined
      drainUsage(1)
    })
  }

  function drainUsage(maxBatches) {
    if (usageImmediate) clearImmediate(usageImmediate)
    usageImmediate = undefined
    if (closed) return
    for (let index = 0; index < maxBatches && usageQueue.length; index++) {
      const batch = usageQueue.splice(0, usageBatchSize)
      try {
        // Audit is best effort: never wait on another SQLite writer in a request.
        db.exec('PRAGMA busy_timeout = 0')
        transaction(db, () => {
          for (const event of batch) {
            sql(`INSERT INTO api_key_usage (id, key_id, occurred_at, method, route, status, duration_ms)
                 SELECT ?, id, ?, ?, ?, ?, ? FROM api_keys WHERE id = ? AND subject_id = ?`)
              .run(randomUUID(), event.time, event.method, event.route, event.status, event.durationMs,
                event.keyId, event.subjectId)
          }
          pruneUsage(Date.now(), new Set(batch.map(event => event.keyId)))
        })
      } catch {
        // Drop a failed batch without affecting the response or exposing database errors.
      } finally {
        try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* store is unavailable */ }
      }
    }
    scheduleUsage()
  }

  function beginKeyUsage(principal, { time, method, route } = {}) {
    const credential = issued.get(principal)
    if (closed || credential?.kind !== 'api-key' || usageInFlight >= maxUsageInFlight ||
        !Number.isSafeInteger(time) || time < 0 || !auditMethods.has(method) ||
        typeof route !== 'string' || route.length > 256 || !auditRoute.test(route)) return
    const keyId = credential.keyId
    const subjectId = principal.id
    usageInFlight++
    let complete = false
    return ({ status, durationMs } = {}) => {
      if (complete) return
      complete = true
      usageInFlight--
      if (closed || usageQueue.length >= maxUsageQueue ||
          !(status === null || Number.isInteger(status) && status >= 100 && status <= 599) ||
          !Number.isSafeInteger(durationMs) || durationMs < 0) return
      usageQueue.push({ keyId, subjectId, time, method, route, status, durationMs })
      scheduleUsage()
    }
  }

  function readPersonalKeyUsage(principal, id, { cursor, limit = 50, pluginId, from, until } = {}) {
    const actor = keyActor(principal)
    const key = keyForActor(actor, getId(id), true)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) reject('invalid_limit')
    const cutoff = Math.max(Date.now() - usageRetentionMs, from === undefined ? 0 : Date.parse(from))
    const maximum = until === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(until)
    const conditions = ['key_id = ?', 'occurred_at >= ?', 'occurred_at < ?']
    const args = [key.id, cutoff, maximum]
    if (pluginId === 'platform') {
      conditions.push("route NOT LIKE '/v1/plugins/%' AND route NOT LIKE 'action:%'")
    } else if (pluginId !== undefined) {
      conditions.push('(route LIKE ? OR route LIKE ?)')
      args.push(`/v1/plugins/${pluginId}/%`, `action:${pluginId}.%`)
    }
    const where = conditions.join(' AND ')
    drainUsage(Math.ceil(maxUsageQueue / usageBatchSize))
    let before = Number.MAX_SAFE_INTEGER
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !uuidShape.test(cursor)) reject('invalid_cursor')
      const row = sql(`SELECT sequence FROM api_key_usage WHERE ${where} AND id = ?`).get(...args, cursor)
      if (!row) reject('invalid_cursor')
      before = row.sequence
    }
    const summary = sql(`SELECT COUNT(*) AS total, MAX(occurred_at) AS lastUsedAt
                         FROM api_key_usage WHERE ${where}`).get(...args)
    const rows = sql(`SELECT id, occurred_at AS time, method, route, status, duration_ms AS durationMs
                      FROM api_key_usage WHERE ${where} AND sequence < ?
                      ORDER BY sequence DESC LIMIT ?`).all(...args, before, limit + 1)
    const events = rows.slice(0, limit).map(row => ({ ...row }))
    return { key, summary: { total: summary.total, lastUsedAt: summary.lastUsedAt }, events,
      nextCursor: rows.length > limit ? events[events.length - 1].id : null }
  }

  let credentialCenter
  try {
    credentialCenter = createCredentialCenter({
      db, databasePath,
      subject(id) {
        const row = sql('SELECT * FROM subjects WHERE id = ? AND disabled = 0').get(getId(id))
        return row ? subjectView(row, { activeOnly: true }) : null
      },
      group(id) {
        const row = sql('SELECT id, name FROM groups WHERE id = ? AND disabled = 0').get(getId(id))
        return row ? { ...row } : null
      },
    })
  } catch (error) {
    db.close()
    throw error
  }

  const platformAuthority = credentialCenter.forPlugin('identity')

  function platformCredential(row) {
    const credential = platformAuthority.get(platformApi, row.id)
    if (!credential || credential.subjectId !== row.subject_id) reject('credential_storage_unavailable', 503)
    return credential
  }

  function ownPlatformCredential(actor, id) {
    const row = sql('SELECT * FROM api_keys WHERE id = ? AND subject_id = ?').get(getId(id), actor.id)
    if (!row) reject('key_not_found', 404)
    return platformCredential(row)
  }

  const personalCredentials = createPersonalCredentials({
    center: credentialCenter,
    requireSession: principal => sessionActor(principal),
    canManagePlatform: actor => [p.ownKeys, p.allKeys].some(permission => hasPermission(actor, permission)),
    platform: {
      list(actor) {
        return sql('SELECT * FROM api_keys WHERE subject_id = ? ORDER BY created_at DESC, id').all(actor.id).map(platformCredential)
      },
      issue(actor, input) {
        const { key, token } = createKey(actor, input, { selfOnly: true })
        return { credential: ownPlatformCredential(actor, key.id), token }
      },
      manage(actor, { id, operation, permissions }) {
        if (operation === 'rotate') {
          const { token } = rotateKey(actor, { id, ...(permissions !== undefined && { permissions }) }, { selfOnly: true })
          return { credential: ownPlatformCredential(actor, id), token }
        }
        if (operation === 'delete') return deletePersonalKey(actor, { id })
        if (operation === 'revoke') revokeKey(actor, { id }, { selfOnly: true })
        else if (operation === 'enable' || operation === 'disable') setPersonalKeyDisabled(actor, { id }, operation === 'disable')
        else reject('forbidden', 403)
        return { credential: ownPlatformCredential(actor, id) }
      },
      usage(actor, id, input) {
        const { summary, events, nextCursor } = readPersonalKeyUsage(actor, id, input)
        return { credential: ownPlatformCredential(actor, id), summary, nextCursor, events: events.map(event => ({
          ...event, pluginId: /^(?:action:|\/v1\/plugins\/)([a-z0-9-]+)[./]/.exec(event.route)?.[1] ?? 'platform',
        })) }
      },
    },
  })

  cleanExpiredUsage()
  const usageCleanupTimer = setInterval(cleanExpiredUsage, 60 * 60 * 1000)
  usageCleanupTimer.unref()

  return {
    credentialCenter, personalCredentials,
    resolveSession, sessionMatchesOrigin, resolveApiKey, refreshPrincipal, acquireLockedSession, readGroupIds, canReceiveNotice, canViewEligibleSubject, bootstrapAdministrator, login, logout,
    listSessions, revokeSession, revokeOtherSessions, listLoginHistory,
    sessionBinding, confirmPassword,
    useAuthentication(factory, options) {
      return factory({ ...options, sql, sessionBinding, issueSession, transaction: work => transaction(db, work) })
    },
    loginWithSubject(id, rememberDevice = false, sessionOrigin = null) { return transaction(db, () => issueSession(id, 'sso', rememberDevice, sessionOrigin)) },
    listSubjects, createSubject, updateSubject, deleteSubject, listGroups, createGroup, updateGroup,
    readProfile, updateProfile, readPublicProfile, readProfileVisibility, updateProfileVisibility,
    changePassword, listKeys, createKey, rotateKey, revokeKey,
    disablePersonalKey: (principal, input) => setPersonalKeyDisabled(principal, input, true),
    enablePersonalKey: (principal, input) => setPersonalKeyDisabled(principal, input, false),
    deletePersonalKey, readPersonalKeyUsage, beginKeyUsage,
    close() {
      if (closed) return
      drainUsage(Math.ceil(maxUsageQueue / usageBatchSize))
      closed = true
      clearInterval(usageCleanupTimer)
      if (usageImmediate) clearImmediate(usageImmediate)
      statements.clear()
      db.close()
    },
  }
}
