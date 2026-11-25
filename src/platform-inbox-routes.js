import { httpResponse } from './host.js'

export function installPlatformInboxRoutes(host, inbox) {
  const removers = []
  const opts = { public: true, authenticate: 'optional' }
  function route(path, method, handler) {
    removers.push(host.registerSystemRoute('/v1/system/inbox' + path,
      { ...opts, method, ...(method === 'POST' && { body: 'json', maxBodyBytes: 16 * 1024 }) },
      async (request, { principal, input, trustedOrigin }) => {
        if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return httpResponse(403, { error: 'forbidden' })
        if (method === 'POST' && (!trustedOrigin || request.headersDistinct?.origin?.length !== 1 || request.headers.origin !== trustedOrigin)) {
          return httpResponse(403, { error: 'forbidden' })
        }
        const refresh = host.context.get('platformRefreshPrincipal', false)
        const current = typeof refresh === 'function' ? await refresh(principal) : null
        if (!current || current.id !== principal.id || current.kind !== 'user' || current.credential?.kind !== 'session') return httpResponse(403, { error: 'forbidden' })
        try { return await handler(current, input) }
        catch (error) { return httpResponse(error instanceof TypeError ? 400 : 503,
          { error: error instanceof TypeError ? 'invalid_input' : 'unavailable' }) }
      }))
  }
  const admin = principal => principal.permissions.includes('identity:subjects:manage')
  const alertAdmin = principal => admin(principal) && principal.permissions.includes('plugins:develop')
  route('', 'GET', principal => ({ ...inbox.list(principal), canManage: admin(principal) }))
  route('/read', 'POST', (principal, input) => {
    if (!input || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'id')) throw new TypeError('Invalid message')
    return inbox.markRead(principal, input.id) ? { ok: true } : httpResponse(404, { error: 'not_found' })
  })
  route('/announcements', 'POST', (principal, input) => {
    if (!admin(principal)) return httpResponse(403, { error: 'forbidden' })
    if (!input || Object.keys(input).some(key => !['title', 'body', 'priority', 'deliverAt'].includes(key))) throw new TypeError('Invalid announcement')
    return inbox.announce(input)
  })
  route('/preferences', 'GET', principal => inbox.preferences(principal))
  route('/preferences', 'POST', (principal, input) => inbox.savePreferences(principal, input))
  route('/mail', 'GET', principal => admin(principal) ? inbox.mailSettings() : httpResponse(403, { error: 'forbidden' }))
  route('/mail', 'POST', (principal, input) => admin(principal) ? inbox.saveMailSettings(input) : httpResponse(403, { error: 'forbidden' }))
  route('/alerts', 'GET', principal => alertAdmin(principal) ? inbox.alertRules() : httpResponse(403, { error: 'forbidden' }))
  route('/alerts', 'POST', (principal, input) => alertAdmin(principal) ? inbox.saveAlertRule(input) : httpResponse(403, { error: 'forbidden' }))
  route('/alerts/remove', 'POST', (principal, input) => alertAdmin(principal) ? inbox.removeAlertRule(input) : httpResponse(403, { error: 'forbidden' }))
  route('/alerts/test', 'POST', (principal, input) => alertAdmin(principal) ? inbox.testAlertRule(input) : httpResponse(403, { error: 'forbidden' }))
  return () => { for (const remove of removers.reverse()) remove() }
}
