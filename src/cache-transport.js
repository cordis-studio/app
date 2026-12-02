import { permitsTrustedTransport } from '@cordiss/plugin-sdk/server'

// Cache keys are available only on a host-attested secure transport.
export function permitsCacheKey(trustedOrigin, trustedTransport) {
  return permitsTrustedTransport(trustedOrigin, trustedTransport, { allowLoopbackHttp: true })
}

export function cacheForTransport(cache, trustedOrigin, trustedTransport) {
  if (!cache || permitsCacheKey(trustedOrigin, trustedTransport)) return cache
  return { namespace: cache.namespace }
}
