import { isAbsolute } from 'node:path'
import { hasPermission, isPermission } from './access.js'
import { registerIdentityActions } from './actions.js'
import { createIdentityRoutes, createRequestAuthenticator } from './http.js'
import { createOriginPolicy } from './origins.js'
import { hasIdentityActionPermission, isIdentityActionPermission } from './permissions.js'
import { openIdentityStore } from './store.js'
import { createOidcService } from './oidc.js'
import { createPasskeyService } from './passkeys.js'
import { createActionVerification } from './verification.js'

export { authorizeResource, canInvoke, hasPermission, isPermission } from './access.js'
export { IdentityError } from './errors.js'
export { identityPermissions } from './permissions.js'
export { openIdentityStore } from './store.js'

const options = new Set(['databasePath', 'origin', 'origins', 'passkeyOrigins', 'oidcOrigins', 'resolveRequestOrigin', 'allowLegacyLoopbackOrigin', 'respond', 'sessionTtlMs', 'onGroupLookup', 'onNoticeAccess', 'onSubjectEligibility', 'onLockedSession', 'onBackupDelegation', 'oidcProviders'])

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
      if (config.onBackupDelegation !== undefined && typeof config.onBackupDelegation !== 'function') {
        return issue('Identity requires a host callback for backup delegation')
      }
      try {
        createOriginPolicy(config)
      } catch {
        return issue('Identity requires valid browser origins and a trusted origin resolver')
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

    const originPolicy = createOriginPolicy(config)
    const authenticationServices = new Map(originPolicy.origins.map(origin => [origin, {
      passkeys: store.useAuthentication(createPasskeyService, { origin, allowPasskeys: originPolicy.passkeyAllowed(origin) }),
      oidc: store.useAuthentication(createOidcService, { origin,
        providers: originPolicy.oidcAllowed(origin) ? config.oidcProviders : [] }),
    }]))
    const servicesForOrigin = origin => authenticationServices.get(origin)
    ctx.effect(() => () => {
      for (const { passkeys, oidc } of authenticationServices.values()) { passkeys.close(); oidc.close() }
    }, 'clear pending sign-in flows')
    const verification = createActionVerification({ sessionBinding: store.sessionBinding })
    const resolve = createRequestAuthenticator(store, { originPolicy })
    const authenticate = ({ request }) => resolve(request)
    const authorize = ({ request, permission, principal }) => {
      if (!isPermission(permission)) return false
      const origin = originPolicy.resolve(request)
      if (!origin) return false
      const actor = principal === undefined ? resolve(request) : store.refreshPrincipal(principal)
      if (!actor) return false
      if (principal !== undefined && (!sameEntries(principal.permissions, actor.permissions) ||
          !sameEntries(principal.groupIds, actor.groupIds))) return false
      if (actor.credential.kind === 'session') {
        if (!store.sessionMatchesOrigin(actor, origin)) return false
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request?.method) &&
            (request?.headers?.origin !== origin ||
             (request.headersDistinct && request.headersDistinct.origin?.length !== 1))) return false
      }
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
      createIdentityRoutes(store, { originPolicy, servicesForOrigin, verification })) {
      const options = body === 'json' ? { ...access, method, body, maxBodyBytes } : { ...access, method }
      ctx.platformRoutes.register(path, options, async (request, { principal, input, params, trustedOrigin }) => {
        const bound = originPolicy.resolve(request)
        if (!bound || (originPolicy.requiresContext && trustedOrigin !== bound)) {
          return config.respond(403, { error: 'origin_forbidden' })
        }
        const result = await handle({ request, principal, input, params })
        return config.respond(result.status, result.body, result.headers)
      })
    }
    registerIdentityActions(ctx.platformActions, store)
  },
}
