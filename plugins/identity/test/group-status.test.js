import { removeSessionOriginIfPresent, restoreLegacyPlatformKeys } from './fixtures/legacy-platform-db.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import Ajv from 'ajv'
import { registerIdentityActions } from '../src/actions.js'
import { identityPermissions } from '../src/permissions.js'
import { openIdentityStore } from '../src/store.js'

const password = 'fixture group password'
const read = 'files:read'
const write = 'files:write'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-group-status-'))
  const databasePath = join(directory, 'identity.sqlite')
  const stores = []
  t.after(async () => {
    stores.forEach(store => store.close())
    await rm(directory, { recursive: true, force: true })
  })
  const open = () => {
    const store = openIdentityStore({ databasePath })
    stores.push(store)
    return store
  }
  const store = open()
  const initial = await store.bootstrapAdministrator({ username: 'admin', password, permissions: [read, write] })
  const session = await store.login({ username: 'admin', password })
  return { databasePath, open, store, initial, admin: session.principal, session }
}

test('group metadata supports partial edits and the public action contracts', async t => {
  const { store, admin } = await fixture(t)
  const group = store.createGroup(admin, { name: 'Fixture group', permissions: [read], description: '  示例简介  ' })
  assert.deepEqual({ description: group.description, disabled: group.disabled }, { description: '示例简介', disabled: false })
  assert.equal(store.updateGroup(admin, { id: group.id, description: '新说明' }).description, '新说明')
  assert.equal(store.updateGroup(admin, { id: group.id, disabled: true }).disabled, true)
  assert.equal(store.listGroups(admin).find(entry => entry.id === group.id).description, '新说明')
  assert.throws(() => store.updateGroup(admin, { id: group.id, description: '中'.repeat(201) }), { code: 'invalid_input' })
  assert.throws(() => store.updateGroup(admin, { id: group.id, disabled: 'true' }), { code: 'invalid_input' })
  assert.throws(() => store.createGroup(admin, { name: 'Invalid', permissions: [], description: null }), { code: 'invalid_input' })

  const entries = new Map()
  registerIdentityActions({ register: (id, spec, handler) => entries.set(id, { spec, handler }) }, store)
  const ajv = new Ajv({ strict: false })
  const create = entries.get('create-group')
  const update = entries.get('update-group')
  assert.equal(ajv.validate(create.spec.inputSchema, { name: 'No description', permissions: [] }), true)
  assert.equal(ajv.validate(update.spec.inputSchema, { id: group.id, description: '' }), true)
  assert.equal(ajv.validate(update.spec.inputSchema, { id: group.id, disabled: false }), true)
  const created = await create.handler({ principal: admin, input: { name: 'No description', permissions: [] } })
  assert.equal(created.description, '')
  assert.equal(ajv.validate(create.spec.outputSchema, created), true)
})

test('suspension refreshes sessions, service keys and group grants across connections without widening keys', async t => {
  const { store, open, admin } = await fixture(t)
  const readers = store.createGroup(admin, { name: 'Readers', permissions: [read, write] })
  const user = await store.createSubject(admin, { kind: 'user', username: 'reader', password, groupIds: [readers.id] })
  const service = await store.createSubject(admin, { kind: 'service', username: 'worker', groupIds: [readers.id] })
  const userSession = await store.login({ username: 'reader', password })
  const userKey = store.createKey(admin, { subjectId: user.id, name: 'Read only', permissions: [read] })
  const serviceKey = store.createKey(admin, { subjectId: service.id, name: 'Write only', permissions: [write] })
  const second = open()
  const otherSession = second.resolveSession(userSession.token)
  const otherKey = second.resolveApiKey(userKey.token)
  assert.deepEqual(otherKey.permissions, [read])
  assert.deepEqual(otherKey.groupIds, [readers.id])

  store.updateGroup(admin, { id: readers.id, disabled: true })
  assert.deepEqual(second.refreshPrincipal(otherSession).permissions, [])
  assert.deepEqual(second.refreshPrincipal(otherSession).groupIds, [])
  assert.deepEqual(second.refreshPrincipal(otherKey).permissions, [])
  assert.deepEqual(second.refreshPrincipal(otherKey).groupIds, [])
  assert.deepEqual(second.resolveApiKey(serviceKey.token).permissions, [])
  assert.deepEqual(second.readGroupIds(user.id), [])
  assert.deepEqual(store.listSubjects(admin).find(entry => entry.id === user.id).groupIds, [readers.id])
  const issuedWhileDisabled = store.createKey(admin, { subjectId: user.id, name: 'No grants', permissions: [] })

  store.updateGroup(admin, { id: readers.id, disabled: false })
  assert.deepEqual(second.refreshPrincipal(otherSession).permissions, [read, write])
  assert.deepEqual(second.resolveApiKey(userKey.token).permissions, [read])
  assert.deepEqual(second.resolveApiKey(serviceKey.token).permissions, [write])
  assert.deepEqual(second.resolveApiKey(issuedWhileDisabled.token).permissions, [])
  assert.deepEqual(second.resolveApiKey(issuedWhileDisabled.token).groupIds, [])
  assert.deepEqual(second.readGroupIds(user.id), [readers.id])

  store.updateGroup(admin, { id: readers.id, disabled: true })
  store.updateGroup(admin, { id: readers.id, permissions: [write] })
  store.updateGroup(admin, { id: readers.id, permissions: [read, write] })
  store.updateGroup(admin, { id: readers.id, disabled: false })
  assert.deepEqual(second.resolveApiKey(userKey.token).permissions, [], 'explicit removal permanently narrows the key')
})

test('suspension preserves last administrator and does not let limited managers edit dormant privileged users', async t => {
  const { store, initial, admin } = await fixture(t)
  assert.throws(() => store.updateGroup(admin, { id: initial.groupIds[0], disabled: true }), { code: 'last_admin' })
  assert.equal(store.listGroups(admin).find(group => group.id === initial.groupIds[0]).disabled, false)
  assert.ok(store.refreshPrincipal(admin).permissions.includes(identityPermissions.groups))

  const privileged = store.createGroup(admin, { name: 'Privileged', permissions: [write] })
  const operators = store.createGroup(admin, { name: 'Operators', permissions: [identityPermissions.subjects] })
  const target = await store.createSubject(admin, { kind: 'user', username: 'target', password, groupIds: [privileged.id] })
  await store.createSubject(admin, { kind: 'user', username: 'operator', password, groupIds: [operators.id] })
  const operator = (await store.login({ username: 'operator', password })).principal
  store.updateGroup(admin, { id: privileged.id, disabled: true })
  assert.equal(store.listSubjects(operator).find(entry => entry.id === target.id).canDelete, false)
  await assert.rejects(store.updateSubject(operator, { id: target.id, disabled: true }), { code: 'scope_exceeds_authority' })
  assert.throws(() => store.deleteSubject(operator, { id: target.id }), { code: 'scope_exceeds_authority' })
})

test('version-eight databases migrate group metadata without losing memberships or credentials', async t => {
  const { databasePath, store, open, admin, session } = await fixture(t)
  const group = store.createGroup(admin, { name: 'Legacy group', permissions: [read] })
  const user = await store.createSubject(admin, { kind: 'service', username: 'legacy-service', groupIds: [group.id] })
  const key = store.createKey(admin, { name: 'Legacy key', subjectId: user.id, permissions: [read] })
  store.close()
  const legacy = new DatabaseSync(databasePath)
  restoreLegacyPlatformKeys(legacy)
  removeSessionOriginIfPresent(legacy)
  legacy.exec('ALTER TABLE groups DROP COLUMN description; ALTER TABLE groups DROP COLUMN disabled; PRAGMA user_version = 8;')
  legacy.close()
  const migrated = open()
  const actor = migrated.resolveSession(session.token)
  assert.deepEqual(migrated.listGroups(actor).find(item => item.id === group.id),
    { id: group.id, name: group.name, permissions: [read], description: '', disabled: false })
  assert.deepEqual(migrated.resolveApiKey(key.token).permissions, [read])
  assert.deepEqual(migrated.readGroupIds(user.id), [group.id])
})
