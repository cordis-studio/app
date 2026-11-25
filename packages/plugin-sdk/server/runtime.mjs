import { FiberState } from 'cordis'
import { assertServiceRequirements, validateManifest } from '../sdk/manifest.mjs'
import { defineServerPlugin } from './definition.mjs'

export { defineServerPlugin }

const routeSegment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const parameterSegment = /^:[a-z][a-zA-Z0-9]*$/
const credentialIssuers = new Set(['model-services', 'proxy-services'])
const reservedCredentialIssuers = new Set([...credentialIssuers, 'identity', 'platform', 'cordiss'])
const credentialProviderPermission = 'credentials:provider'
const credentialTypeName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const credentialProviderRoutes = new WeakMap()
const credentialMethods = [
  'get', 'list', 'subject', 'group', 'resolve', 'issue', 'issueBatch', 'adoptLegacy',
  'rotate', 'rotateBatch', 'revoke', 'revokeBatch', 'rename', 'setDisabled', 'reveal',
]
const credentialUsageMethods = ['recordUsage', 'usage']

export function isCredentialProviderRoute(handler, id, type) {
  const provider = credentialProviderRoutes.get(handler)
  return provider !== undefined && provider.id === id && (type === undefined || provider.types.get(type)?.() === true)
}

function serviceKey(name, version) {
  return `cordiss.sdk.service:${name}@${version}`
}

function checkRouteAccess(access, permissions) {
  if (access?.public === true && access.permission === undefined) return { public: true }

  const permission = access?.permission
  if ((access?.public !== undefined && access.public !== false) || typeof permission !== 'string') {
    throw new TypeError('Server route requires exactly one public or permission access rule')
  }
  if (!permissions.has(permission)) {
    throw new Error(`Server route permission is outside the plugin manifest grants: ${permission}`)
  }
  return { permission }
}

function scopedCredentials(host, ctx, id, assertSetup, registeredTypes) {
  const getProvider = () => host.context.get('platformCredentials', false)
  const provider = getProvider()
  const scoped = registeredTypes ? provider?.forPlugin?.(id, { approved: true }) : provider?.forPlugin?.(id)
  let active = true

  function unavailable() {
    return Object.assign(new Error('Platform credentials are unavailable'), { code: 'credentials_unavailable', status: 503 })
  }

  function assertAvailable() {
    if (!active || scoped?.version !== 1 || getProvider() !== provider) throw unavailable()
    ctx.fiber.assertActive()
  }

  assertAvailable()
  ctx.effect(() => () => { active = false }, 'release plugin credentials')
  const isActive = () => active && ctx.fiber.state === FiberState.ACTIVE && getProvider() === provider
  const methods = [...credentialMethods, ...credentialUsageMethods.filter(method => typeof scoped[method] === 'function')]
  const credentials = { version: 1 }
  for (const method of methods) {
    credentials[method] = (...args) => {
      assertAvailable()
      if (typeof scoped[method] !== 'function') throw unavailable()
      return scoped[method](...args)
    }
  }
  if (registeredTypes) {
    credentials.registerType = (localName, options) => {
      assertSetup()
      if (typeof localName !== 'string' || localName.length > 63 || !credentialTypeName.test(localName)) {
        throw new TypeError('Invalid credential type name')
      }
      const type = `${id}.${localName}`
      if (registeredTypes.has(type)) throw new Error(`Credential type is already registered: ${type}`)
      ctx.effect(() => {
        assertAvailable()
        if (typeof scoped.registerType !== 'function') throw unavailable()
        const unregister = scoped.registerType(localName, options, isActive)
        if (typeof unregister !== 'function') throw new TypeError('Credential type requires a cleanup function')
        registeredTypes.set(type, isActive)
        return () => {
          registeredTypes.delete(type)
          return unregister()
        }
      }, 'register credential type')
      return type
    }
  }
  credentials.registerPersonal = (type, callbacks) => {
    assertSetup()
    if (registeredTypes && !registeredTypes.has(type)) throw new Error('Personal credentials require an owned credential type')
    ctx.effect(() => {
      assertAvailable()
      if (typeof scoped.registerPersonal !== 'function') throw unavailable()
      const unregister = scoped.registerPersonal(type, callbacks, isActive)
      if (typeof unregister !== 'function') throw new TypeError('Personal credentials require a cleanup function')
      return unregister
    }, 'register personal credentials')
  }
  return Object.freeze(credentials)
}

export async function mountServerPlugin(host, rawManifest, definition, { config, grants = [], credentials: credentialsVersion } = {}) {
  const manifest = validateManifest(rawManifest)
  const { id, Config, actions, setup } = defineServerPlugin(definition)
  if (manifest.id !== id || !manifest.entries.backend) {
    throw new Error(`Server definition ${id} does not match the backend entry for ${manifest.id}`)
  }
  if (credentialsVersion !== undefined && (credentialsVersion !== 1 || !credentialIssuers.has(id))) {
    throw new Error(`Platform credentials cannot be granted to plugin ${id}`)
  }

  if (typeof grants === 'string' || typeof grants?.[Symbol.iterator] !== 'function') {
    throw new TypeError('Server plugin grants must be a collection of permissions')
  }
  const hostGrants = new Set(grants)
  const permissions = new Set(manifest.permissions)
  for (const permission of permissions) {
    if (!hostGrants.has(permission)) {
      throw new Error(`Plugin ${id} is missing host grant: ${permission}`)
    }
  }
  const credentialProvider = !reservedCredentialIssuers.has(id) && permissions.has(credentialProviderPermission) &&
    hostGrants.has(credentialProviderPermission)

  const required = Object.entries(manifest.requires)
  const available = Object.fromEntries(required.filter(([name, version]) => {
    return host.context.get(serviceKey(name, version)) !== undefined
  }))
  assertServiceRequirements(manifest, available)
  if (actions && typeof host.context.get('platformActions')?.register !== 'function') {
    throw new Error(`Plugin ${id} requires platformActions`)
  }

  const inject = ['platformRoutes', ...required.map(([name, version]) => serviceKey(name, version))]
  if (actions) inject.push('platformActions')

  return host.mountPlugin(id, {
    name: id,
    Config,
    inject,
    async apply(ctx, resolvedConfig) {
      let registering = true
      const published = new Set()

      function assertSetup() {
        if (!registering) throw new Error(`Server setup has ended for plugin ${id}`)
        ctx.fiber.assertActive()
      }

      const platformActions = actions ? Object.freeze({
        register(name, registration, handler) {
          assertSetup()
          const metadata = { ...registration, exposeToAi: registration?.exposeToAi ?? false }
          if (!permissions.has(metadata.permission)) {
            throw new Error(`Server action permission is outside the plugin manifest grants: ${metadata.permission}`)
          }
          if (metadata.verification === true && !permissions.has('identity:verify')) {
            throw new Error(`Server action verification requires the identity:verify host grant: ${id}`)
          }
          ctx.platformActions.register(name, metadata, handler)
        },
      }) : undefined

      // The host may offer encrypted, plugin-scoped state. It is optional so
      // existing packages remain loadable on hosts without this capability.
      const state = host.pluginState?.forPlugin(id)
      const revisionMethods = [state?.revision, state?.readWithRevision]
      const hasRevision = revisionMethods.some(method => method !== undefined)
      if (hasRevision && !revisionMethods.every(method => typeof method === 'function')) {
        throw new TypeError('Incomplete plugin state revision capability')
      }
      const pluginState = state ? Object.freeze({
        read() { ctx.fiber.assertActive(); return state.read() },
        update(fn) { ctx.fiber.assertActive(); return state.update(fn) },
        ...(hasRevision && {
          revision() { ctx.fiber.assertActive(); return state.revision() },
          readWithRevision() { ctx.fiber.assertActive(); return state.readWithRevision() },
        }),
      }) : undefined
      const noticeService = permissions.has('notifications:send') ? host.inbox?.forPlugin(id) : undefined
      if (permissions.has('notifications:send') && !noticeService) throw new Error(`Plugin ${id} requires platform notifications`)
      const notifications = noticeService ? Object.freeze({
        send(input) { ctx.fiber.assertActive(); return noticeService.send(input) },
      }) : undefined
      const registeredCredentialTypes = credentialProvider ? new Map() : undefined
      const credentials = credentialsVersion === 1 || credentialProvider
        ? scopedCredentials(host, ctx, id, assertSetup, registeredCredentialTypes) : undefined

      const scope = Object.freeze({
        pluginId: id,
        platformActions,
        pluginState,
        notifications,
        ...(credentials && { credentials }),
        respond: typeof host.respond === 'function' ? (status, body, headers = {}) => {
          const safeHeaders = Object.create(null)
          for (const [name, value] of Object.entries(headers)) {
            const key = name.toLowerCase()
            if (!['content-type', 'www-authenticate', 'retry-after', 'content-length', 'content-range', 'accept-ranges'].includes(key) ||
                typeof value !== 'string' || /[\r\n]/.test(value) ||
                (key === 'content-length' && !/^\d{1,16}$/.test(value)) ||
                (key === 'content-range' && !/^bytes (?:\d+-\d+\/(?:\d+|\*)|\*\/\d+)$/.test(value)) ||
                (key === 'accept-ranges' && !/^(?:bytes|none)$/.test(value))) throw new TypeError('Unsafe response header')
            safeHeaders[name] = value
          }
          return host.respond(status, body, safeHeaders)
        } : undefined,
        route(relativePath, options, handler) {
          assertSetup()
          if (typeof relativePath !== 'string' || relativePath.trim() !== relativePath ||
              !relativePath.split('/').every(segment => routeSegment.test(segment) || parameterSegment.test(segment))) {
            throw new Error('Plugin routes require a relative path inside their plugin namespace')
          }
          const { method, body, maxBodyBytes, bearer, apiKeyHeader, googleApiKeyHeader, requireHttps, allowLoopbackHttp } = options ?? {}
          let routeHandler = handler
          if (credentialProvider && typeof handler === 'function') {
            routeHandler = (request, context) => handler(request, context)
            credentialProviderRoutes.set(routeHandler, { id, types: registeredCredentialTypes })
          }
          ctx.platformRoutes.register(relativePath, { ...checkRouteAccess(options, permissions),
            ...(method !== undefined && { method }), ...(body !== undefined && { body }),
            ...(maxBodyBytes !== undefined && { maxBodyBytes }), ...(bearer !== undefined && { bearer }),
            ...(apiKeyHeader !== undefined && { apiKeyHeader }),
            ...(googleApiKeyHeader !== undefined && { googleApiKeyHeader }),
            ...(requireHttps !== undefined && { requireHttps }),
            ...(allowLoopbackHttp !== undefined && { allowLoopbackHttp }),
          }, routeHandler)
        },
        effect(factory, label) {
          assertSetup()
          const dispose = ctx.effect(() => {
            const cleanup = factory()
            if (typeof cleanup !== 'function') throw new TypeError('Server effect requires a cleanup function')
            return cleanup
          }, label)
          return () => dispose()
        },
        service(name) {
          assertSetup()
          if (!Object.hasOwn(manifest.requires, name)) {
            throw new Error(`Server service was not declared in requires: ${name}`)
          }
          // Read the committed Cordis injection for this activation.
          return ctx[serviceKey(name, manifest.requires[name])]
        },
        provide(name, value) {
          assertSetup()
          if (!Object.hasOwn(manifest.provides, name)) {
            throw new Error(`Server service was not declared in provides: ${name}`)
          }
          if (value === undefined) throw new TypeError(`Server service requires a value: ${name}`)
          ctx.provide(serviceKey(name, manifest.provides[name]), value)
          published.add(name)
        },
      })

      let cleanup
      try {
        cleanup = await setup(scope, resolvedConfig)
      } finally {
        registering = false
      }

      if (cleanup !== undefined && typeof cleanup !== 'function') {
        throw new TypeError(`Server plugin setup must return a cleanup function or undefined: ${id}`)
      }
      const missing = Object.keys(manifest.provides).filter(name => !published.has(name))
      if (missing.length > 0) {
        const error = new Error(`Server plugin ${id} did not publish declared services: ${missing.join(', ')}`)
        try {
          await cleanup?.()
        } catch (reason) {
          throw new AggregateError([error, reason], error.message)
        }
        throw error
      }
      return cleanup
    },
  }, config)
}
