import { createHash, timingSafeEqual } from 'node:crypto'
import {
  allowInsecureRequests, authorizationCodeGrant, buildAuthorizationUrl, calculatePKCECodeChallenge,
  ClientSecretBasic, ClientSecretPost, customFetch, discovery, enableNonRepudiationChecks, None,
  randomNonce, randomPKCECodeVerifier, randomState,
} from 'openid-client'
import { readSessionCookie } from './http.js'
import { originCookieName, parseOrigin } from './origins.js'
import { IdentityError } from './errors.js'

const callbackPath = '/v1/plugins/identity/sso/callback'
const stateLifetime = 5 * 60 * 1000
const metadataLifetime = 5 * 60 * 1000
const maxPendingFlows = 1024
const maxCallbackLength = 16 * 1024
const browserTokenShape = /^[A-Za-z0-9_-]{43}$/
const verificationShape = /^[A-Za-z0-9_-]{8,128}$/
const providerIdShape = /^[a-z][a-z0-9-]{0,63}$/
const digestShape = /^[a-f0-9]{64}$/
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const providerKeys = new Set(['id', 'label', 'issuer', 'clientId', 'clientSecretEnv', 'clientAuth', 'allowLoopbackHttp'])
const clientAuthMethods = new Set(['client_secret_basic', 'client_secret_post', 'none'])

function digest(value) {
  return createHash('sha256').update(value).digest()
}

function failFlow(flow) {
  const { purpose, subjectId, sessionDigest, verificationId } = flow
  return { purpose, error: 'sso_failed', ...(purpose === 'verify' && { subjectId, sessionDigest, verificationId }) }
}

function containsText(value, limit = 256) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value)
}

function label(value) {
  if (containsText(value, 80)) return value
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Object.keys(value).length || Object.keys(value).some(key => !['en', 'zh-CN'].includes(key)) ||
      Object.values(value).some(item => !containsText(item, 80))) {
    throw new TypeError('OIDC provider label must be a string or a localized en/zh-CN label')
  }
  return Object.freeze({ ...value })
}

function isLoopback(url) {
  return url.protocol === 'http:' && loopbackHosts.has(url.hostname)
}

function providerUrl(value, allowLoopback) {
  const url = new URL(value)
  if ((url.protocol !== 'https:' && !(allowLoopback && isLoopback(url))) ||
      url.username || url.password || url.hash) {
    throw new TypeError('OIDC endpoints require HTTPS or an explicitly enabled loopback HTTP endpoint')
  }
  return url
}

function readProviders(providers, webOrigin, environment) {
  if (!Array.isArray(providers) || providers.length > 16) throw new TypeError('Invalid OIDC providers')
  const configured = new Map()
  const clients = new Set()
  for (const entry of providers) {
    if (!entry || Array.isArray(entry) || typeof entry !== 'object' ||
        Object.keys(entry).some(key => !providerKeys.has(key)) ||
        typeof entry.id !== 'string' || !providerIdShape.test(entry.id) || configured.has(entry.id) ||
        !containsText(entry.issuer, 2048) || !containsText(entry.clientId) ||
        !(entry.allowLoopbackHttp === undefined || typeof entry.allowLoopbackHttp === 'boolean')) {
      throw new TypeError('Invalid OIDC provider configuration')
    }
    const allowLoopback = entry.allowLoopbackHttp === true &&
      (isLoopback(webOrigin) || (webOrigin.protocol === 'https:' && loopbackHosts.has(webOrigin.hostname)))
    if (entry.allowLoopbackHttp && !allowLoopback) throw new TypeError('OIDC loopback mode requires a loopback app origin')
    const issuer = providerUrl(entry.issuer, allowLoopback)
    if (issuer.search || issuer.pathname.includes('/.well-known/')) throw new TypeError('Expected an OIDC issuer URL')
    const clientKey = JSON.stringify([issuer.href, entry.clientId])
    if (clients.has(clientKey)) throw new TypeError('Duplicate OIDC issuer and client ID')

    const method = entry.clientAuth ?? (entry.clientSecretEnv ? 'client_secret_basic' : 'none')
    if (!clientAuthMethods.has(method)) throw new TypeError('Unsupported OIDC client authentication method')
    if (entry.clientSecretEnv !== undefined &&
        (typeof entry.clientSecretEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry.clientSecretEnv))) {
      throw new TypeError('Invalid OIDC client secret environment variable')
    }
    const secret = entry.clientSecretEnv && environment[entry.clientSecretEnv]
    if (method === 'none' ? entry.clientSecretEnv !== undefined : typeof secret !== 'string' || !secret) {
      throw new TypeError('OIDC client authentication requires its configured secret environment variable')
    }
    const authentication = method === 'none' ? None() :
      method === 'client_secret_post' ? ClientSecretPost(secret) : ClientSecretBasic(secret)
    clients.add(clientKey)
    configured.set(entry.id, {
      id: entry.id,
      label: label(entry.label),
      clientId: entry.clientId,
      issuer,
      authentication,
      allowLoopback,
    })
  }
  return configured
}

export function createOidcService({ sql, transaction, origin, providers = [], now = Date.now, environment = process.env }) {
  const webOrigin = parseOrigin(origin)
  const secure = webOrigin.protocol === 'https:'
  const redirect = new URL(callbackPath, webOrigin.origin)
  const cookieName = originCookieName(origin, 'oidc')
  const configured = readProviders(providers, webOrigin, environment)
  const pending = new Map()
  if (configured.size && (typeof sql !== 'function' || typeof transaction !== 'function')) {
    throw new TypeError('OIDC service requires the identity database')
  }
  let closed = false

  function challengeCookie(binding = '', age = 0) {
    return `${cookieName}=${binding}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`
  }

  function providerFor(providerId) {
    const provider = configured.get(providerId)
    if (!provider) throw new IdentityError('sso_provider_unavailable', 404)
    return provider
  }

  function checkSession(subjectId, sessionDigest) {
    const row = typeof subjectId === 'string' && typeof sessionDigest === 'string' &&
      digestShape.test(sessionDigest) && sql(`
        SELECT 1 FROM sessions JOIN subjects ON subjects.id = sessions.subject_id
        WHERE sessions.digest = ? AND sessions.subject_id = ? AND sessions.expires_at > ? AND sessions.origin = ?
          AND subjects.kind = 'user' AND subjects.disabled = 0
      `).get(sessionDigest, subjectId, now(), webOrigin.origin)
    if (!row) throw new IdentityError('unauthenticated', 401)
  }

  function findLink(provider, subjectId) {
    return sql(`
      SELECT external_subject, linked_at FROM oidc_links
      WHERE issuer = ? AND client_id = ? AND subject_id = ?
    `).get(provider.issuer.href, provider.clientId, subjectId)
  }

  function list(subjectId) {
    return [...configured.values()].flatMap(provider => {
      const link = findLink(provider, subjectId)
      return link ? [{ providerId: provider.id, label: provider.label, linkedAt: link.linked_at }] : []
    })
  }

  function unlink({ subjectId, sessionDigest, providerId }) {
    const provider = providerFor(providerId)
    return transaction(() => {
      checkSession(subjectId, sessionDigest)
      const result = sql('DELETE FROM oidc_links WHERE issuer = ? AND client_id = ? AND subject_id = ?')
        .run(provider.issuer.href, provider.clientId, subjectId)
      if (!result.changes) throw new IdentityError('sso_link_unavailable', 404)
      return { ok: true }
    })
  }

  function getConfiguration(provider) {
    if (provider.metadata?.expiresAt > now()) return provider.metadata.value
    const execute = [enableNonRepudiationChecks]
    if (provider.allowLoopback) execute.unshift(allowInsecureRequests)
    const value = discovery(provider.issuer, provider.clientId, undefined, provider.authentication, {
      timeout: 8,
      execute,
      [customFetch]: (url, options) => fetch(providerUrl(url, provider.allowLoopback), { ...options, redirect: 'error' }),
    }).then(config => {
      const metadata = config.serverMetadata()
      if (providerUrl(metadata.issuer, provider.allowLoopback).href !== provider.issuer.href) {
        throw new Error('OIDC metadata did not identify the configured issuer')
      }
      for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
        providerUrl(metadata[key], provider.allowLoopback)
      }
      if (!Array.isArray(metadata.code_challenge_methods_supported) ||
          !metadata.code_challenge_methods_supported.includes('S256')) {
        throw new Error('OIDC provider does not support PKCE with S256')
      }
      return config
    }).catch(() => {
      if (provider.metadata?.value === value) provider.metadata = undefined
      throw new IdentityError('sso_provider_unavailable', 400)
    })
    provider.metadata = { value, expiresAt: now() + metadataLifetime }
    return value
  }

  async function start({ providerId, purpose, subjectId, sessionDigest, verificationId, rememberDevice }) {
    const provider = providerFor(providerId)
    if (closed || !['login', 'link', 'verify'].includes(purpose)) throw new IdentityError('invalid_input', 400)
    if (rememberDevice !== undefined && (purpose !== 'login' || typeof rememberDevice !== 'boolean')) {
      throw new IdentityError('invalid_input', 400)
    }
    const linked = purpose !== 'login'
    const verify = purpose === 'verify'
    if (linked) checkSession(subjectId, sessionDigest)
    if (purpose === 'link' && findLink(provider, subjectId)) {
      throw new IdentityError('sso_link_conflict', 409)
    }
    if (verify && (!findLink(provider, subjectId) ||
        typeof verificationId !== 'string' || !verificationShape.test(verificationId))) {
      throw new IdentityError('sso_link_unavailable', 404)
    }

    const config = await getConfiguration(provider)
    const codeVerifier = randomPKCECodeVerifier()
    const codeChallenge = await calculatePKCECodeChallenge(codeVerifier)
    const state = randomState()
    const nonce = randomNonce()
    const binding = randomState()
    const authorizationUrl = buildAuthorizationUrl(config, {
      redirect_uri: redirect.href,
      response_mode: 'query',
      scope: 'openid',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce,
      ...(purpose === 'link' && { prompt: 'select_account' }),
      ...(verify && { prompt: 'login', max_age: '0' }),
    })
    const startedAt = now()
    for (const [key, flow] of pending) {
      if (flow.expiresAt <= startedAt) pending.delete(key)
    }
    if (closed) throw new IdentityError('sso_provider_unavailable', 400)
    if (pending.size >= maxPendingFlows) throw new IdentityError('sso_rate_limited', 429)
    pending.set(state, {
      purpose, provider, config, codeVerifier, nonce,
      ...(purpose === 'login' && rememberDevice === true && { rememberDevice: true }),
      ...(linked && { subjectId, sessionDigest }),
      ...(verify && { verificationId }),
      binding: digest(binding),
      startedAt,
      expiresAt: startedAt + stateLifetime,
    })
    return { url: authorizationUrl.href, setCookie: challengeCookie(binding, stateLifetime / 1000) }
  }

  function applyIdentity(flow, externalSubject) {
    const { provider, purpose, subjectId, sessionDigest, verificationId } = flow
    const { issuer, clientId } = provider
    if (purpose === 'login') {
      const link = sql(`
        SELECT oidc_links.subject_id FROM oidc_links JOIN subjects ON subjects.id = oidc_links.subject_id
        WHERE issuer = ? AND client_id = ? AND external_subject = ? AND subjects.kind = 'user' AND subjects.disabled = 0
      `).get(issuer.href, clientId, externalSubject)
      if (!link) return { purpose, error: 'sso_not_linked' }
      return { purpose, subjectId: link.subject_id, ...(flow.rememberDevice && { rememberDevice: true }) }
    }
    return transaction(() => {
      checkSession(subjectId, sessionDigest)
      if (purpose === 'verify') {
        if (findLink(provider, subjectId)?.external_subject !== externalSubject) return failFlow(flow)
        return { purpose, subjectId, sessionDigest, verificationId }
      }
      const result = sql(`
        INSERT INTO oidc_links (issuer, client_id, external_subject, subject_id, linked_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING
      `).run(issuer.href, clientId, externalSubject, subjectId, now())
      return result.changes ? { purpose, subjectId } : { purpose, error: 'sso_link_conflict' }
    })
  }

  async function finish({ url, cookie }) {
    const failure = { purpose: 'login', error: 'sso_failed' }
    if (closed || typeof url !== 'string' || url.length > maxCallbackLength) return failure
    let callback
    try {
      callback = new URL(url, redirect)
    } catch {
      return failure
    }
    if (callback.origin !== redirect.origin || callback.pathname !== callbackPath ||
        callback.hash || callback.username || callback.password || callback.searchParams.getAll('state').length !== 1) {
      return failure
    }
    const state = callback.searchParams.get('state')
    const flow = browserTokenShape.test(state) && pending.get(state)
    const binding = readSessionCookie({ headers: { cookie } }, cookieName)
    if (!flow || !binding || !browserTokenShape.test(binding) || !timingSafeEqual(digest(binding), flow.binding)) {
      return failure
    }
    pending.delete(state)
    if (flow.expiresAt <= now()) return failFlow(flow)

    try {
      const tokens = await authorizationCodeGrant(flow.config, callback, {
        expectedState: state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.codeVerifier,
        ...(flow.purpose === 'verify' && { maxAge: 0 }),
      })
      const claims = tokens.claims()
      if (closed || flow.expiresAt <= now() || !claims || claims.iss !== flow.config.serverMetadata().issuer ||
          !containsText(claims.sub) || Buffer.byteLength(claims.sub, 'utf8') > 255 ||
          claims.exp <= Math.floor(now() / 1000) || (claims.azp !== undefined && claims.azp !== flow.provider.clientId)) {
        throw new IdentityError('sso_failed', 400)
      }
      if (flow.purpose === 'verify' &&
          (!Number.isInteger(claims.auth_time) || claims.auth_time < Math.floor(flow.startedAt / 1000) - 5 ||
           claims.auth_time > Math.floor(now() / 1000) + 30)) {
        throw new IdentityError('sso_failed', 400)
      }
      return applyIdentity(flow, claims.sub)
    } catch {
      // Provider errors can contain the authorization code, response or secrets.
      return failFlow(flow)
    }
  }

  return {
    providers: () => [...configured.values()].map(({ id, label }) => ({ id, label })),
    list, unlink, start, finish,
    clearCookie: () => challengeCookie(),
    close() {
      if (closed) return
      closed = true
      pending.clear()
    },
  }
}
