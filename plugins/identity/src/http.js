import { IdentityError } from './errors.js'

const passwordAttemptWindowMs = 60_000
const attemptsPerIdentity = 10
const maxTrackedAttempts = 4096
const maxConcurrentAttempts = 2
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const bearerShape = /^Bearer ([^\s,]+)$/i

function parseOrigin(origin) {
  if (typeof origin !== 'string' || origin.trim() !== origin) {
    throw new TypeError('Identity requires one canonical browser origin')
  }
  const url = new URL(origin)
  const secure = url.protocol === 'https:'
  const loopback = url.protocol === 'http:' && loopbackHosts.has(url.hostname)
  if (!(secure || loopback) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('Identity requires an HTTPS origin or an explicit loopback HTTP origin')
  }
  return url
}

export function sessionCookieName(origin) {
  return parseOrigin(origin).protocol === 'https:' ? '__Host-cordiss-session' : 'cordiss-session'
}

export function readSessionCookie(request, cookieName) {
  const header = request?.headers?.cookie
  if (typeof header !== 'string') return null
  let value = null
  for (const cookie of header.split(';')) {
    const part = cookie.trim()
    const separator = part.indexOf('=')
    if (separator < 0 || part.slice(0, separator) !== cookieName) continue
    if (value !== null) return null
    value = part.slice(separator + 1)
  }
  return value || null
}

export function createRequestAuthenticator(store, { origin } = {}) {
  const cookieName = sessionCookieName(origin)
  return function authenticate(request) {
    const authorization = request?.headers?.authorization
    if (authorization !== undefined) {
      if (request.headersDistinct?.authorization?.length > 1) return null
      const token = typeof authorization === 'string' && bearerShape.exec(authorization)?.[1]
      return token ? store.resolveApiKey(token) : null
    }

    const token = readSessionCookie(request, cookieName)
    return token ? store.resolveSession(token) : null
  }
}

function sessionCookie(name, secure, token = '', maxAge = 0) {
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

function json(status, body, headers) {
  return {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
    body,
  }
}

class HttpError extends Error {
  constructor(code, status, headers) {
    super(code)
    this.code = code
    this.status = status
    this.headers = headers
  }
}

function errorResult(error) {
  if (error instanceof HttpError) return json(error.status, { error: error.code }, error.headers)
  if (!(error instanceof IdentityError) || !Number.isInteger(error.status) ||
      error.status < 400 || (error.status > 499 && !(error.status === 503 &&
          ['credential_provider_unavailable', 'credential_storage_unavailable'].includes(error.code))) || typeof error.code !== 'string' ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(error.code)) throw error
  return json(error.status, { error: error.code })
}

function createPasswordLimiter() {
  const attempts = new Map()
  let concurrent = 0

  return async function withLimit(key, code, checkPassword) {
    const now = Date.now()
    if (concurrent >= maxConcurrentAttempts) {
      throw new HttpError(code, 429, { 'Retry-After': '1' })
    }

    let entry = attempts.get(key)
    if (entry?.expiresAt <= now) {
      attempts.delete(key)
      entry = undefined
    }
    if (!entry) {
      if (attempts.size >= maxTrackedAttempts) {
        for (const [key, value] of attempts) {
          if (value.expiresAt <= now) attempts.delete(key)
        }
        if (attempts.size >= maxTrackedAttempts) {
          throw new HttpError(code, 429, { 'Retry-After': '60' })
        }
      }
      entry = { count: 0, expiresAt: now + passwordAttemptWindowMs }
      attempts.set(key, entry)
    }
    if (entry.count >= attemptsPerIdentity) {
      const seconds = Math.ceil((entry.expiresAt - now) / 1000)
      throw new HttpError(code, 429, { 'Retry-After': String(seconds) })
    }

    entry.count += 1
    concurrent += 1
    try {
      return await checkPassword()
    } finally {
      concurrent -= 1
    }
  }
}

export function createIdentityRoutes(store, { origin, passkeys, oidc, verification } = {}) {
  const url = parseOrigin(origin)
  const secure = url.protocol === 'https:'
  const cookieName = sessionCookieName(origin)
  const limitPassword = createPasswordLimiter()
  const limitCeremony = createPasswordLimiter()
  const publicAccess = { public: true }
  const sessionAccess = { ...publicAccess, authenticate: 'optional' }

  function sessionMutation(action) {
    return async ({ request, input, principal }) => {
      if (request.headers.origin !== url.origin) return json(403, { error: 'origin_forbidden' })
      try {
        return await action(request, input, principal)
      } catch (error) {
        return errorResult(error)
      }
    }
  }

  function sessionRead(action) {
    return ({ principal, params, request }) => {
      try {
        return json(200, action(principal, params, request))
      } catch (error) {
        return errorResult(error)
      }
    }
  }

  function personalMutation(path, action, maxBodyBytes) {
    return {
      method: 'POST', path, access: sessionAccess, body: 'json', maxBodyBytes,
      handle: sessionMutation(async (_request, input, principal) => json(200, await action(principal, input))),
    }
  }

  function usageOptions(request) {
    const search = new URL(request.url, url.origin).searchParams
    if ([...search.keys()].some(key => !['cursor', 'limit'].includes(key)) ||
        search.getAll('cursor').length > 1 || search.getAll('limit').length > 1) {
      throw new IdentityError('invalid_query', 400)
    }
    const cursor = search.get('cursor') ?? undefined
    const rawLimit = search.get('limit')
    if (rawLimit !== null && !/^[1-9][0-9]{0,2}$/.test(rawLimit)) throw new IdentityError('invalid_limit', 400)
    return { cursor, ...(rawLimit !== null && { limit: Number(rawLimit) }) }
  }

  function credentialUsageOptions(request) {
    const search = new URL(request.url, url.origin).searchParams
    const options = Object.create(null)
    for (const [key, value] of search) {
      if (!['cursor', 'limit', 'pluginId', 'model', 'from', 'until'].includes(key) || Object.hasOwn(options, key)) {
        throw new IdentityError('invalid_query', 400)
      }
      if (key === 'limit') {
        if (!/^(?:[1-9][0-9]?|100)$/.test(value)) throw new IdentityError('invalid_limit', 400)
        options.limit = Number(value)
        continue
      }
      if ((key === 'cursor' && !/^[A-Za-z0-9_-]{1,1024}$/.test(value)) ||
          (key === 'pluginId' && !/^[a-z][a-z0-9-]{0,63}$/.test(value)) ||
          (key === 'model' && (!value || value.length > 512 || /[\p{Cc}]/u.test(value))) ||
          (['from', 'until'].includes(key) && (value.length > 40 || !Number.isFinite(Date.parse(value))))) {
        throw new IdentityError('invalid_query', 400)
      }
      options[key] = value
    }
    if (options.from && options.until && Date.parse(options.from) >= Date.parse(options.until)) throw new IdentityError('invalid_query', 400)
    return options
  }

  function signedIn(session, additional = {}) {
    const maxAge = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000))
    return json(200, { principal: session.principal, profile: store.readProfile(session.principal, { summary: true }) }, {
      'Set-Cookie': sessionCookie(cookieName, secure, session.token, maxAge), ...additional,
    })
  }

  function ceremony(action, request) {
    return limitCeremony('address:' + (request.remoteAddress ?? 'unknown'), 'authentication_rate_limited', action)
  }

  function startSso(request, principal, input, purpose) {
    return ceremony(async () => {
      let binding
      if (purpose === 'link') binding = await limitPassword('subject:' + store.sessionBinding(principal).subjectId,
        'password_rate_limited', () => store.confirmPassword(principal, input?.currentPassword))
      if (purpose === 'verify') {
        verification.startProvider(principal, input?.id)
        binding = store.sessionBinding(principal)
      }
      if (purpose === 'login' && input?.rememberDevice !== undefined && typeof input.rememberDevice !== 'boolean') {
        throw new IdentityError('invalid_input', 400)
      }
      const { url: location, setCookie } = await oidc.start({
        providerId: input?.providerId, purpose, subjectId: binding?.subjectId,
        sessionDigest: binding?.sessionId, verificationId: purpose === 'verify' ? input?.id : undefined,
        ...(purpose === 'login' && { rememberDevice: input?.rememberDevice }),
      })
      return json(200, { url: location }, { 'Set-Cookie': setCookie })
    }, request)
  }

  function browserPost(path, handle, { guest = false, maxBodyBytes = 8192 } = {}) {
    return { method: 'POST', path, body: 'json', maxBodyBytes, access: guest ? publicAccess : sessionAccess,
      handle: sessionMutation(handle) }
  }

  function securityOptions(principal) {
    const { subjectId } = store.sessionBinding(principal)
    return { passkeysSupported: passkeys.enabled, passkeys: passkeys.enabled ? passkeys.list(principal) : [],
      providers: oidc.providers(), connections: oidc.list(subjectId) }
  }

  async function redirectFromProvider(request) {
    const result = await oidc.finish({ url: request.url, cookie: request.headers.cookie })
    const cookies = [oidc.clearCookie()]
    let outcome
    let destination = '/overview'
    if (result.purpose === 'verify') {
      outcome = 'verification'
      try {
        if (result.error) verification.rejectOidc(result)
        else verification.approveOidc(result)
      } catch (error) {
        if (!(error instanceof IdentityError)) throw error
      }
    } else if (result.purpose === 'link') {
      outcome = result.error === 'sso_link_conflict' ? 'link-conflict' : result.error ? 'link-failed' : 'linked'
      destination = '/app/plugins/identity/me'
    } else if (!result.error) {
      const session = store.loginWithSubject(result.subjectId, result.rememberDevice === true)
      if (session) cookies.unshift(signedIn(session).headers['Set-Cookie'])
      outcome = session ? 'signed-in' : 'sign-in-failed'
    } else outcome = result.error === 'sso_not_linked' ? 'not-linked' : 'sign-in-failed'
    return json(303, undefined, {
      Location: destination + '?auth=' + outcome,
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': cookies,
    })
  }

  return [
    {
      method: 'POST',
      path: 'login',
      access: publicAccess,
      body: 'json',
      handle: sessionMutation(async (request, input) => {
        if (input === null || typeof input !== 'object' || Array.isArray(input) ||
            typeof input.username !== 'string' || typeof input.password !== 'string' ||
            (input.rememberDevice !== undefined && typeof input.rememberDevice !== 'boolean')) {
          return json(400, { error: 'invalid_input' })
        }
        const address = request.remoteAddress ?? request.socket?.remoteAddress ?? 'unknown'
        const session = await limitPassword('address:' + address, 'login_rate_limited', () => store.login({
          username: input.username,
          password: input.password,
          rememberDevice: input.rememberDevice === true,
        }))
        if (!session) return json(401, { error: 'invalid_credentials' })
        return signedIn(session)
      }),
    },
    {
      method: 'POST',
      path: 'logout',
      access: { ...publicAccess, authenticate: 'optional' },
      handle: sessionMutation((_request, _input, principal) => {
        store.logout(principal)
        return json(200, { ok: true }, { 'Set-Cookie': sessionCookie(cookieName, secure) })
      }),
    },
    {
      method: 'GET',
      path: 'me',
      access: sessionAccess,
      handle: ({ principal = null }) => json(200, { principal,
        ...(principal?.credential.kind === 'session' && { profile: store.readProfile(principal, { summary: true }) }),
      }),
    },
    {
      method: 'GET', path: 'me/profile', access: sessionAccess,
      handle: sessionRead(principal => store.readProfile(principal)),
    },
    personalMutation('me/profile', store.updateProfile, 1100 * 1024),
    {
      method: 'GET', path: 'me/profile/visibility', access: sessionAccess,
      handle: sessionRead(store.readProfileVisibility),
    },
    personalMutation('me/profile/visibility', store.updateProfileVisibility),
    {
      method: 'GET', path: 'profiles/:id', access: sessionAccess,
      handle: sessionRead((principal, params) => store.readPublicProfile(principal, params?.id)),
    },
    personalMutation('me/password', (principal, input) => {
      if (!principal) throw new IdentityError('unauthenticated', 401)
      if (principal.credential?.kind !== 'session') throw new IdentityError('forbidden', 403)
      return limitPassword('subject:' + principal.id, 'password_rate_limited', () => store.changePassword(principal, input))
    }, 16 * 1024),
    {
      method: 'GET', path: 'me/keys', access: sessionAccess,
      handle: sessionRead(principal => ({ keys: store.listKeys(principal, { selfOnly: true }) })),
    },
    personalMutation('me/keys', (principal, input) => store.createKey(principal, input, { selfOnly: true }), 48 * 1024),
    personalMutation('me/keys/rotate', (principal, input) => store.rotateKey(principal, input, { selfOnly: true }), 48 * 1024),
    personalMutation('me/keys/revoke', (principal, input) => store.revokeKey(principal, input, { selfOnly: true })),
    personalMutation('me/keys/disable', store.disablePersonalKey),
    personalMutation('me/keys/enable', store.enablePersonalKey),
    personalMutation('me/keys/delete', store.deletePersonalKey),
    {
      method: 'GET', path: 'me/keys/:id/usage', access: sessionAccess,
      handle: sessionRead((principal, params, request) => store.readPersonalKeyUsage(principal, params?.id, usageOptions(request))),
    },
    ...(store.personalCredentials ? [
      {
        method: 'GET', path: 'me/credentials', access: sessionAccess,
        handle: sessionRead(store.personalCredentials.list),
      },
      personalMutation('me/credentials', store.personalCredentials.issue, 48 * 1024),
      personalMutation('me/credentials/manage', store.personalCredentials.manage, 48 * 1024),
      {
        method: 'GET', path: 'me/credentials/:type/:id/usage', access: sessionAccess,
        async handle({ principal, params, request }) {
          try {
            return json(200, await store.personalCredentials.usage(principal, params.type, params.id, credentialUsageOptions(request)))
          } catch (error) {
            return errorResult(error)
          }
        },
      },
    ] : []),
    {
      method: 'GET', path: 'me/sessions', access: sessionAccess,
      handle: sessionRead(principal => ({ sessions: store.listSessions(principal) })),
    },
    personalMutation('me/sessions/revoke', store.revokeSession),
    personalMutation('me/sessions/revoke-others', store.revokeOtherSessions, 4096),
    {
      method: 'GET', path: 'me/login-history', access: sessionAccess,
      handle: sessionRead(principal => ({ entries: store.listLoginHistory(principal) })),
    },
    ...(!passkeys || !oidc || !verification ? [] : [
      {
        method: 'GET', path: 'login-options', access: publicAccess,
        handle: () => json(200, { origin: url.origin, passkeys: passkeys.enabled, providers: oidc.providers() }),
      },
      { method: 'GET', path: 'me/security', access: sessionAccess, handle: sessionRead(securityOptions) },
      browserPost('passkeys/login/options', (request, input) => ceremony(async () => json(200, await passkeys.startLogin(input)), request), { guest: true }),
      browserPost('passkeys/login/finish', (request, input) => ceremony(async () => {
        const session = await passkeys.finishLogin(input)
        if (!session) throw new IdentityError('passkey_invalid', 401)
        return signedIn(session)
      }, request), { guest: true, maxBodyBytes: 96 * 1024 }),
      personalMutation('me/passkeys/options', async (principal, input) => {
        await limitPassword('subject:' + store.sessionBinding(principal).subjectId, 'password_rate_limited',
          () => store.confirmPassword(principal, input?.currentPassword))
        return passkeys.startRegistration(principal, { name: input?.name })
      }, 16 * 1024),
      personalMutation('me/passkeys/finish', passkeys.finishRegistration, 96 * 1024),
      personalMutation('me/passkeys/remove', passkeys.remove),
      browserPost('sso/start', (request, input) => startSso(request, null, input, 'login'), { guest: true }),
      browserPost('me/sso/link', (request, input, principal) => startSso(request, principal, input, 'link')),
      { method: 'GET', path: 'sso/callback', access: publicAccess, handle: ({ request }) => redirectFromProvider(request) },
      personalMutation('me/sso/unlink', (principal, input) => {
        const { subjectId, sessionId } = store.sessionBinding(principal)
        return oidc.unlink({ subjectId, sessionDigest: sessionId, providerId: input?.providerId })
      }),
      personalMutation('verification/options', (principal, input) => {
        verification.pending(principal, input?.id)
        const security = securityOptions(principal)
        return { passkey: security.passkeys.length > 0, providers: security.connections }
      }),
      personalMutation('verification/status', (principal, input) => verification.status(principal, input?.id)),
      personalMutation('verification/cancel', (principal, input) => {
        verification.cancel(principal, input?.id)
        return { ok: true }
      }),
      personalMutation('verification/passkey/options', (principal, input) => {
        verification.pending(principal, input?.id)
        return passkeys.startVerification(principal, input.id)
      }),
      personalMutation('verification/passkey/finish', async (principal, input) => {
        verification.pending(principal, input?.id)
        const { ceremonyId, response } = input
        await passkeys.finishVerification(principal, input.id, { ceremonyId, response })
        verification.approve(principal, input.id)
        return { verified: true }
      }, 96 * 1024),
      browserPost('verification/sso/start', (request, input, principal) => startSso(request, principal, input, 'verify')),
    ]),
  ]
}
