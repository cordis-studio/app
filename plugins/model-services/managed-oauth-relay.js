import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const lifetime = 5 * 60 * 1000
const specs = Object.freeze({
  codex: { host: 'localhost', port: 1455, path: '/auth/callback' },
  claude: { host: 'localhost', port: 54545, path: '/callback' },
  antigravity: { host: 'localhost', port: 51121, path: '/oauth-callback' },
  // Devin requires an IPv4 loopback callback, while the managed TLS server
  // occupies its original port. The returned authorization URL is adapted.
  devin: { host: '127.0.0.1', port: 0, path: '/callback' },
})
export function managedCallbackRedirect(provider, proxyPort) {
  const spec = specs[provider]
  if (!spec) return null
  const port = provider === 'devin' ? proxyPort : spec.port
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('oauth_callback_unavailable')
  return `http://${spec.host}:${port}${spec.path}`
}
const same = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
const bad = response => { response.writeHead(400, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' }); response.end('Invalid callback') }

/** Browser callback listener. It never forwards a code itself: the originating
 * authenticated user must poll/finish through the regular management routes. */
export function createManagedOAuthRelay({ callbackSpecs = specs, timeoutMs = lifetime } = {}) {
  const providers = new Map(), sessions = new Map()
  let closed = false

  async function reserve(provider, { sourceId, generation } = {}) {
    const spec = callbackSpecs[provider]
    if (!spec) return null
    if (closed || providers.has(provider)) throw new Error('oauth_callback_unavailable')
    // Reserve the provider slot synchronously, before any await or bind.
    const entry = { provider, spec, sourceId, generation, servers: [], state: null, payload: null, sessionId: null, closed: false, timer: null }
    providers.set(provider, entry)
    const stopListeners = () => {
      for (const server of entry.servers.splice(0)) {
        server.close()
        server.closeIdleConnections?.()
      }
    }
    function cancel() {
      if (entry.closed) return
      entry.closed = true; clearTimeout(entry.timer); stopListeners()
      if (providers.get(provider) === entry) providers.delete(provider)
      if (entry.sessionId && sessions.get(entry.sessionId) === entry) sessions.delete(entry.sessionId)
      entry.payload = null; entry.state = null
    }
    entry.cancel = cancel
    const respond = (req, res) => {
      if (entry.closed || !entry.state || entry.payload || req.method !== 'GET' || typeof req.url !== 'string' ||
          req.url.length > 8192 || !req.url.startsWith('/') || req.url.startsWith('//') ||
          req.headers.host !== `${spec.host}:${entry.port}` || req.headers['transfer-encoding'] ||
          req.headers['content-length'] && req.headers['content-length'] !== '0') return bad(res)
      let url
      try { url = new URL(req.url, `http://${spec.host}:${entry.port}`) } catch { return bad(res) }
      const query = url.searchParams
      if (url.pathname !== spec.path || url.hash || query.getAll('state').length !== 1 ||
          query.getAll('code').length > 1 || query.getAll('error').length > 1 ||
          query.has('code') === query.has('error') || !same(query.get('state'), entry.state)) return bad(res)
      const code = query.get('code'), error = query.get('error')
      if (code !== null && !valid(code) || error !== null && !valid(error)) return bad(res)
      // Claim synchronously; concurrent or replayed callbacks cannot overwrite it.
      entry.payload = { state: entry.state, ...(code !== null ? { code } : { error }) }
      const nonce = randomBytes(16).toString('base64')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'` })
      res.end(`<!doctype html><meta charset="utf-8"><script nonce="${nonce}">history.replaceState(null,"",location.pathname)</script><p>已收到，请回到 CordisS。</p>`)
      stopListeners()
    }
    const bind = (host, port, ipv6Only = false) => new Promise((resolve, reject) => {
      const server = createServer({ maxHeaderSize: 8192 }, respond)
      server.maxHeadersCount = 32; server.headersTimeout = 5000; server.requestTimeout = 5000
      entry.servers.push(server)
      server.once('error', reject)
      server.listen({ host, port, exclusive: true, ...(ipv6Only && { ipv6Only: true }) }, () => {
        server.removeListener('error', reject)
        // Avoid process termination if a server fails after becoming ready.
        server.on('error', cancel)
        resolve(server.address().port)
      })
    })
    try {
      entry.port = await bind('127.0.0.1', spec.port)
      if (closed || entry.closed) throw new Error('oauth_callback_unavailable')
      if (spec.host === 'localhost') await bind('::1', entry.port, true)
      if (closed || entry.closed) throw new Error('oauth_callback_unavailable')
      entry.timer = setTimeout(cancel, timeoutMs); entry.timer.unref?.()
      return {
        redirectUri: `http://${spec.host}:${entry.port}${spec.path}`,
        activate({ id, state, sourceId, ownerId, generation }) {
          if (entry.closed || entry.state || !valid(id) || !valid(state) || !valid(sourceId) || !valid(ownerId) || !valid(generation) || sessions.has(id) ||
              entry.sourceId && entry.sourceId !== sourceId || entry.generation && !same(entry.generation, generation)) {
            throw new Error('oauth_callback_unavailable')
          }
          Object.assign(entry, { sessionId: id, state, sourceId, ownerId, generation })
          sessions.set(id, entry)
        },
        cancel,
      }
    } catch (error) { cancel(); throw error }
  }
  function matches(entry, { id, state, sourceId, ownerId, generation }) {
    return Boolean(entry && !entry.closed && entry.sessionId === id && same(entry.state, state) &&
      entry.sourceId === sourceId && entry.ownerId === ownerId && same(entry.generation, generation))
  }
  function hasPayload(session) { const entry = sessions.get(session.id); return matches(entry, session) && Boolean(entry.payload) }
  function take(session) {
    const entry = sessions.get(session.id)
    if (!matches(entry, session) || !entry.payload) return null
    const payload = entry.payload
    entry.cancel?.()
    return payload
  }
  function cancel(id) {
    const entry = sessions.get(id)
    if (!entry) return
    entry.cancel?.()
  }
  function cancelStale(sourceId, generation) {
    for (const entry of [...providers.values()]) {
      if (entry.sourceId === sourceId && entry.generation && !same(entry.generation, generation)) entry.cancel?.()
    }
  }
  function cancelAll() { for (const entry of [...providers.values()]) entry.cancel?.() }
  function close() { closed = true; cancelAll() }
  return { reserve, hasPayload, take, cancel, cancelStale, cancelAll, close }
}
