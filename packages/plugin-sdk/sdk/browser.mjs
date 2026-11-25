import { useContext, useMemo, useSyncExternalStore } from 'react'
import { readVerifiedActionReference } from '../browser/verification.mjs'
import { VerifiedActionContext } from '../browser/verification-context.mjs'

export function useVerifiedAction(reference) {
  const request = useContext(VerifiedActionContext)
  return useMemo(() => {
    const bound = readVerifiedActionReference(reference)
    if (!bound || !request) return null
    return input => bound.available() ? request(bound.id, input, bound.available) : Promise.resolve(undefined)
  }, [reference, request])
}

export function defineBrowserPlugin(definition) {
  return definition
}

export function useBrowserI18n(scope) {
  const locale = useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot)
  return useMemo(() => ({ ...scope, locale }), [scope, locale])
}
