import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const maxStateBytes = 8 * 1024 * 1024
const pluginId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const revisionColumn = "revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision > 0)"
const bindingTable = 'plugin_state_key_binding'

function fingerprint(key) {
  return createHash('sha256').update('CordisS plugin state master key\0').update(key).digest('hex')
}

function decryptState(key, id, row) {
  const decrypt = createDecipheriv('aes-256-gcm', key, row.nonce)
  decrypt.setAAD(Buffer.from(id))
  decrypt.setAuthTag(row.tag)
  return JSON.parse(Buffer.concat([decrypt.update(row.value), decrypt.final()]).toString('utf8'))
}

// Validate *all* rows: a legacy database can already contain a mixture of keys.
// An empty legacy database has no proof tying it to the key and is not adopted.
function validateStateKey(db, key) {
  try {
    const table = name => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
    if (!table('plugin_state')) throw new Error('missing state table')
    const bound = table(bindingTable)
    if (bound) {
      const rows = db.prepare(`SELECT id, fingerprint FROM ${bindingTable}`).all()
      if (rows.length !== 1 || rows[0].id !== 1 || rows[0].fingerprint !== fingerprint(key)) throw new Error('key mismatch')
    }
    let count = 0
    for (const row of db.prepare('SELECT id, nonce, tag, value FROM plugin_state').iterate()) {
      decryptState(key, row.id, row)
      count++
    }
    if (!bound && count === 0) throw new Error('unverifiable legacy key')
    return bound
  } catch {
    throw new Error('Plugin state key is missing, mismatched, or cannot be verified')
  }
}

function createBinding(db, key) {
  db.exec(`CREATE TABLE ${bindingTable} (id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT NOT NULL)`)
  db.prepare(`INSERT INTO ${bindingTable} (id, fingerprint) VALUES (1, ?)`).run(fingerprint(key))
}

async function exists(path) {
  try { await lstat(path); return true } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function syncFile(path) {
  const file = await open(path, 'r')
  try { await file.sync() } finally { await file.close() }
}

async function sourceSignature(path) {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isFile()) throw new Error('Invalid plugin state database file')
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(':')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

// SQLite read-only access to a live WAL database may still alter its -shm.
// Snapshot the encrypted DB and journals into a private temporary directory,
// rejecting changing inputs. This preflight never opens the original SQLite
// files and is repeated under the startup lock before opening the live DB.
async function preflightStateKey(databasePath, key) {
  const sourceDirectory = await realpath(dirname(dirname(databasePath)))
  const tempRoot = await realpath(tmpdir())
  const fromSource = relative(sourceDirectory, tempRoot)
  if (fromSource === '' || (!isAbsolute(fromSource) && fromSource !== '..' && !fromSource.startsWith('..' + sep))) {
    throw new Error('Plugin state preflight requires a temporary directory outside the data directory')
  }
  const staging = await mkdtemp(join(tempRoot, 'cordiss-plugin-state-check-'))
  try {
    const sources = [databasePath, databasePath + '-wal', databasePath + '-journal']
    const deadline = performance.now() + 5000
    for (let attempt = 0; ; attempt++) {
      if (attempt) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw new Error('Plugin state changed during read-only preflight')
        await new Promise(resolve => setTimeout(resolve, Math.min(25, remaining)))
      }
      const before = await Promise.all(sources.map(sourceSignature))
      if (before[0] === null) throw new Error('Plugin state database is missing')
      try {
        for (let i = 0; i < sources.length; i++) {
          const dest = join(staging, 'state.sqlite' + ['', '-wal', '-journal'][i])
          await rm(dest, { force: true })
          if (before[i] !== null) {
            await copyFile(sources[i], dest)
            await chmod(dest, 0o600)
          }
        }
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      const after = await Promise.all(sources.map(sourceSignature))
      if (!before.every((value, i) => value === after[i])) continue
      // Writable access is limited to the private copy: SQLite must recover a
      // hot rollback journal there before validation can see committed state.
      const probe = new DatabaseSync(join(staging, 'state.sqlite'))
      try { validateStateKey(probe, key) } finally { probe.close() }
      return
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

// A conservative startup lock prevents two compatible initializers from
// creating different key/database pairs. Never guess that a lock is stale.
async function acquireStartupLock(directory) {
  const path = join(directory, '.startup-lock')
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      await mkdir(path, { mode: 0o700 })
      return () => rmdir(path)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw new Error('Plugin state startup is locked; confirm all instances stopped before recovery')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}

// Prepare a complete database and key before publishing either. If interrupted
// after publishing only the key, leave it in place and require recovery.
async function initializeState(directory, keyPath, databasePath) {
  const staging = await mkdtemp(join(directory, '.initial-state-'))
  const stageKey = join(staging, 'master.key')
  const stageDatabase = join(staging, 'state.sqlite')
  const key = randomBytes(32)
  try {
    const file = await open(stageKey, 'wx', 0o600)
    try { await file.writeFile(key); await file.sync() } finally { await file.close() }
    const db = new DatabaseSync(stageDatabase)
    try {
      db.exec('PRAGMA synchronous=FULL')
      writeTransaction(db, () => {
        db.exec(`CREATE TABLE plugin_state
          (id TEXT PRIMARY KEY, nonce BLOB NOT NULL, tag BLOB NOT NULL, value BLOB NOT NULL, ${revisionColumn})`)
        createBinding(db, key)
      })
    } finally { db.close() }
    await chmod(stageDatabase, 0o600)
    await syncFile(stageDatabase)
    // Refuse surprises, including an old host creating a database meanwhile.
    if (await exists(keyPath) || await exists(databasePath)) throw new Error('Plugin state initialization conflict')
    await link(stageKey, keyPath)
    await syncFile(directory)
    await link(stageDatabase, databasePath)
    await syncFile(directory)
  } finally {
    key.fill(0)
    await rm(staging, { recursive: true, force: true })
  }
}

function writeTransaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Plugin state transaction rollback failed')
    }
    throw error
  }
}

function stateRevision(row) {
  if (!row) return '0'
  if (typeof row.revision !== 'bigint' || row.revision < 1n ||
      !(row.nonce instanceof Uint8Array) || row.nonce.length !== 12) throw new Error('Invalid plugin state revision')
  // Older writers still replace the nonce even though they don't bump the counter.
  return row.revision.toString(36) + '.' + Buffer.from(row.nonce).toString('base64url')
}

// State is owned by the host, encrypted at rest, and scoped to a single plugin.
// SQLite's immediate transaction serializes updates across concurrent processes.
export async function openPluginState(dataDirectory) {
  if (typeof dataDirectory !== 'string' || !dataDirectory) throw new TypeError('Invalid data directory')
  const directory = join(dataDirectory, 'plugin-state')
  const keyPath = join(directory, 'master.key')
  const databasePath = join(directory, 'state.sqlite')
  // This read-only check must precede even the startup lock: a missing key
  // beside an existing database must not result in *any* filesystem writes.
  const initialDatabase = await exists(databasePath)
  const initialKey = await exists(keyPath)
  if (initialDatabase && !initialKey) {
    throw new Error('Plugin state key or database is missing; restore the matching pair')
  }
  if (initialDatabase && initialKey) {
    const earlyKey = await readFile(keyPath)
    try {
      if (earlyKey.length !== 32) throw new Error('Invalid plugin state key')
      await preflightStateKey(databasePath, earlyKey)
    } finally { earlyKey.fill(0) }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await acquireStartupLock(directory)
  let key, db
  let select, selectRevision, save
  let released = false
  try {
    const haveKey = await exists(keyPath)
    const haveDatabase = await exists(databasePath)
    if (haveKey !== haveDatabase) throw new Error('Plugin state key or database is missing; restore the matching pair')
    if (!haveDatabase && (await exists(databasePath + '-wal') || await exists(databasePath + '-shm') ||
        await exists(databasePath + '-journal'))) {
      throw new Error('Plugin state database is missing but SQLite sidecars remain; restore the matching pair')
    }
    if (!haveKey) await initializeState(directory, keyPath, databasePath)
    key = await readFile(keyPath)
    if (key.length !== 32) throw new Error('Invalid plugin state key')

    // Recheck after taking the startup lock, without touching original SQLite
    // journals or shared memory for a key already known to be wrong.
    await preflightStateKey(databasePath, key)

    db = new DatabaseSync(databasePath)
    db.exec('PRAGMA busy_timeout=5000')
    writeTransaction(db, () => {
      // Recheck under write lock, so validation and legacy binding migration
      // cannot race an ordinary SQLite writer.
      if (!validateStateKey(db, key)) createBinding(db, key)
      if (!db.prepare('PRAGMA table_info(plugin_state)').all().some(column => column.name === 'revision')) {
        db.exec(`ALTER TABLE plugin_state ADD COLUMN ${revisionColumn}`)
      }
      db.exec('CREATE INDEX IF NOT EXISTS plugin_state_revision_cover ON plugin_state (id, revision, nonce)')
    })
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    await chmod(databasePath, 0o600)
    select = db.prepare('SELECT revision, nonce, tag, value FROM plugin_state WHERE id = ?')
    select.setReadBigInts(true)
    selectRevision = db.prepare('SELECT revision, nonce FROM plugin_state INDEXED BY plugin_state_revision_cover WHERE id = ?')
    selectRevision.setReadBigInts(true)
    save = db.prepare(`INSERT INTO plugin_state (id, nonce, tag, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET nonce = excluded.nonce, tag = excluded.tag,
        value = excluded.value, revision = plugin_state.revision + 1`)
    await release()
    released = true
  } catch (error) {
    try { db?.close() } finally { key?.fill(0) }
    throw error
  } finally {
    if (!released) await release().catch(() => {})
  }
  let closed = false

  function readRow(statement, id) {
    if (closed) throw new Error('Plugin state closed')
    return statement.get(id)
  }

  function decryptRow(id, row) {
    if (!row) return {}
    return decryptState(key, id, row)
  }

  function read(id) {
    return decryptRow(id, readRow(select, id))
  }

  return Object.freeze({
    forPlugin(id) {
      if (typeof id !== 'string' || !pluginId.test(id)) throw new TypeError('Invalid plugin id')
      return Object.freeze({
        read() { return read(id) },
        revision() { return stateRevision(readRow(selectRevision, id)) },
        readWithRevision() {
          const row = readRow(select, id)
          return { state: decryptRow(id, row), revision: stateRevision(row) }
        },
        update(fn) {
          if (closed || typeof fn !== 'function') throw new TypeError('Invalid plugin state update')
          return writeTransaction(db, () => {
            const value = read(id)
            const result = fn(value)
            if (result && typeof result.then === 'function') {
              // Reject asynchronous work without leaving a rejected promise
              // unobserved after the transaction has been rolled back.
              Promise.resolve(result).catch(() => {})
              throw new TypeError('Plugin state updates must be synchronous')
            }
            const json = JSON.stringify(value)
            if (typeof json !== 'string' || Buffer.byteLength(json) > maxStateBytes) throw new RangeError('Plugin state is too large')
            const nonce = randomBytes(12)
            const encrypt = createCipheriv('aes-256-gcm', key, nonce)
            encrypt.setAAD(Buffer.from(id))
            const ciphertext = Buffer.concat([encrypt.update(json, 'utf8'), encrypt.final()])
            save.run(id, nonce, encrypt.getAuthTag(), ciphertext)
            return result
          })
        },
      })
    },
    close() {
      if (!closed) {
        closed = true
        try { db.close() } finally { key.fill(0) }
      }
    },
  })
}
