import { identityActionPermissions, identityPermissions as permissions } from './permissions.js'

const id = { type: 'string', pattern: '^[a-f0-9-]{36}$' }
const username = { type: 'string', minLength: 1, maxLength: 128 }
const password = { type: 'string', minLength: 12, maxLength: 1024 }
const name = { type: 'string', minLength: 1, maxLength: 96 }
const scope = { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 256 }
const groupIds = { type: 'array', items: id, maxItems: 128 }
const kind = { type: 'string', enum: ['user', 'service'] }
const date = { type: 'integer', minimum: 0 }
const nullableDate = { anyOf: [date, { type: 'null' }] }
const disabled = { type: 'boolean' }
const groupDescription = { type: 'string', maxLength: 200 }

function object(properties = {}, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function array(items) {
  return { type: 'array', items }
}

const subjectFields = { id, kind, username, disabled, groupIds, permissions: array(scope.items) }
const subject = object(subjectFields)
const listedSubject = object({ ...subjectFields, lastLoginAt: nullableDate, canDelete: { type: 'boolean' } })
const group = object({ id, name, permissions: scope, description: groupDescription, disabled })
const key = object({ id, name, subjectId: id, permissions: scope, createdAt: date, expiresAt: nullableDate, rotatedAt: nullableDate, revokedAt: nullableDate, disabled })
const issued = object({ key, token: { type: 'string' } })

export function registerIdentityActions(service, store) {
  const catalog = [
    ['list-subjects', 'List identities', 'List users and service identities with effective permissions.', identityActionPermissions.readSubjects,
      object(), object({ subjects: array(listedSubject) }), true, actor => ({ subjects: store.listSubjects(actor) })],
    ['create-subject', 'Create identity', 'Create a user or service identity with group memberships.', permissions.subjects,
      object({ kind, username, password, groupIds }, ['kind', 'username']), subject, false, store.createSubject],
    ['update-subject', 'Update identity', 'Change memberships, account availability, or user password.', permissions.subjects,
      object({ id, groupIds, password, disabled }, ['id']), subject, false, store.updateSubject],
    ['delete-subject', 'Delete account', 'Permanently remove a managed user account and revoke its credentials.', permissions.subjects,
      object({ id }), object({ ok: { const: true } }), false, store.deleteSubject],
    ['list-groups', 'List groups', 'List groups with their explicit permissions.', identityActionPermissions.readGroups,
      object(), object({ groups: array(group) }), true, actor => ({ groups: store.listGroups(actor) })],
    ['create-group', 'Create group', 'Create a group with explicit permissions.', permissions.groups,
      object({ name, permissions: scope, description: groupDescription }, ['name', 'permissions']), group, false, store.createGroup],
    ['update-group', 'Update group', 'Change a group name, description, permissions, or availability.', permissions.groups,
      object({ id, name, permissions: scope, description: groupDescription, disabled }, ['id']), group, false, store.updateGroup],
    ['list-keys', 'List API keys', 'List API key metadata within the session’s management scope.', identityActionPermissions.operateKeys,
      object(), object({ keys: array(key) }), true, actor => ({ keys: store.listKeys(actor) })],
    ['create-key', 'Create API key', 'Issue a scoped key and return the one-time secret.', identityActionPermissions.operateKeys,
      object({ name, subjectId: id, permissions: scope, expiresInDays: { type: 'integer', enum: [0, 7, 30, 90] } },
        ['name', 'permissions']), issued, false, store.createKey],
    ['rotate-key', 'Rotate API key', 'Replace the secret and optionally narrow the key’s scope.', identityActionPermissions.operateKeys,
      object({ id, permissions: scope }, ['id']), issued, false, store.rotateKey],
    ['revoke-key', 'Revoke API key', 'Stop accepting an API key.', identityActionPermissions.operateKeys,
      object({ id }), key, false, store.revokeKey],
  ]

  for (const [action, title, description, permission, inputSchema, outputSchema, readOnly, handler] of catalog) {
    service.register(action, { title, description, permission, inputSchema, outputSchema, readOnly, exposeToAi: false },
      ({ input, principal }) => handler(principal, input))
  }
}
