import { removeSessionOriginIfPresent, restoreLegacyPlatformKeys } from './fixtures/legacy-platform-db.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openIdentityStore } from '../src/store.js'

const password = 'temporary migration test password'
const day = 24 * 60 * 60 * 1000

test('upgrades v7 without invented history, retains real events across restarts and bounds usage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-key-migration-'))
  const databasePath = join(directory, 'identity.sqlite')
  t.after(() => rm(directory, { recursive: true, force: true }))
  let store = openIdentityStore({ databasePath })
  await store.bootstrapAdministrator({ username: 'admin', password, permissions: ['probe:read'] })
  const session = await store.login({ username: 'admin', password })
  const key = store.createKey(session.principal, { name: 'Legacy key', permissions: ['probe:read'] })
  store.close()

  const legacy = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(legacy)
  removeSessionOriginIfPresent(legacy)
  legacy.exec('DROP TABLE api_key_usage; ALTER TABLE api_keys DROP COLUMN disabled; PRAGMA user_version = 7')
  legacy.close()
  store = openIdentityStore({ databasePath })
  const owner = store.resolveSession(session.token)
  const principal = store.resolveApiKey(key.token)
  assert.ok(owner && principal)
  assert.equal(store.listKeys(owner)[0].disabled, false)
  assert.deepEqual(store.readPersonalKeyUsage(owner, key.key.id).summary, { total: 0, lastUsedAt: null })

  const descriptor = { time: Date.now(), method: 'GET', route: '/v1/plugins/probe/files/:id' }
  assert.equal(store.beginKeyUsage({ ...principal }, descriptor), undefined)
  assert.equal(store.beginKeyUsage(principal, { ...descriptor, route: '/v1/plugins/probe/private-filename?secret=key' }), undefined)
  const inFlight = Array.from({ length: 2048 }, () => store.beginKeyUsage(principal, descriptor))
  assert.ok(inFlight.every(complete => typeof complete === 'function'))
  assert.equal(store.beginKeyUsage(principal, descriptor), undefined)
  inFlight.forEach(complete => complete({ durationMs: 0 }))

  for (let i = 0; i < 1100; i++) store.beginKeyUsage(principal, descriptor)({ status: 200, durationMs: i })
  const first = store.readPersonalKeyUsage(owner, key.key.id, { limit: 100 })
  assert.equal(first.summary.total, 1000)
  assert.equal(first.events.length, 100)
  assert.ok(first.nextCursor)
  assert.throws(() => store.readPersonalKeyUsage(owner, key.key.id, { cursor: randomUUID() }), { code: 'invalid_cursor' })
  assert.equal(store.disablePersonalKey(owner, { id: key.key.id }).disabled, true)
  store.close()

  store = openIdentityStore({ databasePath })
  const reopenedOwner = store.resolveSession(session.token)
  const persisted = store.readPersonalKeyUsage(reopenedOwner, key.key.id, { limit: 100 })
  assert.equal(persisted.key.disabled, true)
  assert.equal(store.resolveApiKey(key.token), null)
  assert.deepEqual(persisted.summary, first.summary)
  assert.deepEqual(persisted.events, first.events)
  assert.equal(persisted.nextCursor, first.nextCursor)
  assert.equal(store.enablePersonalKey(reopenedOwner, { id: key.key.id }).disabled, false)
  assert.ok(store.resolveApiKey(key.token))
  const db = new DatabaseSync(databasePath)
  db.prepare(`INSERT INTO api_key_usage (id, key_id, occurred_at, method, route, status, duration_ms)
    VALUES (?, ?, ?, 'GET', '/v1/actions', 200, 1)`).run(randomUUID(), key.key.id, Date.now() - 31 * day)
  assert.equal(store.readPersonalKeyUsage(reopenedOwner, key.key.id).summary.total, 1000)
  store.beginKeyUsage(store.resolveApiKey(key.token), descriptor)({ status: 200, durationMs: 1 })
  store.readPersonalKeyUsage(reopenedOwner, key.key.id)
  assert.equal(db.prepare('SELECT count(*) AS count FROM api_key_usage WHERE occurred_at < ?').get(Date.now() - 30 * day).count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM api_key_usage WHERE key_id = ?').get(key.key.id).count, 1000)
  db.close()
  store.close()
})
