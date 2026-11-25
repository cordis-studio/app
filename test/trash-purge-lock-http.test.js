import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('HTTP trash purge accepts access plus delete and rejects a revoked session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-trash-purge-lock-http-'))
  const admin = { username: 'purge-admin', password: 'fixture-admin-password' }
  const restricted = { username: 'purge-delete-only', password: 'fixture-user-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Delete only', permissions: ['storage:access', 'storage:delete'] })
  const account = await identity.createSubject(principal, { ...restricted, kind: 'user', groupIds: [group.id] })
  identity.close()
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  const actor = { id: account.id, kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete'] }
  async function seed(name) {
    const file = await runtime.storage.write(actor, 'user:' + account.id, { name, size: 4, body: Readable.from([Buffer.from('data')]) })
    await runtime.storage.moveToTrash(actor, 'user:' + account.id, file.id)
    return file
  }
  const allowed = await seed('allowed.bin'), revoked = await seed('revoked.bin')
  await runtime.close()
  const app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(restricted) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const request = (path, options = {}) => fetch(origin + path, { ...options, headers: { Cookie: cookie, Origin: origin, ...options.headers } })
  const base = `/v1/plugins/storage/user/${account.id}/trash`
  assert.equal((await request(base + '/' + allowed.id, { method: 'DELETE' })).status, 204)
  const afterPurge = JSON.parse(await readFile(join(dir, 'storage/inventory.json'), 'utf8'))
  assert.deepEqual(afterPurge.trash.map(entry => entry.id), [revoked.id])
  const logout = await request('/v1/plugins/identity/logout', { method: 'POST' })
  assert.ok([200, 204].includes(logout.status))
  assert.equal((await request(base + '/' + revoked.id, { method: 'DELETE' })).status, 401)
  const afterRevocation = JSON.parse(await readFile(join(dir, 'storage/inventory.json'), 'utf8'))
  assert.deepEqual(afterRevocation.trash.map(entry => entry.id), [revoked.id])
})
