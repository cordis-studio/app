import { restoreLegacyPlatformKeys } from '../plugins/identity/test/fixtures/legacy-platform-db.js'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const password = () => randomBytes(24).toString('base64url')
const layout = { version: 3, order: ['resources'], hidden: [],
  hiddenByMode: { desktop: [], tablet: [], mobile: ['resources'] },
  desktop: { resources: { x: 0, y: 0, w: 4, h: 2 } }, tablet: null, mobile: null }

test('dashboard layouts are per account and require a currently authorized session to save', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-auth-'))
  let app
  t.after(async () => { await app?.close(); await rm(directory, { recursive: true, force: true }) })
  const databasePath = join(directory, 'identity', 'identity.sqlite')
  const store = openIdentityStore({ databasePath })
  const adminPassword = password(), viewerPassword = password()
  try {
    const initial = await store.bootstrapAdministrator({ username: 'dashboard-admin', password: adminPassword, permissions: administratorPermissions })
    const admin = (await store.login({ username: 'dashboard-admin', password: adminPassword })).principal
    const recovery = store.createGroup(admin, { name: 'Identity recovery', permissions: ['identity:subjects:manage', 'identity:groups:manage'] })
    await store.createSubject(admin, { username: 'identity-admin', password: password(), kind: 'user', groupIds: [recovery.id] })
    const initialGroup = store.listGroups(admin).find(group => group.name === 'Administrators')
    assert.throws(() => store.updateGroup(admin, { id: initialGroup.id, disabled: true }), { code: 'last_dashboard_manager' })
    assert.throws(() => store.updateGroup(admin, { id: initialGroup.id,
      permissions: initialGroup.permissions.filter(value => value !== 'dashboard:manage') }), { code: 'last_dashboard_manager' })
    await assert.rejects(store.updateSubject(admin, { id: initial.id, groupIds: [recovery.id] }), { code: 'last_dashboard_manager' })
    const backup = store.createGroup(admin, { name: 'Dashboard recovery',
      permissions: ['identity:subjects:manage', 'identity:groups:manage', 'dashboard:manage'] })
    await store.createSubject(admin, { username: 'dashboard-backup', password: password(), kind: 'user', groupIds: [backup.id] })
    const viewerGroup = store.createGroup(admin, { name: 'Viewers', permissions: ['device:read'] })
    await store.createSubject(admin, { username: 'dashboard-viewer', password: viewerPassword, kind: 'user', groupIds: [viewerGroup.id] })
  } finally { store.close() }
  app = await startApplication({ port: 0, dataDirectory: directory, plugins: [], hostFiles: [], externalStorage: [], downloadOrigins: [] })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(username, secret) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: secret }) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const adminCookie = await login('dashboard-admin', adminPassword)
  const viewerCookie = await login('dashboard-viewer', viewerPassword)
  const request = (cookie, method = 'GET', body, overrideOrigin = origin) => fetch(origin + '/v1/system/dashboard/layout', {
    method, headers: { Cookie: cookie, Origin: overrideOrigin, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  assert.deepEqual(await (await request(adminCookie)).json(), { layout: null })
  assert.equal((await request(adminCookie, 'POST', { layout })).status, 200)
  assert.deepEqual(await (await request(adminCookie)).json(), { layout })
  assert.deepEqual(await (await request(viewerCookie)).json(), { layout: null })
  assert.equal((await request(viewerCookie, 'POST', { layout })).status, 403)
  assert.equal((await request(adminCookie, 'POST', { layout }, 'http://other.invalid')).status, 403)
  assert.equal((await request(adminCookie, 'POST', { layout: { ...layout, desktop: { resources: { x: 12, y: 0, w: 4, h: 2 } } } })).status, 400)

  const secondStore = openIdentityStore({ databasePath })
  try {
    const actor = (await secondStore.login({ username: 'dashboard-admin', password: adminPassword })).principal
    const group = secondStore.listGroups(actor).find(item => item.name === 'Administrators')
    secondStore.updateGroup(actor, { id: group.id, permissions: group.permissions.filter(value => value !== 'dashboard:manage') })
  } finally { secondStore.close() }
  assert.equal((await request(adminCookie, 'POST', { layout })).status, 403, 'Revocation applies to an existing session')
  assert.deepEqual(await (await request(adminCookie)).json(), { layout }, 'Revocation does not erase the saved view')
})

test('upgrading an existing installation grants the capability only to one existing administrator', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-migration-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'identity.sqlite')
  const adminPassword = password(), viewerPassword = password()
  let store = openIdentityStore({ databasePath })
  await store.bootstrapAdministrator({ username: 'old-admin', password: adminPassword,
    permissions: administratorPermissions.filter(permission => permission !== 'dashboard:manage') })
  const admin = (await store.login({ username: 'old-admin', password: adminPassword })).principal
  const viewers = store.createGroup(admin, { name: 'Readers', permissions: ['device:read'] })
  await store.createSubject(admin, { username: 'old-viewer', password: viewerPassword, kind: 'user', groupIds: [viewers.id] })
  store.close()
  const legacy = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(legacy)
  if (legacy.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'origin')) {
    legacy.exec('ALTER TABLE sessions DROP COLUMN origin')
  }
  legacy.exec('PRAGMA user_version = 9')
  legacy.close()
  store = openIdentityStore({ databasePath })
  try {
    const migrated = (await store.login({ username: 'old-admin', password: adminPassword })).principal
    const viewer = (await store.login({ username: 'old-viewer', password: viewerPassword })).principal
    assert.ok(migrated.permissions.includes('dashboard:manage'))
    assert.ok(!viewer.permissions.includes('dashboard:manage'))
    assert.ok(store.listGroups(migrated).some(group => group.name === 'Dashboard Managers' &&
      group.permissions.length === 1 && group.permissions[0] === 'dashboard:manage'))
  } finally { store.close() }
})
