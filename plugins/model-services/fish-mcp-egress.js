// Only these endpoints use the optional host-provided Fish MCP egress.
// All other providers retain the configured transport.
export function routeFishMcpFetch(fetcher, fishMcpFetcher) {
  if (fishMcpFetcher === undefined) return fetcher
  if (typeof fetcher !== 'function' || typeof fishMcpFetcher !== 'function') throw new TypeError('Invalid Fish MCP transport')
  return (input, options) => {
    let url
    try { url = new URL(typeof input === 'string' || input instanceof URL ? input : input?.url) } catch { return fetcher(input, options) }
    if (url.hostname === 'api.fish.audio' && ['/mcp', '/oauth/register', '/oauth/token'].includes(url.pathname)) {
      return fishMcpFetcher(input, options)
    }
    return fetcher(input, options)
  }
}

// Check connectivity without a credential before starting a refresh. A
// failed check cannot consume a rotating refresh token, so it is safe to retry.
export async function probeFishMcp(fetcher, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)].filter(Boolean))
  const response = await fetcher('https://api.fish.audio/mcp', { method: 'GET', headers: { Accept: 'application/json' },
    redirect: 'error', signal: deadline })
  try {
    if (response.status === 429 || response.status >= 500) throw new Error('fish_unavailable')
  } finally { await response.body?.cancel().catch(() => {}) }
}
