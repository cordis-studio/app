const segment = /^[a-z0-9][a-z0-9._~-]*$/i
const actionId = /^[a-z0-9-]+\.[a-z0-9-]+$/

export class PlatformRequestError extends Error {
  constructor(status, code) {
    super(`CordisS request failed (${status})`)
    this.status = status
    this.code = code
  }
}

async function request(path, { method = 'GET', input, body, headers, parameters, signal, raw = false } = {}) {
  const url = new URL(path, window.location.origin)
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/v1/')) {
    throw new TypeError('Request must target a CordisS API')
  }
  for (const [key, value] of Object.entries(parameters ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value))
  }
  const requestHeaders = new Headers(headers)
  if (input !== undefined) {
    if (body !== undefined) throw new TypeError('Choose JSON input or a raw body')
    requestHeaders.set('Content-Type', 'application/json')
  }
  const response = await fetch(url, {
    method, signal, redirect: 'error', credentials: 'same-origin', cache: 'no-store',
    headers: requestHeaders,
    body: input === undefined ? body : JSON.stringify(input),
  })
  if (response.ok && raw) return response
  if (response.status === 204) return undefined
  const payload = await response.json().catch(() => undefined)
  if (!response.ok || payload === undefined) {
    throw new PlatformRequestError(response.status, typeof payload?.error === 'string' ? payload.error : 'unavailable')
  }
  return payload
}

export function requestPlugin(pluginId, path, options) {
  if (!segment.test(pluginId) || !path.split('/').every(part => segment.test(part))) {
    throw new TypeError('Invalid CordisS plugin path')
  }
  return request(`/v1/plugins/${pluginId}/${path}`, options)
}

export function requestSystem(path, options) {
  if (!path.split('/').every(part => segment.test(part))) throw new TypeError('Invalid CordisS system path')
  return request(`/v1/system/${path}`, options)
}

export async function invokeAction(id, input = {}, { signal, verification } = {}) {
  if (!actionId.test(id)) throw new TypeError('Invalid CordisS action ID')
  const response = await request(`/v1/actions/${id}`, { method: 'POST',
    input: { input, ...(verification !== undefined && { verification }) }, signal })
  return response.result
}

export function prepareActionVerification(id, input, { signal } = {}) {
  if (!actionId.test(id)) throw new TypeError('Invalid CordisS action ID')
  return request(`/v1/actions/${id}/verification`, { method: 'POST', input: { input }, signal })
}

function validSessionResponse(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'principal')) return false
  const principal = payload.principal
  if (principal === null) return true
  const profile = payload.profile
  if (profile != null && (typeof profile !== 'object' || Array.isArray(profile) ||
      ['username', 'displayName', 'avatar'].some(key => profile[key] != null && typeof profile[key] !== 'string'))) return false
  return Boolean(principal && typeof principal === 'object' && !Array.isArray(principal) &&
    typeof principal.id === 'string' && principal.id.trim() && ['user', 'service'].includes(principal.kind) &&
    principal.credential && !Array.isArray(principal.credential) && ['session', 'api-key'].includes(principal.credential.kind) &&
    (principal.credential.kind !== 'session' || principal.kind === 'user') &&
    Array.isArray(principal.permissions) && principal.permissions.every(value => typeof value === 'string') &&
    (principal.groupIds === undefined || Array.isArray(principal.groupIds) && principal.groupIds.every(value => typeof value === 'string')))
}

function transientSessionFailure(error) {
  const status = error?.status
  return typeof status !== 'number' || status >= 500 || status >= 200 && status < 300 || status === 408 || status === 429
}

function explicitlyChangedSession(payload, previous) {
  const principal = payload?.principal
  if (!previous || !principal || typeof principal !== 'object' || Array.isArray(principal)) return false
  const id = principal.id
  return (id != null && (typeof id !== 'string' || id.trim()) && id !== previous.id) ||
    (principal.kind != null && principal.kind !== previous.kind) ||
    principal.credential?.kind !== 'session'
}

export function createSessionStore() {
  let state = { checked: false, principal: null, profile: null, unavailable: false, logoutState: null }
  let requestVersion = 0
  let changing
  let pendingRemoteRefresh = false
  let key
  let channel, stopWatching
  const subscribers = new Set()
  const notificationKey = 'cordiss.session.changed.v1'

  function update(principal, version, unavailable = false, profile = null, logoutState = null) {
    if (version !== requestVersion) return
    if (principal == null) profile = null
    const nextKey = JSON.stringify([principal, profile])
    if (state.checked && nextKey === key && state.unavailable === unavailable && state.logoutState === logoutState) return
    key = nextKey
    state = { checked: true, principal: principal ?? null, profile, unavailable, logoutState }
    for (const subscriber of subscribers) subscriber()
  }

  function startChecking() {
    requestVersion++
    state = { checked: false, principal: null, profile: null, unavailable: false, logoutState: null }
    key = undefined
    for (const subscriber of subscribers) subscriber()
  }

  function announce() {
    try {
      if (channel) channel.postMessage({ changed: true })
      else { window.localStorage.setItem(notificationKey, String(Date.now()) + ':' + Math.random()); window.localStorage.removeItem(notificationKey) }
    } catch {}
  }

  async function me({ signal } = {}) {
    // A failed logout must be retried, not silently undone by a focus refresh.
    if (state.logoutState === 'failed') throw new PlatformRequestError(503, 'unavailable')
    const version = ++requestVersion
    try {
      const payload = await requestPlugin('identity', 'me', { signal })
      if (!validSessionResponse(payload)) {
        if (!changing && !signal?.aborted && explicitlyChangedSession(payload, state.principal)) update(null, version, true)
        throw new PlatformRequestError(200, 'unavailable')
      }
      if (!changing && !signal?.aborted) update(payload.principal, version, false, payload.profile)
      return payload
    } catch (error) {
      if (!changing && !signal?.aborted) {
        const retain = transientSessionFailure(error) && state.principal?.credential?.kind === 'session'
        const unavailable = error?.status !== 401 && error?.status !== 403
        update(retain ? state.principal : null, version, unavailable, retain ? state.profile : null)
      }
      throw error
    } finally {
      // A route may cancel the newest refresh after a remote session change.
      // Do not leave the application indefinitely in the checking state.
      if (!changing && signal?.aborted && version === requestVersion && !state.checked &&
          !state.logoutState && subscribers.size) {
        queueMicrotask(() => {
          if (!changing && version === requestVersion && !state.checked && !state.logoutState && subscribers.size) {
            void me().catch(() => {})
          }
        })
      }
    }
  }

  async function changeSession(action, input, signal) {
    const operation = Symbol(action)
    changing = operation
    requestVersion++
    // Clear sensitive UI as soon as logout is requested, even if it fails.
    if (action === 'logout') update(null, requestVersion, true, null, 'pending')
    else if (state.principal) update(null, requestVersion, true)
    try {
      const payload = await requestPlugin('identity', action, { method: 'POST', input, signal })
      if (action !== 'logout' && (!validSessionResponse(payload) || payload.principal?.credential?.kind !== 'session')) {
        throw new PlatformRequestError(200, 'unavailable')
      }
      if (changing === operation && !signal?.aborted) {
        if (!pendingRemoteRefresh) update(action === 'logout' ? null : payload.principal, ++requestVersion, false, payload?.profile)
        announce()
      }
      return payload
    } catch (error) {
      if (action === 'logout' && changing === operation) {
        pendingRemoteRefresh = false
        update(null, ++requestVersion, true, null, 'failed')
      }
      // A malformed success can still have changed the shared session cookie.
      if (action !== 'logout' && changing === operation && error?.status >= 200 && error.status < 300) announce()
      throw error
    } finally {
      if (changing === operation) {
        changing = undefined
        if (pendingRemoteRefresh) { pendingRemoteRefresh = false; void me().catch(() => {}) }
      }
    }
  }

  function login(input, { signal } = {}) {
    return changeSession('login', input, signal)
  }

  function logout({ signal } = {}) {
    return changeSession('logout', undefined, signal)
  }

  function watchSessionChanges() {
    if (typeof window === 'undefined') return () => {}
    const changed = () => {
      if (state.logoutState) update(null, ++requestVersion, true, null, state.logoutState)
      else startChecking()
      if (changing) pendingRemoteRefresh = true
      else if (state.logoutState !== 'failed') void me().catch(() => {})
    }
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel(notificationKey)
      channel.onmessage = event => { if (event.data?.changed === true) changed() }
      return () => { channel?.close(); channel = undefined }
    }
    const storage = event => { if (event.key === notificationKey && event.newValue !== null) changed() }
    window.addEventListener('storage', storage)
    return () => window.removeEventListener('storage', storage)
  }

  return {
    me, login, logout,
    loginWithPasskey(input, { signal } = {}) {
      return changeSession('passkeys/login/finish', input, signal)
    },
    setProfile(subjectId, profile) {
      if (state.principal?.id === subjectId) update(state.principal, ++requestVersion, false, profile)
    },
    getSnapshot: () => state,
    subscribe(subscriber) {
      subscribers.add(subscriber)
      if (subscribers.size === 1) stopWatching = watchSessionChanges()
      return () => {
        subscribers.delete(subscriber)
        if (!subscribers.size) { stopWatching?.(); stopWatching = undefined }
      }
    },
  }
}
