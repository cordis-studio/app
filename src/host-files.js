import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { ServiceError } from '@personal-platform/storage'
import * as hostDirectory from './drivers/host-directory.js'
import { httpResponse } from './host.js'
import { rasterMimeByName, rasterSignature } from './raster-preview.js'

const { HOST_FILE_TRANSFER_LIMIT, HostDirectoryError, openHostDirectories } = hostDirectory

const locationId = /^[a-z0-9][a-z0-9-]{0,63}$/
const subjectId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const locationKeys = new Set(['id', 'label', 'root', 'subjects', 'operations', 'exclude'])
const operationPermissions = new Map([
  ['download', 'storage:read'],
  ['createDirectory', 'storage:write'],
  ['upload', 'storage:write'],
  ['rename', 'storage:write'],
  ['move', 'storage:write'],
  ['delete', 'storage:delete'],
])
const entryToken = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/
const maxDepth = 32
const maxPathBytes = 4096
const maxTokenLength = 5506
const maxExclusions = 4096
const maxExclusionsBytes = 1024 * 1024
const maxSearchDirectories = 64
const maxSearchEntries = 8192
const maxSearchMatches = 100
const searchTimeoutMs = 4000
const legacyTransferLimit = HOST_FILE_TRANSFER_LIMIT
const legacyConcurrentUploads = 4
const downloadRecheckBytes = 4 * 1024 * 1024
const downloadRecheckMs = 5_000
const downloadChunkBytes = 64 * 1024
const jsonBody = { body: 'json', maxBodyBytes: 16 * 1024 }

function validId(pattern, value) {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value
}

function fault(code) {
  throw new HostDirectoryError(code)
}

export function validateHostFileLocations(input = []) {
  if (!Array.isArray(input) || input.length > 32) throw new TypeError('Invalid hostFiles configuration')
  const ids = new Set()
  return input.map(location => {
    if (!location || typeof location !== 'object' || Array.isArray(location) ||
        Object.keys(location).some(key => !locationKeys.has(key)) ||
        !validId(locationId, location.id) || ids.has(location.id) ||
        typeof location.label !== 'string' || !location.label.trim() || location.label.length > 80 ||
        /[\u0000-\u001f\u007f]/.test(location.label) ||
        typeof location.root !== 'string' || !isAbsolute(location.root) || location.root.includes('\0') ||
        !Array.isArray(location.subjects) || !location.subjects.length || location.subjects.length > 256 ||
        location.subjects.some(id => !validId(subjectId, id)) ||
        (location.operations !== undefined && (!Array.isArray(location.operations) ||
          location.operations.length > operationPermissions.size ||
          location.operations.some(operation => !operationPermissions.has(operation)))) ||
        (location.exclude !== undefined && (!Array.isArray(location.exclude) ||
          location.exclude.length > maxExclusions ||
          location.exclude.some(parts => !checkPath(parts) || parts.length === 0 ||
            parts.some(part => !part.isWellFormed() || Buffer.byteLength(part) > 255)) ||
          Buffer.byteLength(JSON.stringify(location.exclude)) > maxExclusionsBytes ||
          new Set(location.exclude.map(parts => JSON.stringify(parts))).size !== location.exclude.length))) {
      throw new TypeError('Invalid hostFiles location')
    }
    ids.add(location.id)
    return { id: location.id, label: location.label.trim(), root: resolve(location.root), subjects: [...new Set(location.subjects)],
      ...(location.operations !== undefined && { operations: [...new Set(location.operations)] }),
      ...(location.exclude !== undefined && { exclude: location.exclude.map(parts => [...parts]) }) }
  })
}

function canRead(principal) {
  return principal?.kind === 'user' && principal.credential?.kind === 'session' &&
    hasStoragePermission(principal, 'storage:read')
}

function hasStoragePermission(principal, permission) {
  return Array.isArray(principal.permissions) && (principal.permissions.includes(permission) ||
    principal.permissions.includes(permission + ':user:' + principal.id))
}

function granted(location, principal, operation) {
  return location.operations?.includes(operation) === true &&
    hasStoragePermission(principal, operationPermissions.get(operation))
}

function checkPath(parts) {
  return Array.isArray(parts) && parts.length <= maxDepth &&
    parts.every(part => typeof part === 'string' && part.length > 0 &&
      part !== '.' && part !== '..' && !part.includes('/') && !part.includes('\0')) &&
    Buffer.byteLength(JSON.stringify(parts)) <= maxPathBytes
}

function viewEntries(rows, parts, key, allowed, isProtectedAncestor = () => false) {
  return rows.flatMap(({ name, kind, size, updatedAt, capabilities }) => {
    const path = [...parts, name]
    const withinLimits = checkPath(path)
    if (kind === 'directory' && !withinLimits) return []
    const token = Buffer.from(JSON.stringify(path)).toString('base64url')
    const signature = key('entry', token).toString('base64url')
    const id = kind === 'directory' || allowed && withinLimits ? token + '.' + signature : signature
    const mutable = !isProtectedAncestor(path)
    return [{ id, name, kind, size, updatedAt, ...(allowed && { capabilities: {
      download: withinLimits && capabilities.download === true && allowed('download'),
      rename: withinLimits && mutable && capabilities.rename === true && allowed('rename'),
      move: withinLimits && mutable && capabilities.rename === true && allowed('move'),
      delete: withinLimits && mutable && capabilities.delete === true && allowed('delete'),
    } }) }]
  })
}

function decodePath(token, sign) {
  if (token === undefined) return []
  if (!validId(entryToken, token) || token.length > maxTokenLength) fault('invalid_input')
  const [raw, supplied] = token.split('.')
  const signature = Buffer.from(supplied, 'base64url')
  if (!timingSafeEqual(signature, sign('entry', raw))) fault('invalid_input')
  let parts
  try { parts = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) } catch { fault('invalid_input') }
  if (!checkPath(parts)) fault('invalid_input')
  return parts
}

function query(request, allowed) {
  const result = Object.create(null)
  const url = new URL(request.url, 'http://localhost')
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) || Object.hasOwn(result, key)) fault('invalid_input')
    result[key] = value
  }
  return result
}

function form(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(field => !allowed.includes(field))) fault('invalid_input')
  return input
}

function destination(parent, name) {
  const parts = [...parent, name]
  if (!checkPath(parts) || !name.isWellFormed() || Buffer.byteLength(name) > 255) fault('invalid_input')
  return parts
}

function filenameHeader(name) {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
  return "attachment; filename*=UTF-8''" + encoded
}

function contentLength(header) {
  if (header === undefined) return undefined
  if (!/^\d+$/.test(header) || !Number.isSafeInteger(Number(header))) fault('invalid_input')
  return Number(header)
}

function uploadSize(request, limit) {
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/octet-stream') fault('unsupported_media_type')
  const length = contentLength(request.headers['content-length'])
  const declared = contentLength(request.headers['x-upload-size'])
  if (length !== undefined && declared !== undefined && length !== declared) fault('invalid_input')
  const size = declared ?? length
  if (size === undefined) fault('length_required')
  if (size > limit) fault('too_large')

  return size
}

async function legacyUploadBytes(request, size) {
  const bytes = Buffer.allocUnsafe(size)
  let received = 0
  for await (const chunk of request.body) {
    if (received + chunk.byteLength > size) fault('invalid_input')
    bytes.set(chunk, received)
    received += chunk.byteLength
  }
  if (received !== size) fault('invalid_input')
  return bytes
}

function errorResponse(error) {
  if (!(error instanceof HostDirectoryError) && !(error instanceof ServiceError)) throw error
  const statuses = {
    unauthenticated: 401,
    invalid_input: 400,
    forbidden: 403,
    not_found: 404,
    conflict: 409,
    length_required: 411,
    too_many_entries: 413,
    too_large: 413,
    unsupported_media_type: 415,
    insufficient_space: 507,
    quota_exceeded: 507,
    size_mismatch: 409,
    io_error: 503,
    aborted: 503,
    outcome_uncertain: 503,
    published_cleanup_unconfirmed: 503,
    cleanup_unconfirmed: 503,
    unavailable: 503,
  }
  const code = Object.hasOwn(statuses, error.code) ? error.code : 'unavailable'
  return httpResponse(statuses[code], { error: code })
}

export async function openHostFiles(input, { origin, localPhoto } = {}) {
  const nativeLocations = validateHostFileLocations(input)
  const locations = validateHostFileLocations([...nativeLocations, ...(localPhoto?.locations ?? [])])
  // Compile exact path components, not string prefixes. A node with children
  // also protects its ancestors from moving or deleting an excluded subtree.
  const exclusions = new Map(locations.map(location => {
    const root = { excluded: false, children: new Map() }
    for (const parts of location.exclude ?? []) {
      let node = root
      for (const part of parts) {
        if (!node.children.has(part)) node.children.set(part, { excluded: false, children: new Map() })
        node = node.children.get(part)
      }
      node.excluded = true
    }
    return [location.id, root]
  }))
  const nativeDirectories = await openHostDirectories(nativeLocations, { enableStreaming: true })
  let directories = nativeDirectories
  if (localPhoto) {
    const localIds = new Set(localPhoto.locations.map(location => location.id))
    const local = localPhoto.bridge
    const offered = nativeLocations.length ? nativeDirectories.streamCapabilities : local.streamCapabilities
    directories = { streamCapabilities: offered, close: () => nativeDirectories.close() }
    for (const method of ['list', 'inspect', 'download', 'openDownload', 'mkdir', 'move', 'remove', 'upload', 'stageUpload']) {
      directories[method] = (locationId, ...args) => (localIds.has(locationId) ? local : nativeDirectories)[method](locationId, ...args)
    }
  }
  const offered = directories.streamCapabilities
  const streamLimit = hostDirectory.HOST_FILE_STREAM_TRANSFER_LIMIT
  let streamCapabilities
  if (offered === undefined) {
    streamCapabilities = { supported: false, maxFileBytes: legacyTransferLimit, maxUploads: legacyConcurrentUploads }
  } else if (!offered || typeof offered !== 'object' || typeof offered.supported !== 'boolean' ||
      !Number.isSafeInteger(offered.maxFileBytes) || offered.maxFileBytes < 1 ||
      offered.supported && (typeof directories.stageUpload !== 'function' || typeof directories.openDownload !== 'function' ||
        !Number.isSafeInteger(streamLimit) || streamLimit < legacyTransferLimit || offered.maxFileBytes > streamLimit ||
        offered.sizeLimitKind !== undefined && offered.sizeLimitKind !== 'protocol' ||
        offered.sizeLimitKind === 'protocol' && offered.maxFileBytes !== Number.MAX_SAFE_INTEGER ||
        offered.maxFileBytes === Number.MAX_SAFE_INTEGER && offered.sizeLimitKind !== 'protocol' ||
        !Number.isSafeInteger(offered.maxUploads) || offered.maxUploads < 1 || offered.maxUploads > 2 ||
        !Number.isSafeInteger(offered.maxDownloads) || offered.maxDownloads < 1 || offered.maxDownloads > 2 ||
        !Number.isSafeInteger(offered.maxTransfers) || offered.maxTransfers < 1 || offered.maxTransfers > 3 ||
        offered.maxUploads > offered.maxTransfers || offered.maxDownloads > offered.maxTransfers) ||
      !offered.supported && offered.maxFileBytes !== legacyTransferLimit) {
    await directories.close()
    throw new Error('Invalid host file stream capability')
  } else {
    streamCapabilities = { supported: offered.supported, maxFileBytes: offered.maxFileBytes,
      sizeLimitKind: offered.supported && offered.sizeLimitKind === 'protocol' ? 'protocol' : undefined,
      maxUploads: offered.supported ? offered.maxUploads : legacyConcurrentUploads }
  }
  const signingSecret = randomBytes(32)
  let activeUploads = 0

  function visibleFor(principal) {
    return locations.filter(location => location.subjects.includes(principal.id))
  }

  function signingKey(principal, location) {
    return (kind, payload) => createHmac('sha256', signingSecret)
      .update(JSON.stringify([principal.id, location.id, kind, payload])).digest()
  }

  function getLocation(principal, id) {
    if (!validId(locationId, id)) fault('invalid_input')
    const location = visibleFor(principal).find(share => share.id === id)
    if (!location) fault('not_found')
    return location
  }

  // Returns 'excluded', 'ancestor' or undefined. The latter two remain
  // browseable, but moving/deleting an ancestor could reveal excluded data.
  function exclusionState(location, parts) {
    let node = exclusions.get(location.id)
    for (const part of parts) {
      if (node.excluded) return 'excluded'
      node = node.children.get(part)
      if (!node) return undefined
    }
    return node.excluded ? 'excluded' : node.children.size ? 'ancestor' : undefined
  }

  function requireVisiblePath(location, parts) {
    if (exclusionState(location, parts) === 'excluded') fault('not_found')
  }

  function requireMovablePath(location, parts) {
    const state = exclusionState(location, parts)
    if (state === 'excluded') fault('not_found')
    if (state === 'ancestor') fault('forbidden')
  }

  function visibleRows(location, parts, rows) {
    return rows.filter(({ name }) => exclusionState(location, [...parts, name]) !== 'excluded')
  }

  function readArgs(request, principal) {
    const { location: id, parentId } = query(request, ['location', 'parentId'])
    const location = getLocation(principal, id)
    const key = signingKey(principal, location)
    const parts = decodePath(parentId, key)
    requireVisiblePath(location, parts)
    return { location, key, parts }
  }

  function entryArgs(request, principal) {
    const { location: id, id: token } = query(request, ['location', 'id'])
    const location = getLocation(principal, id)
    const key = signingKey(principal, location)
    const parts = decodePath(token, key)
    if (!parts.length) fault('invalid_input')
    requireVisiblePath(location, parts)
    return { location, key, parts }
  }

  function requireGrant(principal, location, operation) {
    if (!granted(location, principal, operation)) fault('forbidden')
  }

  async function recheck(reauthorize, signal) {
    if (signal.aborted || !await reauthorize() || signal.aborted) fault('forbidden')
  }

  function checkedCopyBody(source, size, signal, reauthorize) {
    let finished = false, checking = false, monitor
    source.on('error', () => {})
    const body = Readable.from((async function* () {
      let sent = 0, sinceCheck = 0, checkedAt = performance.now()
      try {
        await recheck(reauthorize, signal)
        for await (const chunk of source) {
          if (!(chunk instanceof Uint8Array) || chunk.byteLength > size - sent) fault('conflict')
          for (let offset = 0; offset < chunk.byteLength; offset += downloadChunkBytes) {
            const part = chunk.subarray(offset, Math.min(offset + downloadChunkBytes, chunk.byteLength))
            if (sinceCheck >= downloadRecheckBytes || performance.now() - checkedAt >= downloadRecheckMs) {
              await recheck(reauthorize, signal)
              checkedAt = performance.now(); sinceCheck = 0
            }
            sent += part.byteLength; sinceCheck += part.byteLength
            yield part
          }
        }
        if (sent !== size) fault('conflict')
        // Destination consumers cannot commit until this final check and EOF.
        await recheck(reauthorize, signal)
        finished = true
      } finally { if (!finished) source.destroy() }
    })(), { objectMode: false, highWaterMark: downloadChunkBytes })
    body.on('error', () => {})
    const abort = () => { source.destroy(); body.destroy(new HostDirectoryError('aborted')) }
    const destroy = body._destroy.bind(body)
    body._destroy = (error, callback) => {
      clearInterval(monitor)
      signal.removeEventListener('abort', abort)
      if (!finished) source.destroy()
      destroy(error, callback)
    }
    signal.addEventListener('abort', abort, { once: true })
    monitor = setInterval(() => {
      if (checking || body.destroyed) return
      checking = true
      void recheck(reauthorize, signal).catch(() => {
        if (!finished && !body.destroyed) { source.destroy(); body.destroy(new HostDirectoryError('forbidden')) }
      }).finally(() => { checking = false })
    }, downloadRecheckMs)
    monitor.unref()
    if (signal.aborted) abort()
    return body
  }

  async function copy(request, principal, signal, input, reauthorize, storage) {
    if (!streamCapabilities.supported) fault('unavailable')
    const fields = form(input, ['source', 'destination', 'size'])
    const source = form(fields.source, ['location', 'id'])
    const target = form(fields.destination, ['location', 'parentId', 'name'])
    if (!Object.hasOwn(source, 'location') || !Object.hasOwn(source, 'id') ||
        !Object.hasOwn(target, 'location') || !Object.hasOwn(target, 'parentId') || !Object.hasOwn(target, 'name') ||
        !(source.location === null || validId(locationId, source.location)) ||
        !(target.location === null || validId(locationId, target.location)) ||
        source.location === null && target.location === null || typeof source.id !== 'string' ||
        !(target.parentId === null || typeof target.parentId === 'string') ||
        !Number.isSafeInteger(fields.size) || fields.size < 0) fault('invalid_input')
    let targetLocation, targetParent
    if (target.location !== null) {
      targetLocation = getLocation(principal, target.location)
      requireGrant(principal, targetLocation, 'upload')
      targetParent = decodePath(target.parentId === null ? undefined : target.parentId, signingKey(principal, targetLocation))
      requireVisiblePath(targetLocation, destination(targetParent, target.name))
      if (fields.size > streamCapabilities.maxFileBytes) fault('too_large')
    } else if (!hasStoragePermission(principal, 'storage:write') || !checkPath([target.name]) ||
        !target.name.isWellFormed() || Buffer.byteLength(target.name) > 255) fault('forbidden')
    if (!hasStoragePermission(principal, 'storage:read')) fault('forbidden')
    await recheck(reauthorize, signal)
    let sourceStream, body, staged, failure
    try {
      let actualSize
      if (source.location !== null) {
        const query = new URLSearchParams({ location: source.location, id: source.id })
        const result = await download({ url: '/download?' + query }, principal, signal, undefined, reauthorize)
        actualSize = result.headers['Content-Length']
        sourceStream = result.body instanceof Readable ? result.body : Readable.from([result.body], { objectMode: false })
      } else {
        const result = await storage.read(principal, `user:${principal.id}`, source.id)
        sourceStream = result.stream
        if (result.entry?.kind !== 'file' || !(sourceStream instanceof Readable)) fault('invalid_input')
        actualSize = result.entry.size
      }
      if (!Number.isSafeInteger(actualSize) || actualSize !== fields.size) fault('conflict')
      body = checkedCopyBody(sourceStream, actualSize, signal, reauthorize)
      await recheck(reauthorize, signal)
      if (targetLocation) {
        staged = await directories.stageUpload(targetLocation.id, targetParent, target.name, { size: actualSize, body, signal })
        await staged.commit(async () => { await recheck(reauthorize, signal); return true })
      } else {
        try {
          await storage.write(principal, `user:${principal.id}`, { parentId: target.parentId, name: target.name,
            size: actualSize, body, signal })
        } catch (error) {
          if (error instanceof ServiceError && ['unavailable', 'io_error'].includes(error.code)) fault('outcome_uncertain')
          throw error
        }
      }
    } catch (error) { failure = error }
    finally {
      if (body && !body.destroyed) body.destroy()
      if (sourceStream instanceof Readable && !sourceStream.destroyed) sourceStream.destroy()
      if (staged) try { await staged.abort() } catch (error) {
        if (!failure || !['outcome_uncertain', 'published_cleanup_unconfirmed'].includes(failure.code)) failure = error
      }
    }
    if (failure) throw failure
    return httpResponse(204)
  }

  async function search(request, principal, signal) {
    const text = query(request, ['query']).query?.trim()
    if (!text || Buffer.byteLength(text) > 256) fault('invalid_input')
    const match = text.normalize('NFC').toLowerCase()
    const deadline = AbortSignal.timeout(searchTimeoutMs)
    const taskSignal = AbortSignal.any([signal, deadline])
    const pending = visibleFor(principal).map(location => ({
      location, key: signingKey(principal, location), parts: [], trail: [],
    }))
    const matches = []
    let truncated = false
    let examined = 0
    let completed = 0

    for (; completed < pending.length && completed < maxSearchDirectories && !taskSignal.aborted;
      completed += 1) {
      const { location, key, parts, trail } = pending[completed]
      let rows
      try { rows = await directories.list(location.id, parts, taskSignal) } catch (error) {
        if (!(error instanceof HostDirectoryError)) throw error
        truncated = true
        continue
      }
      for (const entry of viewEntries(visibleRows(location, parts, rows), parts, key)) {
        if (++examined > maxSearchEntries) return { matches, truncated: true }
        if (entry.name.normalize('NFC').toLowerCase().includes(match)) {
          if (matches.length >= maxSearchMatches) return { matches, truncated: true }
          matches.push({ locationId: location.id, entry, trail })
        }
        if (entry.kind === 'directory') {
          if (pending.length < maxSearchDirectories) {
            pending.push({
              location, key, parts: [...parts, entry.name], trail: [...trail, { id: entry.id, name: entry.name }],
            })
          } else {
            truncated = true
          }
        }
      }
    }
    return { matches, truncated: truncated || completed < pending.length }
  }

  async function listing(request, principal, signal) {
    const { location, key, parts } = readArgs(request, principal)
    const { entries, capabilities } = await directories.inspect(location.id, parts, signal)
    const allowed = operation => granted(location, principal, operation)
    const canCreateChild = parts.length < maxDepth && checkPath([...parts, 'x'])
    return {
      entries: viewEntries(visibleRows(location, parts, entries), parts, key, allowed,
        path => exclusionState(location, path) === 'ancestor'),
      capabilities: {
        createDirectory: canCreateChild && capabilities.mkdir === true && allowed('createDirectory'),
        upload: canCreateChild && capabilities.upload === true && allowed('upload'),
        ...(streamCapabilities.supported && canCreateChild && capabilities.upload === true && allowed('upload') &&
          (streamCapabilities.sizeLimitKind === 'protocol' ? { uploadSizeLimitKind: 'protocol' } :
            { maxUploadBytes: streamCapabilities.maxFileBytes })),
        moveInto: canCreateChild && capabilities.mkdir === true && allowed('move'),
      },
    }
  }

  async function download(request, principal, signal, _input, reauthorize) {
    const { location, parts } = entryArgs(request, principal)
    requireGrant(principal, location, 'download')
    if (!streamCapabilities.supported) {
      const bytes = await directories.download(location.id, parts, signal)
      return httpResponse(200, bytes, {
        'Content-Type': 'application/octet-stream', 'Content-Length': bytes.byteLength,
        'Content-Disposition': filenameHeader(parts.at(-1)), 'X-Content-Type-Options': 'nosniff',
      })
    }
    const transfer = await directories.openDownload(location.id, parts, { signal })
    const completed = Promise.resolve(transfer?.completed)
    // Completion can reject before the response stream acquires a consumer.
    void completed.catch(() => {})
    let cancelled = false
    const cancel = () => {
      if (cancelled) return
      cancelled = true
      try { void Promise.resolve(transfer?.cancel?.()).catch(() => {}) } catch { /* Best effort after failure. */ }
    }
    if (!Number.isSafeInteger(transfer?.size) || transfer.size < 0 || transfer.size > streamCapabilities.maxFileBytes ||
        !(transfer.stream instanceof Readable) || !transfer.completed || typeof transfer.completed.then !== 'function' ||
        typeof transfer.cancel !== 'function') {
      cancel()
      fault('unavailable')
    }
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': transfer.size,
      'Content-Disposition': filenameHeader(parts.at(-1)),
      'X-Content-Type-Options': 'nosniff',
    }
    // A zero-length HTTP response is complete as soon as headers arrive, so
    // consume and validate the helper before allowing any success headers.
    if (transfer.size === 0) {
      try {
        for await (const chunk of transfer.stream) if (chunk.byteLength) fault('unavailable')
        await completed
        await recheck(reauthorize, signal)
        return httpResponse(200, Buffer.alloc(0), headers)
      } catch (error) { cancel(); throw error }
    }
    let finished = false, monitor, checking = false
    const body = Readable.from((async function* () {
      let sent = 0, sinceCheck = 0, checkedAt = performance.now()
      try {
        await recheck(reauthorize, signal)
        for await (const chunk of transfer.stream) {
          if (!(chunk instanceof Uint8Array) || chunk.byteLength > transfer.size - sent) fault('unavailable')
          for (let offset = 0; offset < chunk.byteLength; offset += downloadChunkBytes) {
            const part = chunk.subarray(offset, Math.min(offset + downloadChunkBytes, chunk.byteLength))
            if (sinceCheck >= downloadRecheckBytes || performance.now() - checkedAt >= downloadRecheckMs ||
                sent + part.byteLength === transfer.size) {
              await recheck(reauthorize, signal)
              checkedAt = performance.now(); sinceCheck = 0
            }
            sent += part.byteLength; sinceCheck += part.byteLength
            yield part
          }
        }
        if (sent !== transfer.size) fault('unavailable')
        await completed
        finished = true
      } finally {
        if (!finished) cancel()
      }
    })(), { objectMode: false, highWaterMark: downloadChunkBytes })
    body.on('error', () => {})
    // A stalled source must not postpone permission checks or wait for an
    // async iterator to finish before client disconnect cancels the helper.
    const destroy = body._destroy.bind(body)
    body._destroy = (error, callback) => {
      clearInterval(monitor)
      if (!finished) cancel()
      destroy(error, callback)
    }
    monitor = setInterval(() => {
      if (checking || body.destroyed) return
      checking = true
      void recheck(reauthorize, signal).catch(() => {
        if (!finished && !body.destroyed) {
          cancel()
          body.destroy(new HostDirectoryError('forbidden'))
        }
      }).finally(() => { checking = false })
    }, downloadRecheckMs)
    monitor.unref()
    return httpResponse(200, body, headers)
  }

  async function preview(request, principal, signal, _input, reauthorize, storage) {
    const values = query(request, ['id', 'location'])
    if (request.headers.origin && request.headers.origin !== origin) fault('forbidden')
    if (typeof values.id !== 'string' || !values.id) fault('invalid_input')
    let source, checked, exposed = false
    try {
      let size, mime
      if (values.location !== undefined) {
        const { location, parts } = entryArgs(request, principal)
        requireGrant(principal, location, 'download')
        mime = rasterMimeByName(parts.at(-1))
        if (!mime) fault('unsupported_media_type')
        const response = await download(request, principal, signal, undefined, reauthorize)
        size = response.headers['Content-Length']
        source = response.body instanceof Readable ? response.body : Readable.from([response.body], { objectMode: false })
      } else {
        const result = await storage.read(principal, `user:${principal.id}`, values.id)
        source = result.stream
        if (result.entry?.kind !== 'file' || !(source instanceof Readable)) fault('invalid_input')
        mime = rasterMimeByName(result.entry.name)
        if (!mime) fault('unsupported_media_type')
        size = result.entry.size
      }
      if (!Number.isSafeInteger(size) || size < 12) fault('unsupported_media_type')
      checked = checkedCopyBody(source, size, signal, reauthorize)
      const iterator = checked[Symbol.asyncIterator](), prefix = []
      let observed = 0
      while (observed < Math.min(size, 512)) {
        const { value, done } = await iterator.next()
        if (done || !(value instanceof Uint8Array)) fault('unsupported_media_type')
        prefix.push(value); observed += value.byteLength
      }
      if (rasterSignature(Buffer.concat(prefix, Math.min(observed, 512))) !== mime) fault('unsupported_media_type')
      await recheck(reauthorize, signal)
      const body = Readable.from((async function* () {
        try {
          for (const chunk of prefix) yield chunk
          for (;;) {
            const { value, done } = await iterator.next()
            if (done) break
            yield value
          }
        } finally { if (!checked.destroyed) checked.destroy() }
      })(), { objectMode: false, highWaterMark: downloadChunkBytes })
      body.on('error', () => {})
      const destroy = body._destroy.bind(body)
      body._destroy = (error, callback) => {
        if (!checked.destroyed) checked.destroy()
        destroy(error, callback)
      }
      exposed = true
      return httpResponse(200, body, {
        'Content-Type': mime, 'Content-Length': size, 'Content-Disposition': 'inline',
        'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store',
      })
    } finally {
      if (!exposed) {
        if (checked && !checked.destroyed) checked.destroy()
        if (source instanceof Readable && !source.destroyed) source.destroy()
      }
    }
  }

  async function mkdir(request, principal, signal, input, reauthorize) {
    const location = getLocation(principal, query(request, ['location']).location)
    requireGrant(principal, location, 'createDirectory')
    const { parentId, name } = form(input, ['parentId', 'name'])
    const parent = decodePath(parentId === null ? undefined : parentId, signingKey(principal, location))
    requireVisiblePath(location, destination(parent, name))
    await recheck(reauthorize, signal)
    await directories.mkdir(location.id, parent, name, signal)
    return httpResponse(204)
  }

  async function move(request, principal, signal, input, reauthorize) {
    const { location, key, parts } = entryArgs(request, principal)
    const { parentId, name } = form(input, ['parentId', 'name'])
    const previousParent = parts.slice(0, -1)
    const nextParent = parentId === undefined ? previousParent : decodePath(parentId ?? undefined, key)
    const sameFolder = previousParent.length === nextParent.length &&
      previousParent.every((part, index) => part === nextParent[index])
    requireGrant(principal, location, sameFolder ? 'rename' : 'move')
    requireMovablePath(location, parts)
    requireMovablePath(location, destination(nextParent, name))
    await recheck(reauthorize, signal)
    await directories.move(location.id, parts, nextParent, name, signal)
    return httpResponse(204)
  }

  async function remove(request, principal, signal, _input, reauthorize) {
    const { location, parts } = entryArgs(request, principal)
    requireGrant(principal, location, 'delete')
    requireMovablePath(location, parts)
    await recheck(reauthorize, signal)
    await directories.remove(location.id, parts, signal)
    return httpResponse(204)
  }

  async function upload(request, principal, signal, _input, reauthorize) {
    const { location: id, parentId, name } = query(request, ['location', 'parentId', 'name'])
    const location = getLocation(principal, id)
    requireGrant(principal, location, 'upload')
    const parent = decodePath(parentId, signingKey(principal, location))
    requireVisiblePath(location, destination(parent, name))
    if (activeUploads >= streamCapabilities.maxUploads) fault('unavailable')

    activeUploads++
    try {
      const size = uploadSize(request, streamCapabilities.maxFileBytes)
      await recheck(reauthorize, signal)
      if (!streamCapabilities.supported) {
        const bytes = await legacyUploadBytes(request, size)
        await recheck(reauthorize, signal)
        await directories.upload(location.id, parent, name, bytes, signal)
        return httpResponse(204)
      }
      const staged = await directories.stageUpload(location.id, parent, name, { size, body: request.body, signal })
      let failure
      try {
        await staged.commit(async () => { await recheck(reauthorize, signal); return true })
      } catch (error) { failure = error }
      try { await staged.abort() } catch (error) {
        if (!failure || !['outcome_uncertain', 'published_cleanup_unconfirmed'].includes(failure.code)) failure = error
      }
      if (failure) throw failure
      return httpResponse(204)
    } finally {
      activeUploads--
    }
  }

  function route(handler, mutation = false) {
    return async (request, { principal, signal, input, reauthorize }) => {
      if (!canRead(principal) || (mutation && (!origin || request.headers.origin !== origin))) {
        return httpResponse(403, { error: 'forbidden' })
      }
      let result
      try {
        result = await handler(request, principal, signal, input, reauthorize)
        if (!mutation) await recheck(reauthorize, signal)
        return result
      } catch (error) {
        if (result?.body instanceof Readable) result.body.destroy()
        return errorResponse(error)
      }
    }
  }

  const permission = { permission: 'storage:access' }
  const component = {
    name: 'host-files',
    inject: ['platformRoutes', 'platformStorage'],
    apply(ctx) {
      ctx.platformRoutes.register('locations', permission, route((request, principal) => {
        query(request, [])
        return visibleFor(principal).map(({ id, label, root }) => ({ id, label, root }))
      }))
      ctx.platformRoutes.register('entries', permission, route(async (request, principal, signal) => {
        const { location, key, parts } = readArgs(request, principal)
        return viewEntries(visibleRows(location, parts, await directories.list(location.id, parts, signal)), parts, key)
      }))
      ctx.platformRoutes.register('search', permission, route(search))
      ctx.platformRoutes.register('listing', permission, route(listing))
      ctx.platformRoutes.register('download', permission, route(download))
      ctx.platformRoutes.register('preview', permission,
        route((request, principal, signal, input, reauthorize) => preview(request, principal, signal, input, reauthorize, ctx.platformStorage)))
      ctx.platformRoutes.register('copy', { ...permission, ...jsonBody, method: 'POST' },
        route((request, principal, signal, input, reauthorize) => copy(request, principal, signal, input, reauthorize, ctx.platformStorage), true))
      ctx.platformRoutes.register('mkdir', { ...permission, ...jsonBody, method: 'POST' }, route(mkdir, true))
      ctx.platformRoutes.register('move', { ...permission, ...jsonBody, method: 'PATCH' }, route(move, true))
      ctx.platformRoutes.register('entries', { ...permission, method: 'DELETE' }, route(remove, true))
      ctx.platformRoutes.register('upload', { ...permission, method: 'POST' }, route(upload, true))
    },
  }
  return { component, close: directories.close }
}
