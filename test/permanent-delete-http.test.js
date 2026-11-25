import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('permanent delete HTTP requires the owner session, origin and current locked permissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-permanent-http-'))
  const adminCredentials = { username: 'permanent-admin', password: 'fixture-admin-password' }
  const userCredentials = { username: 'permanent-restricted', password: 'fixture-user-password' }
  const otherCredentials = { username: 'permanent-other', password: 'fixture-other-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const admin = await identity.bootstrapAdministrator({ ...adminCredentials, permissions: administratorPermissions })
  const { principal } = await identity.login(adminCredentials)
  const group = identity.createGroup(principal, { name: 'No delete', permissions: ['storage:access', 'storage:read'] })
  const user = await identity.createSubject(principal, { ...userCredentials, kind: 'user', groupIds: [group.id] })
  const otherGroup = identity.createGroup(principal, { name: 'Other delete', permissions: ['storage:access', 'storage:read', 'storage:delete'] })
  const other = await identity.createSubject(principal, { ...otherCredentials, kind: 'user', groupIds: [otherGroup.id] })
  identity.close()
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  async function seed(id, name) {
    const actor = { id, kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete'] }
    return runtime.storage.write(actor, 'user:' + id, { name, size: 4, body: Readable.from([Buffer.from('data')]) })
  }
  const file = await seed(admin.id, 'admin-file')
  const revocationFile = await seed(admin.id, 'revocation-file')
  const userFile = await seed(user.id, 'restricted-file')
  await runtime.close()
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  let manager
  t.after(async () => { manager?.close(); await app.close(); await rm(dir, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const adminCookie = await login(adminCredentials), userCookie = await login(userCredentials), otherCookie = await login(otherCredentials)
  const base = `/v1/plugins/storage/user/${admin.id}/permanent-delete`
  const userBase = `/v1/plugins/storage/user/${user.id}/permanent-delete`
  const otherBase = `/v1/plugins/storage/user/${other.id}/permanent-delete`
  const post = (cookie, path, input, requestOrigin = origin) => fetch(origin + path, { method: 'POST',
    headers: { ...(cookie && { Cookie: cookie }), Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
  assert.equal((await post(null, base + '/prepare', { ids: [file.id] })).status, 401)
  assert.equal((await post(userCookie, base + '/prepare', { ids: [file.id] })).status, 403)
  assert.equal((await post(userCookie, userBase + '/prepare', { ids: [userFile.id] })).status, 403)
  assert.equal((await post(adminCookie, base + '/prepare', { ids: [file.id] }, `http://localhost:${app.address.port}`)).status, 403)
  assert.equal((await post(adminCookie, base + '/prepare', { ids: [file.id, file.id] })).status, 400)
  assert.equal((await post(adminCookie, base + '/prepare', { ids: Array.from({ length: 101 }, () => randomUUID()) })).status, 413)

  const preparedResponse = await post(adminCookie, base + '/prepare', { ids: [file.id] })
  assert.equal(preparedResponse.status, 200)
  const prepared = await preparedResponse.json()
  assert.equal(prepared.entries[0].id, file.id)
  assert.equal(Object.hasOwn(prepared.entries[0], 'blobId'), false)
  assert.equal((await post(adminCookie, base + '/commit', { snapshot: prepared.snapshot }, `http://localhost:${app.address.port}`)).status, 403)
  assert.equal((await post(userCookie, userBase + '/commit', { snapshot: prepared.snapshot })).status, 403)
  assert.equal((await post(otherCookie, base + '/commit', { snapshot: prepared.snapshot })).status, 403)
  assert.equal((await post(otherCookie, otherBase + '/commit', { snapshot: prepared.snapshot })).status, 409)
  assert.deepEqual(await (await post(adminCookie, base + '/commit', { snapshot: prepared.snapshot })).json(), { deleted: 1 })
  assert.equal((await post(adminCookie, base + '/commit', { snapshot: prepared.snapshot })).status, 409)
  assert.equal((await fetch(origin + `/v1/plugins/storage/user/${admin.id}/entries/${file.id}/content`, { headers: { Cookie: adminCookie } })).status, 404)
  const trash = await (await fetch(origin + `/v1/plugins/storage/user/${admin.id}/trash`, { headers: { Cookie: adminCookie } })).json()
  assert.deepEqual(trash.entries, [])
  const pendingRevocation = await (await post(adminCookie, base + '/prepare', { ids: [revocationFile.id] })).json()

  manager = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const managerSession = await manager.login(adminCredentials)
  const adminGroup = manager.listGroups(managerSession.principal).find(item => item.id === admin.groupIds[0])
  manager.updateGroup(managerSession.principal, { id: adminGroup.id, permissions: adminGroup.permissions.filter(value => value !== 'storage:delete') })
  assert.equal((await post(adminCookie, base + '/commit', { snapshot: pendingRevocation.snapshot })).status, 403)
  const content = await fetch(origin + `/v1/plugins/storage/user/${admin.id}/entries/${revocationFile.id}/content`, { headers: { Cookie: adminCookie } })
  assert.equal(content.status, 200)
  assert.equal(await content.text(), 'data')
})
