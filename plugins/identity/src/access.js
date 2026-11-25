const permissionName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?::[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/

export function isPermission(value) {
  return typeof value === 'string' && value.length <= 128 && permissionName.test(value)
}

function isId(value) {
  return typeof value === 'string' && value.length > 0
}

function isSubject(value) {
  return (value?.kind === 'user' || value?.kind === 'service') && isId(value.id)
}

function includesPermission(permissions, permission) {
  return isPermission(permission) && Array.isArray(permissions) && permissions.includes(permission)
}

// The principal is resolved by the host for the current request. For API keys,
// its permissions already reflect the intersection with the key's scope.
export function hasPermission(principal, permission) {
  return isSubject(principal) && includesPermission(principal.permissions, permission)
}

// Supply pluginPermissions from the host's plugin registry when an invocation
// has a plugin caller. By default the plugin needs the same capability as the
// principal. An explicit pluginPermission also requires that the list exists.
export function canInvoke(check) {
  if (!hasPermission(check?.principal, check?.permission)) return false
  const { permission, pluginPermission, pluginPermissions } = check
  if (pluginPermission === undefined && pluginPermissions === undefined) return true
  return includesPermission(pluginPermissions, pluginPermission === undefined ? permission : pluginPermission)
}

// Resource ownership and grants come from server-side records. Each grant
// names the exact subject or group and permissions for this resource.
export function authorizeResource(check) {
  if (!canInvoke(check)) return false
  const { principal, permission, resource } = check
  if (!isSubject(resource?.owner)) return false
  if (resource.owner.kind === principal.kind && resource.owner.id === principal.id) return true

  return Array.isArray(resource.grants) && resource.grants.some(grant => {
    if (!isId(grant?.id) || !includesPermission(grant.permissions, permission)) return false
    if (grant.kind === 'group') {
      return Array.isArray(principal.groupIds) && principal.groupIds.includes(grant.id)
    }
    return grant.kind === principal.kind && grant.id === principal.id
  })
}
