import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('empty-trash HTTP pages a current owner snapshot and rechecks both permissions', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-empty-trash-http-'))
  const credentials = {
    admin: { username: 'empty-admin', password: 'fixture-admin-password' },
    owner: { username: 'empty-owner', password: 'fixture-owner-password' },
    other: { username: 'empty-other', password: 'fixture-other-password' },
    noRead: { username: 'empty-no-read', password: 'fixture-noread-password' },
    noDelete: { username: 'empty-no-delete', password: 'fixture-nodelete-password' },
  }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials.admin, permissions: administratorPermissions })
  const { principal } = await identity.login(credentials.admin)
  const full = identity.createGroup(principal, { name: 'Full files', permissions: ['storage:access', 'storage:read', 'storage:write', 'storage:delete'] })
  const otherGroup = identity.createGroup(principal, { name: 'Other files', permissions: full.permissions })
  const noReadGroup = identity.createGroup(principal, { name: 'No read', permissions: ['storage:access', 'storage:write', 'storage:delete'] })
  const noDeleteGroup = identity.createGroup(principal, { name: 'No delete', permissions: ['storage:access', 'storage:read', 'storage:write'] })
  const owner = await identity.createSubject(principal, { ...credentials.owner, kind: 'user', groupIds: [full.id] })
  const other = await identity.createSubject(principal, { ...credentials.other, kind: 'user', groupIds: [otherGroup.id] })
  const noRead = await identity.createSubject(principal, { ...credentials.noRead, kind: 'user', groupIds: [noReadGroup.id] })
  const noDelete = await identity.createSubject(principal, { ...credentials.noDelete, kind: 'user', groupIds: [noDeleteGroup.id] })
  identity.close()
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  async function seed(id, name) {
    const actor = { id, kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete'] }
    const file = await runtime.storage.write(actor, 'user:' + id, { name, size: 4, body: Readable.from([Buffer.from('data')]) })
    await runtime.storage.moveToTrash(actor, 'user:' + id, file.id)
    return file
  }
  const files = [await seed(owner.id, 'one.bin'), await seed(owner.id, 'two.bin'), await seed(owner.id, 'three.bin')]
  const otherFile = await seed(other.id, 'other.bin')
  await runtime.close()
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  let manager
  t.after(async () => { manager?.close(); await app.close(); await rm(dir, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(value) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const ownerCookie = await login(credentials.owner), otherCookie = await login(credentials.other)
  const noReadCookie = await login(credentials.noRead), noDeleteCookie = await login(credentials.noDelete)
  const base = id => `/v1/plugins/storage/user/${id}/trash/empty`
  const post = (cookie, path, input, requestOrigin = origin) => fetch(origin + path, { method: 'POST',
    headers: { ...(cookie && { Cookie: cookie }), Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  const own = base(owner.id)
  assert.equal((await post(null, own + '/prepare', {})).status, 401)
  assert.equal((await post(otherCookie, own + '/prepare', {})).status, 403)
  assert.equal((await post(noReadCookie, base(noRead.id) + '/prepare', {})).status, 403)
  assert.equal((await post(noDeleteCookie, base(noDelete.id) + '/prepare', {})).status, 403)
  assert.equal((await post(ownerCookie, own + '/prepare', {}, `http://localhost:${app.address.port}`)).status, 403)
  assert.equal((await post(ownerCookie, own + '/prepare', { filter: 'one' })).status, 400)
  const prepared = await (await post(ownerCookie, own + '/prepare', {})).json()
  assert.equal(prepared.count, 3)
  assert.equal(prepared.entries.length, 3)
  assert.equal(prepared.nextOffset, null)
  assert.deepEqual(new Set(prepared.entries.map(entry => entry.id)), new Set(files.map(file => file.id)))
  const page = await (await post(ownerCookie, own + '/page', { snapshot: prepared.snapshot, offset: 1 })).json()
  assert.equal(page.count, 3)
  assert.deepEqual(page.entries, prepared.entries.slice(1))
  assert.equal((await post(ownerCookie, own + '/page', { snapshot: prepared.snapshot, offset: 4 })).status, 400)
  assert.equal((await post(otherCookie, base(other.id) + '/page', { snapshot: prepared.snapshot, offset: 0 })).status, 409)
  assert.equal((await post(otherCookie, base(other.id) + '/commit', { snapshot: prepared.snapshot })).status, 409)

  const restored = await post(ownerCookie, `/v1/plugins/storage/user/${owner.id}/trash/${files[0].id}/restore`, {})
  assert.equal(restored.status, 200)
  assert.equal((await post(ownerCookie, own + '/page', { snapshot: prepared.snapshot, offset: 0 })).status, 409)
  assert.equal((await post(ownerCookie, own + '/commit', { snapshot: prepared.snapshot })).status, 409)
  assert.equal((await post(ownerCookie, `/v1/plugins/storage/user/${owner.id}/trash`, { id: files[0].id })).status, 201)
  const current = await (await post(ownerCookie, own + '/prepare', {})).json()

  manager = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const adminSession = await manager.login(credentials.admin)
  manager.updateGroup(adminSession.principal, { id: full.id, permissions: full.permissions.filter(value => value !== 'storage:read') })
  assert.equal((await post(ownerCookie, own + '/page', { snapshot: current.snapshot, offset: 0 })).status, 403)
  assert.equal((await post(ownerCookie, own + '/commit', { snapshot: current.snapshot })).status, 403)
  manager.updateGroup(adminSession.principal, { id: full.id, permissions: full.permissions.filter(value => value !== 'storage:delete') })
  assert.equal((await post(ownerCookie, own + '/page', { snapshot: current.snapshot, offset: 0 })).status, 403)
  assert.equal((await post(ownerCookie, own + '/commit', { snapshot: current.snapshot })).status, 403)
  manager.updateGroup(adminSession.principal, { id: full.id, permissions: full.permissions })
  const committed = await post(ownerCookie, own + '/commit', { snapshot: current.snapshot })
  assert.equal(committed.status, 200)
  assert.deepEqual(await committed.json(), { deleted: 3 })
  assert.equal((await post(ownerCookie, own + '/commit', { snapshot: current.snapshot })).status, 409)
  const otherTrash = await fetch(origin + `/v1/plugins/storage/user/${other.id}/trash`, { headers: { Cookie: otherCookie } })
  assert.deepEqual((await otherTrash.json()).entries.map(entry => entry.id), [otherFile.id])

  const empty = await (await post(ownerCookie, own + '/prepare', {})).json()
  assert.deepEqual({ count: empty.count, entries: empty.entries, nextOffset: empty.nextOffset }, { count: 0, entries: [], nextOffset: null })
  const logout = await fetch(origin + '/v1/plugins/identity/logout', { method: 'POST', headers: { Origin: origin, Cookie: ownerCookie } })
  assert.ok([200, 204].includes(logout.status))
  assert.equal((await post(ownerCookie, own + '/page', { snapshot: empty.snapshot, offset: 0 })).status, 401)
  assert.equal((await post(ownerCookie, own + '/commit', { snapshot: empty.snapshot })).status, 401)
})
