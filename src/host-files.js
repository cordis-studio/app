import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { HOST_FILE_TRANSFER_LIMIT, HostDirectoryError, openHostDirectories } from './drivers/host-directory.js'
import { httpResponse } from './host.js'

const locationId = /^[a-z0-9][a-z0-9-]{0,63}$/
const subjectId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const locationKeys = new Set(['id', 'label', 'root', 'subjects', 'operations'])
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
const maxSearchDirectories = 64
const maxSearchEntries = 8192
const maxSearchMatches = 100
const searchTimeoutMs = 4000
const maxConcurrentUploads = 4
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
          location.operations.some(operation => !operationPermissions.has(operation))))) {
      throw new TypeError('Invalid hostFiles location')
    }
    ids.add(location.id)
    return { id: location.id, label: location.label.trim(), root: resolve(location.root), subjects: [...new Set(location.subjects)],
      ...(location.operations !== undefined && { operations: [...new Set(location.operations)] }) }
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

function viewEntries(rows, parts, key, allowed) {
  return rows.flatMap(({ name, kind, size, updatedAt, capabilities }) => {
    const path = [...parts, name]
    const withinLimits = checkPath(path)
    if (kind === 'directory' && !withinLimits) return []
    const token = Buffer.from(JSON.stringify(path)).toString('base64url')
    const signature = key('entry', token).toString('base64url')
    const id = kind === 'directory' || allowed && withinLimits ? token + '.' + signature : signature
    return [{ id, name, kind, size, updatedAt, ...(allowed && { capabilities: {
      download: withinLimits && capabilities.download === true && allowed('download'),
      rename: withinLimits && capabilities.rename === true && allowed('rename'),
      move: withinLimits && capabilities.rename === true && allowed('move'),
      delete: withinLimits && capabilities.delete === true && allowed('delete'),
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

async function uploadBytes(request) {
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/octet-stream') fault('unsupported_media_type')
  const length = contentLength(request.headers['content-length'])
  const declared = contentLength(request.headers['x-upload-size'])
  if (length !== undefined && declared !== undefined && length !== declared) fault('invalid_input')
  const size = declared ?? length
  if (size === undefined) fault('length_required')
  if (size > HOST_FILE_TRANSFER_LIMIT) fault('too_large')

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
  if (!(error instanceof HostDirectoryError)) throw error
  return httpResponse({
    invalid_input: 400,
    forbidden: 403,
    not_found: 404,
    conflict: 409,
    length_required: 411,
    too_many_entries: 413,
    too_large: 413,
    unsupported_media_type: 415,
    unavailable: 503,
  }[error.code], { error: error.code })
}

export async function openHostFiles(input, _options = {}) {
  const locations = validateHostFileLocations(input)
  const directories = await openHostDirectories(locations)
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

  function readArgs(request, principal) {
    const { location: id, parentId } = query(request, ['location', 'parentId'])
    const location = getLocation(principal, id)
    const key = signingKey(principal, location)
    return { location, key, parts: decodePath(parentId, key) }
  }

  function entryArgs(request, principal) {
    const { location: id, id: token } = query(request, ['location', 'id'])
    const location = getLocation(principal, id)
    const key = signingKey(principal, location)
    const parts = decodePath(token, key)
    if (!parts.length) fault('invalid_input')
    return { location, key, parts }
  }

  function requireGrant(principal, location, operation) {
    if (!granted(location, principal, operation)) fault('forbidden')
  }

  async function recheck(reauthorize, signal) {
    if (signal.aborted || !await reauthorize() || signal.aborted) fault('forbidden')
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
      for (const entry of viewEntries(rows, parts, key)) {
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
      entries: viewEntries(entries, parts, key, allowed),
      capabilities: {
        createDirectory: canCreateChild && capabilities.mkdir === true && allowed('createDirectory'),
        upload: canCreateChild && capabilities.upload === true && allowed('upload'),
        moveInto: canCreateChild && capabilities.mkdir === true && allowed('move'),
      },
    }
  }

  async function download(request, principal, signal) {
    const { location, parts } = entryArgs(request, principal)
    requireGrant(principal, location, 'download')
    const bytes = await directories.download(location.id, parts, signal)
    return httpResponse(200, bytes, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.byteLength,
      'Content-Disposition': filenameHeader(parts.at(-1)),
      'X-Content-Type-Options': 'nosniff',
    })
  }

  async function mkdir(request, principal, signal, input, reauthorize) {
    const location = getLocation(principal, query(request, ['location']).location)
    requireGrant(principal, location, 'createDirectory')
    const { parentId, name } = form(input, ['parentId', 'name'])
    const parent = decodePath(parentId === null ? undefined : parentId, signingKey(principal, location))
    destination(parent, name)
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
    destination(nextParent, name)
    await recheck(reauthorize, signal)
    await directories.move(location.id, parts, nextParent, name, signal)
    return httpResponse(204)
  }

  async function remove(request, principal, signal, _input, reauthorize) {
    const { location, parts } = entryArgs(request, principal)
    requireGrant(principal, location, 'delete')
    await recheck(reauthorize, signal)
    await directories.remove(location.id, parts, signal)
    return httpResponse(204)
  }

  async function upload(request, principal, signal, _input, reauthorize) {
    const { location: id, parentId, name } = query(request, ['location', 'parentId', 'name'])
    const location = getLocation(principal, id)
    requireGrant(principal, location, 'upload')
    const parent = decodePath(parentId, signingKey(principal, location))
    destination(parent, name)
    if (activeUploads >= maxConcurrentUploads) fault('unavailable')

    activeUploads++
    try {
      const bytes = await uploadBytes(request)
      await recheck(reauthorize, signal)
      await directories.upload(location.id, parent, name, bytes, signal)
      return httpResponse(204)
    } finally {
      activeUploads--
    }
  }

  function route(handler, mutation = false) {
    return async (request, { principal, signal, input, reauthorize, trustedOrigin }) => {
      if (!canRead(principal) || (mutation && (!trustedOrigin || request.headersDistinct?.origin?.length !== 1 ||
          request.headers.origin !== trustedOrigin))) {
        return httpResponse(403, { error: 'forbidden' })
      }
      try {
        const result = await handler(request, principal, signal, input, reauthorize)
        if (!mutation) await recheck(reauthorize, signal)
        return result
      } catch (error) {
        return errorResponse(error)
      }
    }
  }

  const permission = { permission: 'storage:access' }
  const component = {
    name: 'host-files',
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('locations', permission, route((request, principal) => {
        query(request, [])
        return visibleFor(principal).map(({ id, label, root }) => ({ id, label, root }))
      }))
      ctx.platformRoutes.register('entries', permission, route(async (request, principal, signal) => {
        const { location, key, parts } = readArgs(request, principal)
        return viewEntries(await directories.list(location.id, parts, signal), parts, key)
      }))
      ctx.platformRoutes.register('search', permission, route(search))
      ctx.platformRoutes.register('listing', permission, route(listing))
      ctx.platformRoutes.register('download', permission, route(download))
      ctx.platformRoutes.register('mkdir', { ...permission, ...jsonBody, method: 'POST' }, route(mkdir, true))
      ctx.platformRoutes.register('move', { ...permission, ...jsonBody, method: 'PATCH' }, route(move, true))
      ctx.platformRoutes.register('entries', { ...permission, method: 'DELETE' }, route(remove, true))
      ctx.platformRoutes.register('upload', { ...permission, method: 'POST' }, route(upload, true))
    },
  }
  return { component, close: directories.close }
}
