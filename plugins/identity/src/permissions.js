export const identityPermissions = Object.freeze({
  subjects: 'identity:subjects:manage',
  groups: 'identity:groups:manage',
  ownKeys: 'identity:keys:self',
  allKeys: 'identity:keys:manage',
})

// The action registry uses one permission name per action. These policy names
// are computed by the provider from the session's explicit group permissions.
export const identityActionPermissions = Object.freeze({
  readSubjects: 'identity:subjects:list',
  readGroups: 'identity:groups:list',
  operateKeys: 'identity:keys:operate',
})

const gateRequirements = new Map([
  [identityActionPermissions.readSubjects, [identityPermissions.subjects, identityPermissions.allKeys]],
  [identityActionPermissions.readGroups, [identityPermissions.subjects, identityPermissions.groups]],
  [identityActionPermissions.operateKeys, [identityPermissions.ownKeys, identityPermissions.allKeys]],
])

export function isIdentityActionPermission(permission) {
  return gateRequirements.has(permission)
}

export function hasIdentityActionPermission(principal, permission) {
  return principal.credential.kind === 'session' &&
    gateRequirements.get(permission)?.some(grant => principal.permissions.includes(grant)) === true
}
