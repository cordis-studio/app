import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { isPermission } from './access.js'
import { IdentityError } from './errors.js'

export const credentialCenterSchema = `
  CREATE TABLE plugin_credential_types (
    issuer TEXT NOT NULL,
    type TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    personal INTEGER NOT NULL CHECK (personal IN (0, 1))
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE plugin_credentials (
    issuer TEXT NOT NULL,
    type TEXT NOT NULL,
    id TEXT NOT NULL,
    subject_id TEXT,
    resource_id TEXT NOT NULL,
    name TEXT NOT NULL,
    permissions TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    disabled INTEGER NOT NULL CHECK (disabled IN (0, 1)),
    revoked_at INTEGER,
    generation INTEGER NOT NULL CHECK (generation > 0),
    digest TEXT NOT NULL,
    legacy_digest TEXT,
    material BLOB,
    PRIMARY KEY (issuer, type, id),
    UNIQUE (issuer, type, digest),
    CHECK ((issuer = 'identity' AND type = 'platform-api' AND material IS NULL AND subject_id IS NOT NULL)
      OR (issuer = 'model-services' AND type = 'model-api' AND material IS NULL)
      OR (issuer = 'proxy-services' AND type IN ('proxy-subscription', 'proxy-connect')
        AND subject_id IS NOT NULL AND (material IS NOT NULL OR revoked_at IS NOT NULL))
      OR (issuer NOT IN ('identity', 'model-services', 'proxy-services', 'platform', 'cordiss')
        AND type GLOB (issuer || '.?*') AND subject_id IS NOT NULL AND material IS NULL AND legacy_digest IS NULL))
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX plugin_credentials_subject ON plugin_credentials (subject_id, issuer, type);
  CREATE UNIQUE INDEX plugin_credentials_legacy_digest ON plugin_credentials (issuer, type, legacy_digest)
    WHERE legacy_digest IS NOT NULL;
  CREATE TABLE plugin_credential_material_key (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64)
  ) STRICT;
  CREATE TABLE plugin_credential_usage (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    issuer TEXT NOT NULL,
    type TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    operation TEXT NOT NULL,
    status INTEGER,
    duration_ms INTEGER NOT NULL,
    FOREIGN KEY (issuer, type, credential_id) REFERENCES plugin_credentials (issuer, type, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX plugin_credential_usage_by_key ON plugin_credential_usage (issuer, type, credential_id, sequence);
  CREATE INDEX plugin_credential_usage_by_time ON plugin_credential_usage (occurred_at);
`

const policies = Object.freeze({
  'platform-api': { issuer: 'identity', prefix: 'ckey_', personal: true },
  'model-api': { issuer: 'model-services', prefix: 'cgk_', personal: true },
  'proxy-subscription': { issuer: 'proxy-services', prefix: 'p-', recoverable: true, personal: true },
  'proxy-connect': { issuer: 'proxy-services', prefix: '', recoverable: true, personal: false },
})
const externalTokenPolicy = Object.freeze({ prefix: 'ccv1_', external: true })
const builtInIssuers = new Set(Object.values(policies).map(policy => policy.issuer))
const reservedIssuers = new Set([...builtInIssuers, 'platform', 'cordiss'])
const kebabName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:~/-]{0,127}$/
const operationName = /^[a-z][a-z0-9]*(?:[.:-][a-z0-9][a-z0-9-]*)*$/
const tokenBody = /^[A-Za-z0-9_-]{43}$/
const prefixedToken = /(?:ckey_|cgk_|ccv1_|p-)[A-Za-z0-9_-]{43}/
const legacyDigest = /^[a-f0-9]{64}$/
const retentionMs = 30 * 24 * 60 * 60 * 1000
const maxEventsPerCredential = 1000
const maxEvents = 50_000
const personalHandlers = new Set(['canIssue', 'issue', 'usage', 'manage', 'actions'])
const typeFields = new Set(['label', 'personal'])
const locales = new Set(['zh-CN', 'en'])
const issueFields = new Set(['type', 'id', 'subjectId', 'resourceId', 'name', 'permissions', 'createdAt', 'expiresAt', 'disabled', 'revokedAt'])
const adoptionFields = new Set([...issueFields, 'digest', 'token'])
const credentialReferenceFields = new Set(['type', 'id'])

function reject(code, status = 400) {
  throw new IdentityError(code, status)
}

function assertId(value) {
  if (typeof value !== 'string' || !identifier.test(value)) reject('invalid_credential_input')
  return value
}

function assertName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\p{Cc}\p{Cf}]/u.test(value)) {
    reject('invalid_credential_input')
  }
  return value
}

function typeName(value) {
  return typeof value === 'string' && value.length <= 63 && kebabName.test(value)
}

function typeLabel(value) {
  function textLabel(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 100 ||
        /[\p{Cc}\p{Cf}]/u.test(text) || prefixedToken.test(text)) reject('invalid_credential_input')
    return text.trim()
  }
  if (typeof value === 'string') return textLabel(value)
  shape(value, locales)
  const labels = Object.entries(value)
  if (labels.length === 0) reject('invalid_credential_input')
  return Object.fromEntries(labels.map(([locale, text]) => [locale, textLabel(text)]))
}

function active(registration) {
  try { return registration?.isActive() === true } catch { return false }
}

function permissionSet(value) {
  if (!Array.isArray(value) || value.length > 256 || !value.every(isPermission)) reject('invalid_credential_input')
  return [...new Set(value)].sort()
}

function requireSubset(requested, available) {
  const allowed = new Set(available)
  if (!requested.every(permission => allowed.has(permission))) reject('scope_exceeds_authority', 403)
}

function timestamp(value, fallback) {
  if (value === undefined || value === null) return fallback
  const time = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d/.test(value) ? Date.parse(value) : value
  if (!Number.isSafeInteger(time) || time < 0) reject('invalid_credential_input')
  return time
}

function shape(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(field => !allowed.has(field))) {
    reject('invalid_credential_input')
  }
}

function batch(input, operation) {
  if (!Array.isArray(input) || input.length > 4000) reject('invalid_credential_input')
  return input.map(operation)
}

function digest(token, policy) {
  if (typeof token !== 'string' || !token.startsWith(policy.prefix) ||
      !tokenBody.test(token.slice(policy.prefix.length))) return null
  return createHash('sha256').update(token).digest('hex')
}

function tokenFor(policy) {
  return policy.prefix + randomBytes(32).toString('base64url')
}

function publicView(row) {
  return {
    id: row.id, type: row.type, issuer: row.issuer, subjectId: row.subject_id, resourceId: row.resource_id,
    name: row.name, permissions: JSON.parse(row.permissions), createdAt: row.created_at,
    expiresAt: row.expires_at, disabled: row.disabled === 1, revokedAt: row.revoked_at, generation: row.generation,
  }
}

function rejectInactive(row, now, { allowDisabled = false } = {}) {
  if (row.revoked_at !== null) reject('credential_revoked', 409)
  if (row.expires_at !== null && row.expires_at <= now) reject('credential_expired', 409)
  if (!allowDisabled && row.disabled) reject('credential_disabled', 409)
}

function readKey(path) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) !== 0) reject('credential_storage_unavailable', 503)
    const key = readFileSync(fd)
    if (key.length !== 32) reject('credential_storage_unavailable', 503)
    return key
  } finally {
    closeSync(fd)
  }
}

function createKeyFile(path) {
  const directory = dirname(path)
  const staging = mkdtempSync(join(directory, '.credential-key-'))
  try {
    const temporary = join(staging, 'key')
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      writeFileSync(fd, randomBytes(32))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try { linkSync(temporary, path) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    const parent = openSync(directory, constants.O_RDONLY)
    try { fsyncSync(parent) } finally { closeSync(parent) }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function keyFingerprint(key) {
  return createHash('sha256').update('CordisS credential center material key\0').update(key).digest('hex')
}

export function createCredentialCenter({ db, subject, group, databasePath }) {
  if (!db || typeof subject !== 'function' || (group !== undefined && typeof group !== 'function') ||
      typeof databasePath !== 'string' || !isAbsolute(databasePath)) {
    throw new TypeError('Invalid credential center configuration')
  }
  const keyPath = join(dirname(databasePath), basename(databasePath) + '.credential-key')
  const registered = new Map()
  const externalTypes = new Map()
  const statements = new Map()

  function sql(source) {
    if (!statements.has(source)) statements.set(source, db.prepare(source))
    return statements.get(source)
  }

  function transaction(operation) {
    db.exec('SAVEPOINT credential_center')
    try {
      // Acquire write intent before reading mutable state, including adoption
      // tombstones. A surrounding identity transaction can roll this back.
      sql('UPDATE plugin_credentials SET generation = generation WHERE 0').run()
      const result = operation()
      db.exec('RELEASE credential_center')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK TO credential_center; RELEASE credential_center') }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Credential transaction rollback failed') }
      throw error
    }
  }

  function materialKey(creating) {
    let key
    try {
      const binding = materialKeyBinding()
      if (!binding && (!creating || hasRecoverableMaterial())) reject('credential_storage_unavailable', 503)
      key = readKey(keyPath)
      if (!key && !binding) {
        createKeyFile(keyPath)
        key = readKey(keyPath)
      }
      if (!key) reject('credential_storage_unavailable', 503)
      const fingerprint = keyFingerprint(key)
      if (!binding) {
        // The enclosing credential transaction commits the binding together
        // with its first ciphertext. The file is durable before that commit.
        sql('INSERT INTO plugin_credential_material_key (id, fingerprint) VALUES (1, ?)').run(fingerprint)
      } else if (binding.fingerprint !== fingerprint) {
        reject('credential_storage_unavailable', 503)
      }
      return key
    } catch {
      key?.fill(0)
      reject('credential_storage_unavailable', 503)
    }
  }

  function materialKeyBinding() {
    return sql('SELECT fingerprint FROM plugin_credential_material_key WHERE id = 1').get()
  }

  function hasRecoverableMaterial() {
    return Boolean(sql('SELECT 1 FROM plugin_credentials WHERE material IS NOT NULL LIMIT 1').get())
  }

  function checkMaterialStorage() {
    materialKey(false).fill(0)
  }

  function materialAssociatedData(row) {
    return Buffer.from(JSON.stringify([row.issuer, row.type, row.id, row.subject_id, row.resource_id, row.digest]))
  }

  function encryptToken(row, token) {
    let key
    try {
      key = materialKey(true)
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(materialAssociatedData(row))
      const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    } catch {
      reject('credential_storage_unavailable', 503)
    } finally {
      key?.fill(0)
    }
  }

  function decryptToken(row, policy) {
    let key
    try {
      const material = Buffer.from(row.material)
      key = materialKey(false)
      const decipher = createDecipheriv('aes-256-gcm', key, material.subarray(0, 12))
      decipher.setAAD(materialAssociatedData(row))
      decipher.setAuthTag(material.subarray(12, 28))
      const token = Buffer.concat([decipher.update(material.subarray(28)), decipher.final()]).toString('utf8')
      if (digest(token, policy) !== row.digest) reject('credential_storage_unavailable', 503)
      return token
    } catch {
      reject('credential_storage_unavailable', 503)
    } finally {
      key?.fill(0)
    }
  }

  function currentSubject(id) {
    if (typeof id !== 'string' || !identifier.test(id)) return null
    const value = subject(id)
    if (value?.id !== id || (value.kind !== 'user' && value.kind !== 'service') || value.disabled === true ||
        !Array.isArray(value.permissions) || !Array.isArray(value.groupIds)) return null
    return Object.freeze({
      id, kind: value.kind, permissions: Object.freeze([...value.permissions]), groupIds: Object.freeze([...value.groupIds]),
    })
  }

  function currentGroup(id) {
    if (!group || typeof id !== 'string' || !identifier.test(id)) return null
    const value = group(id)
    return value?.id === id && value.disabled !== true && typeof value.name === 'string'
      ? Object.freeze({ id, name: value.name }) : null
  }

  function describeType(type, issuer) {
    if (typeof type !== 'string') return undefined
    if (Object.hasOwn(policies, type) && policies[type].issuer === issuer) return policies[type]
    if (!type.startsWith(issuer + '.')) return undefined
    const row = sql('SELECT * FROM plugin_credential_types WHERE issuer = ? AND type = ?').get(issuer, type)
    if (row) return { ...externalTokenPolicy, personal: row.personal === 1, issuer }
  }

  function forPlugin(issuer, { approved = false } = {}) {
    const external = !reservedIssuers.has(issuer) && approved === true && typeName(issuer)
    if (!builtInIssuers.has(issuer) && !external) reject('credential_provider_forbidden', 403)

    function typePolicy(type) {
      const policy = describeType(type, issuer)
      if (!policy || policy.external && !external) reject('credential_type_forbidden', 403)
      return policy
    }

    function typeIsActive(type, policy) {
      return !policy.external || active(externalTypes.get(type))
    }

    function activePolicy(type) {
      const policy = typePolicy(type)
      if (!typeIsActive(type, policy)) reject('credential_provider_unavailable', 503)
      return policy
    }

    function registerType(localName, options, isActive = () => true) {
      if (!external) reject('credential_provider_forbidden', 403)
      shape(options, typeFields)
      if (!typeName(localName) || typeof isActive !== 'function' ||
          (options.personal !== undefined && typeof options.personal !== 'boolean')) reject('invalid_credential_input')
      const type = issuer + '.' + localName
      const label = JSON.stringify(typeLabel(options.label))
      const personal = Number(options.personal ?? true)
      if (externalTypes.has(type)) reject('credential_provider_conflict', 409)

      transaction(() => {
        const existing = sql('SELECT issuer, personal FROM plugin_credential_types WHERE type = ?').get(type)
        if (existing) {
          if (existing.issuer !== issuer || existing.personal !== personal) reject('credential_type_conflict', 409)
          sql('UPDATE plugin_credential_types SET label = ? WHERE issuer = ? AND type = ?').run(label, issuer, type)
        } else {
          sql('INSERT INTO plugin_credential_types (issuer, type, label, personal) VALUES (?, ?, ?, ?)').run(issuer, type, label, personal)
        }
      })
      const registration = { isActive }
      externalTypes.set(type, registration)
      return () => {
        if (externalTypes.get(type) !== registration) return
        externalTypes.delete(type)
        if (registered.get(type)?.typeRegistration === registration) registered.delete(type)
      }
    }

    function find(type, id) {
      return sql('SELECT * FROM plugin_credentials WHERE issuer = ? AND type = ? AND id = ?').get(issuer, type, id)
    }

    function required(type, id) {
      activePolicy(type)
      const row = find(type, assertId(id))
      if (!row) reject('credential_not_found', 404)
      return row
    }

    function subjectFor(row) {
      return row.subject_id === null ? null : currentSubject(row.subject_id)
    }

    function put(input, adopt) {
      shape(input, adopt ? adoptionFields : issueFields)
      const policy = activePolicy(input.type)
      if (adopt && policy.external) reject('credential_type_forbidden', 403)
      const id = adopt || input.id !== undefined ? assertId(input.id) : randomUUID()
      const subjectId = adopt && input.type === 'model-api' && input.subjectId === null ? null : assertId(input.subjectId)
      const resourceId = assertId(input.resourceId)
      if (adopt && (policy.recoverable ? input.digest !== undefined : input.token !== undefined)) reject('invalid_credential_input')
      const token = adopt ? input.token : tokenFor(policy)
      const fingerprint = adopt && !policy.recoverable ? input.digest : digest(token, policy)
      if (typeof fingerprint !== 'string' || !legacyDigest.test(fingerprint)) reject('invalid_credential_input')
      const existing = find(input.type, id)
      if (existing) {
        if (adopt) {
          if (existing.legacy_digest !== fingerprint || existing.subject_id !== subjectId || existing.resource_id !== resourceId) {
            reject('credential_adoption_conflict', 409)
          }
          return publicView(existing)
        }
        reject('credential_already_exists', 409)
      }
      const permissions = input.permissions === undefined ? [] : permissionSet(input.permissions)
      if (!adopt) {
        const owner = currentSubject(subjectId)
        if (!owner) reject('credential_subject_unavailable', 403)
        requireSubset(permissions, owner.permissions)
      }
      if (input.disabled !== undefined && typeof input.disabled !== 'boolean') reject('invalid_credential_input')
      const createdAt = timestamp(input.createdAt, Date.now())
      const expiresAt = timestamp(input.expiresAt, null)
      const revokedAt = timestamp(input.revokedAt, null)
      if (!adopt && (revokedAt !== null || expiresAt !== null && expiresAt <= Date.now())) reject('invalid_credential_input')
      if (sql('SELECT 1 FROM plugin_credentials WHERE issuer = ? AND type = ? AND (digest = ? OR legacy_digest = ?)')
        .get(issuer, input.type, fingerprint, fingerprint)) {
        reject('credential_already_exists', 409)
      }
      const row = {
        issuer, type: input.type, id, subject_id: subjectId, resource_id: resourceId,
        name: assertName(input.name), permissions: JSON.stringify(permissions), created_at: createdAt,
        expires_at: expiresAt, disabled: Number(input.disabled ?? false), revoked_at: revokedAt, generation: 1,
        digest: fingerprint, legacy_digest: adopt ? fingerprint : null,
      }
      const material = policy.recoverable && revokedAt === null ? encryptToken(row, token) : null
      sql(`INSERT INTO plugin_credentials
        (issuer, type, id, subject_id, resource_id, name, permissions, created_at, expires_at, disabled, revoked_at, generation, digest, legacy_digest, material)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.issuer, row.type, row.id, row.subject_id, row.resource_id,
        row.name, row.permissions, row.created_at, row.expires_at, row.disabled, row.revoked_at, row.generation, row.digest, row.legacy_digest, material)
      return adopt ? publicView(row) : { credential: publicView(row), token }
    }

    function changeBatch(refs, change) {
      return transaction(() => {
        const seen = new Set()
        return batch(refs, input => {
          shape(input, credentialReferenceFields)
          const row = required(input.type, input.id)
          const key = JSON.stringify([row.type, row.id])
          if (seen.has(key)) reject('invalid_credential_input')
          seen.add(key)
          return change(row)
        })
      })
    }

    function narrowedPermissions(row, requested) {
      const permissions = permissionSet(requested)
      requireSubset(permissions, JSON.parse(row.permissions))
      return JSON.stringify(permissions)
    }

    function rotate(row, { permissions } = {}) {
      rejectInactive(row, Date.now(), { allowDisabled: true })
      const owner = subjectFor(row)
      if (row.subject_id !== null && !owner) reject('credential_subject_unavailable', 403)
      const policy = typePolicy(row.type)
      const token = tokenFor(policy)
      const scope = permissions === undefined ? row.permissions : narrowedPermissions(row, permissions)
      const next = { ...row, digest: digest(token, policy), generation: row.generation + 1, permissions: scope }
      const material = policy.recoverable ? encryptToken(next, token) : null
      sql(`UPDATE plugin_credentials SET digest = ?, generation = ?, material = ?, permissions = ?
        WHERE issuer = ? AND type = ? AND id = ?`).run(next.digest, next.generation, material, scope, issuer, row.type, row.id)
      return { credential: publicView(next), token }
    }

    function revoke(row) {
      if (row.revoked_at !== null) return publicView(row)
      const next = { ...row, revoked_at: Date.now(), generation: row.generation + 1 }
      sql(`UPDATE plugin_credentials SET revoked_at = ?, generation = ?, material = NULL
        WHERE issuer = ? AND type = ? AND id = ?`).run(next.revoked_at, next.generation, issuer, row.type, row.id)
      return publicView(next)
    }

    function resolveDigest(type, policy, fingerprint, { id, resourceId } = {}) {
      if (typeof fingerprint !== 'string' || !legacyDigest.test(fingerprint)) return null
      const now = Date.now()
      const row = sql(`SELECT * FROM plugin_credentials WHERE issuer = ? AND type = ? AND digest = ?
        AND revoked_at IS NULL AND disabled = 0 AND (expires_at IS NULL OR expires_at > ?)`).get(issuer, type, fingerprint, now)
      if (!row || id !== undefined && row.id !== id || resourceId !== undefined && row.resource_id !== resourceId) return null
      const owner = subjectFor(row)
      if (!owner && row.subject_id !== null) return null
      if (policy.recoverable) checkMaterialStorage()
      const credential = publicView(row)
      if (policy.external) credential.permissions = credential.permissions.filter(permission => owner.permissions.includes(permission))
      return { ...credential, subject: owner }
    }

    return Object.freeze({
      version: 1,
      get(type, id) {
        typePolicy(type)
        const row = find(type, assertId(id))
        return row ? publicView(row) : null
      },
      list(type) {
        typePolicy(type)
        return sql('SELECT * FROM plugin_credentials WHERE issuer = ? AND type = ? ORDER BY created_at DESC, id')
          .all(issuer, type).map(publicView)
      },
      subject: currentSubject,
      group: currentGroup,
      registerType,
      resolve(type, token, constraint) {
        const policy = typePolicy(type)
        if (!typeIsActive(type, policy)) return null
        return resolveDigest(type, policy, digest(token, policy), constraint)
      },
      ...(issuer === 'identity' && {
        resolveDigest(type, fingerprint, constraint) {
          return resolveDigest(type, typePolicy(type), fingerprint, constraint)
        },
        narrow(type, id, permissions) {
          return transaction(() => {
            const row = required(type, id)
            const scope = narrowedPermissions(row, permissions)
            if (row.revoked_at !== null) reject('credential_revoked', 409)
            if (row.permissions === scope) return publicView(row)
            row.permissions = scope
            row.generation++
            sql('UPDATE plugin_credentials SET permissions = ?, generation = ? WHERE issuer = ? AND type = ? AND id = ?')
              .run(scope, row.generation, issuer, type, id)
            return publicView(row)
          })
        },
      }),
      issue(input) { return transaction(() => put(input, false)) },
      issueBatch(inputs) { return transaction(() => batch(inputs, input => put(input, false))) },
      adoptLegacy(rows) { return transaction(() => batch(rows, input => put(input, true))) },
      rotate(type, id, options) { return transaction(() => rotate(required(type, id), options)) },
      rotateBatch(refs) { return changeBatch(refs, rotate) },
      revoke(type, id) { return transaction(() => revoke(required(type, id))) },
      revokeBatch(refs) { return changeBatch(refs, revoke) },
      rename(type, id, name) {
        return transaction(() => {
          const row = required(type, id)
          row.name = assertName(name)
          sql('UPDATE plugin_credentials SET name = ? WHERE issuer = ? AND type = ? AND id = ?').run(row.name, issuer, type, id)
          return publicView(row)
        })
      },
      setDisabled(type, id, disabled) {
        if (typeof disabled !== 'boolean') reject('invalid_credential_input')
        return transaction(() => {
          const row = required(type, id)
          if (row.revoked_at !== null) reject('credential_revoked', 409)
          if (!disabled) {
            rejectInactive(row, Date.now(), { allowDisabled: true })
            if (row.subject_id !== null && !subjectFor(row)) reject('credential_subject_unavailable', 403)
          }
          if (row.disabled === Number(disabled)) return publicView(row)
          row.disabled = Number(disabled)
          row.generation++
          sql('UPDATE plugin_credentials SET disabled = ?, generation = ? WHERE issuer = ? AND type = ? AND id = ?')
            .run(row.disabled, row.generation, issuer, row.type, row.id)
          return publicView(row)
        })
      },
      reveal(type, id) {
        const policy = typePolicy(type)
        if (!policy.recoverable) return null
        const row = find(type, assertId(id))
        if (!row || row.revoked_at !== null || row.disabled || (row.expires_at !== null && row.expires_at <= Date.now()) ||
            !subjectFor(row)) return null
        return decryptToken(row, policy)
      },
      recordUsage(type, id, event) {
        const policy = typePolicy(type)
        if (!typeIsActive(type, policy)) return false
        if (!event || typeof event.operation !== 'string' || event.operation.length > 96 ||
            !operationName.test(event.operation) || tokenBody.test(event.operation) || prefixedToken.test(event.operation) ||
            !(event.status === null || Number.isInteger(event.status) && event.status >= 100 && event.status <= 599) ||
            !Number.isSafeInteger(event.durationMs) || event.durationMs < 0) return false
        try {
          return transaction(() => {
            const row = find(type, assertId(id))
            if (!row) return false
            const now = Date.now()
            sql(`INSERT INTO plugin_credential_usage (issuer, type, credential_id, occurred_at, operation, status, duration_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(issuer, type, id, now, event.operation, event.status, event.durationMs)
            sql('DELETE FROM plugin_credential_usage WHERE occurred_at < ?').run(now - retentionMs)
            sql(`DELETE FROM plugin_credential_usage WHERE issuer = ? AND type = ? AND credential_id = ? AND sequence <= (
              SELECT sequence FROM plugin_credential_usage WHERE issuer = ? AND type = ? AND credential_id = ?
              ORDER BY sequence DESC LIMIT 1 OFFSET ?)`).run(issuer, type, id, issuer, type, id, maxEventsPerCredential)
            sql(`DELETE FROM plugin_credential_usage WHERE sequence <=
              (SELECT sequence FROM plugin_credential_usage ORDER BY sequence DESC LIMIT 1 OFFSET ?)`).run(maxEvents)
            return true
          })
        } catch {
          return false
        }
      },
      usage(type, id, { cursor, limit = 50 } = {}) {
        required(type, id)
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) reject('invalid_credential_input')
        const retainedSince = Date.now() - retentionMs
        let before = Number.MAX_SAFE_INTEGER
        if (cursor !== undefined) {
          before = typeof cursor === 'string' && /^[1-9][0-9]{0,15}$/.test(cursor) ? Number(cursor) : cursor
          if (!Number.isSafeInteger(before) || before < 1 || !sql(`SELECT 1 FROM plugin_credential_usage
              WHERE issuer = ? AND type = ? AND credential_id = ? AND sequence = ? AND occurred_at >= ?`)
            .get(issuer, type, id, before, retainedSince)) reject('invalid_credential_cursor')
        }
        const { total, lastUsedAt } = sql(`SELECT count(*) AS total, max(occurred_at) AS lastUsedAt FROM plugin_credential_usage
          WHERE issuer = ? AND type = ? AND credential_id = ? AND occurred_at >= ?`).get(issuer, type, id, retainedSince)
        const rows = sql(`SELECT * FROM plugin_credential_usage WHERE issuer = ? AND type = ? AND credential_id = ?
          AND occurred_at >= ? AND sequence < ? ORDER BY sequence DESC LIMIT ?`)
          .all(issuer, type, id, retainedSince, before, limit + 1)
        return {
          summary: { total, lastUsedAt },
          events: rows.slice(0, limit).map(row => ({
            id: String(row.sequence), time: row.occurred_at, operation: row.operation, status: row.status, durationMs: row.duration_ms,
          })),
          nextCursor: rows.length > limit ? String(rows[limit - 1].sequence) : null,
        }
      },
      registerPersonal(type, handlers, isActive = () => true) {
        const policy = typePolicy(type)
        const typeRegistration = policy.external ? externalTypes.get(type) : undefined
        if (!policy.personal || policy.external && !typeRegistration) reject('credential_type_forbidden', 403)
        shape(handlers, personalHandlers)
        if (typeof isActive !== 'function' ||
            !Object.entries(handlers).every(([name, value]) => name === 'actions' || typeof value === 'function') ||
            (handlers.actions !== undefined && (!Array.isArray(handlers.actions) ||
              !handlers.actions.every(action => typeof action === 'string')))) {
          reject('invalid_credential_input')
        }
        if (registered.has(type)) reject('credential_provider_conflict', 409)
        const entry = Object.freeze({ ...handlers, actions: Object.freeze([...(handlers.actions ?? [])]), issuer, type })
        const registration = { entry, isActive, typeRegistration }
        registered.set(type, registration)
        return () => { if (registered.get(type) === registration) registered.delete(type) }
      },
    })
  }

  function personal(type) {
    const registration = registered.get(type)
    if (!active(registration)) return undefined
    const { typeRegistration } = registration
    if (!typeRegistration || externalTypes.get(type) === typeRegistration && active(typeRegistration)) return registration.entry
    return undefined
  }

  function types() {
    const builtIn = Object.entries(policies).map(([type, { issuer, personal }]) => ({ type, issuer, personal }))
    const external = sql('SELECT * FROM plugin_credential_types ORDER BY issuer, type').all().map(row => ({
      type: row.type, issuer: row.issuer, label: JSON.parse(row.label), personal: row.personal === 1,
    }))
    return [...builtIn, ...external]
  }

  function compensateIssue({ type, id, subjectId, token, notBefore } = {}) {
    if (typeof type !== 'string' || typeof id !== 'string' || !identifier.test(id) ||
        typeof subjectId !== 'string' || !identifier.test(subjectId) ||
        !Number.isSafeInteger(notBefore) || notBefore < 0) return false
    const issuer = Object.hasOwn(policies, type) ? policies[type].issuer
      : sql('SELECT issuer FROM plugin_credential_types WHERE type = ?').get(type)?.issuer
    if (!issuer) return false
    const policy = describeType(type, issuer)
    const fingerprint = policy && digest(token, policy)
    if (!fingerprint) return false

    // Repair a newly issued credential whose response could not be delivered.
    // No active plugin is needed, and previously issued or rotated rows remain intact.
    return transaction(() => sql(`UPDATE plugin_credentials SET revoked_at = ?, generation = generation + 1, material = NULL
      WHERE issuer = ? AND type = ? AND id = ? AND subject_id = ? AND digest = ? AND created_at >= ?
        AND legacy_digest IS NULL AND generation = 1 AND revoked_at IS NULL`)
      .run(Date.now(), issuer, type, id, subjectId, fingerprint, notBefore).changes === 1)
  }

  if (materialKeyBinding()) checkMaterialStorage()
  else if (hasRecoverableMaterial()) reject('credential_storage_unavailable', 503)

  return Object.freeze({
    forPlugin,
    types,
    compensateIssue,
    personal,
    personalTypes: () => [...registered.keys()].filter(type => personal(type)).sort(),
  })
}
