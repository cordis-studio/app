import { randomUUID } from 'node:crypto'
import { parseDownloadUrl } from '../downloads/transport.js'
import { mediaUrl } from './network.js'
import { createMediaSourceRegistry } from './registry.js'
import { registerBuiltinMediaAdapters } from './adapters.js'

const stateKey = 'mediaSources'
const permission = 'storage:access'
const sourcePattern = /^s-[a-f0-9-]{36}$/
const idSchema = { type: 'string', pattern: '^s-[a-f0-9-]{36}$' }
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const fieldSchema = object({ name: { type: 'string', pattern: '^[a-z][a-zA-Z0-9]{0,47}$' },
  value: { type: 'string', maxLength: 2048 } })
const sourceInput = object({ id: idSchema, type: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' },
  label: { type: 'string', minLength: 1, maxLength: 100 }, shared: { type: 'boolean' }, enabled: { type: 'boolean' },
  fields: { type: 'array', maxItems: 30, items: fieldSchema } }, ['type', 'label', 'shared', 'enabled', 'fields'])
const savedOutput = object({ id: idSchema })
const removedOutput = object({ removed: { type: 'boolean' } })

function fail(code, status) { const error = new Error(code); error.code = code; error.status = status; return error }
function session(principal) {
  return principal?.kind === 'user' && typeof principal.id === 'string' && principal.id.length > 0 &&
    principal.credential?.kind === 'session'
}
function records(root) { return Array.isArray(root?.[stateKey]?.sources) ? root[stateKey].sources : [] }
function canManage(source, principal) { return source.owner === principal.id }
function visible(source, principal) { return canManage(source, principal) || source.shared === true }
function admin(principal) { return new Set(principal.permissions ?? []).has('plugins:develop') }
function publicSource(source, principal) {
  const owned = canManage(source, principal)
  return { id: source.id, type: source.type, label: source.label, shared: source.shared === true,
    enabled: source.enabled !== false, owned, editable: owned && source.id !== 'legacy-feed',
    ...(owned && { fields: Object.entries(source.fields ?? {}).map(([name, value]) => ({ name, value })) }) }
}

function browserLink(value, source) {
  try { return parseDownloadUrl(value).href } catch {
    if (source.type !== 'peertube' || !source.allowPrivate) throw new Error('Invalid media URL')
    const url = mediaUrl(value, { allowPrivate: true })
    if (url.origin !== new URL(source.fields.url).origin) throw new Error('Invalid media URL')
    return url.href
  }
}

function normalizeItem(item, source) {
  if (!item || typeof item.id !== 'string' || item.id.length > 128 || !item.id ||
      !['audio', 'video'].includes(item.kind) || typeof item.title !== 'string') return null
  const result = { id: item.id, sourceId: source.id, sourceLabel: source.label,
    title: item.title.slice(0, 400), author: typeof item.author === 'string' ? item.author.slice(0, 200) : '', kind: item.kind }
  if (item.playback?.mode === 'server' && sourcePattern.test(source.id) && /^[A-Za-z0-9_-]{1,128}$/.test(item.id)) {
    result.playback = { mode: item.kind, url: `/v1/plugins/media-subscriptions/stream/${source.id}/${item.id}?kind=${item.kind}` }
  } else if (['audio', 'video', 'embed'].includes(item.playback?.mode)) {
    try {
      const url = browserLink(item.playback.url, source)
      result.playback = { mode: item.playback.mode, url }
      if (item.playback.report === true && sourcePattern.test(source.id) && /^[A-Za-z0-9_-]{1,128}$/.test(item.id)) {
        result.playback.report = `/v1/plugins/media-subscriptions/opened/${source.id}/${item.id}`
      }
    } catch { /* Untrusted or unsupported playback links are omitted. */ }
  }
  for (const key of ['externalUrl', 'downloadUrl']) {
    try { if (item[key]) result[key] = browserLink(item[key], source) } catch { /* Ignore invalid URLs. */ }
  }
  return result
}

async function mapLimited(values, limit, fn) {
  const result = new Array(values.length)
  let index = 0
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (index < values.length) { const current = index++; result[current] = await fn(values[current]) }
  }))
  return result
}

export function setupMediaSources(ctx, config) {
  const registry = createMediaSourceRegistry()
  const stopBuiltins = registerBuiltinMediaAdapters(registry)
  const lifetime = new AbortController()
  ctx.provide('media-sources', registry)
  ctx.effect(() => () => { lifetime.abort(); stopBuiltins(); registry.close() })
  const store = ctx.pluginState
  // Older hosts can stream whole files but do not expose range response headers.
  let supportsRanges = false
  try { ctx.respond(200, new Uint8Array(), { 'Accept-Ranges': 'bytes' }); supportsRanges = true } catch {}
  const list = () => {
    const stored = store ? records(store.read()) : []
    return config.feedUrl ? [{ id: 'legacy-feed', type: 'rss', label: 'RSS / Atom', owner: '', shared: true,
      enabled: true, fields: { url: config.feedUrl }, secret: {}, allowPrivate: true }, ...stored] : stored
  }

  if (ctx.platformActions && store) {
    ctx.platformActions.register('source-save', {
      permission, exposeToAi: false, readOnly: false, title: 'Save media source',
      description: 'Create or update the current user’s media source.', inputSchema: sourceInput, outputSchema: savedOutput,
    }, async ({ input, principal, reauthorize, signal }) => {
      if (!session(principal)) throw fail('forbidden', 403)
      const adapter = registry.get(input.type)
      if (!adapter || !input.label.trim()) throw fail('invalid_input', 400)
      const before = input.id ? records(store.read()).find(source => source.id === input.id) : null
      if (input.id && (!before || !canManage(before, principal))) throw fail('external_source_not_found', 404)
      if (before && before.type !== input.type) throw fail('invalid_input', 400)
      const names = new Set(adapter.descriptor.fields.map(field => field.name))
      if (new Set(input.fields.map(field => field.name)).size !== input.fields.length || input.fields.some(field => !names.has(field.name))) {
        throw fail('invalid_input', 400)
      }
      const submitted = Object.fromEntries(input.fields.map(field => [field.name, field.value]))
      const fields = { ...(before?.fields ?? {}), ...submitted }
      if (before?.allowPrivate && !admin(principal) &&
          (Object.keys(submitted).some(name => submitted[name] !== (before.fields?.[name] ?? '')))) throw fail('forbidden', 403)
      const allowPrivate = before?.allowPrivate === true || admin(principal)
      let prepared
      try { prepared = await adapter.prepare(fields, { previous: before, allowPrivate, signal: AbortSignal.any([lifetime.signal, signal, AbortSignal.timeout(15_000)]) }) }
      catch { throw fail('external_source_unavailable', 503) }
      if (!prepared || !prepared.fields || !prepared.secret) throw fail('invalid_input', 400)
      if (typeof reauthorize !== 'function' || !await reauthorize()) throw fail('forbidden', 403)
      const id = before?.id ?? `s-${randomUUID()}`
      store.update(root => {
        const sources = records(root).slice()
        const index = sources.findIndex(source => source.id === id)
        if (before && (index < 0 || sources[index].version !== before.version || sources[index].owner !== principal.id)) {
          throw fail('external_source_conflict', 409)
        }
        const entry = { id, type: input.type, label: input.label.trim(), owner: principal.id,
          shared: input.shared, enabled: input.enabled, fields: prepared.fields, secret: prepared.secret,
          allowPrivate, version: (before?.version ?? 0) + 1 }
        if (index < 0) sources.push(entry); else sources[index] = entry
        root[stateKey] = { sources }
      })
      return { id }
    })
    ctx.platformActions.register('source-remove', {
      permission, exposeToAi: false, readOnly: false, title: 'Remove media source',
      description: 'Remove a media source owned by the current user.', inputSchema: object({ id: idSchema }), outputSchema: removedOutput,
    }, async ({ input, principal, reauthorize }) => {
      if (!session(principal)) throw fail('forbidden', 403)
      if (typeof reauthorize !== 'function' || !await reauthorize()) throw fail('forbidden', 403)
      store.update(root => {
        const sources = records(root)
        const entry = sources.find(source => source.id === input.id)
        if (!entry || !canManage(entry, principal)) throw fail('external_source_not_found', 404)
        root[stateKey] = { sources: sources.filter(source => source.id !== input.id) }
      })
      return { removed: true }
    })
  }

  ctx.route('sources', { permission }, async (_request, { principal }) => {
    if (!session(principal)) return ctx.respond(403, { error: 'forbidden' })
    return { available: Boolean(store), types: registry.list(), sources: list().filter(source => visible(source, principal))
      .map(source => publicSource(source, principal)) }
  })

  ctx.route('search', { permission }, async (request, { principal, reauthorize }) => {
    if (!session(principal)) return ctx.respond(403, { error: 'forbidden' })
    const params = new URL(request.url, 'http://localhost').searchParams
    const query = (params.get('q') ?? '').trim()
    const sourceId = params.get('source') ?? 'all'
    const page = Number(params.get('page') ?? 1)
    if (query.length > 200 || !Number.isSafeInteger(page) || page < 1 || page > 100000 ||
        (sourceId !== 'all' && sourceId !== 'legacy-feed' && !sourcePattern.test(sourceId))) return ctx.respond(400, { error: 'invalid_input' })
    const selected = list().filter(source => visible(source, principal) && source.enabled !== false && (sourceId === 'all' || source.id === sourceId))
    if (sourceId !== 'all' && !selected.length) return ctx.respond(404, { error: 'external_source_not_found' })
    const found = await mapLimited(selected, 4, async source => {
      const adapter = registry.get(source.type)
      if (!adapter) return { sourceId: source.id, label: source.label, error: 'unavailable', items: [], more: false }
      try {
        const signal = AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(15_000)])
        const data = await adapter.search({ source, query, page, signal })
        if (!Array.isArray(data.items)) throw new Error('Invalid provider response')
        return { sourceId: source.id, label: source.label, items: data.items.map(item => normalizeItem(item, source)).filter(Boolean),
          more: data.more === true, truncated: data.truncated === true }
      } catch { return { sourceId: source.id, label: source.label, error: 'unavailable', items: [], more: false } }
    })
    if (typeof reauthorize !== 'function' || !await reauthorize()) return ctx.respond(403, { error: 'forbidden' })
    const current = new Map(list().filter(source => visible(source, principal) && source.enabled !== false).map(source => [source.id, source]))
    return { page, sources: found.filter(group => {
      const original = selected.find(source => source.id === group.sourceId)
      const latest = current.get(group.sourceId)
      return latest && latest.version === original?.version && latest.type === original?.type
    }) }
  })

  ctx.route('stream/:source/:item', { permission }, async (request, { principal, params, reauthorize }) => {
    if (!session(principal)) return ctx.respond(403, { error: 'forbidden' })
    const source = list().find(candidate => candidate.id === params.source && visible(candidate, principal) && candidate.enabled !== false)
    const adapter = source && registry.get(source.type)
    if (!adapter?.stream) return ctx.respond(404, { error: 'external_source_not_found' })
    try {
      const kind = new URL(request.url, 'http://localhost').searchParams.get('kind')
      const connectTimeout = new AbortController()
      const timer = setTimeout(() => connectTimeout.abort(), 15_000)
      let response
      try {
        const signal = AbortSignal.any([lifetime.signal, request.signal, connectTimeout.signal])
        response = await adapter.stream({ source, itemId: params.item, kind,
          range: supportsRanges ? request.headers.range : undefined, signal })
      } finally { clearTimeout(timer) }
      const latest = list().find(candidate => candidate.id === source.id && visible(candidate, principal) && candidate.enabled !== false)
      if (typeof reauthorize !== 'function' || !await reauthorize() || !latest || latest.version !== source.version) {
        response.destroy()
        return ctx.respond(403, { error: 'forbidden' })
      }
      if (![200, 206].includes(response.statusCode)) { response.destroy(); return ctx.respond(502, { error: 'external_source_unavailable' }) }
      const headers = { 'Content-Type': /^(audio|video)\/[a-z0-9.+-]+(?:;.*)?$/i.test(response.headers['content-type'] ?? '')
        ? response.headers['content-type'] : 'application/octet-stream' }
      if (supportsRanges && /^\d+$/.test(response.headers['content-length'] ?? '')) headers['Content-Length'] = response.headers['content-length']
      if (supportsRanges && /^bytes \d+-\d+\/\d+$/.test(response.headers['content-range'] ?? '')) headers['Content-Range'] = response.headers['content-range']
      if (supportsRanges && response.headers['accept-ranges'] === 'bytes') headers['Accept-Ranges'] = 'bytes'
      if (response.statusCode === 206 && !headers['Content-Range']) { response.destroy(); return ctx.respond(502, { error: 'external_source_unavailable' }) }
      return ctx.respond(response.statusCode, response, headers)
    } catch { return ctx.respond(502, { error: 'external_source_unavailable' }) }
  })

  ctx.route('opened/:source/:item', { permission }, async (request, { principal, params }) => {
    if (!session(principal)) return ctx.respond(403, { error: 'forbidden' })
    const source = list().find(candidate => candidate.id === params.source && visible(candidate, principal) && candidate.enabled !== false)
    const adapter = source && registry.get(source.type)
    if (!adapter?.onOpen) return ctx.respond(404, { error: 'external_source_not_found' })
    try {
      await adapter.onOpen({ source, itemId: params.item, signal: AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(8_000)]) })
      return { reported: true }
    } catch { return ctx.respond(502, { error: 'external_source_unavailable' }) }
  })
}
