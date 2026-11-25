import { httpResponse } from './host.js'

export function installPlatformHealthRoutes(host, health) {
  const session = principal => principal?.kind === 'user' && principal.credential?.kind === 'session'
  const status = host.registerSystemRoute('/v1/system/health', { permission: 'device:read' }, async (_request, { principal }) => {
    if (!session(principal)) return httpResponse(403, { error: 'forbidden' })
    try { return await health.status(principal) } catch { return httpResponse(503, { error: 'unavailable' }) }
  })
  const getConfig = host.registerSystemRoute('/v1/system/health/config', { permission: 'plugins:develop' }, (_request, { principal }) => {
    if (!session(principal)) return httpResponse(403, { error: 'forbidden' })
    try { return health.settings() } catch { return httpResponse(503, { error: 'unavailable' }) }
  })
  const setConfig = host.registerSystemRoute('/v1/system/health/config',
    { permission: 'plugins:develop', method: 'POST', body: 'json' }, async (request, { principal, input, reauthorize, trustedOrigin }) => {
      if (!session(principal) || !trustedOrigin || request.headersDistinct?.origin?.length !== 1 ||
          request.headers.origin !== trustedOrigin || !await reauthorize()) {
        return httpResponse(403, { error: 'forbidden' })
      }
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
          !Object.hasOwn(input, 'value') || !Object.hasOwn(input, 'revision')) return httpResponse(400, { error: 'invalid_input' })
      try {
        return health.update(input.value, input.revision) ?? httpResponse(409, { error: 'conflict' })
      } catch (error) {
        return httpResponse(error instanceof TypeError ? 400 : 503, { error: error instanceof TypeError ? 'invalid_input' : 'unavailable' })
      }
    })
  return () => { setConfig(); getConfig(); status() }
}
