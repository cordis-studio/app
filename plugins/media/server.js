import { Readable, addAbortSignal } from 'node:stream'
import { httpResponse } from '../../src/host.js'
import { maximumMediaBytes, mediaFormat, mediaTypes } from './formats.js'

const entryId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const libraryLimit = 120
const resumeLimit = 12
const directoryLimit = 64
const scanLimit = 6000
const depthLimit = 12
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

async function resumeMedia(storage, principal, signal, ids) {
  const entries = []
  for (const id of ids) {
    signal.throwIfAborted()
    try {
      const { entry, stream } = await storage.read(principal, 'user:' + principal.id, id)
      stream.destroy()
      const format = mediaFormat(entry)
      if (!format || format.kind === 'image' || entry.size > maximumMediaBytes) continue
      entries.push({ id, name: entry.name, kind: entry.kind, updatedAt: entry.updatedAt, size: entry.size,
        mediaType: format.kind, playable: true })
    } catch (error) {
      if (!['not_found', 'conflict'].includes(error?.code)) throw error
    }
  }
  signal.throwIfAborted()
  return { entries }
}

async function listMedia(storage, principal, signal, { q = '', type }) {
  const namespace = 'user:' + principal.id
  const directories = [{ id: null, path: [] }]
  const seenIds = new Set()
  const matches = []
  const needle = q.trim().normalize('NFC').toLowerCase()
  let seen = 0
  let truncated = false
  let next = 0
  while (next < directories.length && seen < scanLimit) {
    signal.throwIfAborted()
    const { id, path } = directories[next++]
    let entries
    try {
      entries = await storage.list(principal, namespace, { parentId: id })
    } catch (error) {
      if (id === null || !['not_found', 'conflict'].includes(error?.code)) throw error
      truncated = true
      continue
    }
    for (const entry of entries) {
      if (seen >= scanLimit) {
        truncated = true
        break
      }
      seen++
      if (seenIds.has(entry.id)) continue
      seenIds.add(entry.id)
      if (entry.kind === 'directory') {
        if (directories.length >= directoryLimit || path.length >= depthLimit) truncated = true
        else directories.push({ id: entry.id, path: [...path, entry.name] })
        continue
      }
      const format = mediaFormat(entry)
      if (!format || (type && type !== format.kind) || (needle && !entry.name.normalize('NFC').toLowerCase().includes(needle))) continue
      const { id, parentId, name, kind, size, updatedAt } = entry
      matches.push({ id, parentId, name, kind, size, updatedAt, path, mediaType: format.kind, playable: size <= maximumMediaBytes })
    }
  }
  signal.throwIfAborted()
  matches.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  return { entries: matches.slice(0, libraryLimit), truncated: truncated || next < directories.length || matches.length > libraryLimit }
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

function sliceStream(source, { start, end }) {
  return Readable.from((async function* () {
    let offset = 0
    for await (const chunk of source) {
      const from = Math.max(0, start - offset)
      const to = Math.min(chunk.length, end + 1 - offset)
      if (from < to) yield chunk.subarray(from, to)
      offset += chunk.length
      if (offset > end) break
    }
    if (offset <= end) throw new Error('Media stream ended prematurely')
  })(), { objectMode: false })
}

async function mediaContent(storage, principal, signal, request, id, head) {
  if (!entryId.test(id) || !queryOf(request.url, [])) return reject('invalid_input')
  const { entry, stream } = await storage.read(principal, 'user:' + principal.id, id)
  if (signal.aborted) {
    stream.destroy()
    signal.throwIfAborted()
  }
  const format = mediaFormat(entry)
  if (!format) {
    stream.destroy()
    return reject('unsupported_media_type', 415)
  }
  if (entry.size > maximumMediaBytes) {
    stream.destroy()
    return reject('payload_too_large', 413)
  }
  const range = parseRange(head ? undefined : request.headers.range, entry.size)
  if (!range) {
    stream.destroy()
    return httpResponse(416, { error: 'range_not_satisfiable' }, { 'Content-Range': 'bytes */' + entry.size, 'Accept-Ranges': 'bytes' })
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
  const source = addAbortSignal(signal, stream)
  const body = range.partial ? addAbortSignal(signal, sliceStream(source, range)) : source
  return httpResponse(range.partial ? 206 : 200, body, headers)
}

export function createMediaPlugin(_options = {}) {
  return {
    name: 'media',
    inject: ['platformRoutes', 'platformStorage'],
    apply(ctx) {
      const lifecycle = new AbortController()
      ctx.effect(() => () => lifecycle.abort(), 'media request lifetime')
      function guarded(handler) {
        return async (request, { principal, params, trustedOrigin }) => {
          const origins = request.headersDistinct?.origin
          const hasOrigin = origins !== undefined || request.headers.origin !== undefined
          if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' ||
              !trustedOrigin || (hasOrigin && (origins?.length !== 1 || request.headers.origin !== trustedOrigin))) return reject('forbidden')
          const signal = AbortSignal.any([lifecycle.signal, request.signal])
          try {
            return await handler(ctx.platformStorage, principal, signal, request, params)
          } catch (error) {
            if (signal.aborted) return reject('unavailable')
            return allowedStatuses.has(error?.code) ? reject(error.code) : reject('unavailable')
          }
        }
      }
      const permission = 'storage:access'
      ctx.platformRoutes.register('library', { permission }, guarded((storage, principal, signal, request) => {
        const filters = queryOf(request.url, ['q', 'type'])
        if (!filters || filters.q?.length > 100 || (filters.type !== undefined && !mediaTypes.includes(filters.type))) {
          return reject('invalid_input')
        }
        return listMedia(storage, principal, signal, filters)
      }))
      ctx.platformRoutes.register('resume', { permission }, guarded((storage, principal, signal, request) => {
        const query = queryOf(request.url, ['ids'])
        const ids = query?.ids?.split(',')
        if (!ids?.length || ids.length > resumeLimit || !ids.every(id => entryId.test(id))) return reject('invalid_input')
        return resumeMedia(storage, principal, signal, [...new Set(ids)])
      }))
      for (const method of ['GET', 'HEAD']) {
        ctx.platformRoutes.register('content/:id', { permission, method }, guarded((storage, principal, signal, request, params) =>
          mediaContent(storage, principal, signal, request, params.id, method === 'HEAD')))
      }
    },
  }
}
