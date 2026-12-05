import { isAbsolute } from 'node:path'
import { hasPermission, isPermission } from './access.js'
import { registerIdentityActions } from './actions.js'
import { createIdentityRoutes, createRequestAuthenticator, sessionCookieName } from './http.js'
import { hasIdentityActionPermission, isIdentityActionPermission } from './permissions.js'
import { openIdentityStore } from './store.js'
import { createOidcService } from './oidc.js'
import { createPasskeyService } from './passkeys.js'
import { createActionVerification } from './verification.js'

export { authorizeResource, canInvoke, hasPermission, isPermission } from './access.js'
export { IdentityError } from './errors.js'
export { identityPermissions } from './permissions.js'
export { openIdentityStore } from './store.js'

const options = new Set(['databasePath', 'origin', 'respond', 'sessionTtlMs', 'onGroupLookup', 'onNoticeAccess', 'onSubjectEligibility', 'onLockedSession', 'onLockedApiKey', 'onBackupDelegation', 'oidcProviders'])
const virtualGalleryPermission = 'media:virtual:session'
const virtualGalleryRoutes = new Set([
  '/v1/plugins/media/shared-photo-sources', '/v1/plugins/media/shared-photo-directories',
  '/v1/plugins/media/shared-photos', '/v1/plugins/media/shared-photo-content', '/v1/plugins/media/shared-photo-thumbnail',
])

// This is only an authentication gate for the restricted media routes.
// Those handlers must still authorize the exact virtual root and current group.
function mayEnterVirtualGallery(request, principal, pluginId) {
  if (pluginId !== 'media' || principal?.kind !== 'user' || principal.credential?.kind !== 'session' || request?.method !== 'GET') return false
  try { return virtualGalleryRoutes.has(new URL(request.url, 'http://localhost').pathname) } catch { return false }
}

function sameEntries(first, second) {
  return first.length === second.length && first.every((entry, i) => entry === second[i])
}
const Config = {
  '~standard': {
    version: 1,
    vendor: 'personal-platform',
    validate(config) {
      const issue = message => ({ issues: [{ message }] })
      if (!config || typeof config !== 'object' || Array.isArray(config) ||
          Object.keys(config).some(key => !options.has(key))) return issue('Invalid identity plugin options')
      if (typeof config.databasePath !== 'string' || !isAbsolute(config.databasePath)) {
        return issue('Identity requires an absolute databasePath')
      }
      if (typeof config.respond !== 'function') return issue('Identity requires the host HTTP response adapter')
      if (config.onGroupLookup !== undefined && typeof config.onGroupLookup !== 'function') {
        return issue('Identity requires a host callback for group lookup')
      }
      if (config.onNoticeAccess !== undefined && typeof config.onNoticeAccess !== 'function') {
        return issue('Identity requires a host callback for notice access')
      }
      if (config.onSubjectEligibility !== undefined && typeof config.onSubjectEligibility !== 'function') {
        return issue('Identity requires a host callback for subject eligibility')
      }
      if (config.onLockedSession !== undefined && typeof config.onLockedSession !== 'function') {
        return issue('Identity requires a host callback for locked session publication')
      }
      if (config.onLockedApiKey !== undefined && typeof config.onLockedApiKey !== 'function') {
        return issue('Identity requires a host callback for locked API key publication')
      }
      if (config.onBackupDelegation !== undefined && typeof config.onBackupDelegation !== 'function') {
        return issue('Identity requires a host callback for backup delegation')
      }
      try {
        sessionCookieName(config.origin)
      } catch {
        return issue('Identity requires a browser origin (HTTPS or loopback HTTP)')
      }
      return { value: config }
    },
  },
}

export default {
  name: 'identity',
  inject: ['platformRoutes', 'platformActions'],
  Config,
  apply(ctx, config) {
    const store = openIdentityStore(config)
    ctx.effect(() => () => store.close(), 'close identity store')
    if (config.onGroupLookup) ctx.effect(() => {
      config.onGroupLookup(store.readGroupIds)
      return () => config.onGroupLookup(undefined)
    }, 'bind the host group lookup')
    if (config.onNoticeAccess) ctx.effect(() => {
      config.onNoticeAccess(store.canReceiveNotice)
      return () => config.onNoticeAccess(undefined)
    }, 'bind the host notice access lookup')
    if (config.onSubjectEligibility) ctx.effect(() => {
      config.onSubjectEligibility(store.canViewEligibleSubject)
      return () => config.onSubjectEligibility(undefined)
    }, 'bind the host subject eligibility check')
    if (config.onLockedSession) ctx.effect(() => {
      config.onLockedSession(store.acquireLockedSession)
      return () => config.onLockedSession(undefined)
    }, 'bind the host locked session publication')
    if (config.onLockedApiKey) ctx.effect(() => {
      config.onLockedApiKey(store.acquireLockedApiKey)
      return () => config.onLockedApiKey(undefined)
    }, 'bind the host locked API key publication')
    if (config.onBackupDelegation) ctx.effect(() => {
      // Only the host passes this narrow adapter to its backup scheduler.
      // The stored key is scoped to the owner's read and task capabilities;
      // identity rechecks the key and current groups on every use.
      config.onBackupDelegation(Object.freeze({
        create: (principal, name) => store.createKey(principal, { name, permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true }),
        resolve: token => store.resolveApiKey(token),
        revoke: (principal, id) => store.revokeKey(principal, { id }, { selfOnly: true }),
      }))
      return () => config.onBackupDelegation(undefined)
    }, 'bind the backup delegation service')

    const origin = new URL(config.origin).origin
    const passkeys = store.useAuthentication(createPasskeyService, { origin })
    const oidc = store.useAuthentication(createOidcService, { origin, providers: config.oidcProviders })
    ctx.effect(() => () => { passkeys.close(); oidc.close() }, 'clear pending sign-in flows')
    const verification = createActionVerification({ sessionBinding: store.sessionBinding })
    const resolve = createRequestAuthenticator(store, config)
    const authenticate = ({ request }) => resolve(request)
    const authorize = ({ request, permission, principal, pluginId }) => {
      if (!isPermission(permission)) return false
      const actor = principal === undefined ? resolve(request) : store.refreshPrincipal(principal)
      if (!actor) return false
      if (principal !== undefined && (!sameEntries(principal.permissions, actor.permissions) ||
          !sameEntries(principal.groupIds, actor.groupIds))) return false
      if (actor.credential.kind === 'session' && !['GET', 'HEAD', 'OPTIONS'].includes(request?.method) &&
          request?.headers?.origin !== origin) return false
      if (permission === virtualGalleryPermission) return mayEnterVirtualGallery(request, actor, pluginId)
      return isIdentityActionPermission(permission)
        ? hasIdentityActionPermission(actor, permission)
        : hasPermission(actor, permission)
    }
    ctx.provide('platformCredentials', store.credentialCenter)
    ctx.provide('platformAuthenticate', authenticate)
    ctx.provide('platformAuthorize', authorize)
    ctx.provide('platformRefreshPrincipal', store.refreshPrincipal)
    ctx.provide('platformBeginKeyUsage', store.beginKeyUsage)
    ctx.provide('platformActionVerification', Object.freeze({ begin: verification.begin, consume: verification.consume }))

    for (const { method, path, body, access, handle, maxBodyBytes = 8192 } of
      createIdentityRoutes(store, { ...config, passkeys, oidc, verification })) {
      const options = body === 'json' ? { ...access, method, body, maxBodyBytes } : { ...access, method }
      ctx.platformRoutes.register(path, options, async (request, { principal, input, params }) => {
        const result = await handle({ request, principal, input, params })
        return config.respond(result.status, result.body, result.headers)
      })
    }
    registerIdentityActions(ctx.platformActions, store)
  },
}
