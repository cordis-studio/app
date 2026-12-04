import { once } from 'node:events'
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from 'cordis'
import { isCredentialProviderRoute } from '@cordiss/plugin-sdk/host/server'
import { permitsTrustedTransport } from '@cordiss/plugin-sdk/server'
import { isActionId, isBearerToken } from '@personal-platform/action-protocol'
import { createActionPlatform } from './platform-actions.js'
import { createWebHandler, isWorkspacePagePath } from './web.js'

const pluginScope = Symbol('pluginScope')
const pluginLease = Symbol('pluginLease')
const responseMarker = Symbol('httpResponse')
const routeSegment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const parameterSegment = /^:[a-z][a-zA-Z0-9]*$/
const parameterValue = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const routeMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const credentialAuditTypes = new Map([
  ['model-services', new Set(['model-api'])],
  ['proxy-services', new Set(['proxy-subscription', 'proxy-connect'])],
])
const credentialAuditId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const credentialAuditOperation = /^[a-z][a-z0-9]*(?:[.:-][a-z0-9][a-z0-9-]*)*$/
const credentialTokenShape = /(?:ckey_|cgk_|ccv1_|p-)[A-Za-z0-9_-]{43}|^[A-Za-z0-9_-]{43}$/
const systemPaths = new Set(['/v1/actions', '/v1/actions/:id', '/v1/actions/:id/verification',
  '/v1/system/health', '/v1/system/health/config', '/v1/system/inbox', '/v1/system/inbox/read',
  '/v1/system/inbox/announcements', '/v1/system/inbox/preferences', '/v1/system/inbox/mail',
  '/v1/system/inbox/alerts', '/v1/system/inbox/alerts/remove', '/v1/system/inbox/alerts/test', '/v1/system/preferences',
  '/v1/system/dashboard/layout'])
const identityCallbackPath = '/v1/plugins/identity/sso/callback'
const oidcCookies = /^(?:__Host-)?cordiss-oidc=/
const pluginAssetsPath = '/_cordiss/plugins'
const assetSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const exposedRequestHeaders = ['content-type', 'content-length', 'origin', 'range', 'accept', 'x-upload-size', 'x-upload-name',
  'anthropic-version', 'anthropic-beta']
const defaultJsonLimit = 64 * 1024
const maximumJsonLimit = 4 * 1024 * 1024
const authorizationUnavailable = { status: 503, error: 'authorization_unavailable' }
const forbidden = { status: 403, error: 'forbidden' }
const notFound = { status: 404, error: 'not_found' }
const actionAuthenticationRequired = {
  status: 401, error: 'authentication_required', headers: { 'WWW-Authenticate': 'Bearer' },
}

function bearerPresent(request) {
  const header = request.headers.authorization
  return request.headersDistinct.authorization?.length === 1 && typeof header === 'string' &&
    header.slice(0, 7).toLowerCase() === 'bearer ' && isBearerToken(header.slice(7))
}
function pluginBearer(request, includeApiKeyHeader, includeGoogleApiKeyHeader) {
  const hasAuthorization = Boolean(request.headersDistinct.authorization?.length)
  const keys = [includeApiKeyHeader && request.headersDistinct['x-api-key'],
    includeGoogleApiKeyHeader && request.headersDistinct['x-goog-api-key']].filter(Boolean).flat()
  if (keys.length) {
    if (hasAuthorization || keys.length !== 1 || !isBearerToken(keys[0])) return null
    return keys[0]
  }
  return bearerPresent(request) ? request.headers.authorization.slice(7) : null
}

function isActionPrincipal(principal) {
  return ['user', 'service'].includes(principal.kind) &&
    (Array.isArray(principal.permissions) || principal.permissions instanceof Set) &&
    [...principal.permissions].every(scope => typeof scope === 'string')
}

function sendJson(response, status, body, headers) {
  const json = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  response.end(json)
}

export function httpResponse(status, body, headers = {}) {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new RangeError('Invalid HTTP response status')
  }
  return { [responseMarker]: true, status, body, headers }
}

async function sendResult(response, result) {
  if (result?.[responseMarker] !== true) return sendJson(response, 200, result)
  const { status, body, headers } = result
  const stream = body instanceof Readable
  const binary = body instanceof Uint8Array
  const noBody = body === undefined || status === 204 || status === 304
  const outputHeaders = Object.create(null)
  if (!noBody) outputHeaders['content-type'] = stream || binary
    ? 'application/octet-stream'
    : 'application/json; charset=utf-8'
  for (const [name, value] of Object.entries(headers)) outputHeaders[name.toLowerCase()] = value
  outputHeaders['cache-control'] = 'no-store'

  if (noBody || response.req.method === 'HEAD') {
    if (stream) body.destroy()
    response.writeHead(status, outputHeaders)
    return response.end()
  }
  if (stream) {
    response.writeHead(status, outputHeaders)
    return pipeline(body, response)
  }

  const payload = binary ? body : JSON.stringify(body)
  response.writeHead(status, outputHeaders)
  response.end(payload)
}

function createRoute(path, options, handler, { fiber, pluginId, credentialMode, browserOrigin, resolveAccess } = {}) {
  const { method = 'GET', public: isPublic, permission, authenticate, body, maxBodyBytes, bearer, apiKeyHeader, googleApiKeyHeader,
    requireHttps = false, allowLoopbackHttp = false } = options
  const protectedRoute = typeof permission === 'string' && permission.trim().length > 0
  const dynamicRoute = typeof resolveAccess === 'function' && permission === undefined
  const publicRoute = isPublic === true && permission === undefined && !dynamicRoute
  if (!(publicRoute || (isPublic === undefined || isPublic === false) && (protectedRoute || dynamicRoute)) ||
      typeof handler !== 'function') {
    throw new Error('Routes require a handler and exactly one access rule')
  }
  if (authenticate !== undefined && (!publicRoute || authenticate !== 'optional')) {
    throw new Error('Optional authentication requires a public HTTP route')
  }
  if (bearer !== undefined && (bearer !== true || !publicRoute || !pluginId)) {
    throw new Error('Bearer access requires an explicitly public plugin route')
  }
  if (apiKeyHeader !== undefined && (apiKeyHeader !== true || bearer !== true || !publicRoute || !pluginId)) {
    throw new Error('API key header access requires an explicitly public bearer plugin route')
  }
  if (googleApiKeyHeader !== undefined && (googleApiKeyHeader !== true || bearer !== true || !publicRoute || !pluginId)) {
    throw new Error('Google API key header access requires an explicitly public bearer plugin route')
  }
  if (!routeMethods.has(method)) throw new Error('Invalid HTTP route method')
  if (typeof requireHttps !== 'boolean' || typeof allowLoopbackHttp !== 'boolean' || allowLoopbackHttp && !requireHttps) {
    throw new Error('Invalid trusted transport policy')
  }
  if (body !== undefined && (body !== 'json' || method === 'GET' || method === 'HEAD')) {
    throw new Error('Invalid HTTP route body format')
  }
  if (maxBodyBytes !== undefined && (body !== 'json' ||
      !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > maximumJsonLimit)) {
    throw new Error('Invalid HTTP route JSON size limit')
  }

  const tokens = path.slice(1).split('/')
  const names = tokens.filter(token => token.startsWith(':'))
  if (names.length !== new Set(names).size) throw new Error('Duplicate HTTP route parameter')
  const jsonLimit = body === 'json' ? maxBodyBytes ?? defaultJsonLimit : undefined
  return {
    path, method, tokens, permission, authenticate, jsonLimit, handler, fiber, pluginId,
    credentialMode, browserOrigin, resolveAccess, bearer: bearer === true, apiKeyHeader: apiKeyHeader === true,
    googleApiKeyHeader: googleApiKeyHeader === true, requireHttps, allowLoopbackHttp,
  }
}

function permitsTransport(policy, transport) {
  if (!policy?.requireHttps) return true
  return permitsTrustedTransport(transport.trustedOrigin, transport.trustedTransport,
    { allowLoopbackHttp: policy.allowLoopbackHttp === true })
}

function routesOverlap(first, second) {
  return first.method === second.method && first.tokens.length === second.tokens.length &&
    first.tokens.every((token, index) => {
      const other = second.tokens[index]
      return token === other || token.startsWith(':') || other.startsWith(':')
    })
}

function matchRoute(tokens, segments) {
  if (tokens.length !== segments.length) return
  const params = Object.create(null)
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    const value = segments[index]
    if (token.startsWith(':')) {
      if (!parameterValue.test(value) && !(token === ':modelMethod' &&
          /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}:(?:generateContent|streamGenerateContent|countTokens)$/.test(value))) return
      params[token.slice(1)] = value
    } else if (token !== value) {
      return
    }
  }
  return Object.freeze(params)
}

async function readJson(request, jsonLimit, actionRequest) {
  if (Number(request.headers['content-length']) > jsonLimit) {
    return { status: 413, error: 'payload_too_large' }
  }
  const contentType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return actionRequest
      ? { status: 415, error: 'unsupported_media_type' }
      : { status: 400, error: 'invalid_content_type' }
  }

  try {
    const chunks = []
    let size = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > jsonLimit) return { status: 413, error: 'payload_too_large' }
      chunks.push(chunk)
    }
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
    return { input: JSON.parse(body) }
  } catch {
    return { status: 400, error: actionRequest ? 'invalid_input' : 'invalid_json' }
  }
}

function validPrincipal(principal) {
  return typeof principal?.id === 'string' && principal.id.trim().length > 0 &&
    typeof principal.kind === 'string' && principal.kind.trim().length > 0
}

function asSet(values) {
  return Array.isArray(values) ? new Set(values) : values
}

function captureIdentity(principal, credentialKind) {
  return structuredClone({
    id: principal.id,
    kind: principal.kind,
    credentialKind,
    credential: principal.credential,
    permissions: asSet(principal.permissions),
    groupIds: asSet(principal.groupIds),
  })
}

async function* readBytes(request) {
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    // Copy into a standalone array instead of exposing the socket buffer pool.
    yield Uint8Array.from(chunk)
  }
}

function pluginRequest(request, signal, identityCallback = false, includeBearer = false, includeApiKeyHeader = false, includeGoogleApiKeyHeader = false) {
  const headers = Object.create(null)
  const headersDistinct = Object.create(null)
  for (const name of exposedRequestHeaders) {
    const value = request.headers[name]
    if (typeof value === 'string') headers[name] = value
    const distinct = request.headersDistinct[name]
    if (Array.isArray(distinct)) headersDistinct[name] = Object.freeze([...distinct])
  }
  if (identityCallback && typeof request.headers.cookie === 'string') {
    headers.cookie = request.headers.cookie.split(';').map(value => value.trim())
      .filter(value => oidcCookies.test(value)).join('; ')
  }
  let bodyUsed = false
  const body = Object.freeze({
    [Symbol.asyncIterator]() {
      if (bodyUsed) throw new TypeError('Request body already consumed')
      bodyUsed = true
      return readBytes(request)
    },
  })
  return Object.freeze({
    method: request.method,
    url: request.url,
    headers: Object.freeze(headers),
    headersDistinct: Object.freeze(headersDistinct),
    remoteAddress: request.socket.remoteAddress ?? '',
    signal,
    ...(includeBearer && { bearerToken: pluginBearer(request, includeApiKeyHeader, includeGoogleApiKeyHeader) }),
    body,
    [Symbol.asyncIterator]: body[Symbol.asyncIterator],
  })
}

async function withRequestSignal(response, handle) {
  if (response.destroyed) return
  const controller = new AbortController()
  const cancel = () => {
    if (!response.writableEnded) controller.abort()
  }
  response.once('close', cancel)
  try {
    return await handle(controller.signal)
  } finally {
    response.off('close', cancel)
  }
}

function onResponseAuditComplete(response, startedMonotonic, complete) {
  let done = false
  const finish = status => {
    if (done) return
    done = true
    response.off('finish', onFinish)
    response.off('close', onClose)
    const elapsed = (process.hrtime.bigint() - startedMonotonic) / 1_000_000n
    try { complete({ status, durationMs: Number(elapsed > 2_147_483_647n ? 2_147_483_647n : elapsed) }) } catch {}
  }
  const onFinish = () => finish(response.statusCode)
  const onClose = () => finish(null)
  response.once('finish', onFinish)
  response.once('close', onClose)
  if (response.destroyed) onClose()
}

export async function createHost({ webRoot, pluginAssets, devPlugins, documentation, browserOrigin, pluginState, inbox,
  trustedProxyToken, allowLoopbackSecureContext = false } = {}) {
  if (pluginAssets !== undefined && typeof pluginAssets !== 'function') {
    throw new TypeError('Plugin assets handler must be a function')
  }
  if (pluginState !== undefined && typeof pluginState.forPlugin !== 'function') {
    throw new TypeError('Invalid plugin state provider')
  }
  if (inbox !== undefined && typeof inbox.forPlugin !== 'function') throw new TypeError('Invalid inbox provider')
  if (trustedProxyToken !== undefined && (typeof trustedProxyToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(trustedProxyToken))) {
    throw new TypeError('Invalid trusted proxy token')
  }
  if (typeof allowLoopbackSecureContext !== 'boolean') throw new TypeError('Invalid loopback cache policy')
  const context = new Context()
  const routes = new Set()
  const mounted = new Map()
  const serveWeb = webRoot && createWebHandler(webRoot)
  const canonical = browserOrigin && new URL(browserOrigin)
  const loopbackAlias = canonical?.protocol === 'http:' && canonical.hostname === 'localhost'
    ? `127.0.0.1${canonical.port ? ':' + canonical.port : ''}` : undefined
  let listening
  let closing

  function trustedCacheTransport(request) {
    const address = server.address()
    const loopback = value => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(value)
    if (!address || typeof address === 'string' || !loopback(address.address) ||
        !loopback(request.socket.remoteAddress) || !loopback(request.socket.localAddress) ||
        request.headersDistinct.host?.length !== 1 || typeof request.headers.host !== 'string' ||
        !request.url.startsWith('/') || request.url.startsWith('//')) return { trustedOrigin: null, trustedTransport: null }
    const host = request.headers.host
    if (canonical?.protocol === 'https:' && canonical.origin === browserOrigin && host === canonical.host && trustedProxyToken) {
      const values = request.headersDistinct['x-cordiss-proxy-proof']
      const supplied = values?.length === 1 && typeof values[0] === 'string' ? Buffer.from(values[0]) : Buffer.alloc(0)
      const expected = Buffer.from(trustedProxyToken)
      if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) {
        return { trustedOrigin: canonical.origin, trustedTransport: 'https' }
      }
    }
    if (allowLoopbackSecureContext) {
      try {
        const origin = new URL('http://' + host)
        const allowed = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && origin.host === host &&
          Number(origin.port || 80) === address.port && (!canonical || canonical.protocol === 'http:' &&
            (canonical.origin === origin.origin || loopbackAlias === origin.host))
        if (allowed) return { trustedOrigin: origin.origin, trustedTransport: 'loopback-development' }
      } catch { /* Unknown hosts are not trusted. */ }
    }
    return { trustedOrigin: null, trustedTransport: null }
  }

  function getPluginId(ctx) {
    const id = ctx?.[pluginScope]
    const lease = mounted.get(id)
    return !closing && lease && lease === ctx[pluginLease] ? id : undefined
  }

  function registerRoute(route) {
    for (const previous of routes) {
      if (routesOverlap(route, previous)) {
        throw new Error(`Route already registered or overlaps: ${route.method} ${route.path}`)
      }
    }
    routes.add(route)
    return () => { routes.delete(route) }
  }

  function registerSystemRoute(path, options, handler) {
    if (closing) throw new Error('Host is closing')
    if (!systemPaths.has(path)) throw new Error('Invalid reserved system route')
    const { resolveAccess, credentialMode, browserOrigin } = options
    if ((resolveAccess !== undefined && (typeof resolveAccess !== 'function' ||
          options.permission !== undefined || options.public === true)) ||
        (credentialMode !== undefined && (!['api-key', 'actions'].includes(credentialMode) ||
          options.public === true)) ||
        (browserOrigin !== undefined && credentialMode !== 'actions')) {
      throw new Error('Invalid system route access policy')
    }
    return registerRoute(createRoute(path, options, handler, { resolveAccess, credentialMode, browserOrigin }))
  }

  class PlatformRoutes extends Service {
    constructor(ctx) {
      super(ctx, 'platformRoutes')
    }

    register(relativePath, options, handler) {
      const ctx = this.ctx
      const id = getPluginId(ctx)
      if (!id || typeof relativePath !== 'string' ||
          !relativePath.split('/').every(segment => routeSegment.test(segment) || parameterSegment.test(segment))) {
        throw new Error('Plugin routes require a relative path inside their plugin namespace')
      }

      const path = `/v1/plugins/${id}/${relativePath}`
      const route = createRoute(path, options, handler, { fiber: ctx.fiber, pluginId: id })
      ctx.effect(() => registerRoute(route), `HTTP ${route.method} ${path}`)
    }
  }

  const actions = createActionPlatform(pluginScope)
  await context.use(PlatformRoutes)
  await context.use(actions.PlatformActions)

  function installActionRoutes({ browserOrigin } = {}) {
    if (browserOrigin !== undefined) {
      const url = new URL(browserOrigin)
      if (!['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') {
        throw new Error('Action browser origin must be an HTTP or HTTPS origin')
      }
      browserOrigin = url.origin
    }
    return actions.installRoutes(registerSystemRoute, httpResponse, browserOrigin,
      () => context.get('platformActionVerification', false))
  }

  function isActive(route) {
    return routes.has(route) && (!route.fiber || route.fiber.state === FiberState.ACTIVE)
  }

  async function authenticateOptional(request, onAuthenticated) {
    try {
      const authenticate = context.get('platformAuthenticate', false)
      const current = () => context.get('platformAuthenticate', false) === authenticate
      if (authenticate === undefined) return { principal: null, current }
      if (typeof authenticate !== 'function') return authorizationUnavailable
      const principal = await authenticate({ request })
      if (!current()) return authorizationUnavailable
      if (validPrincipal(principal)) onAuthenticated?.(principal)
      return { principal: validPrincipal(principal) ? principal : null, current }
    } catch {
      return authorizationUnavailable
    }
  }

  async function authorizeRequest(request, route, policy, expected, onAuthenticated) {
    try {
      let credentialKind
      if (route.credentialMode) {
        if (bearerPresent(request)) credentialKind = 'api-key'
        else if (route.credentialMode === 'api-key' || request.headersDistinct.authorization) {
          return actionAuthenticationRequired
        } else credentialKind = 'session'
      }
      const authenticate = context.get('platformAuthenticate', false)
      const authorize = context.get('platformAuthorize', false)
      if (typeof authenticate !== 'function' || typeof authorize !== 'function') return authorizationUnavailable
      const providersCurrent = () => context.get('platformAuthenticate', false) === authenticate &&
        context.get('platformAuthorize', false) === authorize

      const principal = await authenticate({ request, ...(credentialKind && { credential: credentialKind }) })
      if (!providersCurrent()) return authorizationUnavailable
      if (!validPrincipal(principal) ||
          (credentialKind && principal.credential?.kind !== credentialKind) ||
          (expected && (principal.id !== expected.id || principal.kind !== expected.kind ||
            credentialKind !== expected.credentialKind))) {
        return route.credentialMode ? actionAuthenticationRequired : { status: 401, error: 'unauthorized' }
      }
      onAuthenticated?.(principal)
      if (credentialKind === 'session' &&
          (!route.browserOrigin || request.headersDistinct.origin?.length !== 1 ||
            request.headers.origin !== route.browserOrigin)) return forbidden
      if (credentialKind && !isActionPrincipal(principal)) return authorizationUnavailable
      const identity = captureIdentity(principal, credentialKind)
      if (expected && !isDeepStrictEqual(identity, expected)) return forbidden
      const current = () => {
        try {
          return providersCurrent() && isDeepStrictEqual(identity, captureIdentity(principal, credentialKind))
        } catch {
          return false
        }
      }
      const checkPermission = async target => {
        if (!current()) return authorizationUnavailable
        if (!target || target.isActive?.() === false ||
            (credentialKind === 'api-key' && target.exposeToAi === false)) return notFound
        try {
          const allowed = await authorize({
            request, principal, permission: target.permission, pluginId: target.pluginId,
            ...(target.actionId !== undefined && { actionId: target.actionId }),
          })
          if (!current()) return authorizationUnavailable
          if (target.isActive?.() === false) return notFound
          if (credentialKind && typeof allowed !== 'boolean') return authorizationUnavailable
          return allowed === true ? undefined : forbidden
        } catch {
          return authorizationUnavailable
        }
      }

      const denied = await checkPermission(policy)
      if (denied) return denied
      return { principal, identity, current, checkPermission }
    } catch {
      return authorizationUnavailable
    }
  }

  function pluginCredentialAudit(route, response, startedMonotonic) {
    const types = credentialAuditTypes.get(route.pluginId)
    const approved = !types && typeof route.pluginId === 'string' && isCredentialProviderRoute(route.handler, route.pluginId)
    if (!types && !approved) return undefined

    try {
      const provider = context.get('platformCredentials', false)
      const scope = approved ? provider?.forPlugin(route.pluginId, { approved: true }) : provider?.forPlugin(route.pluginId)
      if (scope?.version !== 1 || typeof scope.recordUsage !== 'function') return undefined

      let registered = false
      return (type, id, operation) => {
        const ownedType = typeof type === 'string' && (types ? types.has(type) : isCredentialProviderRoute(route.handler, route.pluginId, type))
        if (registered || response.destroyed || response.writableEnded || !isActive(route) || !ownedType ||
            typeof id !== 'string' || !credentialAuditId.test(id) || credentialTokenShape.test(id) ||
            typeof operation !== 'string' || operation.length > 96 || !credentialAuditOperation.test(operation) ||
            credentialTokenShape.test(operation) || context.get('platformCredentials', false) !== provider) return false
        registered = true
        onResponseAuditComplete(response, startedMonotonic, event => {
          if (context.get('platformCredentials', false) === provider) scope.recordUsage(type, id, { operation, ...event })
        })
        return true
      }
    } catch {
      // Plugin credential auditing is best effort, including during provider changes.
      return undefined
    }
  }

  async function handle(request, response) {
    const startedAt = Date.now()
    const startedMonotonic = process.hrtime.bigint()
    const transport = trustedCacheTransport(request)
    const path = request.url.split('?', 1)[0]
    if (documentation && (path === '/docs' || path.startsWith('/docs/'))) {
      const hasWorkspaceSession = async () => {
        const access = await authenticateOptional(request)
        return access.principal?.credential?.kind === 'session'
      }
      if (await documentation(request, response, path, hasWorkspaceSession)) return
    }
    if (serveWeb && loopbackAlias && isWorkspacePagePath(path) && request.method === 'GET' && request.headers.host === loopbackAlias) {
      return sendResult(response, httpResponse(302, undefined, { Location: new URL(request.url, canonical).href }))
    }
    if (devPlugins && (path === '/_cordiss/dev/plugins' || path === '/_cordiss/dev/result') &&
        await devPlugins(request, response, path)) return
    if (path === pluginAssetsPath || path.startsWith(pluginAssetsPath + '/')) {
      const canonical = path === pluginAssetsPath || path.slice(pluginAssetsPath.length + 1).split('/')
        .every(part => assetSegment.test(part) && !part.endsWith('.'))
      if (!pluginAssets || !canonical) return sendJson(response, 404, { error: 'not_found' })
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return sendJson(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
      }
      return withRequestSignal(response, async signal => {
        const writer = Object.freeze({
          writeHead(status, headers) { response.writeHead(status, headers) },
          end(body) { response.end(body) },
        })
        if (!await pluginAssets(pluginRequest(request, signal), writer, path)) {
          return sendJson(response, 404, { error: 'not_found' })
        }
      })
    }
    if (path === '/v1/status') {
      if (request.method === 'GET') return sendJson(response, 200, { status: 'ok' })
      return sendJson(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET' })
    }

    const segments = path.startsWith('/') ? path.slice(1).split('/') : []
    const allowed = []
    let matching
    for (const route of routes) {
      if (!isActive(route)) continue
      const params = matchRoute(route.tokens, segments)
      if (!params) continue
      if (route.method === request.method) {
        matching = { route, params }
        break
      }
      allowed.push(route.method)
    }
    if (!matching) {
      if (allowed.length > 0) {
        return sendJson(response, 405, { error: 'method_not_allowed' }, { Allow: allowed.sort().join(', ') })
      }
      if (await serveWeb?.(request, response, path)) return
      return sendJson(response, 404, { error: 'not_found' })
    }

    const { route, params } = matching
    if (!permitsTransport(route, transport)) return sendJson(response, 404, { error: 'not_found' })
    let access
    let policy
    let auditStarted = false
    function auditAuthenticated(principal) {
      if (auditStarted || principal?.credential?.kind !== 'api-key') return
      try {
        const begin = context.get('platformBeginKeyUsage', false)
        if (typeof begin !== 'function') return
        let auditRoute = route.path
        if (route.path === '/v1/actions/:id' && isActionId(policy?.actionId)) auditRoute = `action:${policy.actionId}`
        if (auditRoute.length > 256 && route.pluginId) auditRoute = 'registered-plugin-route'
        const complete = begin(principal, { time: startedAt, method: route.method, route: auditRoute })
        if (typeof complete !== 'function') return
        auditStarted = true
        onResponseAuditComplete(response, startedMonotonic, complete)
      } catch {
        // Audit provider failures must not change HTTP behavior or reveal details.
      }
    }
    if (route.permission !== undefined || route.resolveAccess) {
      policy = route.resolveAccess ? route.resolveAccess(params) : {
        permission: route.permission,
        pluginId: route.pluginId,
        ...(route.path === '/v1/actions/:id' && { actionId: params.id }),
      }
      if (!permitsTransport(policy, transport)) return sendJson(response, 404, { error: 'not_found' })
      access = await authorizeRequest(request, route, policy, undefined, auditAuthenticated)
      if (access.error) return sendJson(response, access.status, { error: access.error }, access.headers)
    }

    let input
    if (route.jsonLimit !== undefined) {
      const parsed = await readJson(request, route.jsonLimit, route.credentialMode)
      if (parsed.error) {
        return sendJson(response, parsed.status, { error: parsed.error }, { Connection: 'close' })
      }
      input = parsed.input
      if (access?.current()) {
        access = await authorizeRequest(request, route, policy, access.identity, auditAuthenticated)
        if (access.error) return sendJson(response, access.status, { error: access.error }, access.headers)
      }
    }

    let optionalAccess
    if (route.authenticate === 'optional') {
      optionalAccess = await authenticateOptional(request, auditAuthenticated)
      if (optionalAccess.error) return sendJson(response, optionalAccess.status, { error: optionalAccess.error })
    }

    if (!isActive(route) || policy?.isActive?.() === false) return sendJson(response, 404, { error: 'not_found' })
    const identityAccess = access ?? optionalAccess
    if (identityAccess && !identityAccess.current()) {
      return sendJson(response, authorizationUnavailable.status, { error: authorizationUnavailable.error })
    }
    async function reauthorize() {
      if (!isActive(route) || !access.current() || policy.isActive?.() === false) return false
      try {
        const checked = await authorizeRequest(request, route, policy, access.identity, auditAuthenticated)
        return !checked.error && checked.current() && access.current() &&
          isActive(route) && policy.isActive?.() !== false
      } catch {
        return false
      }
    }
    return withRequestSignal(response, async signal => {
      const requestView = route.pluginId
        ? pluginRequest(request, signal, route.pluginId === 'identity' && route.path === identityCallbackPath && route.method === 'GET',
          route.bearer, route.apiKeyHeader, route.googleApiKeyHeader)
        : request
      const auditCredential = pluginCredentialAudit(route, response, startedMonotonic)
      const handlerContext = {
        principal: identityAccess?.principal ?? null,
        params,
        input,
        reauthorize: access ? reauthorize : undefined,
        signal,
        ...(auditCredential && { auditCredential }),
        ...(route.credentialMode && { checkPermission: access.checkPermission }),
      }
      Object.defineProperties(handlerContext, {
        trustedOrigin: { value: transport.trustedOrigin, enumerable: true },
        trustedTransport: { value: transport.trustedTransport, enumerable: true },
      })
      return await sendResult(response, await route.handler(requestView, handlerContext))
    })
  }

  // Node's default five-minute whole-request limit also cuts off a healthy,
  // continuously streaming upload. Keep the body deadline for other routes
  // and apply that same interval to inactivity on the streaming route.
  const server = createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (request, response) => {
    const timeout = () => {
      if (request.complete || response.destroyed) return
      if (response.headersSent) return response.destroy()
      sendJson(response, 408, { error: 'request_timeout' }, { Connection: 'close' })
    }
    if (request.method === 'PUT' && /^\/v1\/plugins\/private-vault\/agent\/files\/[a-f0-9]{32}$/.test(request.url)) {
      request.setTimeout(300_000, timeout)
    } else if (!request.complete) {
      const deadline = setTimeout(timeout, 300_000).unref()
      const finished = () => clearTimeout(deadline)
      request.once('end', finished)
      response.once('close', finished)
    }
    handle(request, response).catch(() => {
      if (response.destroyed) return
      if (response.headersSent) response.destroy()
      else sendJson(response, 500, { error: 'internal_error' })
    })
  })

  async function mountPlugin(id, plugin, config) {
    if (closing) throw new Error('Host is closing')
    if (typeof id !== 'string' || !routeSegment.test(id)) throw new Error('Invalid plugin ID')
    if (mounted.has(id)) throw new Error(`Plugin already mounted: ${id}`)
    const lease = Symbol(id)
    mounted.set(id, lease)

    let fiber
    try {
      fiber = context.extend({ [pluginScope]: id, [pluginLease]: lease }).use(plugin, config)
      await fiber
      if (fiber.state !== FiberState.ACTIVE) throw new Error(`Plugin is not active: ${id}`)
    } catch (error) {
      try {
        await fiber?.dispose()
      } finally {
        mounted.delete(id)
      }
      throw error
    }

    let disposal
    return () => {
      disposal ??= fiber.dispose().finally(() => mounted.delete(id))
      return disposal
    }
  }

  function listen(port = 3000, bindHost = '127.0.0.1') {
    if (closing) throw new Error('Host is closing')
    if (allowLoopbackSecureContext && !['127.0.0.1', '::1'].includes(bindHost)) {
      throw new Error('Loopback secure context requires a loopback listener')
    }
    listening ??= (async () => {
      await once(server.listen({ host: bindHost, port }), 'listening')
      return server.address()
    })().catch(error => {
      listening = undefined
      throw error
    })
    return listening
  }

  function close() {
    closing ??= (async () => {
      try {
        await listening?.catch(() => {})
        if (server.listening) {
          await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve())
          })
        }
      } finally {
        await context.fiber.dispose()
      }
    })()
    return closing
  }

  return { context, getPluginId, registerSystemRoute, installActionRoutes, mountPlugin, listen, close,
    ...(pluginState && { pluginState }), ...(inbox && { inbox }), respond: httpResponse }
}
