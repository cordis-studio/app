import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createStorageRoutesPlugin } from '../src/routes.js'
import { createStorageService } from '../src/storage.js'

const owner = { id: 'alice', kind: 'user', credential: { kind: 'session' },
  permissions: ['storage:access', 'storage:read', 'storage:write', 'storage:delete'] }
const scope = 'user:alice', origin = 'http://localhost:3000'
const respond = (status, body) => ({ status, body })
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-trash-purge-lock-'))
  const service = await createStorageService({ directory })
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }) })
  return service
}
async function trashFile(service, name) {
  const bytes = Buffer.from('synthetic')
  const file = await service.write(owner, scope, { name, size: bytes.length, body: Readable.from([bytes]) })
  const held = await service.read(owner, scope, file.id)
  await service.moveToTrash(owner, scope, file.id)
  return { file, held }
}
function route(service, verifyPrincipal, acquireLockedSession) {
  let handler
  const plugin = createStorageRoutesPlugin({ storage: service, respond, origin, verifyPrincipal, acquireLockedSession })
  plugin.apply({
    effect(effect) { effect() },
    platformRoutes: { register(path, options, run) {
      if (path === 'user/:namespaceId/trash/:id' && options.method === 'DELETE') handler = run
    } },
  })
  assert.ok(handler)
  return (id, principal, signal = new AbortController().signal) => handler({
    url: '/v1/plugins/storage/user/alice/trash/' + id, headers: { origin }, headersDistinct: { origin: [origin] }, signal,
  }, { principal, params: { namespaceId: 'alice', id }, trustedOrigin: origin, reauthorize: async () => true })
}

test('trusted direct purge remains compatible and refresh without a lock fails closed', async t => {
  const service = await fixture(t)
  const legacy = await trashFile(service, 'legacy.bin')
  await service.purgeTrash(owner, scope, legacy.file.id, { signal: new AbortController().signal })
  assert.equal(await text(legacy.held.stream), 'synthetic')
  const guarded = await trashFile(service, 'guarded.bin')
  await assert.rejects(service.purgeTrash(owner, scope, guarded.file.id, { refreshPrincipal: async () => owner }), { code: 'unavailable' })
  assert.equal((await service.listTrash(owner, scope))[0].id, guarded.file.id)
  await service.restoreTrash(owner, scope, guarded.file.id)
  assert.equal(await text(guarded.held.stream), 'synthetic')
  const restored = await service.read(owner, scope, guarded.file.id)
  assert.equal(restored.entry.id, guarded.file.id)
  assert.equal(await text(restored.stream), 'synthetic')
})

test('HTTP purge rechecks the locked session, releases leases and does not require read', async t => {
  const service = await fixture(t)
  const { file, held } = await trashFile(service, 'guarded.bin')
  let current = owner, guard, released = 0
  const noLock = route(service, () => current)
  assert.equal((await noLock(file.id, owner)).status, 503)
  assert.equal((await service.listTrash(owner, scope))[0].id, file.id)
  const invoke = route(service, () => current, () => guard())
  const lease = principal => ({ principal, release() { released++ } })

  guard = () => lease(null)
  assert.equal((await invoke(file.id, owner)).status, 401, 'A revoked session cannot publish')
  guard = () => lease({ ...owner, id: 'bob' })
  assert.equal((await invoke(file.id, owner)).status, 403, 'A switched account cannot publish')
  guard = () => lease({ ...owner, permissions: ['storage:access', 'storage:read'] })
  assert.equal((await invoke(file.id, owner)).status, 403, 'Revoked delete capability cannot publish')
  guard = () => lease({ ...owner, credential: { kind: 'api-key' } })
  assert.equal((await invoke(file.id, owner)).status, 403)
  guard = () => lease({ ...owner, permissions: ['storage:delete'] })
  assert.equal((await invoke(file.id, owner)).status, 403, 'Revoked route access cannot publish')
  assert.equal(released, 5)
  assert.equal((await service.listTrash(owner, scope))[0].id, file.id)

  current = { ...owner, permissions: ['storage:access', 'storage:read'] }
  guard = () => { assert.fail('A session revoked before the lock must not acquire one') }
  assert.equal((await invoke(file.id, owner)).status, 403)
  assert.equal(released, 5)
  current = owner

  guard = () => Promise.resolve(lease(owner))
  assert.equal((await invoke(file.id, owner)).status, 503, 'Asynchronous identity leases fail closed')
  await delay(0)
  assert.equal(released, 6, 'A late asynchronous lease is released')
  const abort = new AbortController()
  guard = () => { abort.abort(); return lease(owner) }
  assert.equal((await invoke(file.id, owner, abort.signal)).status, 400)
  assert.equal(released, 7, 'An abort during publication releases the identity lock')
  assert.equal((await service.listTrash(owner, scope))[0].id, file.id)

  const deleteOnly = { ...owner, permissions: ['storage:access', 'storage:delete'] }
  current = deleteOnly
  guard = () => lease(deleteOnly)
  assert.equal((await invoke(file.id, deleteOnly)).status, 204)
  assert.equal(released, 8)
  assert.deepEqual(await service.listTrash(owner, scope), [])
  assert.equal(await text(held.stream), 'synthetic', 'The already-open read still completes')
})
