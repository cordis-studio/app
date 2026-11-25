import { SaxesParser } from 'saxes'

const dav = 'DAV:'
const quotaNames = new Set(['quota-used-bytes', 'quota-available-bytes'])
const unknown = provider => ({ provider, kind: 'unknown' })

function decimal(value, maximumDigits = 128) {
  if (typeof value !== 'string' || !new RegExp(`^\\d{1,${maximumDigits}}$`).test(value)) return null
  try { return BigInt(value).toString() } catch { return null }
}

export function projectGoogleQuota(value) {
  const quota = value?.storageQuota
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return unknown('google-drive')
  const used = decimal(quota.usage, 19)
  if (used === null || BigInt(used) > 9223372036854775807n) return unknown('google-drive')
  if (!Object.hasOwn(quota, 'limit')) return { provider: 'google-drive', kind: 'unlimited', used }
  const limit = decimal(quota.limit, 19)
  if (limit === null || BigInt(limit) > 9223372036854775807n) return unknown('google-drive')
  return { provider: 'google-drive', kind: 'limited', used, limit }
}

function accountProjection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const valid = (item, max) => typeof item === 'string' && item.trim() && item.length <= max && !/[\p{Cc}\p{Cs}]/u.test(item)
  const displayName = valid(value.displayName, 200) ? value.displayName.trim() : null
  const emailAddress = valid(value.emailAddress, 320) ? value.emailAddress.trim() : null
  return displayName || emailAddress ? { ...(displayName && { displayName }), ...(emailAddress && { emailAddress }) } : null
}

export function projectGoogleAbout(value) {
  return { quota: projectGoogleQuota(value), account: accountProjection(value?.user) }
}

function cachedProjection(value, type) {
  const q = value?.quota, provider = type === 'google-drive' ? type : 'webdav'
  if (!q || q.provider !== provider) return null
  let quota
  if (q.kind === 'unknown') quota = unknown(provider)
  else if (provider === 'google-drive' && ['limited', 'unlimited'].includes(q.kind)) {
    quota = projectGoogleQuota({ storageQuota: { usage: q.used, ...(q.kind === 'limited' && { limit: q.limit }) } })
    if (quota.kind !== q.kind) return null
  } else if (provider === 'webdav' && q.kind === 'reported') {
    const used = decimal(q.used), available = decimal(q.available)
    if (used === null && available === null) return null
    quota = { provider, kind: 'reported', used, available }
  } else return null
  return { quota, account: provider === 'google-drive' ? accountProjection(value?.account) : null }
}

function matchesRoot(href, root) {
  try {
    const url = new URL(href, root)
    if (url.origin !== root.origin || url.username || url.password || url.search || url.hash) return false
    const segments = value => {
      const path = value.pathname.replace(/^\/|\/$/g, '')
      return path ? path.split('/').map(part => {
      const decoded = decodeURIComponent(part)
      if (!decoded || decoded === '.' || decoded === '..' || /[/\\\\\p{Cc}\p{Cs}]/u.test(decoded)) throw new Error('invalid_href')
      return decoded
      }) : []
    }
    return JSON.stringify(segments(url)) === JSON.stringify(segments(root))
  } catch { return false }
}

export function projectWebDavQuota(xml, root) {
  const fallback = unknown('webdav')
  try {
    const parser = new SaxesParser({ xmlns: true }), stack = [], rows = []
    let row, propstat, opened = false
    function malformed() { throw new Error('invalid_response') }
    parser.on('doctype', malformed); parser.on('error', malformed)
    parser.on('opentag', tag => {
      const name = tag.uri === dav ? tag.local : '', parent = stack.at(-1)?.name
      if (stack.length >= 18) malformed()
      if (row && quotaNames.has(parent)) row.invalidProps.add(parent)
      stack.push({ name, text: '' })
      if (stack.length === 1) { if (name !== 'multistatus') malformed(); opened = true }
      if (name === 'response' && parent === 'multistatus') row = { props: new Map(), invalidProps: new Set(), invalid: false }
      if (row && name === 'propstat' && parent === 'response') propstat = { props: [], ok: false }
    })
    const append = text => {
      const node = stack.at(-1)
      if (node && (quotaNames.has(node.name) || node.name === 'href' || node.name === 'status')) {
        node.text += text
        if (node.text.length > 4096) malformed()
      }
    }
    parser.on('text', append); parser.on('cdata', append)
    parser.on('closetag', () => {
      const { name, text } = stack.pop(), parent = stack.at(-1)?.name
      if (row && name === 'href' && parent === 'response') {
        if (row.href !== undefined) row.invalid = true
        row.href = text.trim()
      }
      if (row && name === 'status' && parent === 'response' && !/^HTTP\/\S+ 2\d\d(?: |$)/.test(text.trim())) row.invalid = true
      if (propstat && name === 'status' && parent === 'propstat') propstat.ok = /^HTTP\/\S+ 2\d\d(?: |$)/.test(text.trim())
      if (propstat && parent === 'prop' && quotaNames.has(name)) propstat.props.push([name, text.trim()])
      if (propstat && name === 'propstat' && parent === 'response') {
        if (propstat.ok) for (const [key, value] of propstat.props) {
          if (row.props.has(key)) row.invalidProps.add(key)
          row.props.set(key, value)
        }
        propstat = null
      }
      if (row && name === 'response' && parent === 'multistatus') { rows.push(row); row = null }
    })
    parser.write(xml).close()
    if (!opened) return fallback
    const matching = rows.filter(item => item.href && matchesRoot(item.href, root))
    if (matching.length !== 1 || matching[0].invalid) return fallback
    const used = matching[0].invalidProps.has('quota-used-bytes') ? null : decimal(matching[0].props.get('quota-used-bytes'))
    const available = matching[0].invalidProps.has('quota-available-bytes') ? null : decimal(matching[0].props.get('quota-available-bytes'))
    return used === null && available === null ? fallback : { provider: 'webdav', kind: 'reported', used, available }
  } catch { return fallback }
}

// Values stay in process memory. A keyed connection binding covers the principal,
// source, credentials and grant; each read and publish rechecks live authorization.
export function registerExternalQuota(ctx, { locations, visible, bindingFor, lifecycle, leaseSource, readQuota, respond,
  load = () => null, save = () => {}, remove = () => {}, removeSource = () => {}, isDenied = () => false, now = Date.now, refreshMs = 30_000 }) {
  const entries = new Map()
  const blockedSources = new Set()
  const maxAge = 7 * 24 * 60 * 60 * 1000
  const minRefreshInterval = 2_000, maxActive = 4
  const jobs = new Map()
  let active = 0, wake
  const validAge = readAt => Number.isFinite(readAt) && readAt <= now() && now() - readAt < maxAge
  const response = (status, body) => respond(status, body, { 'Cache-Control': 'no-store' })
  const current = (principal, source, binding) => {
    const next = locations().find(candidate => candidate.id === source.id && visible(principal, candidate))
    return next && bindingFor(principal, next) === binding ? next : null
  }
  function invalidate(id, denied = false, persisted = false) {
    for (const [key, entry] of entries) if (entry.sourceId === id) { entries.delete(key); jobs.delete(key) }
    if (persisted) { blockedSources.delete(id); return }
    try { removeSource(id, denied); blockedSources.delete(id) } catch { blockedSources.add(id) }
  }
  function schedule(entry, principal, source, binding, reauthorize) {
    entry.queued = false
    entry.lastAttempt = now()
    entry.refreshing = true
    active++
    const lease = leaseSource(source.id, AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10_000)]))
    void (async () => {
      try {
        if (await reauthorize() !== true) throw Object.assign(new Error('forbidden'), { code: 'local_forbidden' })
        if (!current(principal, source, binding)) throw Object.assign(new Error('changed'), { code: 'source_changed' })
        lease.signal.throwIfAborted()
        const data = cachedProjection(await readQuota(source, lease.signal), source.type)
        lease.signal.throwIfAborted()
        if (!data) throw new Error('invalid_response')
        if (await reauthorize() !== true) throw Object.assign(new Error('forbidden'), { code: 'local_forbidden' })
        if (!current(principal, source, binding)) throw Object.assign(new Error('changed'), { code: 'source_changed' })
        lease.signal.throwIfAborted()
        if (entries.get(binding) !== entry) return
        entry.data = data; entry.failed = false; entry.denied = false; entry.fromPersistent = false; entry.readAt = now()
        try { save(binding, source.id, data, false, entry.readAt, now()) } catch { /* The in-memory result remains usable. */ }
      } catch (error) {
        if (lease.signal.aborted) {
          if (!lifecycle.signal.aborted && lease.signal.reason?.name === 'TimeoutError' && entries.get(binding) === entry) entry.failed = true
          return
        }
        if (entries.get(binding) !== entry) return
        const localRefusal = ['local_forbidden', 'source_changed'].includes(error?.code)
        if (localRefusal || ['credentials_unavailable', 'forbidden', 'not_found', 'conflict'].includes(error?.code) ||
            [401, 403, 404, 409].includes(error?.status)) {
          let sameSource = false
          try { sameSource = Boolean(current(principal, source, binding)) } catch {}
          if (!localRefusal && sameSource) {
            invalidate(source.id, true)
            entries.set(binding, entry)
          }
          entry.data = null; entry.denied = true; entry.failed = false
          try { remove(binding) } catch { blockedSources.add(source.id) }
        } else {
          entry.failed = true
          if (entry.data) try { save(binding, source.id, entry.data, true, entry.readAt, now()) } catch {}
        }
      } finally { entry.refreshing = false; lease.release(); active--; pump() }
    })()
  }
  function pump() {
    clearTimeout(wake); wake = undefined
    if (lifecycle.signal.aborted) { jobs.clear(); return }
    let nextDue = Infinity
    for (const [binding, job] of jobs) {
      if (entries.get(binding) !== job.entry) { jobs.delete(binding); continue }
      if (active >= maxActive) break
      const wait = job.due - now()
      if (wait > 0) {
        nextDue = Math.min(nextDue, job.due)
        continue
      }
      jobs.delete(binding)
      schedule(job.entry, job.principal, job.source, binding, job.reauthorize)
    }
    if (nextDue < Infinity && active < maxActive) wake = setTimeout(pump, Math.max(0, nextDue - now()))
  }
  function enqueue(entry, principal, source, binding, reauthorize) {
    if (entry.queued || entry.refreshing) return
    entry.queued = true
    jobs.set(binding, { entry, principal, source, reauthorize, due: Math.max(now(), entry.lastAttempt + minRefreshInterval) })
    pump()
  }
  lifecycle.signal.addEventListener('abort', () => { clearTimeout(wake); jobs.clear() }, { once: true })
  ctx.platformRoutes.register('quota', { permission: 'storage:access' }, async (request, { principal, reauthorize }) => {
    try {
      const query = new URL(request.url, 'http://localhost').searchParams
      if ([...query.keys()].some(key => !['source', 'refresh'].includes(key) || query.getAll(key).length !== 1) ||
          query.getAll('source').length !== 1 || query.has('refresh') && query.get('refresh') !== '1' ||
          !/^[a-z][a-z0-9-]{0,39}$/.test(query.get('source'))) return response(400, { error: 'invalid_input' })
      if (typeof reauthorize !== 'function' || await reauthorize() !== true) return response(403, { error: 'forbidden' })
      const source = locations().find(candidate => candidate.id === query.get('source') && visible(principal, candidate))
      if (!source) return response(404, { error: 'not_found' })
      const binding = bindingFor(principal, source)
      if (!binding) return response(403, { error: 'forbidden' })
      let entry = entries.get(binding)
      if (!entry) {
        if (blockedSources.has(source.id)) try { removeSource(source.id); blockedSources.delete(source.id) } catch {}
        const record = blockedSources.has(source.id) ? null : load(binding, source.id), expired = Boolean(record && !validAge(record.readAt))
        const data = record?.sourceId === source.id && !expired && cachedProjection(record.data, source.type)
        if (expired) try { remove(binding) } catch {}
        entry = { sourceId: source.id, data: data || null, failed: Boolean(expired || data && record.stale),
          readAt: data ? record.readAt : null, fromPersistent: Boolean(data), denied: isDenied(source.id), queued: false, refreshing: false, lastAttempt: -Infinity }
        if (entries.size >= 128) entries.delete(entries.keys().next().value)
        entries.set(binding, entry)
      }
      if (entry.data && !validAge(entry.readAt)) {
        entry.data = null; entry.failed = true; entry.fromPersistent = false
        try { remove(binding) } catch {}
      }
      if (query.has('refresh') || now() - entry.lastAttempt >= refreshMs) enqueue(entry, principal, source, binding, reauthorize)
      if (await reauthorize() !== true || !current(principal, source, binding) || entries.get(binding) !== entry) {
        return response(403, { error: 'forbidden' })
      }
      if (entry.denied) return response(403, { error: 'forbidden' })
      if (entry.data && !validAge(entry.readAt)) {
        entry.data = null; entry.failed = true; entry.fromPersistent = false
        try { remove(binding) } catch {}
      }
      const refreshing = entry.queued || entry.refreshing
      return response(200, { quota: entry.data?.quota ?? null, account: entry.data?.account ?? null,
        refreshing, stale: entry.failed,
        cached: Boolean(entry.data && (entry.fromPersistent || refreshing || entry.failed)),
        validForMs: entry.data ? Math.max(0, entry.readAt + maxAge - now()) : 0 })
    } catch { return response(503, { error: 'unavailable' }) }
  })
  return invalidate
}
