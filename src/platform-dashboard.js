import { httpResponse } from './host.js'

const columns = { desktop: 12, tablet: 8, mobile: 4 }
const forbiddenIds = new Set(['__proto__', 'constructor', 'prototype'])
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 160 &&
  !forbiddenIds.has(id) && !/[\u0000-\u001f\u007f]/.test(id)

// Layout is presentation data only. Validate it as untrusted input even though
// it has no effect on which metrics or plugin data the user can access.
export function validateDashboardLayout(layout) {
  if (layout === null) return null
  if (!record(layout) || layout.version !== 3 ||
      Object.keys(layout).some(key => !['version', 'order', 'hidden', 'hiddenByMode', ...Object.keys(columns)].includes(key))) {
    throw new TypeError('Invalid dashboard layout')
  }
  for (const name of ['order', 'hidden']) {
    const entries = layout[name]
    if (!Array.isArray(entries) || entries.length > 500 || entries.some(id => !validId(id)) ||
        new Set(entries).size !== entries.length) throw new TypeError('Invalid dashboard layout')
  }
  if (layout.hiddenByMode !== undefined) {
    const values = layout.hiddenByMode
    if (!record(values) || Object.keys(values).length !== 3 ||
        Object.keys(columns).some(mode => !Array.isArray(values[mode]) || values[mode].length > 500 ||
          values[mode].some(id => !validId(id)) || new Set(values[mode]).size !== values[mode].length)) {
      throw new TypeError('Invalid dashboard layout')
    }
  }
  for (const [name, width] of Object.entries(columns)) {
    const positions = layout[name]
    if (name !== 'desktop' && positions === null) continue
    if (!record(positions) || Object.keys(positions).length > 500) throw new TypeError('Invalid dashboard layout')
    for (const [id, pos] of Object.entries(positions)) {
      if (!validId(id) || !record(pos) || Object.keys(pos).length !== 4 ||
          !['x', 'y', 'w', 'h'].every(key => Number.isSafeInteger(pos[key])) ||
          pos.w < 2 || pos.w > width || pos.x < 0 || pos.x + pos.w > width ||
          pos.y < 0 || pos.y > 10000 || pos.h < 2 || pos.h > 12) throw new TypeError('Invalid dashboard layout')
    }
  }
  return layout
}

export function installDashboardRoutes(host, state, _origin, acquireLockedSession) {
  const path = '/v1/system/dashboard/layout'
  const options = { public: true, authenticate: 'optional' }
  const userSession = principal => principal?.kind === 'user' && principal.credential?.kind === 'session'
  const removeGet = host.registerSystemRoute(path, { ...options, method: 'GET' }, async (_request, { principal }) => {
    if (!userSession(principal)) return httpResponse(403, { error: 'forbidden' })
    const refresh = host.context.get('platformRefreshPrincipal', false)
    const current = typeof refresh === 'function' ? await refresh(principal) : null
    if (!userSession(current) || current.id !== principal.id) return httpResponse(403, { error: 'forbidden' })
    return { layout: state.read().layouts?.[current.id] ?? null }
  })
  const removePost = host.registerSystemRoute(path,
    { ...options, method: 'POST', body: 'json', maxBodyBytes: 512 * 1024 }, async (request, { principal, input, trustedOrigin }) => {
      if (!userSession(principal) || !trustedOrigin || request.headersDistinct?.origin?.length !== 1 || request.headers.origin !== trustedOrigin) {
        return httpResponse(403, { error: 'forbidden' })
      }
      if (!record(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'layout')) {
        return httpResponse(400, { error: 'invalid_input' })
      }
      try { validateDashboardLayout(input.layout) }
      catch { return httpResponse(400, { error: 'invalid_input' }) }
      let lease
      try {
        // Holding the identity write lock through the synchronous state commit
        // closes the race with revocation from another process.
        lease = acquireLockedSession(principal)
        const current = lease?.principal
        if (!userSession(current) || current.id !== principal.id || !Array.isArray(current.permissions) ||
            !current.permissions.includes('dashboard:manage')) {
          return httpResponse(403, { error: 'forbidden' })
        }
        state.update(root => {
          if (!record(root.layouts)) root.layouts = {}
          if (input.layout === null) delete root.layouts[current.id]
          else root.layouts[current.id] = input.layout
        })
        return { layout: input.layout }
      } catch {
        return httpResponse(503, { error: 'unavailable' })
      } finally { lease?.release() }
    })
  return () => { removePost(); removeGet() }
}
