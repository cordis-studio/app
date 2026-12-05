import { removeSessionOriginIfPresent, restoreLegacyPlatformKeys } from './fixtures/legacy-platform-db.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { tokenDigest } from '../src/credentials.js'
import { openIdentityStore } from '../src/store.js'
import { startIdentityHttpFixture } from './http-fixture.js'

const password = 'synthetic login history test only'

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-login-history-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'identity.sqlite')
  const store = openIdentityStore({ databasePath })
  t.after(() => store.close())
  const owner = await store.bootstrapAdministrator({ username: 'admin', password })
  return { databasePath, store, owner }
}

test('history exposes only successful sign-ins for the current cookie session owner', async t => {
  const { store } = await setup(t)
  const { origin, request } = await startIdentityHttpFixture(t, () => store)
  const signIn = (username, supplied = password) => request('login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: supplied }),
  })
  const history = headers => request('me/login-history', { headers })
  const owner = await signIn('admin')
  const Cookie = owner.headers.get('set-cookie').split(';', 1)[0]
  const token = Cookie.split('=', 2)[1]
  const principal = store.resolveSession(token)
  await store.createSubject(principal, { kind: 'user', username: 'another', password })
  const another = await signIn('another')
  const anotherCookie = another.headers.get('set-cookie').split(';', 1)[0]
  const second = await signIn('admin')
  const secondCookie = second.headers.get('set-cookie').split(';', 1)[0]
  assert.equal((await signIn('admin', 'incorrect synthetic password')).status, 401)
  assert.equal((await history()).status, 401)
  const key = store.createKey(principal, { name: 'test', permissions: [] })
  assert.equal((await history({ Authorization: `Bearer ${key.token}` })).status, 403)
  const loggedOut = await request('logout', { method: 'POST', headers: { Origin: origin, Cookie: secondCookie } })
  assert.equal(loggedOut.status, 200)
  assert.equal((await history({ Cookie: secondCookie })).status, 401)

  const ownHistory = await history({ Cookie })
  const { entries } = await ownHistory.json()
  assert.equal(ownHistory.headers.get('cache-control'), 'no-store')
  assert.equal(entries.length, 2)
  assert.ok(entries[0].occurredAt >= entries[1].occurredAt)
  assert.notEqual(entries[0].id, entries[1].id)
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry), ['id', 'occurredAt', 'method'])
    assert.equal(entry.method, 'password')
  }
  const otherHistory = await (await history({ Cookie: anotherCookie })).json()
  assert.equal(otherHistory.entries.length, 1)
  assert.ok(entries.every(entry => entry.id !== otherHistory.entries[0].id))
})

test('v6 upgrade preserves sessions, backfills known login times and caps retained history', async t => {
  const { databasePath, store, owner } = await setup(t)
  const prior = await store.login({ username: 'admin', password })
  const legacy = await store.login({ username: 'admin', password })
  const recorded = store.listSessions(prior.principal).find(session => session.current).createdAt
  store.close()
  const db = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(db)
  removeSessionOriginIfPresent(db)
  db.exec('DROP TABLE api_key_usage; ALTER TABLE api_keys DROP COLUMN disabled; DROP TABLE login_history; PRAGMA user_version = 6;')
  db.prepare('UPDATE sessions SET created_at = NULL WHERE digest = ?').run(tokenDigest(legacy.token, 'csess_'))
  db.close()

  const migrated = openIdentityStore({ databasePath })
  t.after(() => migrated.close())
  const principal = migrated.resolveSession(prior.token)
  assert.equal(migrated.resolveSession(legacy.token).id, owner.id)
  assert.deepEqual(migrated.listLoginHistory(principal).map(({ occurredAt, method }) => ({ occurredAt, method })),
    [{ occurredAt: recorded, method: 'unknown' }])
  const first = migrated.loginWithSubject(owner.id)
  const tracked = migrated.listLoginHistory(first.principal)[0]
  assert.equal(tracked.method, 'sso')
  const second = migrated.loginWithSubject(owner.id)
  const expires = new DatabaseSync(databasePath)
  expires.prepare('UPDATE sessions SET expires_at = ? WHERE digest = ?').run(Date.now() - 1, tokenDigest(second.token, 'csess_'))
  expires.close()
  assert.equal(migrated.resolveSession(second.token), null)
  assert.equal(migrated.listLoginHistory(principal).length, 3)
  for (let entry = 0; entry < 100; entry += 1) migrated.loginWithSubject(owner.id)
  assert.equal(migrated.listLoginHistory(principal).length, 50)
  const persisted = new DatabaseSync(databasePath)
  assert.equal(persisted.prepare('SELECT count(*) AS total FROM login_history WHERE subject_id = ?').get(owner.id).total, 100)
  persisted.close()
})
