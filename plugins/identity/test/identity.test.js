import { removeSessionOriginIfPresent, restoreLegacyPlatformKeys } from './fixtures/legacy-platform-db.js'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRequestAuthenticator, createIdentityRoutes, sessionCookieName } from '../src/http.js'
import { identityPermissions as permissions } from '../src/permissions.js'
import { openIdentityStore } from '../src/store.js'
import { startIdentityHttpFixture } from './http-fixture.js'

const fakePassword = 'synthetic password A only'
const newPassword = 'synthetic password B only'
const read = 'files:read'
const write = 'files:write'

async function temporaryDatabase(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-identity-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'identities.sqlite')
}

function temporaryStore(t, databasePath) {
  const store = openIdentityStore({ databasePath })
  t.after(() => store.close())
  return store
}

async function login(store, username = 'admin', password = fakePassword) {
  const result = await store.login({ username, password })
  assert.ok(result?.principal)
  return result
}

async function bootstrap(store) {
  return store.bootstrapAdministrator({ username: 'admin', password: fakePassword, permissions: [read, write] })
}

test('locked API key leases validate the exact key and observe revocation', async t => {
  const store = temporaryStore(t, await temporaryDatabase(t))
  await bootstrap(store)
  const session = await login(store)
  const created = store.createKey(session.principal, { name: 'agent', permissions: [read] })
  const principal = store.resolveApiKey(created.token)
  let lease = store.acquireLockedApiKey(principal)
  try {
    assert.equal(lease.principal.id, session.principal.id)
    assert.equal(lease.principal.credential.kind, 'api-key')
  } finally { lease.release() }
  lease = store.acquireLockedSession(principal)
  try { assert.equal(lease.principal, null) } finally { lease.release() }
  lease = store.acquireLockedApiKey(session.principal)
  try { assert.equal(lease.principal, null) } finally { lease.release() }
  store.revokeKey(session.principal, { id: created.key.id })
  lease = store.acquireLockedApiKey(principal)
  try { assert.equal(lease.principal, null) } finally { lease.release() }
})

test('bootstrap is available only once across store connections and persists credentials safely', async t => {
  const databasePath = await temporaryDatabase(t)
  const first = temporaryStore(t, databasePath)
  const second = temporaryStore(t, databasePath)
  const pending = await Promise.allSettled([bootstrap(first), bootstrap(second)])
  const created = pending.find(result => result.status === 'fulfilled').value
  assert.equal(pending.find(result => result.status === 'rejected').reason.code, 'already_initialized')
  assert.equal(created.username, 'admin')
  assert.deepEqual(created.permissions, [read, write, ...Object.values(permissions)].sort())
  assert.equal((await stat(databasePath)).mode & 0o777, 0o600)
  assert.equal(await first.login({ username: 'admin', password: newPassword }), null)
  assert.equal(await first.login({ username: 'missing', password: fakePassword }), null)

  const session = await login(first, ' ADMIN ')
  const createdKey = first.createKey(session.principal, { name: 'read', permissions: [read] })
  first.close()
  second.close()

  const reopened = temporaryStore(t, databasePath)
  const principal = reopened.resolveSession(session.token)
  assert.equal(principal.id, created.id)
  assert.equal(principal.credential.kind, 'session')
  assert.equal(reopened.resolveApiKey(createdKey.token).id, created.id)
  assert.throws(() => reopened.listKeys({ ...principal }), { code: 'unauthenticated' })
  assert.throws(() => reopened.listKeys(session.principal), { code: 'unauthenticated' })
  assert.deepEqual(reopened.listKeys(principal), [createdKey.key])
  assert.equal(JSON.stringify(reopened.listKeys(principal)).includes(createdKey.token), false)
  const bytes = await readFile(databasePath)
  for (const plaintext of [fakePassword, session.token, createdKey.token]) assert.equal(bytes.includes(plaintext), false)

  const independent = new DatabaseSync(databasePath)
  independent.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1000)
  independent.close()
  assert.equal(reopened.resolveSession(session.token), null)
  assert.equal(reopened.refreshPrincipal(principal), null)
})

test('groups compose; user and service keys stay bounded and rotate or revoke atomically', async t => {
  const store = temporaryStore(t, await temporaryDatabase(t))
  const initialAdmin = await bootstrap(store)
  const { principal: admin } = await login(store)
  const selfGroup = store.createGroup(admin, { name: 'Readers', permissions: [permissions.ownKeys, read] })
  const writeGroup = store.createGroup(admin, { name: 'Writers', permissions: [read, write] })
  const user = await store.createSubject(admin, {
    kind: 'user', username: 'reader', password: fakePassword, groupIds: [selfGroup.id, writeGroup.id],
  })
  const service = await store.createSubject(admin, { kind: 'service', username: 'worker', groupIds: [writeGroup.id] })
  assert.deepEqual(user.permissions, [read, write, permissions.ownKeys])
  assert.equal(await store.login({ username: 'worker', password: fakePassword }), null)
  const { token: userToken, principal: reader } = await login(store, 'reader')
  assert.throws(() => store.createGroup(reader, { name: 'forbidden', permissions: [read] }), { code: 'forbidden' })
  const own = store.createKey(reader, { name: 'own', permissions: [read] })
  const managed = store.createKey(admin, { name: 'managed', subjectId: service.id, permissions: [read, write] })
  assert.deepEqual(store.listKeys(reader), [own.key])
  assert.throws(() => store.revokeKey(reader, { id: managed.key.id }), { code: 'key_not_found' })
  assert.throws(() => store.createKey(reader, { name: 'other', subjectId: service.id, permissions: [] }), { code: 'forbidden' })
  assert.throws(() => store.createKey(admin, { name: 'too broad', subjectId: service.id, permissions: ['files:purge'] }), { code: 'scope_exceeds_authority' })
  assert.throws(() => store.createKey(admin, { name: 'identity scope', permissions: [permissions.groups] }), { code: 'scope_exceeds_authority' })
  assert.throws(() => store.createGroup(admin, { name: 'virtual scope', permissions: ['identity:keys:operate'] }), { code: 'invalid_permissions' })

  const bearer = store.resolveApiKey(managed.token)
  assert.equal(bearer.kind, 'service')
  assert.equal(bearer.id, service.id)
  assert.deepEqual(bearer.credential, { kind: 'api-key' })
  assert.throws(() => store.listKeys(bearer), { code: 'forbidden' })
  assert.throws(() => store.rotateKey(reader, { id: own.key.id, permissions: [read, write] }), { code: 'scope_exceeds_authority' })
  const rotated = store.rotateKey(admin, { id: managed.key.id, permissions: [write] })
  assert.equal(store.resolveApiKey(managed.token), null)
  assert.equal(store.refreshPrincipal(bearer), null)
  assert.deepEqual(store.resolveApiKey(rotated.token).permissions, [write])
  assert.deepEqual(store.resolveApiKey(rotated.token).groupIds, [writeGroup.id])
  await store.updateSubject(admin, { id: service.id, groupIds: [writeGroup.id, selfGroup.id] })
  assert.deepEqual(store.resolveApiKey(rotated.token).groupIds, [writeGroup.id])

  store.updateGroup(admin, { id: writeGroup.id, permissions: [read] })
  assert.deepEqual(store.resolveApiKey(rotated.token).permissions, [])
  store.updateGroup(admin, { id: writeGroup.id, permissions: [read, write] })
  assert.deepEqual(store.resolveApiKey(rotated.token).permissions, [])
  assert.throws(() => store.rotateKey(admin, { id: managed.key.id, permissions: [write] }), { code: 'scope_exceeds_authority' })
  await store.updateSubject(admin, { id: service.id, groupIds: [selfGroup.id] })
  await store.updateSubject(admin, { id: service.id, groupIds: [writeGroup.id] })
  assert.deepEqual(store.resolveApiKey(rotated.token).groupIds, [])
  const revoked = store.revokeKey(admin, { id: managed.key.id })
  assert.ok(revoked.revokedAt)
  assert.equal(store.resolveApiKey(rotated.token), null)
  assert.deepEqual(store.revokeKey(admin, { id: managed.key.id }), revoked)
  assert.throws(() => store.rotateKey(admin, { id: managed.key.id }), { code: 'key_revoked' })

  await store.updateSubject(admin, { id: user.id, disabled: true })
  assert.equal(store.resolveSession(userToken), null)
  assert.equal(store.resolveApiKey(own.token), null)
  assert.equal(await store.login({ username: 'reader', password: fakePassword }), null)
  await store.updateSubject(admin, { id: user.id, disabled: false })
  assert.equal(store.resolveApiKey(own.token), null)
  assert.equal(store.resolveSession(userToken), null)
  const restored = await login(store, 'reader')
  await store.updateSubject(admin, { id: user.id, password: newPassword })
  assert.equal(store.resolveSession(restored.token), null)
  assert.equal(await store.login({ username: 'reader', password: fakePassword }), null)
  assert.equal((await login(store, 'reader', newPassword)).principal.id, user.id)

  await assert.rejects(store.updateSubject(admin, { id: initialAdmin.id, disabled: true }), { code: 'last_admin' })
  assert.throws(() => store.updateGroup(admin, { id: initialAdmin.groupIds[0], permissions: [] }), { code: 'last_admin' })
  assert.ok(store.refreshPrincipal(admin))
})

test('session transport validates Origin and resolves only cookies or Bearer credentials', async t => {
  const databasePath = await temporaryDatabase(t)
  const { origin, request, store } = await startIdentityHttpFixture(t, () => temporaryStore(t, databasePath))
  await bootstrap(store)
  const body = JSON.stringify({ username: 'admin', password: fakePassword })
  const options = { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }
  assert.equal((await request('login', options)).status, 403)
  assert.equal((await request('login', { ...options, headers: { ...options.headers, Origin: `${origin}.bad.test` } })).status, 403)
  assert.deepEqual(await (await request('me', { headers: { 'X-User-Id': 'admin' } })).json(), { principal: null })
  const success = await request('login', { ...options, headers: { ...options.headers, Origin: origin } })
  assert.equal(success.status, 200)
  assert.equal(success.headers.get('cache-control'), 'no-store')
  const cookieHeader = success.headers.get('set-cookie')
  assert.match(cookieHeader, /^cordiss-session=csess_[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/)
  const cookie = cookieHeader.split(';', 1)[0]
  const payload = await success.json()
  assert.deepEqual(payload.principal.credential, { kind: 'session' })
  assert.equal(JSON.stringify(payload).includes('csess_'), false)
  const auth = createRequestAuthenticator(store, { origin, allowLegacyLoopbackOrigin: true })
  const principal = auth({ headers: { cookie } })
  const issued = store.createKey(principal, { name: 'read', permissions: [read] })
  const withCookie = await request('me', { headers: { Cookie: cookie } })
  assert.equal((await withCookie.json()).principal.id, principal.id)
  assert.deepEqual(await (await request('me', { headers: { Cookie: cookie, Authorization: 'Bearer invalid' } })).json(), { principal: null })
  const me = await request('me', { headers: { Authorization: `Bearer ${issued.token}` } })
  assert.deepEqual((await me.json()).principal.permissions, [read])
  const logout = await request('logout', { method: 'POST', headers: { Cookie: cookie, Origin: origin } })
  assert.equal(logout.status, 200)
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0$/)
  assert.equal(auth({ headers: { cookie } }), null)
  assert.ok(store.resolveApiKey(issued.token))
})

test('remembered sessions expire after 30 days, survive restart, and remain revocable', async t => {
  const databasePath = await temporaryDatabase(t)
  const store = temporaryStore(t, databasePath)
  await bootstrap(store)
  const before = Date.now()
  const standard = await store.login({ username: 'admin', password: fakePassword })
  const remembered = await store.login({ username: 'admin', password: fakePassword, rememberDevice: true })
  const after = Date.now()
  const dayMs = 24 * 60 * 60 * 1000
  assert.ok(standard.expiresAt >= before + dayMs / 2 && standard.expiresAt <= after + dayMs / 2)
  assert.ok(remembered.expiresAt >= before + 30 * dayMs && remembered.expiresAt <= after + 30 * dayMs)
  await assert.rejects(store.login({ username: 'admin', password: fakePassword, rememberDevice: 'true' }), { code: 'invalid_input' })
  store.close()

  const reopened = temporaryStore(t, databasePath)
  const actor = reopened.resolveSession(remembered.token)
  assert.ok(actor)
  assert.ok(reopened.resolveSession(standard.token))
  await reopened.changePassword(actor, { currentPassword: fakePassword, newPassword })
  assert.ok(reopened.resolveSession(remembered.token), 'Changing the password retains its current session')
  assert.equal(reopened.resolveSession(standard.token), null, 'Changing the password revokes other sessions')
  reopened.logout(actor)
  assert.equal(reopened.resolveSession(remembered.token), null)
})

test('remembering the device sets a 30-day same-origin cookie only for valid boolean input', async t => {
  const databasePath = await temporaryDatabase(t)
  const { origin, request, store } = await startIdentityHttpFixture(t, () => temporaryStore(t, databasePath))
  await bootstrap(store)
  const attempt = (rememberDevice, source = origin) => request('login', {
    method: 'POST', headers: { Origin: source, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: fakePassword, ...(rememberDevice !== undefined && { rememberDevice }) }),
  })
  for (const invalid of ['true', 1, null, [], {}]) {
    assert.equal((await attempt(invalid)).status, 400)
  }
  assert.equal((await attempt(true, 'http://elsewhere.test')).status, 403)
  const ages = []
  for (const preference of [undefined, false, true]) {
    const response = await attempt(preference)
    assert.equal(response.status, 200)
    const cookie = response.headers.get('set-cookie')
    assert.match(cookie, /^cordiss-session=csess_[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/)
    ages.push(Number(cookie.match(/Max-Age=(\d+)/)[1]))
    const principal = await response.json()
    assert.equal(principal.principal.username, 'admin')
  }
  assert.ok(ages[0] >= 43_198 && ages[0] <= 43_200)
  assert.ok(ages[1] >= 43_198 && ages[1] <= 43_200)
  assert.ok(ages[2] >= 2_591_998 && ages[2] <= 2_592_000)
})

test('a version-one database preserves credentials and persists the personal profile across restarts', async t => {
  const databasePath = await temporaryDatabase(t)
  const store = temporaryStore(t, databasePath)
  await bootstrap(store)
  const session = await login(store)
  store.close()
  const database = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(database)
  removeSessionOriginIfPresent(database)
  database.exec(`DROP TABLE api_key_usage; ALTER TABLE api_keys DROP COLUMN disabled;
    DROP TABLE profiles; DROP TABLE passkey_credentials; DROP TABLE oidc_links; DROP TABLE login_history;
    ALTER TABLE api_keys DROP COLUMN expires_at;
    ALTER TABLE sessions DROP COLUMN created_at;
    PRAGMA user_version = 1;`)
  database.close()

  const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
  const migrated = temporaryStore(t, databasePath)
  const actor = migrated.resolveSession(session.token)
  assert.deepEqual(migrated.readProfile(actor), { username: 'admin', displayName: null, avatar: null })
  const expected = { username: 'admin', displayName: '测试用户', avatar }
  assert.deepEqual(migrated.updateProfile(actor, { displayName: ' 测试用户 ', avatar }), expected)
  migrated.close()

  const reopened = temporaryStore(t, databasePath)
  const restoredActor = reopened.resolveSession(session.token)
  assert.deepEqual(reopened.readProfile(restoredActor), expected)
  assert.throws(() => reopened.updateProfile(restoredActor, { avatar: 'data:image/svg+xml;base64,PHN2Zz4=' }), { code: 'invalid_avatar' })
  const largeDimensions = Buffer.from(avatar.split(',')[1], 'base64')
  largeDimensions.writeUInt32BE(4096, 16)
  assert.throws(() => reopened.updateProfile(restoredActor, { avatar: `data:image/png;base64,${largeDimensions.toString('base64')}` }), { code: 'invalid_avatar' })
  assert.deepEqual(reopened.updateProfile(restoredActor, { avatar: null }), { ...expected, avatar: null })
})

test('a version-four database retains existing profiles and publication through migration', async t => {
  const databasePath = await temporaryDatabase(t)
  const store = temporaryStore(t, databasePath)
  const account = await bootstrap(store)
  const session = await login(store)
  store.updateProfile(session.principal, { displayName: 'Existing public profile' })
  store.updateProfileVisibility(session.principal, { published: true })
  const legacy = store.createKey(session.principal, { name: 'Legacy', permissions: [read] })
  store.close()
  const previous = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(previous)
  removeSessionOriginIfPresent(previous)
  previous.exec(`DROP TABLE api_key_usage; ALTER TABLE api_keys DROP COLUMN disabled; DROP TABLE login_history;
    ALTER TABLE profiles DROP COLUMN cover;
    ALTER TABLE profiles DROP COLUMN bio;
    ALTER TABLE api_keys DROP COLUMN expires_at;
    ALTER TABLE sessions DROP COLUMN created_at;
    PRAGMA user_version = 4;`)
  previous.close()

  const migrated = temporaryStore(t, databasePath)
  const actor = migrated.resolveSession(session.token)
  assert.deepEqual(migrated.readProfile(actor), { username: account.username, displayName: 'Existing public profile', avatar: null })
  assert.deepEqual(migrated.readPublicProfile(null, account.id), { displayName: 'Existing public profile', avatar: null, published: true })
  assert.equal(migrated.listSessions(actor)[0].createdAt, null)
  assert.equal(migrated.listKeys(actor)[0].expiresAt, null)
  assert.equal(migrated.resolveApiKey(legacy.token).id, account.id)
  assert.equal(migrated.updateProfile(actor, { bio: '  带有空格的简介   ' }).bio, '带有空格的简介')
  migrated.close()
  const reopened = temporaryStore(t, databasePath)
  assert.equal(reopened.readProfile(reopened.resolveSession(session.token)).bio, '带有空格的简介')
  assert.equal(Object.hasOwn(reopened.readPublicProfile(null, account.id), 'bio'), false)
})

test('API Key expiry is enforced on authentication, refresh and rotation', async t => {
  const databasePath = await temporaryDatabase(t)
  const { origin, request, store } = await startIdentityHttpFixture(t, () => temporaryStore(t, databasePath))
  await bootstrap(store)
  const { token } = await login(store)
  const headers = { Cookie: `${sessionCookieName(origin)}=${token}`, Origin: origin, 'Content-Type': 'application/json' }
  const create = (input) => request('me/keys', { method: 'POST', headers, body: JSON.stringify(input) })
  const rotate = (id) => request('me/keys/rotate', { method: 'POST', headers, body: JSON.stringify({ id }) })
  const day = 24 * 60 * 60 * 1000
  assert.equal((await create({ name: 'Invalid', permissions: [read], expiresInDays: 3 })).status, 400)
  assert.equal((await (await create({ name: 'Unlimited', permissions: [read], expiresInDays: 0 })).json()).key.expiresAt, null)
  const issued = await (await create({ name: 'Limited', permissions: [read], expiresInDays: 7 })).json()
  assert.equal(issued.key.expiresAt - issued.key.createdAt, 7 * day)
  const rotated = await (await rotate(issued.key.id)).json()
  assert.equal(rotated.key.expiresAt, issued.key.expiresAt)
  assert.equal(store.resolveApiKey(issued.token), null)
  const retained = store.resolveApiKey(rotated.token)
  assert.ok(retained)

  const independent = new DatabaseSync(databasePath)
  independent.prepare("UPDATE plugin_credentials SET expires_at = 0 WHERE issuer = 'identity' AND id = ?").run(rotated.key.id)
  independent.close()
  assert.equal(store.resolveApiKey(rotated.token), null)
  assert.equal(store.refreshPrincipal(retained), null)
  assert.deepEqual(await (await request('me', { headers: { Authorization: `Bearer ${rotated.token}` } })).json(), { principal: null })
  const expired = await rotate(rotated.key.id)
  assert.equal(expired.status, 409)
  assert.deepEqual(await expired.json(), { error: 'key_expired' })
})

test('session management exposes opaque IDs and revokes only another live session of the owner', async t => {
  const databasePath = await temporaryDatabase(t)
  const { origin, request, store } = await startIdentityHttpFixture(t, () => temporaryStore(t, databasePath))
  await bootstrap(store)
  const prior = await login(store)
  const current = await login(store)
  const otherUser = await store.createSubject(current.principal, { username: 'ordinary', kind: 'user', password: fakePassword })
  const other = await login(store, otherUser.username)
  const bearer = store.createKey(current.principal, { name: 'No session management', permissions: [read] }).token
  const cookie = session => ({ Cookie: `${sessionCookieName(origin)}=${session.token}` })
  const list = async session => (await (await request('me/sessions', { headers: cookie(session) })).json()).sessions
  const sessions = await list(current)
  const ownCurrent = sessions.find(row => row.current)
  const ownPrior = sessions.find(row => !row.current)
  const foreign = (await list(other))[0]
  assert.equal(sessions.length, 2)
  const expected = ['createdAt', 'current', 'expiresAt', 'id']
  assert.deepEqual(Object.keys(ownCurrent).sort(), expected)
  assert.match(ownPrior.id, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(ownCurrent.id, store.sessionBinding(current.principal).sessionId)
  assert.equal(ownCurrent.expiresAt, current.expiresAt)
  assert.ok(Number.isSafeInteger(ownCurrent.createdAt) && ownCurrent.createdAt < ownCurrent.expiresAt)
  assert.ok(!JSON.stringify(sessions).includes(prior.token) && !JSON.stringify(sessions).includes(current.token))
  assert.equal((await request('me/sessions', { headers: { Authorization: `Bearer ${bearer}` } })).status, 403)

  function revoke(id, requestOrigin = origin) {
    return request('me/sessions/revoke', { method: 'POST',
      headers: { ...cookie(current), Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
  }
  assert.equal((await revoke(foreign.id)).status, 404)
  assert.equal((await revoke(ownPrior.id, 'https://example.test')).status, 403)
  const denyCurrent = await revoke(ownCurrent.id)
  assert.equal(denyCurrent.status, 409)
  assert.deepEqual(await denyCurrent.json(), { error: 'current_session_revoke' })
  assert.deepEqual(await (await revoke(ownPrior.id)).json(), { ok: true })
  assert.equal((await revoke(ownPrior.id)).status, 404)
  assert.equal(store.resolveSession(prior.token), null)
  assert.ok(store.resolveSession(current.token) && store.resolveSession(other.token))
  assert.deepEqual(await list(current), [ownCurrent])

  const second = await login(store)
  const third = await login(store)
  const revokeOthers = ({ requestOrigin = origin, input = {}, headers = cookie(current) } = {}) =>
    request('me/sessions/revoke-others', { method: 'POST',
      headers: { ...headers, Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  assert.equal((await revokeOthers({ requestOrigin: 'https://example.test' })).status, 403)
  assert.equal((await revokeOthers({ headers: { Authorization: `Bearer ${bearer}` } })).status, 403)
  assert.equal((await revokeOthers({ input: { id: ownCurrent.id } })).status, 400)
  assert.deepEqual(await (await revokeOthers()).json(), { revokedCount: 2 })
  assert.deepEqual(await (await revokeOthers()).json(), { revokedCount: 0 })
  assert.equal(store.resolveSession(second.token), null)
  assert.equal(store.resolveSession(third.token), null)
  assert.ok(store.resolveSession(current.token) && store.resolveSession(other.token) && store.resolveApiKey(bearer))
  assert.deepEqual(await list(current), [ownCurrent])
})

test('personal HTTP routes only accept user sessions and isolate profiles and keys, including for admins', async t => {
  const databasePath = await temporaryDatabase(t)
  const { origin, request, store } = await startIdentityHttpFixture(t, () => temporaryStore(t, databasePath))
  await bootstrap(store)
  const { principal: admin, token: adminToken } = await login(store)
  const group = store.createGroup(admin, { name: 'Personal key holders', permissions: [read, permissions.ownKeys] })
  const owner = await store.createSubject(admin, {
    kind: 'user', username: 'owner', password: fakePassword, groupIds: [group.id],
  })
  const { token: ownerToken } = await login(store, 'owner')
  const sessionRequest = (path, session, input, requestOrigin = origin) => {
    const headers = { Cookie: `${sessionCookieName(origin)}=${session}` }
    if (input === undefined) return request(path, { headers })
    return request(path, {
      method: 'POST', body: JSON.stringify(input),
      headers: { ...headers, Origin: requestOrigin, 'Content-Type': 'application/json' },
    })
  }

  const profilePath = 'me/profile'
  assert.equal((await request(profilePath)).status, 401)
  assert.equal((await sessionRequest(profilePath, ownerToken, { displayName: 'Other origin' }, 'https://invalid.test')).status, 403)
  assert.equal((await sessionRequest(profilePath, ownerToken, { userId: admin.id, displayName: 'Impostor' })).status, 400)
  const edited = await sessionRequest(profilePath, ownerToken, { displayName: 'Owner display' })
  assert.equal(edited.status, 200)
  assert.equal(edited.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await edited.json(), { username: 'owner', displayName: 'Owner display', avatar: null })
  assert.deepEqual(await (await sessionRequest(profilePath, adminToken)).json(), { username: 'admin', displayName: null, avatar: null })

  const keyPath = 'me/keys'
  const result = await sessionRequest(keyPath, ownerToken, { name: 'Personal tooling', permissions: [read] })
  assert.equal(result.status, 200)
  const issued = await result.json()
  assert.equal(issued.key.subjectId, owner.id)
  assert.ok(store.resolveApiKey(issued.token))
  assert.deepEqual(await (await sessionRequest(keyPath, ownerToken)).json(), { keys: [issued.key] })
  assert.deepEqual(await (await sessionRequest(keyPath, adminToken)).json(), { keys: [] })
  assert.deepEqual(store.listKeys(admin), [issued.key])
  assert.equal((await sessionRequest(keyPath, adminToken, { name: 'Wrong owner', subjectId: owner.id, permissions: [] })).status, 400)
  assert.equal((await request(profilePath, { headers: { Authorization: `Bearer ${issued.token}` } })).status, 403)
  const foreignKey = { id: issued.key.id }
  assert.equal((await sessionRequest(`${keyPath}/rotate`, adminToken, foreignKey)).status, 404)
  assert.equal((await sessionRequest(`${keyPath}/revoke`, adminToken, foreignKey)).status, 404)
  const rotatedResult = await sessionRequest(`${keyPath}/rotate`, ownerToken, foreignKey)
  assert.equal(rotatedResult.status, 200)
  const rotated = await rotatedResult.json()
  assert.equal(store.resolveApiKey(issued.token), null)
  assert.ok(store.resolveApiKey(rotated.token))
  const revoked = await sessionRequest(`${keyPath}/revoke`, ownerToken, foreignKey)
  assert.equal(revoked.status, 200)
  assert.ok((await revoked.json()).revokedAt)
  assert.equal(store.resolveApiKey(rotated.token), null)
})

test('changing a password requires the current password and revokes the user’s other sessions', async t => {
  const databasePath = await temporaryDatabase(t)
  const { origin, request, store } = await startIdentityHttpFixture(t, () => temporaryStore(t, databasePath))
  await bootstrap(store)
  const { token, principal } = await login(store)
  const otherSession = await login(store)
  await store.createSubject(principal, { kind: 'user', username: 'another', password: fakePassword })
  const anotherUser = await login(store, 'another')
  const { token: key } = store.createKey(principal, { name: 'Local tooling', permissions: [read] })
  const session = { Cookie: `${sessionCookieName(origin)}=${token}` }
  const change = (input, headers = session, requestOrigin = origin) => request('me/password', {
    method: 'POST', body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json', Origin: requestOrigin, ...headers },
  })

  const intended = { currentPassword: fakePassword, newPassword }
  assert.equal((await change(intended, {})).status, 401)
  assert.equal((await change(intended, { Authorization: `Bearer ${key}` })).status, 403)
  assert.equal((await change(intended, session, 'https://different.invalid')).status, 403)
  const wrong = await change({ ...intended, currentPassword: 'incorrect fixture password' })
  assert.equal(wrong.status, 400)
  assert.deepEqual(await wrong.json(), { error: 'incorrect_current_password' })
  assert.equal((await change({ ...intended, newPassword: 'short' })).status, 400)
  assert.ok(store.resolveSession(otherSession.token))

  const changed = await change(intended)
  assert.equal(changed.status, 200)
  assert.equal(changed.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await changed.json(), { ok: true })
  assert.ok(store.resolveSession(token))
  assert.equal(store.resolveSession(otherSession.token), null)
  assert.ok(store.resolveSession(anotherUser.token))
  assert.ok(store.resolveApiKey(key))
  assert.equal(await store.login({ username: 'admin', password: fakePassword }), null)
  await login(store, 'admin', newPassword)
})

test('password change attempts are limited per subject', async () => {
  const origin = 'http://localhost:4242'
  const store = {
    sessionMatchesOrigin() { return true },
    async changePassword() {
      return { ok: true }
    },
  }
  const change = createIdentityRoutes(store, { origin, allowLegacyLoopbackOrigin: true }).find(route => route.path === 'me/password')
  const attempt = id => change.handle({
    request: { headers: { origin } },
    principal: { id, credential: { kind: 'session' } },
    input: {},
  })
  for (let count = 0; count < 10; count += 1) assert.equal((await attempt('subject-one')).status, 200)
  const limited = await attempt('subject-one')
  assert.equal(limited.status, 429)
  assert.deepEqual(limited.body, { error: 'password_rate_limited' })
  assert.ok(Number(limited.headers['Retry-After']) > 0)
  assert.equal((await attempt('subject-two')).status, 200)
})

test('HTTPS authentication uses a secure host-only cookie', async t => {
  const store = temporaryStore(t, await temporaryDatabase(t))
  await bootstrap(store)
  const origin = 'https://test.invalid'
  const login = createIdentityRoutes(store, { origin, resolveRequestOrigin: () => origin }).find(route => route.path === 'login')
  const response = await login.handle({ request: { headers: { origin } }, input: { username: 'admin', password: fakePassword } })
  assert.match(response.headers['Set-Cookie'], /^__Host-cordiss-session=csess_.*; Secure$/)
  assert.throws(() => createIdentityRoutes(store, { origin: 'http://test.invalid' }), /HTTPS origin/)
})

test('login throttles per request address and omits credentials from error responses', async () => {
  const origin = 'http://localhost:4242'
  const store = { async login() { return null } }
  const login = createIdentityRoutes(store, { origin, allowLegacyLoopbackOrigin: true }).find(route => route.path === 'login')
  const attempt = remoteAddress => login.handle({
    request: { remoteAddress, headers: { origin } },
    input: { username: 'fixture', password: fakePassword },
  })
  for (let count = 0; count < 10; count += 1) {
    const denied = await attempt('127.0.0.1')
    assert.equal(denied.status, 401)
    assert.deepEqual(denied.body, { error: 'invalid_credentials' })
  }
  const limited = await attempt('127.0.0.1')
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers['Retry-After']) > 0)
  assert.equal((await attempt('127.0.0.2')).status, 401)
})

test('account listing exposes latest successful login and eligible deletion revokes the identity atomically', async t => {
  const store = temporaryStore(t, await temporaryDatabase(t))
  const adminAccount = await bootstrap(store)
  const { principal: admin } = await login(store)
  const group = store.createGroup(admin, { name: 'Account fixture readers', permissions: [permissions.ownKeys, read] })
  const account = await store.createSubject(admin, {
    kind: 'user', username: 'delete-me', password: fakePassword, groupIds: [group.id],
  })
  const disabled = await store.createSubject(admin, {
    kind: 'user', username: 'delete-disabled', password: fakePassword,
  })
  const service = await store.createSubject(admin, { kind: 'service', username: 'keep-service' })
  const list = id => store.listSubjects(admin).find(row => row.id === id)
  assert.equal(list(account.id).lastLoginAt, null)
  assert.equal(list(account.id).canDelete, true)
  assert.equal(list(adminAccount.id).canDelete, false)
  assert.equal(list(service.id).canDelete, false)
  assert.throws(() => store.deleteSubject(admin, { id: adminAccount.id }), { code: 'forbidden' })
  assert.throws(() => store.deleteSubject(admin, { id: service.id }), { code: 'forbidden' })

  const { principal: person, token } = await login(store, account.username)
  const subjectKey = store.createKey(person, { name: 'fixture key', permissions: [read] })
  assert.equal(list(account.id).lastLoginAt, store.listLoginHistory(person)[0].occurredAt)
  assert.throws(() => store.deleteSubject(person, { id: account.id }), { code: 'forbidden' })
  assert.throws(() => store.deleteSubject(store.resolveApiKey(subjectKey.token), { id: account.id }), { code: 'forbidden' })
  store.updateProfile(person, { displayName: 'Fixture' })
  store.updateProfileVisibility(person, { published: true })
  assert.equal(store.readPublicProfile(null, account.id).published, true)

  await store.updateSubject(admin, { id: disabled.id, disabled: true })
  assert.equal(list(disabled.id).canDelete, true)
  assert.deepEqual(store.deleteSubject(admin, { id: disabled.id }), { ok: true })
  assert.deepEqual(store.deleteSubject(admin, { id: account.id }), { ok: true })
  assert.equal(list(disabled.id), undefined)
  assert.equal(list(account.id), undefined)
  assert.equal(store.resolveSession(token), null)
  assert.equal(store.resolveApiKey(subjectKey.token), null)
  assert.throws(() => store.readPublicProfile(admin, account.id), { code: 'profile_not_found' })
  assert.equal(await store.login({ username: account.username, password: fakePassword }), null)
  assert.ok(store.refreshPrincipal(admin))
})
