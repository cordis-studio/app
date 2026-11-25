import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ServiceError } from '../../src/access.js'

const jsonLimit = 16 * 1024
const namespaceKinds = new Set(['user', 'plugin', 'service'])
const errorStatus = new Map([
  ['unauthenticated', 401],
  ['forbidden', 403],
  ['invalid_input', 400],
  ['not_found', 404],
  ['conflict', 409],
  ['quota_exceeded', 413],
  ['size_mismatch', 400],
  ['aborted', 400],
  ['unavailable', 503],
  ['io_error', 500],
])
const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
}

class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

function sendJson(response, status, data) {
  const body = JSON.stringify(data)
  response.writeHead(status, {
    ...privateHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  response.end(body)
}

function sendError(request, response, error) {
  if (response.destroyed || response.writableEnded) return
  if (response.headersSent) {
    response.destroy()
    return
  }
  if (!request.complete) response.setHeader('Connection', 'close')
  if (error instanceof HttpError) {
    sendJson(response, error.status, { error: error.code })
  } else if (error instanceof ServiceError && errorStatus.has(error.code)) {
    sendJson(response, errorStatus.get(error.code), { error: error.code })
  } else {
    sendJson(response, 500, { error: 'internal_error' })
  }
}

function invalidInput() {
  return new HttpError(400, 'invalid_input')
}

function decodeSegment(segment) {
  let decoded
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    throw invalidInput()
  }
  if (!decoded || /[/:\\]/.test(decoded)) throw invalidInput()
  return decoded
}

function readQuery(query, fields = []) {
  const data = Object.create(null)
  for (const [key, value] of query) {
    if (!fields.includes(key) || Object.hasOwn(data, key)) throw invalidInput()
    data[key] = value
  }
  return data
}

function requireMediaType(request, expected) {
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (type !== expected) throw new HttpError(415, 'unsupported_media_type')
}

function parseSize(value) {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) throw invalidInput()
  const size = Number(value)
  if (!Number.isSafeInteger(size)) throw invalidInput()
  return size
}

async function readJson(request, fields) {
  requireMediaType(request, 'application/json')
  if (parseSize(request.headers['content-length']) > jsonLimit) {
    throw new HttpError(413, 'payload_too_large')
  }
  const chunks = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > jsonLimit) throw new HttpError(413, 'payload_too_large')
    chunks.push(chunk)
  }
  let data
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    data = JSON.parse(json)
  } catch {
    throw invalidInput()
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !Object.keys(data).every(key => fields.includes(key))) {
    throw invalidInput()
  }
  return data
}

async function listEntries({ storage, principal, namespace, query, response }) {
  const { parentId } = readQuery(query, ['parentId'])
  const data = await storage.list(principal, namespace, { parentId })
  sendJson(response, 200, data)
}

async function createDirectory({ storage, principal, namespace, query, request, response, signal }) {
  readQuery(query)
  const input = await readJson(request, ['parentId', 'name'])
  signal.throwIfAborted()
  const entry = await storage.mkdir(principal, namespace, input)
  sendJson(response, 201, entry)
}

async function receiveUpload(request, signal, write) {
  requireMediaType(request, 'application/octet-stream')
  const contentLength = parseSize(request.headers['content-length'])
  const expectedSize = parseSize(request.headers['x-upload-size'])
  const size = contentLength ?? expectedSize
  if (size === undefined) throw new HttpError(411, 'length_required')
  if (contentLength !== undefined && expectedSize !== undefined && contentLength !== expectedSize) {
    throw invalidInput()
  }

  // Keep the HTTP socket writable if storage rejects the body before EOF.
  const body = new PassThrough({ signal })
  body.on('error', () => {})
  request.pipe(body)
  try {
    return await write({ size, body, signal })
  } finally {
    request.unpipe(body)
    body.destroy()
  }
}

async function uploadFile({ storage, principal, namespace, query, request, response, signal }) {
  const { parentId, name } = readQuery(query, ['parentId', 'name'])
  const entry = await receiveUpload(request, signal, upload =>
    storage.write(principal, namespace, { parentId, name, ...upload }),
  )
  sendJson(response, 201, entry)
}

async function replaceFile({ storage, principal, namespace, id, query, request, response, signal }) {
  readQuery(query)
  const entry = await receiveUpload(request, signal, upload =>
    storage.replace(principal, namespace, id, upload),
  )
  sendJson(response, 200, entry)
}

async function downloadFile({ storage, principal, namespace, id, query, response, signal }) {
  readQuery(query)
  const { entry, stream } = await storage.read(principal, namespace, id)
  const name = encodeURIComponent(entry.name.toWellFormed()).replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase(),
  )
  response.writeHead(200, {
    ...privateHeaders,
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': "attachment; filename*=UTF-8''" + name,
    'Content-Length': entry.size,
  })
  await pipeline(stream, response, { signal })
}

async function moveEntry({ storage, principal, namespace, id, query, request, response, signal }) {
  readQuery(query)
  const input = await readJson(request, ['parentId', 'name'])
  signal.throwIfAborted()
  const entry = await storage.move(principal, namespace, id, input)
  sendJson(response, 200, entry)
}

async function deleteEntry({ storage, principal, namespace, id, query, response }) {
  readQuery(query)
  await storage.remove(principal, namespace, id)
  response.writeHead(204, privateHeaders)
  response.end()
}

async function readQuota({ storage, principal, namespace, query, response }) {
  readQuery(query)
  sendJson(response, 200, await storage.quota(principal, namespace))
}

async function listTasks({ tasks, principal, namespace, query, response }) {
  readQuery(query)
  sendJson(response, 200, await tasks.list(principal, namespace))
}

async function readTask({ tasks, principal, namespace, id, query, response }) {
  readQuery(query)
  sendJson(response, 200, await tasks.get(principal, namespace, id))
}

async function cancelTask({ tasks, principal, namespace, id, query, request, response, signal }) {
  readQuery(query)
  await readJson(request, [])
  signal.throwIfAborted()
  sendJson(response, 200, await tasks.cancel(principal, namespace, id))
}

const storageRoutes = [
  [/^entries$/, { GET: listEntries, POST: createDirectory }],
  [/^files$/, { POST: uploadFile }],
  [/^entries\/([^/]+)\/content$/, { GET: downloadFile, PUT: replaceFile }],
  [/^entries\/([^/]+)$/, { PATCH: moveEntry, DELETE: deleteEntry }],
  [/^quota$/, { GET: readQuota }],
]

const taskRoutes = [
  [/^tasks$/, { GET: listTasks }],
  [/^tasks\/([^/]+)$/, { GET: readTask }],
  [/^tasks\/([^/]+)\/cancel$/, { POST: cancelTask }],
]

/**
 * Mount before the host's 404 handler. The host authenticates each request and
 * applies its own CSRF checks before returning a principal for cookie sessions.
 */
export function createStorageHttpHandler({ storage, tasks, authenticate, prefix = '/v1/storage' }) {
  if (!storage || typeof authenticate !== 'function' ||
      typeof prefix !== 'string' || !/^(?:\/[a-zA-Z0-9_-]+)+$/.test(prefix)) {
    throw new TypeError('Storage, an authenticator and a valid route prefix are required')
  }
  const routes = tasks ? [...storageRoutes, ...taskRoutes] : storageRoutes

  return async (request, response) => {
    const target = request.url ?? ''
    const queryStart = target.indexOf('?')
    const path = queryStart === -1 ? target : target.slice(0, queryStart)
    if (path !== prefix && !path.startsWith(prefix + '/')) return false

    const controller = new AbortController()
    const { signal } = controller
    const abortRequest = () => controller.abort()
    const closeRequest = () => { if (!request.complete) abortRequest() }
    const closeResponse = () => { if (!response.writableFinished) abortRequest() }
    request.once('close', closeRequest)
    request.once('error', abortRequest)
    response.once('close', closeResponse)

    try {
      const scope = /^\/([^/]+)\/([^/]+)\/(.+)$/.exec(path.slice(prefix.length))
      if (!scope || !namespaceKinds.has(scope[1])) throw new HttpError(404, 'not_found')
      const namespace = scope[1] + ':' + decodeSegment(scope[2])
      const route = routes.find(([pattern]) => pattern.test(scope[3]))
      if (!route) throw new HttpError(404, 'not_found')
      const [pattern, methods] = route
      if (!Object.hasOwn(methods, request.method)) {
        response.setHeader('Allow', Object.keys(methods).join(', '))
        throw new HttpError(405, 'method_not_allowed')
      }

      let principal
      try {
        principal = await authenticate(request)
      } catch {
        throw new HttpError(503, 'unavailable')
      }
      if (!principal) throw new HttpError(401, 'unauthenticated')
      signal.throwIfAborted()
      const entryId = pattern.exec(scope[3])[1]
      const id = entryId === undefined ? undefined : decodeSegment(entryId)
      const query = new URLSearchParams(queryStart === -1 ? '' : target.slice(queryStart + 1))
      await methods[request.method]({ storage, tasks, principal, namespace, id, query, request, response, signal })
    } catch (error) {
      sendError(request, response, error)
    } finally {
      request.removeListener('close', closeRequest)
      request.removeListener('error', abortRequest)
      response.removeListener('close', closeResponse)
    }
    return true
  }
}
