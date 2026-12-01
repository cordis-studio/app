// This decision consumes transport facts supplied by the Host. Request
// headers such as Origin and X-Forwarded-Proto are never evidence of TLS.
export function permitsCacheKey(trustedOrigin, trustedTransport) {
  if (typeof trustedOrigin !== 'string' || !trustedOrigin) return false
  try {
    const origin = new URL(trustedOrigin)
    if (origin.origin !== trustedOrigin || origin.username || origin.password) return false
    if (trustedTransport === 'https') return origin.protocol === 'https:'
    return trustedTransport === 'loopback-development' && origin.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  } catch { return false }
}

export function cacheForTransport(cache, trustedOrigin, trustedTransport) {
  if (!cache || permitsCacheKey(trustedOrigin, trustedTransport)) return cache
  return { namespace: cache.namespace }
}
