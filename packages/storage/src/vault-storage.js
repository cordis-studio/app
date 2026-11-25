import { isIdentifier, ServiceError, validateNamespace } from './access.js'

export const vaultStorageVersion = 1

export function createVaultStorageProvider(storage, { namespace = 'plugin:private-vault', getPrincipal } = {}) {
  const scope = validateNamespace(namespace)
  if (!scope.startsWith('plugin:') || typeof storage?.openObjects !== 'function' ||
      (getPrincipal !== undefined && typeof getPrincipal !== 'function')) {
    throw new ServiceError('invalid_input')
  }

  async function invoke(operation) {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'quota_exceeded') {
        throw new ServiceError('capacity', 'The object store is at capacity.')
      }
      throw error
    }
  }

  return Object.freeze({
    version: vaultStorageVersion,
    async open({ ownerId, principal, signal, refreshPrincipal } = {}) {
      async function currentPrincipal() {
        let authenticated
        try {
          authenticated = getPrincipal ? await getPrincipal() : principal
        } catch {
          throw new ServiceError('unavailable')
        }
        if (!isIdentifier(ownerId) || authenticated?.kind !== 'user' || authenticated.id !== ownerId) {
          throw new ServiceError('forbidden')
        }
        return authenticated
      }
      const currentObjects = async () => storage.openObjects(await currentPrincipal(), scope, {
        signal,
        refreshPrincipal: getPrincipal ? currentPrincipal : refreshPrincipal,
      })
      const objects = await currentObjects()
      if (!getPrincipal) {
        return Object.freeze(Object.fromEntries(Object.entries(objects).map(([method, run]) => [
          method, (...args) => invoke(() => run(...args)),
        ])))
      }
      return Object.freeze(Object.fromEntries(Object.keys(objects).map(method => [
        method, (...args) => invoke(async () => (await currentObjects())[method](...args)),
      ])))
    },
  })
}
