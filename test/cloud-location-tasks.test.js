import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { openPluginState } from '../src/plugin-state.js'

test('location plans are owner- and source-bound and reject changed authorizations', { timeout: 15_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-location-plans-'))
  const admin = { username: 'plans-admin', password: 'fixture-admin-password' }
  const other = { username: 'plans-other', password: 'fixture-other-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const session = await identity.login(admin)
  const group = identity.createGroup(session.principal, { name: 'Backup users',
    permissions: ['storage:access', 'storage:read', 'tasks:start', 'identity:keys:self'] })
  const viewer = await identity.createSubject(session.principal, { ...other, kind: 'user', groupIds: [group.id] })
  const otherSession = await identity.login(other)
  const ownerKey = identity.createKey(session.principal, { name: 'synthetic backup', permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  const otherKey = identity.createKey(otherSession.principal, { name: 'synthetic backup', permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  identity.close()
  const shared = { id: 'gdrive-shared', label: 'Shared fixture', type: 'google-drive', subjects: [owner.id, viewer.id], revision: 1,
    google: { clientId: 'synthetic', refreshToken: 'synthetic', grantId: 'grant-current' } }
  const second = { id: 'gdrive-second', label: 'Second fixture', type: 'google-drive', subjects: [owner.id], revision: 1,
    google: { clientId: 'synthetic', refreshToken: 'synthetic', grantId: 'grant-second' } }
  const privateSource = { id: 'gdrive-private', label: 'Other fixture', type: 'google-drive', subjects: [viewer.id], revision: 1,
    google: { clientId: 'synthetic', refreshToken: 'synthetic', grantId: 'grant-private' } }
  const folderId = randomUUID()
  const plan = (id, ownerId, sourceId, sourceGrant, key, name) => ({ id, ownerId, folderId, name, sourceId, sourceGrant,
    intervalHours: 24, enabled: false, nextAt: Date.now() + 86_400_000, lastStatus: null, lastFinishedAt: null,
    token: key.token, keyId: key.key.id })
  const current = plan(randomUUID(), owner.id, shared.id, 'grant-current', ownerKey, 'Current folder')
  current.lastStatus = 'authorization_required'
  const old = plan(randomUUID(), owner.id, shared.id, 'grant-old-account', ownerKey, 'Old folder')
  const secondPlan = plan(randomUUID(), owner.id, second.id, 'grant-second', ownerKey, 'Second folder')
  const otherPlan = plan(randomUUID(), viewer.id, shared.id, 'grant-current', otherKey, 'Other user folder')
  const pluginState = await openPluginState(dir)
  pluginState.forPlugin('external-storage').update(state => Object.assign(state, { version: 1, overrides: [shared, second, privateSource],
    removed: [], cloudBackupPlans: [current, old, secondPlan, otherPlan] }))
  pluginState.close()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, options) => {
    const target = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (!['127.0.0.1', 'localhost'].includes(target.hostname)) throw new Error('Unexpected external network request')
    return originalFetch(input, options)
  }
  let app
  t.after(async () => { await app?.close(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const ownerCookie = await login(admin), otherCookie = await login(other)
  const get = (cookie, query) => fetch(origin + '/v1/plugins/external-storage/backup-plans' + query,
    { headers: { Cookie: cookie } })
  const act = (cookie, input) => fetch(origin + '/v1/actions/external-storage.set-location-backup-plan', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }),
  })
  const ownerShared = await (await get(ownerCookie, '?sourceId=' + shared.id)).json()
  assert.deepEqual(ownerShared.plans.map(item => [item.name, item.boundToCurrentConnection]), [['Current folder', true], ['Old folder', false]])
  assert.equal(ownerShared.plans.every(item => item.delegateAuthorized === true), true)
  assert.equal(JSON.stringify(ownerShared).includes('sourceGrant'), false)
  assert.equal(JSON.stringify(ownerShared).includes('token'), false)
  assert.deepEqual((await (await get(ownerCookie, '?sourceId=' + second.id)).json()).plans.map(item => item.id), [secondPlan.id])
  assert.deepEqual((await (await get(otherCookie, '?sourceId=' + shared.id)).json()).plans.map(item => item.id), [otherPlan.id])
  assert.equal((await get(otherCookie, '?sourceId=' + second.id)).status, 404)
  assert.equal((await get(ownerCookie, '?sourceId=' + privateSource.id)).status, 404)
  assert.equal((await get(ownerCookie, '?sourceId=missing')).status, 404)
  assert.equal((await get(ownerCookie, '?sourceId=' + shared.id + '&sourceId=' + second.id)).status, 400)
  const legacy = await (await get(ownerCookie, '?folderId=' + folderId)).json()
  assert.deepEqual(new Set(legacy.plans.map(item => item.id)), new Set([current.id, old.id, secondPlan.id]))
  assert.equal(Object.hasOwn(legacy.plans[0], 'boundToCurrentConnection'), false)
  assert.equal(Object.hasOwn(legacy.plans[0], 'delegateAuthorized'), false)
  assert.equal((await act(ownerCookie, { id: secondPlan.id, sourceId: shared.id, enabled: true, intervalHours: 24 })).status, 404)
  assert.equal((await act(otherCookie, { id: current.id, sourceId: shared.id, enabled: true, intervalHours: 24 })).status, 404)
  assert.equal((await act(ownerCookie, { id: old.id, sourceId: shared.id, enabled: true, intervalHours: 24 })).status, 403)
  const resumed = await act(ownerCookie, { id: current.id, sourceId: shared.id, enabled: true, intervalHours: 24 })
  assert.equal(resumed.status, 200)
  assert.deepEqual((await resumed.json()).result, { ok: true })
  assert.equal((await (await get(ownerCookie, '?sourceId=' + shared.id)).json()).plans.find(item => item.id === current.id).lastStatus, null)
  assert.equal((await act(ownerCookie, { id: current.id, sourceId: shared.id, enabled: false, intervalHours: 24 })).status, 200)
  const viewerAction = enabled => ({ id: otherPlan.id, sourceId: shared.id, enabled, intervalHours: 24 })
  assert.equal((await act(otherCookie, viewerAction(true))).status, 200)
  const manager = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const managerSession = await manager.login(admin)
  manager.updateGroup(managerSession.principal, { id: group.id, permissions: ['storage:access', 'storage:read', 'identity:keys:self'] })
  assert.equal((await act(otherCookie, viewerAction(true))).status, 403, 'The current session cannot start after tasks:start is revoked')
  assert.equal((await (await get(otherCookie, '?sourceId=' + shared.id)).json()).plans[0].delegateAuthorized, false)
  const pausedWithoutStart = await act(otherCookie, { ...viewerAction(false), intervalHours: 1 })
  assert.equal(pausedWithoutStart.status, 200)
  assert.deepEqual((await pausedWithoutStart.json()).result, { ok: true }, 'Pause must not return plan details')
  assert.equal((await (await get(otherCookie, '?sourceId=' + shared.id)).json()).plans[0].intervalHours, 24,
    'Pausing without start permission must not change the schedule')
  manager.updateGroup(managerSession.principal, { id: group.id, permissions: ['storage:access', 'tasks:start', 'identity:keys:self'] })
  assert.equal((await act(otherCookie, viewerAction(true))).status, 403, 'The current session cannot start after storage:read is revoked')
  const pausedWithoutRead = await act(otherCookie, { ...viewerAction(false), intervalHours: 1 })
  assert.equal(pausedWithoutRead.status, 200)
  assert.deepEqual((await pausedWithoutRead.json()).result, { ok: true }, 'Pause without read must not reveal plan metadata')
  manager.updateGroup(managerSession.principal, { id: group.id, permissions: group.permissions })
  const freshSession = await manager.login(other)
  const freshKey = manager.createKey(freshSession.principal, { name: 'synthetic restored', permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  const readOnlyKey = manager.createKey(freshSession.principal, { name: 'synthetic read', permissions: ['storage:read'], expiresInDays: 0 }, { selfOnly: true })
  const taskOnlyKey = manager.createKey(freshSession.principal, { name: 'synthetic task', permissions: ['tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  manager.close()
  assert.equal((await (await get(otherCookie, '?sourceId=' + shared.id)).json()).plans[0].delegateAuthorized, false,
    'Restoring the user group must not expand an old narrowed delegate')
  for (const key of [ownerKey, readOnlyKey, taskOnlyKey]) {
    const replacing = await openPluginState(dir)
    replacing.forPlugin('external-storage').update(state => { state.cloudBackupPlans.find(item => item.id === otherPlan.id).token = key.token })
    replacing.close()
    assert.equal((await act(otherCookie, viewerAction(true))).status, 403, 'The delegate must belong to the owner and hold both capabilities')
    assert.equal((await (await get(otherCookie, '?sourceId=' + shared.id)).json()).plans[0].delegateAuthorized, false)
  }
  const restoring = await openPluginState(dir)
  restoring.forPlugin('external-storage').update(state => { state.cloudBackupPlans.find(item => item.id === otherPlan.id).token = freshKey.token })
  restoring.close()
  assert.equal((await (await get(otherCookie, '?sourceId=' + shared.id)).json()).plans[0].delegateAuthorized, true)
  assert.equal((await act(otherCookie, viewerAction(true))).status, 200)
  assert.equal((await act(otherCookie, viewerAction(false))).status, 200)
  const changing = await openPluginState(dir)
  changing.forPlugin('external-storage').update(state => { state.overrides.find(item => item.id === shared.id).google.grantId = 'grant-replaced' })
  changing.close()
  assert.equal((await (await get(ownerCookie, '?sourceId=' + shared.id)).json()).plans.every(item => !item.boundToCurrentConnection), true)
  assert.equal((await act(ownerCookie, { id: current.id, sourceId: shared.id, enabled: true, intervalHours: 24 })).status, 403)
  const removal = await openPluginState(dir)
  removal.forPlugin('external-storage').update(state => { state.removed.push(shared.id) })
  removal.close()
  assert.equal((await get(ownerCookie, '?sourceId=' + shared.id)).status, 404)
  const pausedRemoved = await act(otherCookie, viewerAction(false))
  assert.equal(pausedRemoved.status, 200, 'The owner may stop a plan even after its position was removed')
  assert.deepEqual((await pausedRemoved.json()).result, { ok: true })
})
