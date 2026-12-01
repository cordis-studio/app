import { addAbortSignal } from 'node:stream'
import { httpResponse } from '../../src/host.js'
import { mediaFormat } from './formats.js'
import { createPhotoCatalog, PhotoCatalogError } from './photo-catalog.js'
import { permitsCacheKey } from '../../src/cache-transport.js'

const entryId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const photoLimit = value => value === undefined || /^(?:[1-9]|[1-9][0-9]|1[01][0-9]|120)$/.test(value)
const allowedStatuses = new Map([
  ['unauthenticated', 401],
  ['forbidden', 403],
  ['invalid_input', 400],
  ['not_found', 404],
  ['conflict', 409],
  ['unavailable', 503],
])

function reject(code, status = allowedStatuses.get(code)) {
  return httpResponse(status, { error: code })
}

function queryOf(url, fields) {
  const params = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '')
  const filters = Object.create(null)
  for (const [key, value] of params) {
    if (!fields.includes(key) || Object.hasOwn(filters, key)) return null
    filters[key] = value
  }
  return filters
}

function parseRange(value, size) {
  if (value === undefined) return { start: 0, end: size - 1, partial: false }
  const match = typeof value === 'string' && /^bytes=([0-9]{0,16})-([0-9]{0,16})$/i.exec(value.trim())
  if (!match || size === 0 || (!match[1] && !match[2])) return null
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    return { start: Math.max(0, size - suffix), end: size - 1, partial: true }
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || start >= size) return null
  return { start, end: Math.min(end, size - 1), partial: true }
}

async function mediaContent(storage, principal, signal, request, id, head) {
  if (!entryId.test(id) || !queryOf(request.url, [])) return reject('invalid_input')
  const namespace = 'user:' + principal.id
  const wantsRange = !head && request.headers.range !== undefined
  let { entry, stream, version } = await storage.read(principal, namespace, id, wantsRange ? { includeVersion: true } : undefined)
  if (signal.aborted) {
    stream.destroy()
    signal.throwIfAborted()
  }
  const format = mediaFormat(entry)
  if (!format) {
    stream.destroy()
    return reject('unsupported_media_type', 415)
  }
  const range = parseRange(head ? undefined : request.headers.range, entry.size)
  if (!range) {
    stream.destroy()
    return httpResponse(416, { error: 'range_not_satisfiable' }, { 'Content-Range': 'bytes */' + entry.size, 'Accept-Ranges': 'bytes' })
  }
  if (range.partial) {
    stream.destroy()
    if (!version || typeof version !== 'object') return reject('unavailable')
    const selected = await storage.read(principal, namespace, id, { range: { start: range.start, end: range.end }, version })
    if (signal.aborted || selected?.range?.start !== range.start || selected?.range?.end !== range.end ||
        selected?.entry?.id !== entry.id || selected?.entry?.size !== entry.size || selected?.entry?.name !== entry.name ||
        selected?.entry?.updatedAt !== entry.updatedAt || typeof selected?.stream?.destroy !== 'function') {
      if (typeof selected?.stream?.destroy === 'function') selected.stream.destroy()
      if (signal.aborted) signal.throwIfAborted()
      return reject('conflict')
    }
    entry = selected.entry
    stream = selected.stream
  }
  const headers = {
    'Content-Type': format.mime,
    'Content-Length': range.end - range.start + 1,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': 'inline',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  }
  if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${entry.size}`
  if (head) {
    stream.destroy()
    return httpResponse(200, undefined, headers)
  }
  return httpResponse(range.partial ? 206 : 200, addAbortSignal(signal, stream), headers)
}

export function createMediaPlugin({ origin, photoProvider } = {}) {
  const photos = photoProvider ? createPhotoCatalog({ provider: photoProvider }) : null
  return {
    name: 'media',
    inject: ['platformRoutes', 'platformStorage', 'platformActions'],
    apply(ctx) {
      const lifecycle = new AbortController()
      ctx.effect(() => () => { lifecycle.abort(); photos?.close() }, 'media request lifetime')
      function guarded(handler) {
        return async (request, { principal, params, reauthorize }) => {
          if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' ||
              (origin && request.headers.origin && request.headers.origin !== origin)) return reject('forbidden')
          const signal = AbortSignal.any([lifecycle.signal, request.signal])
          try {
            return await handler(ctx.platformStorage, principal, signal, request, params, reauthorize)
          } catch (error) {
            if (signal.aborted) return reject('unavailable')
            if (error instanceof PhotoCatalogError) return reject(error.code, error.status)
            return allowedStatuses.has(error?.code) ? reject(error.code) : reject('unavailable')
          }
        }
      }
      const permission = 'storage:access'
      const cacheSourceSchema = { type: 'string', pattern: '^photo-[a-f0-9]{32}$' }
      const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false })
      const actionError = error => {
        const code = error?.code === 'not_found' ? 'external_source_not_found' :
          error?.code === 'conflict' ? 'external_source_conflict' : error?.code
        const statuses = { forbidden: 403, invalid_input: 400, external_source_not_found: 404,
          external_source_conflict: 409, sftp_policy_unverified: 503, sftp_policy_expired: 503, external_source_unavailable: 503 }
        const mapped = Object.hasOwn(statuses, code) ? code : 'external_source_unavailable'
        throw Object.assign(new Error(mapped), { code: mapped, status: statuses[mapped] })
      }
      ctx.platformActions.register('photo-cache-context', {
        title: '相册缓存授权', description: '为当前用户的相册缓存提供本地加密上下文。',
        permission, readOnly: true, exposeToAi: false,
        inputSchema: object({ source: cacheSourceSchema }, []),
        outputSchema: object({ sourceId: { anyOf: [cacheSourceSchema, { type: 'null' }] },
          label: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          thumbnailCache: { anyOf: [object({ namespace: { type: 'string' }, key: { type: 'string' } }, ['namespace', 'key']), { type: 'null' }] },
          invalidated: { type: 'array', maxItems: 256, items: object({ cacheId: { type: 'string' }, cacheVersion: { type: 'string' } }, ['cacheId', 'cacheVersion']) } },
          ['sourceId', 'label', 'thumbnailCache', 'invalidated']),
      }, async ({ input, principal, signal, reauthorize, trustedOrigin, trustedTransport }) => {
        if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') actionError({ code: 'forbidden' })
        try {
          const result = photos ? await photos.cacheContext({ principal, sourceId: input.source,
            signal: AbortSignal.any([lifecycle.signal, signal]), reauthorize }) : { sourceId: null, label: null, thumbnailCache: null, invalidated: [] }
          return permitsCacheKey(trustedOrigin, trustedTransport) ? result : { ...result, thumbnailCache: null }
        }
        catch (error) { actionError(error) }
      })
      ctx.platformActions.register('photo-cache-check', {
        title: '检查相册缓存', description: '检查当前用户缓存照片是否仍可读取。',
        permission, readOnly: true, exposeToAi: false,
        inputSchema: object({ source: cacheSourceSchema, cacheRef: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 6000 } }, ['source', 'cacheRef']),
        outputSchema: object({ state: { type: 'string', enum: ['available', 'photo_changed', 'photo_unavailable', 'source_changed',
          'cache_ref_expired', 'cache_ref_invalid', 'upstream_unavailable'] }, id: { type: 'string' }, previewUrl: { type: 'string' }, thumbnailUrl: { type: 'string' },
          cacheId: { type: 'string' }, cacheVersion: { type: 'string' }, cacheRef: { type: 'string' } }, ['state']),
      }, async ({ input, principal, signal, reauthorize }) => {
        if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') actionError({ code: 'forbidden' })
        try { return photos ? await photos.checkCacheRef({ principal, sourceId: input.source, cacheRef: input.cacheRef,
          signal: AbortSignal.any([lifecycle.signal, signal]), reauthorize }) : { state: 'upstream_unavailable' } }
        catch (error) { actionError(error) }
      })
      ctx.platformRoutes.register('photo-sources', { permission }, guarded((_storage, principal, signal, request, _params, reauthorize) => {
        if (!queryOf(request.url, [])) return reject('invalid_input')
        return photos ? photos.sources({ principal, signal, reauthorize }) : { sources: [], canManageVirtual: false }
      }))
      ctx.platformRoutes.register('photo-directories', { permission }, guarded((_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'directory', 'cursor', 'withPhotos', 'photoLimit'])
        if (!query?.source || query.withPhotos !== undefined && (query.withPhotos !== '1' || query.cursor !== undefined) ||
            query.photoLimit !== undefined && (query.withPhotos !== '1' || !photoLimit(query.photoLimit))) return reject('invalid_input')
        if (!photos) return reject('not_found')
        const args = { principal, signal, sourceId: query.source, directory: query.directory, cursor: query.cursor, reauthorize }
        return query.withPhotos ? photos.firstPage({ ...args, ...(query.photoLimit !== undefined && { photoLimit: Number(query.photoLimit) }) }) : photos.directories(args)
      }))
      ctx.platformRoutes.register('photos', { permission }, guarded((_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'directory', 'cursor', 'limit'])
        if (!query?.source || !photoLimit(query.limit)) return reject('invalid_input')
        return photos ? photos.page({ principal, signal, sourceId: query.source, directory: query.directory, cursor: query.cursor,
          limit: query.limit === undefined ? 60 : Number(query.limit), reauthorize }) : reject('not_found')
      }))
      ctx.platformRoutes.register('photo-content', { permission }, guarded(async (_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'id'])
        if (!query?.source || !query.id) return reject('invalid_input')
        if (!photos) return reject('not_found')
        const image = await photos.open({ principal, signal, sourceId: query.source, imageId: query.id, reauthorize })
        return httpResponse(200, image.body, { 'Content-Type': image.mime, 'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' })
      }))
      const thumbnailHandler = virtualOnly => guarded(async (_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'id'])
        if (!query?.source || !query.id) return reject('invalid_input')
        if (!photos) return reject('not_found')
        const image = await photos.thumbnail({ principal, signal, sourceId: query.source, imageId: query.id, reauthorize, virtualOnly })
        return httpResponse(200, image.body, { 'Content-Type': image.mime, 'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' })
      })
      ctx.platformRoutes.register('photo-thumbnail', { permission }, thumbnailHandler(false))
      // Session-only shared-gallery entry points are separately authorized by
      // the Host and can resolve virtual roots only, never ordinary sources.
      const sharedPermission = 'media:virtual:session'
      ctx.platformRoutes.register('shared-photo-sources', { permission: sharedPermission }, guarded((_storage, principal, signal, request, _params, reauthorize) => {
        if (!queryOf(request.url, [])) return reject('invalid_input')
        return photos ? photos.sources({ principal, signal, reauthorize, virtualOnly: true }) : { sources: [], canManageVirtual: false }
      }))
      ctx.platformRoutes.register('shared-photo-directories', { permission: sharedPermission }, guarded((_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'directory', 'cursor', 'withPhotos', 'photoLimit'])
        if (!query?.source || query.withPhotos !== undefined && (query.withPhotos !== '1' || query.cursor !== undefined) ||
            query.photoLimit !== undefined && (query.withPhotos !== '1' || !photoLimit(query.photoLimit))) return reject('invalid_input')
        if (!photos) return reject('not_found')
        const args = { principal, signal, sourceId: query.source, directory: query.directory, cursor: query.cursor, reauthorize, virtualOnly: true }
        return query.withPhotos ? photos.firstPage({ ...args, ...(query.photoLimit !== undefined && { photoLimit: Number(query.photoLimit) }) }) : photos.directories(args)
      }))
      ctx.platformRoutes.register('shared-photos', { permission: sharedPermission }, guarded((_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'directory', 'cursor', 'limit'])
        if (!query?.source || !photoLimit(query.limit)) return reject('invalid_input')
        return photos ? photos.page({ principal, signal, sourceId: query.source, directory: query.directory, cursor: query.cursor,
          limit: query.limit === undefined ? 60 : Number(query.limit), reauthorize, virtualOnly: true }) : reject('not_found')
      }))
      ctx.platformRoutes.register('shared-photo-content', { permission: sharedPermission }, guarded(async (_storage, principal, signal, request, _params, reauthorize) => {
        const query = queryOf(request.url, ['source', 'id'])
        if (!query?.source || !query.id) return reject('invalid_input')
        if (!photos) return reject('not_found')
        const image = await photos.open({ principal, signal, sourceId: query.source, imageId: query.id, reauthorize, virtualOnly: true })
        return httpResponse(200, image.body, { 'Content-Type': image.mime, 'Content-Disposition': 'inline',
          'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' })
      }))
      ctx.platformRoutes.register('shared-photo-thumbnail', { permission: sharedPermission }, thumbnailHandler(true))
      for (const method of ['GET', 'HEAD']) {
        ctx.platformRoutes.register('content/:id', { permission, method }, guarded((storage, principal, signal, request, params) =>
          mediaContent(storage, principal, signal, request, params.id, method === 'HEAD')))
      }
    },
  }
}
