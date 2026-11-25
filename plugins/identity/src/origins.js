import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { getDomain } from 'tldts'

const dnsName = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

// This module never infers the transport from request headers. The host must
// bind its result to the actual request (and to its restricted plugin view).
export function parseOrigin(value) {
  if (typeof value !== 'string' || value.trim() !== value) throw new TypeError('Invalid browser origin')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || value !== url.origin) throw new TypeError('Invalid browser origin')
  return url
}

export function originCookieName(origin, purpose) {
  const url = parseOrigin(origin)
  if (!['session', 'oidc'].includes(purpose)) throw new TypeError('Invalid cookie purpose')
  const suffix = createHash('sha256').update('cordiss-origin-cookie\0').update(origin).digest('base64url').slice(0, 22)
  return `${url.protocol === 'https:' ? '__Host-' : ''}cordiss-${purpose}-${suffix}`
}

export function isPasskeyOrigin(origin) {
  const url = parseOrigin(origin)
  const hostname = url.hostname
  return url.protocol === 'https:' && dnsName.test(hostname) && !isIP(hostname.replace(/^\[|\]$/g, '')) &&
    !hostname.endsWith('.') && (hostname === 'localhost' || Boolean(getDomain(hostname, { allowPrivateDomains: true })))
}

export function createOriginPolicy({ origin, origins, passkeyOrigins = [], oidcOrigins, resolveRequestOrigin,
  allowLegacyLoopbackOrigin = false } = {}) {
  if (typeof allowLegacyLoopbackOrigin !== 'boolean') throw new TypeError('Invalid legacy origin configuration')
  const explicit = origins !== undefined
  const input = explicit ? origins : [origin]
  if (!Array.isArray(input) || input.length < 1 || input.length > 32) throw new TypeError('Invalid browser origins')
  const allowed = new Set(input.map(value => parseOrigin(value).origin))
  if (allowed.size !== input.length || (origin !== undefined && !allowed.has(parseOrigin(origin).origin))) {
    throw new TypeError('Invalid browser origins')
  }
  if ((explicit && typeof resolveRequestOrigin !== 'function') ||
      (resolveRequestOrigin !== undefined && typeof resolveRequestOrigin !== 'function')) {
    throw new TypeError('A trusted request origin resolver is required')
  }
  if (!Array.isArray(passkeyOrigins) || passkeyOrigins.length > allowed.size) throw new TypeError('Invalid passkey origins')
  const passkeyAllowed = new Set()
  for (const value of passkeyOrigins) {
    if (!allowed.has(value) || !isPasskeyOrigin(value) || passkeyAllowed.has(value)) throw new TypeError('Invalid passkey origin')
    passkeyAllowed.add(value)
  }
  const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
  const legacyOrigin = !resolveRequestOrigin && !explicit && allowLegacyLoopbackOrigin === true &&
    loopbackHosts.has(parseOrigin(origin).hostname) ? origin : null
  if (!resolveRequestOrigin && !legacyOrigin) throw new TypeError('A trusted request origin resolver is required')
  if (legacyOrigin && passkeyAllowed.size) throw new TypeError('Passkeys require a trusted request origin resolver')
  const oidcInput = oidcOrigins === undefined ? (explicit ? [] : [origin]) : oidcOrigins
  if (!Array.isArray(oidcInput) || oidcInput.length > allowed.size) throw new TypeError('Invalid OIDC origins')
  const oidcAllowed = new Set()
  for (const value of oidcInput) {
    if (!allowed.has(value) || oidcAllowed.has(value)) throw new TypeError('Invalid OIDC origin')
    oidcAllowed.add(value)
  }
  const bindings = new WeakMap()
  return Object.freeze({
    origins: Object.freeze([...allowed]),
    passkeyAllowed: value => passkeyAllowed.has(value),
    oidcAllowed: value => oidcAllowed.has(value),
    requiresContext: !legacyOrigin,
    resolve(request) {
      if (!request || (typeof request !== 'object' && typeof request !== 'function')) return null
      if (bindings.has(request)) return bindings.get(request)
      try {
        const value = resolveRequestOrigin ? resolveRequestOrigin(request) : legacyOrigin
        const bound = typeof value === 'string' && allowed.has(value) ? value : null
        bindings.set(request, bound)
        return bound
      } catch { bindings.set(request, null); return null }
    },
  })
}
