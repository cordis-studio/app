import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { oidcSchema } from './oidc-schema.js'
import { passkeySchema } from './passkey-schema.js'
import { credentialCenterSchema } from './credential-center.js'

const applicationId = 0x43494453
export const identitySchemaVersion = 12
const version = identitySchemaVersion
function migratePlatformCredentials(db) {
  // Preserve the original digest and stable ID in the authority. The old table
  // remains the home of the platform-specific group ceiling and the audit FK.
  db.exec(`
    INSERT INTO plugin_credentials (
      issuer, type, id, subject_id, resource_id, name, permissions, created_at,
      expires_at, disabled, revoked_at, generation, digest, legacy_digest, material
    ) SELECT 'identity', 'platform-api', id, subject_id, id, name, permissions,
      created_at, expires_at, disabled, revoked_at, 1, digest, digest, NULL FROM api_keys;
    UPDATE api_keys SET digest = lower(hex(randomblob(32)));
  `)
}
const schema = `
  CREATE TABLE identity_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE subjects (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('user', 'service')),
    username TEXT UNIQUE NOT NULL,
    verifier TEXT,
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
    CHECK ((kind = 'user') = (verifier IS NOT NULL))
  ) STRICT;
  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    permissions TEXT NOT NULL
  ) STRICT;
  CREATE TABLE memberships (
    subject_id TEXT NOT NULL REFERENCES subjects (id),
    group_id TEXT NOT NULL REFERENCES groups (id),
    PRIMARY KEY (subject_id, group_id)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX membership_groups ON memberships (group_id);
  CREATE TABLE sessions (
    digest TEXT PRIMARY KEY,
    subject_id TEXT NOT NULL REFERENCES subjects (id),
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX session_subjects ON sessions (subject_id);
  CREATE INDEX session_expiration ON sessions (expires_at);
  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    subject_id TEXT NOT NULL REFERENCES subjects (id),
    digest TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    permissions TEXT NOT NULL,
    group_ids TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER
  ) STRICT;
  CREATE INDEX key_subjects ON api_keys (subject_id);
`
const profileSchema = `
  CREATE TABLE profiles (
    subject_id TEXT PRIMARY KEY REFERENCES subjects (id) ON DELETE CASCADE,
    display_name TEXT,
    avatar TEXT
  ) STRICT;
`
const publicProfileSchema = 'ALTER TABLE profiles ADD COLUMN published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1));'
const extendedProfileSchema = `
  ALTER TABLE profiles ADD COLUMN cover TEXT;
  ALTER TABLE profiles ADD COLUMN bio TEXT;
`
const credentialLifetimesSchema = `
  ALTER TABLE api_keys ADD COLUMN expires_at INTEGER CHECK (expires_at >= 0);
  ALTER TABLE sessions ADD COLUMN created_at INTEGER CHECK (created_at >= 0);
`
const loginHistorySchema = `
  CREATE TABLE login_history (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    subject_id TEXT NOT NULL REFERENCES subjects (id) ON DELETE CASCADE,
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    method TEXT NOT NULL CHECK (method IN ('password', 'passkey', 'sso', 'unknown'))
  ) STRICT;
  CREATE INDEX login_history_subject ON login_history (subject_id, occurred_at DESC, sequence DESC);
`
const backfillLoginHistory = `
  WITH known_sessions AS (
    SELECT subject_id, created_at, ROW_NUMBER() OVER (PARTITION BY subject_id ORDER BY created_at DESC, rowid DESC) AS position
    FROM sessions WHERE created_at IS NOT NULL
  )
  INSERT INTO login_history (id, subject_id, occurred_at, method)
  SELECT lower(hex(randomblob(16))), subject_id, created_at, 'unknown'
  FROM known_sessions WHERE position <= 100 ORDER BY position DESC;
`
const keyUsageSchema = `
  ALTER TABLE api_keys ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1));
  CREATE TABLE api_key_usage (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    key_id TEXT NOT NULL REFERENCES api_keys (id) ON DELETE CASCADE,
    occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    status INTEGER CHECK (status IS NULL OR status BETWEEN 100 AND 599),
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0)
  ) STRICT;
  CREATE INDEX key_usage_key ON api_key_usage (key_id, sequence DESC);
  CREATE INDEX key_usage_time ON api_key_usage (occurred_at);
`
const sessionOriginSchema = 'ALTER TABLE sessions ADD COLUMN origin TEXT;'

function addGroupMetadata(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(groups)').all().map(column => column.name))
  if (!columns.has('description')) {
    db.exec("ALTER TABLE groups ADD COLUMN description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 200)")
  }
  if (!columns.has('disabled')) {
    db.exec('ALTER TABLE groups ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))')
  }
}

// Existing installations need one explicit holder who can delegate the new
// capability. Give it to a single existing identity administrator, never to
// everyone in an existing group or to existing API keys.
function addDashboardManager(db) {
  const bootstrap = db.prepare("SELECT value FROM identity_meta WHERE name = 'bootstrapped'").get()?.value
  if (!bootstrap) return
  const candidates = db.prepare("SELECT id FROM subjects WHERE kind = 'user' AND disabled = 0 ORDER BY id").all()
  const groupsFor = db.prepare(`SELECT groups.permissions FROM groups JOIN memberships ON memberships.group_id = groups.id
    WHERE memberships.subject_id = ? AND groups.disabled = 0`)
  const administrators = candidates.filter(({ id }) => {
    const permissions = new Set(groupsFor.all(id).flatMap(group => JSON.parse(group.permissions)))
    return permissions.has('identity:subjects:manage') && permissions.has('identity:groups:manage')
  })
  if (administrators.some(({ id }) => groupsFor.all(id).some(group => JSON.parse(group.permissions).includes('dashboard:manage')))) return
  const owner = administrators.find(({ id }) => id === bootstrap) ?? administrators[0]
  if (!owner) return
  const exists = db.prepare('SELECT 1 FROM groups WHERE name = ?')
  let name = 'Dashboard Managers'
  for (let suffix = 2; exists.get(name); suffix++) name = `Dashboard Managers ${suffix}`
  const groupId = randomUUID()
  db.prepare('INSERT INTO groups (id, name, permissions, description, disabled) VALUES (?, ?, ?, ?, 0)')
    .run(groupId, name, JSON.stringify(['dashboard:manage']), '')
  db.prepare('INSERT INTO memberships (subject_id, group_id) VALUES (?, ?)').run(owner.id, groupId)
}

export function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // SQLite may already have rolled back after a storage failure.
    }
    throw error
  }
}

export function openDatabase(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new TypeError('Identity databasePath must be an absolute local path')
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const descriptor = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error('Identity database must be a private regular file (0600)')
    }
  } finally {
    closeSync(descriptor)
  }

  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;')
    transaction(db, () => {
      const existing = db.prepare('PRAGMA user_version').get().user_version
      const application = db.prepare('PRAGMA application_id').get().application_id
      if (application === applicationId && existing === version) return
      if (application === applicationId && existing >= 1 && existing < version) {
        if (existing === 1) db.exec(profileSchema)
        if (existing < 3) {
          db.exec(passkeySchema)
          db.exec(oidcSchema)
        }
        if (existing < 4) db.exec(publicProfileSchema)
        if (existing < 5) db.exec(extendedProfileSchema)
        if (existing < 6) db.exec(credentialLifetimesSchema)
        if (existing < 7) {
          db.exec(loginHistorySchema)
          if (existing === 6) db.exec(backfillLoginHistory)
        }
        if (existing < 8) db.exec(keyUsageSchema)
        if (existing < 9) addGroupMetadata(db)
        if (existing < 10) addDashboardManager(db)
        if (existing < 11) {
          db.exec(credentialCenterSchema)
          migratePlatformCredentials(db)
        }
        if (existing < 12) db.exec(sessionOriginSchema)
        db.exec(`PRAGMA user_version = ${version};`)
        return
      }
      if (application !== 0 || existing !== 0 || db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
        throw new Error('Unsupported identity database schema')
      }
      db.exec(schema)
      db.exec(profileSchema)
      db.exec(publicProfileSchema)
      db.exec(extendedProfileSchema)
      db.exec(credentialLifetimesSchema)
      db.exec(loginHistorySchema)
      db.exec(keyUsageSchema)
      db.exec(sessionOriginSchema)
      db.exec(credentialCenterSchema)
      addGroupMetadata(db)
      db.exec(passkeySchema)
      db.exec(oidcSchema)
      db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${version};`)
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
