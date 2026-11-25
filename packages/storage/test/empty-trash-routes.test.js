import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createStorageRoutesPlugin } from '../src/routes.js'
import { createStorageService } from '../src/storage.js'

const owner = { id: 'alice', kind: 'user', credential: { kind: 'session' },
  permissions: ['storage:access', 'storage:read', 'storage:write', 'storage:delete'] }
const scope = 'user:alice', origin = 'http://localhost:3000'
const opts = principal => ({ refreshPrincipal: () => principal, withCurrentPrincipal: use => use(principal) })
const respond = (status, body) => ({ status, body })
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-empty-trash-routes-'))
  const service = await createStorageService({ directory })
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }) })
  return service
}
function routes(service, verifyPrincipal, acquireLockedSession) {
  const found = new Map()
  const plugin = createStorageRoutesPlugin({ storage: service, respond, origin, verifyPrincipal, acquireLockedSession })
  plugin.apply({ effect(effect) { effect() }, platformRoutes: { register(path, options, run) {
    if (path.startsWith('user/:namespaceId/trash/empty/')) found.set(path.split('/').at(-1), run)
  } } })
  return (action, input, principal = owner, signal = new AbortController().signal) => found.get(action)({
    url: '/v1/plugins/storage/user/' + principal.id + '/trash/empty/' + action, headers: { origin }, headersDistinct: { origin: [origin] }, signal,
  }, { principal, params: { namespaceId: principal.id }, input, trustedOrigin: origin, reauthorize: async () => true })
}

test('empty-trash routes fail closed without a lock and release it on every rejected publication', async t => {
  const service = await fixture(t)
  const folder = await service.mkdir(owner, scope, { name: 'Fixture' })
  await service.moveToTrash(owner, scope, folder.id)
  let current = owner, guard, released = 0
  const noLock = routes(service, () => current)
  assert.equal((await noLock('prepare', {})).status, 503)
  const snap = await service.prepareEmptyTrash(owner, scope, opts(owner))
  assert.equal((await noLock('commit', { snapshot: snap.snapshot })).status, 503)
  assert.equal((await service.listTrash(owner, scope))[0].id, folder.id)
  const invoke = routes(service, () => current, () => guard())
  const lease = principal => ({ principal, release() { released++ } })
  guard = () => lease(null)
  assert.equal((await invoke('commit', { snapshot: snap.snapshot })).status, 401)
  guard = () => lease({ ...owner, id: 'bob' })
  assert.equal((await invoke('commit', { snapshot: snap.snapshot })).status, 403)
  guard = () => lease({ ...owner, permissions: ['storage:access', 'storage:delete'] })
  assert.equal((await invoke('commit', { snapshot: snap.snapshot })).status, 403)
  guard = () => lease({ ...owner, permissions: ['storage:access', 'storage:read'] })
  assert.equal((await invoke('commit', { snapshot: snap.snapshot })).status, 403)
  assert.equal(released, 4)
  guard = () => Promise.resolve(lease(owner))
  assert.equal((await invoke('commit', { snapshot: snap.snapshot })).status, 503)
  await delay(0)
  assert.equal(released, 5)
  const abort = new AbortController()
  guard = () => { abort.abort(); return lease(owner) }
  assert.equal((await invoke('commit', { snapshot: snap.snapshot }, owner, abort.signal)).status, 400)
  assert.equal(released, 6)
  assert.equal((await service.listTrash(owner, scope))[0].id, folder.id)
  guard = () => lease(owner)
  assert.deepEqual(await invoke('commit', { snapshot: snap.snapshot }), { deleted: 1 })
  assert.equal(released, 7)
})

test('snapshot exhaustion maps to 413 without invalidating another owner', async t => {
  const service = await fixture(t)
  const first = await service.prepareEmptyTrash(owner, scope, opts(owner))
  for (let index = 0; index < 255; index++) {
    const principal = { ...owner, id: `user-${index}` }
    await service.prepareEmptyTrash(principal, 'user:' + principal.id, opts(principal))
  }
  const extra = { ...owner, id: 'extra' }
  const invoke = routes(service, principal => principal, () => ({ principal: extra, release() {} }))
  const result = await invoke('prepare', {}, extra)
  assert.equal(result.status, 413)
  assert.deepEqual(result.body, { error: 'transfer_limit_exceeded' })
  assert.equal((await service.pageEmptyTrash(owner, scope, first.snapshot, 0, opts(owner))).count, 0)
})
