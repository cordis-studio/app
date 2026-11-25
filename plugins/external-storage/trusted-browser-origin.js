// Both values come from the host's verified listener. Never derive them from
// plugin-visible request headers or client-provided values.
export function isHttpsBrowserOrigin(trustedOrigin, trustedTransport) {
  if (trustedTransport !== 'https') return false
  if (typeof trustedOrigin !== 'string') return false
  try {
    const url = new URL(trustedOrigin)
    return url.origin === trustedOrigin && url.protocol === 'https:'
  } catch { return false }
}

export function isLoopbackDevelopmentOrigin(trustedOrigin, trustedTransport) {
  if (trustedTransport !== 'loopback-development') return false
  if (typeof trustedOrigin !== 'string') return false
  try {
    const url = new URL(trustedOrigin)
    return url.origin === trustedOrigin && url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch { return false }
}

export function isConfidentialBrowserOrigin(trustedOrigin, trustedTransport) {
  return isHttpsBrowserOrigin(trustedOrigin, trustedTransport) ||
    isLoopbackDevelopmentOrigin(trustedOrigin, trustedTransport)
}
