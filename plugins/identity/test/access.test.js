import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authorizeResource, canInvoke, hasPermission, isPermission } from '../src/access.js'

const read = 'storage:objects:read'
const write = 'storage:objects:write'
const user = { kind: 'user', id: 'subject-1', permissions: [read], groupIds: ['design', 'support'] }
const service = { kind: 'service', id: user.id, permissions: [read] }
const owner = { kind: 'user', id: user.id }

test('accepts explicit lowercase capability names and rejects wildcard or malformed names', () => {
  for (const permission of ['example:read', 'identity:subjects:manage', 'docker:container-list:read']) {
    assert.equal(isPermission(permission), true, permission)
  }
  for (const permission of [null, 5, '', 'read', 'storage:*', 'Storage:read', 'a::b', 'a:b--c', 'a:-b', 'a:b\n', ' a:b', `a:${'b'.repeat(127)}`]) {
    assert.equal(isPermission(permission), false, String(permission))
  }
})

test('requires an authenticated subject and matches capability names exactly', () => {
  assert.equal(hasPermission(user, read), true)
  assert.equal(hasPermission(service, read), true)
  assert.equal(hasPermission(user, write), false)
  assert.equal(hasPermission(null, read), false)
  assert.equal(hasPermission({ ...user, kind: 'group' }, read), false)
  assert.equal(hasPermission({ ...user, id: '' }, read), false)
  assert.equal(hasPermission({ ...user, permissions: read }, read), false)
  assert.equal(hasPermission({ ...user, permissions: ['storage:objects:*'] }, read), false)
})

test('requires the principal and plugin capabilities independently', () => {
  const check = { principal: user, permission: read }
  const pluginPermission = 'plugin:files:access'
  assert.equal(canInvoke(check), true)
  assert.equal(canInvoke({ ...check, pluginPermissions: [read] }), true)
  assert.equal(canInvoke({ ...check, pluginPermissions: [] }), false)
  assert.equal(canInvoke({ ...check, pluginPermission }), false)
  assert.equal(canInvoke({ ...check, pluginPermission, pluginPermissions: [pluginPermission] }), true)
  assert.equal(canInvoke({ ...check, pluginPermission, pluginPermissions: [read] }), false)
  assert.equal(canInvoke({ ...check, permission: write, pluginPermission, pluginPermissions: [pluginPermission] }), false)
})

test('ownership requires the exact subject kind and capability', () => {
  const check = { principal: user, permission: read, resource: { owner } }
  assert.equal(authorizeResource(check), true)
  assert.equal(authorizeResource({ ...check, principal: service }), false)
  assert.equal(authorizeResource({ ...check, permission: write }), false)
  assert.equal(authorizeResource({ ...check, pluginPermission: 'plugin:files:access' }), false)
  assert.equal(authorizeResource({ ...check, resource: { owner: { ...owner, id: 'unrelated' } } }), false)
})

test('explicit grants authorize only their exact subjects, groups and actions', () => {
  const resource = {
    owner: { kind: 'service', id: 'owner-service' },
    grants: [
      { kind: 'service', id: service.id, permissions: [write] },
      { kind: 'group', id: 'support', permissions: [read] },
    ],
  }
  const check = { principal: user, permission: read, resource }
  assert.equal(authorizeResource(check), true)
  assert.equal(authorizeResource({ ...check, principal: { ...user, groupIds: ['design'] } }), false)
  assert.equal(authorizeResource({ ...check, principal: { ...user, permissions: [] } }), false)
  assert.equal(authorizeResource({ ...check, principal: { ...user, permissions: [write] }, permission: write }), false)
  assert.equal(authorizeResource({ ...check, principal: service }), false)
  assert.equal(authorizeResource({ ...check, principal: { ...service, permissions: [write] }, permission: write }), true)
})

test('unshared and malformed records fail closed even for identity administrators', () => {
  const principal = { ...user, permissions: [read, 'identity:subjects:manage'] }
  const grant = { kind: 'user', id: user.id, permissions: [read] }
  const check = { principal, permission: read }
  assert.equal(authorizeResource({ ...check, resource: { grants: [grant] } }), false)
  const resource = {
    owner: { kind: 'user', id: 'subject-2' },
    grants: [null, { ...grant, permissions: ['storage:objects:*'] }],
  }
  assert.equal(authorizeResource({ ...check, resource }), false)
  assert.equal(authorizeResource({ ...check, resource: { ...resource, grants: [grant] } }), true)
})
