import { removeSessionOriginIfPresent, restoreLegacyPlatformKeys } from '../plugins/identity/test/fixtures/legacy-platform-db.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'

const password = 'synthetic profile integration password'
const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
const jpegPrefix = 'data:image/jpeg;base64,'
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAABAEBAAAAAAAAAAAAAAAAAAAABhABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJQCMcf/2Q==', 'base64')
const prefix = '/v1/plugins/identity/'

test('public-facing profiles are opt-in, project only selected fields and revoke on unpublish or disable', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-profile-'))
  let application
  t.after(async () => {
    try { await application?.close() } finally { await rm(dataDirectory, { recursive: true, force: true }) }
  })

  const databasePath = join(dataDirectory, 'identity', 'identity.sqlite')
  const store = openIdentityStore({ databasePath })
  let person
  let agentKey
  try {
    await store.bootstrapAdministrator({ username: 'admin', password, permissions: ['example:read'] })
    const { principal: admin } = await store.login({ username: 'admin', password })
    person = await store.createSubject(admin, { username: 'private-username', kind: 'user', password })
    await store.createSubject(admin, { username: 'other-user', kind: 'user', password })
    agentKey = store.createKey(admin, { name: 'Test API client', permissions: ['example:read'] }).token
    const { principal: owner } = await store.login({ username: person.username, password })
    store.updateProfile(owner, { displayName: 'Chosen public name', avatar })
  } finally { store.close() }

  // Opening the current schema over actual v3 data must keep existing profiles private.
  const oldDatabase = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(oldDatabase)
  removeSessionOriginIfPresent(oldDatabase)
  oldDatabase.exec(`DROP TABLE api_key_usage; ALTER TABLE api_keys DROP COLUMN disabled; DROP TABLE login_history;
    ALTER TABLE profiles DROP COLUMN cover;
    ALTER TABLE profiles DROP COLUMN bio;
    ALTER TABLE profiles DROP COLUMN published;
    ALTER TABLE api_keys DROP COLUMN expires_at;
    ALTER TABLE sessions DROP COLUMN created_at;
    PRAGMA user_version = 3;`)
  oldDatabase.close()

  application = await startApplication({ port: 0, dataDirectory, plugins: [] })
  const origin = `http://127.0.0.1:${application.address.port}`
  function request(path, { cookie, body, requestOrigin = origin, headers } = {}) {
    return fetch(origin + prefix + path, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
      headers: { ...(cookie && { Cookie: cookie }), ...(body !== undefined && { Origin: requestOrigin, 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  async function login(username) {
    const response = await request('login', { body: { username, password } })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }

  const held = `profiles/${person.id}`
  const visibility = 'me/profile/visibility'
  const ownerCookie = await login(person.username)
  const adminCookie = await login('admin')
  const otherCookie = await login('other-user')
  assert.deepEqual(await (await request(visibility, { cookie: ownerCookie })).json(), { published: false })
  const missing = await request('profiles/' + randomUUID())
  const privatePage = await request(held)
  assert.equal(privatePage.status, 404)
  assert.deepEqual(await privatePage.json(), await missing.json())
  assert.equal((await request(held, { cookie: otherCookie })).status, 404)
  assert.equal((await request(held, { headers: { Authorization: `Bearer ${agentKey}` } })).status, 404)
  const preview = { displayName: 'Chosen public name', avatar, published: false }
  assert.deepEqual(await (await request(held, { cookie: ownerCookie })).json(), preview)
  assert.deepEqual(await (await request(held, { cookie: adminCookie })).json(), preview)

  assert.equal((await request(visibility, { cookie: ownerCookie, body: { published: 'true' } })).status, 400)
  assert.equal((await request(visibility, { cookie: adminCookie, body: { id: person.id, published: true } })).status, 400)
  assert.equal((await request(visibility, { cookie: ownerCookie, requestOrigin: 'https://example.test', body: { published: true } })).status, 403)
  assert.equal((await request(visibility, { headers: { Authorization: `Bearer ${agentKey}` }, body: { published: true } })).status, 403)
  assert.equal((await request(held)).status, 404)

  assert.deepEqual(await (await request(visibility, { cookie: ownerCookie, body: { published: true } })).json(), { published: true })
  const exposed = await request(held)
  assert.equal(exposed.status, 200)
  assert.equal(exposed.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await exposed.json(), { ...preview, published: true })

  // Keep a structurally valid JPEG above the old JSON envelope size.
  const appMarker = Buffer.alloc(65_000)
  appMarker.writeUInt16BE(0xffe1)
  appMarker.writeUInt16BE(appMarker.length - 2, 2)
  const cover = jpegPrefix + Buffer.concat([jpeg.subarray(0, 2), ...Array(7).fill(appMarker), jpeg.subarray(2)]).toString('base64')
  const storage = 'me/profile'
  const privateData = { cover, bio: '简介 <test>\r\n第二行' }
  assert.equal((await request(storage, { headers: { Authorization: `Bearer ${agentKey}` }, body: privateData })).status, 403)
  const update = await request(storage, { cookie: ownerCookie, body: privateData })
  assert.equal(update.status, 200)
  const withPrivate = { username: person.username, displayName: preview.displayName, avatar, cover, bio: '简介 <test>\n第二行' }
  assert.deepEqual(await update.json(), withPrivate)
  assert.deepEqual(await (await request(storage, { cookie: ownerCookie })).json(), withPrivate)
  assert.deepEqual(await (await request(held)).json(), { ...preview, published: true })
  assert.deepEqual((await (await request('me', { cookie: ownerCookie })).json()).profile, {
    username: person.username, displayName: preview.displayName, avatar,
  })

  const frameOffset = jpeg.indexOf(Buffer.from([0xff, 0xc0]))
  const tooWide = Buffer.from(jpeg)
  tooWide.writeUInt16BE(2049, frameOffset + 7)
  const tooHigh = Buffer.from(jpeg)
  tooHigh.writeUInt16BE(1025, frameOffset + 5)
  for (const body of [
    { cover: avatar },
    ...[tooWide, tooHigh, jpeg.subarray(0, -2), Buffer.concat([jpeg, jpeg]), Buffer.alloc(512 * 1024 + 1)]
      .map(bytes => ({ cover: jpegPrefix + bytes.toString('base64') })),
    { bio: '😀'.repeat(201) },
    { bio: '简介\u0000' },
  ]) assert.equal((await request(storage, { cookie: ownerCookie, body })).status, 400)
  const emojiBio = '😀'.repeat(200)
  const bioSaved = await request(storage, { cookie: ownerCookie, body: { bio: emojiBio } })
  assert.deepEqual(await bioSaved.json(), { ...withPrivate, bio: emojiBio })

  const cleared = await request(storage, { cookie: ownerCookie, body: { displayName: null, avatar: null, cover: null, bio: null } })
  assert.deepEqual(await cleared.json(), { username: person.username, displayName: null, avatar: null })
  assert.deepEqual(await (await request(held)).json(), { displayName: null, avatar: null, published: true })

  assert.equal((await request(visibility, { cookie: ownerCookie, body: { published: false } })).status, 200)
  assert.equal((await request(held)).status, 404)
  await request(visibility, { cookie: ownerCookie, body: { published: true } })
  async function setDisabled(disabled) {
    const response = await fetch(origin + '/v1/actions/identity.update-subject', {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { Cookie: adminCookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { id: person.id, disabled } }),
    })
    assert.equal(response.status, 200)
  }
  await setDisabled(true)
  assert.equal((await request(held)).status, 404)
  await setDisabled(false)
  assert.equal((await request(held)).status, 404)
})
