// Account photos are held only in bounded process memory, keyed by the same
// authenticated principal / connection / authorization epoch as cloud cache.
export function registerGoogleAccountAvatar(ctx, { locations, visible, sameConnection, connectionBinding, cacheFor, snapshotFor, isDenied, recordDenial,
  google, lifecycle, leaseSource, respond, now = Date.now }) {
  const entries = new Map(), owners = new Map()
  const maxEntries = 64, maxBytes = 4 * 1024 * 1024, maxAge = 7 * 24 * 60 * 60 * 1000, minRefresh = 30_000
  let active = 0
  const response = (status, body) => respond(status, body, { 'Cache-Control': 'no-store' })
  function clear(id) { for (const [key, value] of entries) if (value.sourceId === id) entries.delete(key) }
  function image(entry) {
    return entry?.image && now() >= entry.readAt && now() - entry.readAt < maxAge ?
      { mime: entry.image.mime, data: entry.image.bytes.toString('base64') } : null
  }
  function payload(entry, status, allowed = true, retryAfterMs) {
    const value = allowed ? image(entry) : null
    return { status, image: value, validForMs: value ? Math.max(0, entry.readAt + maxAge - now()) : 0,
      ...(Number.isSafeInteger(retryAfterMs) && { retryAfterMs }) }
  }
  function trim() {
    let bytes = [...entries.values()].reduce((total, entry) => total + (entry.image?.bytes.length ?? 0), 0)
    while (entries.size > maxEntries || bytes > maxBytes) {
      const [key, entry] = entries.entries().next().value
      entries.delete(key); bytes -= entry.image?.bytes.length ?? 0
    }
  }
  ctx.platformRoutes.register('account-avatar', { permission: 'storage:access' }, async (request, { principal, signal: requestSignal, reauthorize }) => {
    let lease, owned = false, source, binding, connection, snapshot, attemptEntry
    try {
      const query = new URL(request.url, 'http://localhost').searchParams
      if ([...query.keys()].some(key => !['source', 'cached'].includes(key) || query.getAll(key).length !== 1) ||
          query.getAll('source').length !== 1 || query.has('cached') && query.get('cached') !== '1') return response(400, { error: 'invalid_input' })
      const id = query.get('source')
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(id ?? '')) return response(400, { error: 'invalid_input' })
      source = locations().find(item => item.id === id && item.type === 'google-drive' && visible(principal, item))
      if (!source || !google) return response(404, { error: 'not_found' })
      if (typeof reauthorize !== 'function' || await reauthorize() !== true) return response(403, { error: 'forbidden' })
      snapshot = snapshotFor(principal, source)
      binding = snapshot.cache?.namespace
      connection = connectionBinding(principal, source)
      if (!binding) return response(403, { error: 'forbidden' })
      const valid = async () => {
        if (typeof reauthorize !== 'function' || await reauthorize() !== true) return false
        const current = locations().find(item => item.id === id && visible(principal, item))
        return Boolean(current && sameConnection(source, current) && cacheFor(principal, current)?.namespace === binding)
      }
      let entry = entries.get(binding)
      if (!entry) { entry = { sourceId: id, principalId: principal.id, image: null, readAt: 0, lastAttempt: -Infinity }; entries.set(binding, entry); trim() }
      if (entry.sourceId !== id || entry.principalId !== principal.id) return response(403, { error: 'forbidden' })
      if (isDenied(id)) {
        if (!await valid()) return response(403, { error: 'forbidden' })
        return response(200, payload(null, 'failed'))
      }
      if (query.has('cached')) {
        if (!await valid()) return response(403, { error: 'forbidden' })
        return response(200, payload(entry, 'unknown'))
      }
      // A cached success is not an online check. Limit repeated mount/focus
      // requests without reporting the old result as current connectivity.
      if (entry.pending || now() - entry.lastAttempt < minRefresh || active >= 8 || (owners.get(principal.id) ?? 0) >= 3) {
        if (!await valid()) return response(403, { error: 'forbidden' })
        const retry = entry.pending ? 1_000 : active >= 8 || (owners.get(principal.id) ?? 0) >= 3 ? 2_000 :
          Math.max(1_000, minRefresh - (now() - entry.lastAttempt))
        return response(200, payload(entry, 'unknown', true, retry))
      }
      entry.lastAttempt = now(); entry.pending = true; attemptEntry = entry; active++; owned = true
      owners.set(principal.id, (owners.get(principal.id) ?? 0) + 1)
      lease = leaseSource(id, AbortSignal.any([lifecycle.signal, requestSignal, AbortSignal.timeout(10_000)]))
      const authorize = async () => !lease.signal.aborted && await valid()
      const result = await google.accountAvatar(source, lease.signal, authorize)
      lease.signal.throwIfAborted()
      if (!await authorize() || entries.get(binding) !== entry) return response(409, { error: 'conflict' })
      if (result.image) { entry.image = result.image; entry.readAt = now() }
      else if (!result.keepPrevious) { entry.image = null; entry.readAt = 0 }
      entries.delete(binding); entries.set(binding, entry); trim()
      return response(200, payload(entry, 'connected'))
    } catch (error) {
      const providerDenied = source && binding && snapshot && ['credentials_unavailable', 'forbidden', 'not_found'].includes(error?.code)
      let recorded = false
      if (providerDenied) {
        try { recorded = recordDenial(principal, source, snapshot) === true }
        catch (failure) { if (failure?.code === 'cache_context_changed') return response(409, { error: 'conflict' }) }
      }
      if (requestSignal?.aborted || lifecycle.signal.aborted) {
        if (!providerDenied && attemptEntry && entries.get(binding) === attemptEntry) attemptEntry.lastAttempt = -Infinity
        return response(503, { error: 'unavailable' })
      }
      const code = lease?.signal.aborted && lease.signal.reason?.name === 'TimeoutError' ? 'upstream_unavailable' : error?.code
      if (source && binding) {
        try {
          if (typeof reauthorize !== 'function' || await reauthorize() !== true) return response(403, { error: 'forbidden' })
          const current = locations().find(item => item.id === source.id && visible(principal, item))
          if (!current || !sameConnection(source, current) || connectionBinding(principal, current) !== connection) {
            return response(409, { error: 'conflict' })
          }
          if (providerDenied) {
            return recorded ? response(200, payload(null, 'failed')) : response(503, { error: 'unavailable' })
          }
          if (cacheFor(principal, current)?.namespace !== binding) return response(409, { error: 'conflict' })
          if (code === 'upstream_unavailable' && !isDenied(source.id)) return response(200, payload(entries.get(binding), 'unknown', true, 60_000))
        } catch { /* No local authorization means no cached image. */ }
      }
      return response(503, { error: 'unavailable' })
    } finally {
      lease?.release()
      if (owned) {
        if (attemptEntry) attemptEntry.pending = false
        active--; const count = owners.get(principal.id) - 1
        if (count) owners.set(principal.id, count); else owners.delete(principal.id)
      }
    }
  })
  ctx.effect(() => () => entries.clear())
  return clear
}
