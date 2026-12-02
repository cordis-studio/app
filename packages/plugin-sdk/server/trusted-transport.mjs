// These facts must come from the host, never from a request's forwarding headers.
export function permitsTrustedTransport(origin, transport, { allowLoopbackHttp = false } = {}) {
  if (typeof origin !== 'string' || !origin) return false
  try {
    const parsed = new URL(origin)
    if (parsed.origin !== origin || parsed.username || parsed.password) return false
    if (transport === 'https') return parsed.protocol === 'https:'
    return allowLoopbackHttp && transport === 'loopback-development' && parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  } catch { return false }
}
