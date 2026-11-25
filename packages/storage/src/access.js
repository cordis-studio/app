const identifier = /^[a-z0-9][a-z0-9._-]{0,127}$/
const namespacePattern = /^(user|plugin|service):([a-z0-9][a-z0-9._-]{0,127})$/

const messages = {
  unauthenticated: 'An authenticated principal is required.',
  forbidden: 'The required capability is missing.',
  invalid_input: 'The input is invalid.',
  not_found: 'The resource does not exist.',
  conflict: 'The operation conflicts with the current state.',
  quota_exceeded: 'The storage quota would be exceeded.',
  transfer_limit_exceeded: 'The transfer contains too many entries.',
  size_mismatch: 'The stream size differs from the declared size.',
  unavailable: 'The service is unavailable.',
  io_error: 'The storage operation failed.',
  aborted: 'The operation was aborted.',
}

export class ServiceError extends Error {
  constructor(code, message = Object.hasOwn(messages, code) ? messages[code] : 'The operation failed.') {
    super(message)
    this.name = 'ServiceError'
    this.code = code
  }
}

export function isIdentifier(value) {
  return typeof value === 'string' && identifier.exec(value)?.[0] === value
}

export function validateNamespace(value) {
  if (typeof value !== 'string' || namespacePattern.exec(value)?.[0] !== value) {
    throw new ServiceError('invalid_input')
  }
  return value
}

function hasPermission(permissions, value) {
  if (Array.isArray(permissions)) return permissions.includes(value)
  if (permissions instanceof Set) return permissions.has(value)
  return false
}

export function authorize(principal, namespace, capability) {
  if (!isIdentifier(principal?.id) || !['user', 'service'].includes(principal.kind)) {
    throw new ServiceError('unauthenticated')
  }

  const scope = validateNamespace(namespace)
  const exact = `${capability}:${scope}`
  const ownsScope = scope === `${principal.kind}:${principal.id}`
  if (!hasPermission(principal.permissions, exact) &&
      !(ownsScope && hasPermission(principal.permissions, capability))) {
    throw new ServiceError('forbidden')
  }
  if (principal.plugin !== undefined &&
      (!isIdentifier(principal.plugin?.id) || !hasPermission(principal.plugin.permissions, exact))) {
    throw new ServiceError('forbidden')
  }
  return scope
}
