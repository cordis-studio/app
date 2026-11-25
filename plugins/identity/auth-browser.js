import {
  browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnAbortService,
} from '@simplewebauthn/browser'

export function passkeyAvailable() {
  const { protocol, hostname } = globalThis.location ?? {}
  // A secure context also includes HTTP loopback; this application requires an
  // HTTPS domain and does not offer WebAuthn on IP-address origins.
  if (globalThis.isSecureContext !== true || protocol !== 'https:' || typeof hostname !== 'string') return false
  const labels = hostname.split('.')
  if (hostname.length > 253 || labels.every(label => /^\d+$/.test(label)) ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false
  return typeof globalThis.navigator?.credentials?.create === 'function' &&
    typeof globalThis.navigator?.credentials?.get === 'function' && browserSupportsWebAuthn()
}

export function providerLabel(provider, locale) {
  const { label } = provider
  return typeof label === 'string' ? label : label?.[locale] ?? label?.['zh-CN'] ?? label?.en ?? provider.id ?? provider.providerId
}

export async function performPasskey(kind, options, signal) {
  signal?.throwIfAborted()
  if (!passkeyAvailable()) throw new DOMException('Passkey unavailable for this origin', 'NotAllowedError')
  const cancel = () => WebAuthnAbortService.cancelCeremony()
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    return await (kind === 'register' ? startRegistration : startAuthentication)({ optionsJSON: options })
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

const returnKey = 'cordiss.auth.return'
const legacyWorkspaceRoute = /^#(?:[a-z0-9-]+(?:\/[a-z0-9-]+)?|\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)$/
const workspaceRoute = /^\/(?:overview|settings(?:\/[a-z0-9-]+)*|plugins(?:\/[a-z0-9-]+)*|app\/plugins(?:\/[a-z0-9-]+)*|inbox(?:\/[a-z0-9-]+)*|profile\/[a-f0-9-]+)$/i

export function redirectForSso(url, rememberRoute = false) {
  if (rememberRoute) {
    try { sessionStorage.setItem(returnKey, location.pathname + location.search + location.hash) } catch { /* Optional navigation preference. */ }
  }
  location.assign(url)
}

export function readAuthenticationReturn() {
  const current = new URL(location.href)
  const result = current.searchParams.get('auth')
  if (!result) return undefined
  current.searchParams.delete('auth')
  if (['signed-in', 'sign-in-failed', 'not-linked'].includes(result)) {
    try {
      const stored = sessionStorage.getItem(returnKey)
      if (legacyWorkspaceRoute.test(stored ?? '')) current.hash = stored
      else if (stored) {
        const target = new URL(stored, current.origin)
        if (target.origin === current.origin && workspaceRoute.test(target.pathname)) {
          current.pathname = target.pathname; current.search = target.search; current.hash = target.hash
        }
      }
      sessionStorage.removeItem(returnKey)
    } catch { /* The fixed callback destination remains available. */ }
  }
  history.replaceState(history.state, '', current.href)
  return result
}
