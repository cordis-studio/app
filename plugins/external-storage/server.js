import { Readable } from 'node:stream'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { SaxesParser } from 'saxes'
import { decodeGoogleSegment, registerGoogleDrive } from './google-drive.js'
import { registerCloudBackups } from './cloud-backup.js'
import { registerGoogleAccountAvatar } from './avatar-route.js'
import { ensureThumbnailSecret, thumbnailCacheContext } from './cache-context.js'
import { isConfidentialBrowserOrigin } from './trusted-browser-origin.js'
import { imageMimeByName, previewByteLimit, rasterMime, thumbnailByteLimit } from './image-types.js'
import { readRaster } from './image-proxy.js'
import { projectWebDavQuota, registerExternalQuota } from './quota.js'
import { openCacheSafety } from './cache-safety.js'
import { exceedsMaxDownloadBytes, maxDownloadBytes } from './transfer-limits.js'

const davNamespace = 'DAV:'
const properties = new Set(['getcontentlength', 'getlastmodified', 'getetag', 'resourcetype'])
const maxDirectoryBytes = 1024 * 1024
const maxRows = 500
const propfindBody = '<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/><getetag/></prop></propfind>'
const quotaPropfindBody = '<propfind xmlns="DAV:"><prop><quota-used-bytes/><quota-available-bytes/></prop></propfind>'
const sourceId = /^[a-z][a-z0-9-]{0,39}$/
const subjectId = /^[a-zA-Z0-9_-]{1,128}$/
const entryId = '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
const maxActiveImports = 3
const transferStep = 512 * 1024

const importAction = {
  title: '保存 WebDAV 文件', description: '将授权来源中的文件保存到调用用户的文件空间。',
  permission: 'tasks:start', readOnly: false, exposeToAi: false,
  inputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string', pattern: sourceId.source },
      path: { type: 'string', minLength: 1, maxLength: 8192 },
      parentId: { anyOf: [{ type: 'null' }, { type: 'string', pattern: entryId }] },
    },
    required: ['source', 'path', 'parentId'], additionalProperties: false,
  },
  outputSchema: {
    type: 'object', properties: { taskId: { type: 'string', pattern: entryId } }, required: ['taskId'], additionalProperties: false,
  },
}

class ExternalStorageError extends Error {
  constructor(code, status) {
    super(code)
    this.code = code
    this.status = status
  }
}

function invalidPath() {
  return new ExternalStorageError('invalid_input', 400)
}

function checkedSegments(parts) {
  if (parts.length > 32 || parts.some(part => !part || part === '.' || part === '..' ||
      /[/\\\p{Cc}\p{Cs}]/u.test(part) || Buffer.byteLength(part) > 255)) throw invalidPath()
  return parts
}

function urlSegments(pathname) {
  const path = pathname.replace(/^\/|\/$/g, '')
  return path ? checkedSegments(path.split('/').map(decodeURIComponent)) : []
}

export function normalizeExternalSources(sources = []) {
  if (!Array.isArray(sources) || sources.length > 24) throw new TypeError('Invalid WebDAV source list')
  const ids = new Set()
  return sources.map(fields => {
    if (!fields || Object.keys(fields).some(key => !['id', 'label', 'url', 'subjects', 'username', 'passwordEnv'].includes(key))) {
      throw new TypeError('Invalid WebDAV source fields')
    }
    const { id, label, url, subjects, username, passwordEnv } = fields
    if (typeof id !== 'string' || !sourceId.test(id) || ids.has(id) || typeof label !== 'string' || !label.trim() ||
        label.length > 100 || !Array.isArray(subjects) || !subjects.length || subjects.length > 256 ||
        !subjects.every(subject => typeof subject === 'string' && subjectId.test(subject))) {
      throw new TypeError('Invalid WebDAV source identity')
    }
    if (typeof url !== 'string' || url.length > 2048) throw new TypeError('Invalid WebDAV URL')
    let endpoint
    try {
      endpoint = new URL(url)
      urlSegments(endpoint.pathname)
    } catch {
      throw new TypeError('Invalid WebDAV URL')
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
    if ((endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new TypeError('Invalid WebDAV URL')
    if (username !== undefined || passwordEnv !== undefined) {
      if (typeof username !== 'string' || !username || username.length > 200 || /[:\p{Cc}]/u.test(username) ||
          typeof passwordEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(passwordEnv)) {
        throw new TypeError('Invalid WebDAV credential reference')
      }
    }
    ids.add(id)
    return { id, label: label.trim(), url: endpoint.href, subjects: [...new Set(subjects)], username, passwordEnv }
  })
}

function resourceUrl(source, parts, directory) {
  const base = new URL(source.url)
  const path = [...urlSegments(base.pathname), ...parts].map(encodeURIComponent).join('/')
  base.pathname = '/' + path + (path && directory ? '/' : '')
  return base
}

function xmlRows(xml) {
  const parser = new SaxesParser({ xmlns: true })
  const rows = []
  const stack = []
  let row
  let propstat
  let opened = false
  function malformed() { throw new ExternalStorageError('invalid_response', 502) }
  parser.on('doctype', malformed)
  parser.on('error', malformed)
  parser.on('opentag', tag => {
    const name = tag.uri === davNamespace ? tag.local : ''
    const parent = stack.at(-1)?.name
    stack.push({ name, text: '' })
    if (stack.length > 18) malformed()
    if (stack.length === 1) {
      if (name !== 'multistatus') malformed()
      opened = true
    }
    if (name === 'response' && parent === 'multistatus') row = { props: new Map() }
    if (row && name === 'propstat' && parent === 'response') propstat = { props: new Map() }
    if (propstat && name === 'collection' && parent === 'resourcetype') propstat.props.set('collection', true)
  })
  function append(value) {
    const node = stack.at(-1)
    if (node && ['href', 'status', 'getcontentlength', 'getlastmodified', 'getetag'].includes(node.name)) {
      node.text += value
      if (node.text.length > 4096) malformed()
    }
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => {
    const { name, text } = stack.pop()
    const parent = stack.at(-1)?.name
    if (row && name === 'href' && parent === 'response') row.href = text.trim()
    if (propstat && name === 'status' && parent === 'propstat') propstat.ok = /^HTTP\/\S+ 2\d\d(?: |$)/.test(text.trim())
    if (propstat && parent === 'prop' && properties.has(name)) propstat.props.set(name, text.trim())
    if (propstat && name === 'propstat' && parent === 'response') {
      if (propstat.ok) for (const [key, value] of propstat.props) row.props.set(key, value)
      propstat = null
    }
    if (row && name === 'response' && parent === 'multistatus') {
      if (row.href && row.props.has('resourcetype')) rows.push(row)
      row = null
    }
  })
  parser.write(xml).close()
  if (!opened) malformed()
  return rows
}

export function projectWebDavListing(xml, directory) {
  const parentPath = urlSegments(directory.pathname)
  const names = new Set()
  const entries = []
  for (const { href, props } of xmlRows(xml)) {
    let parts
    try {
      const url = new URL(href, directory)
      if (url.origin !== directory.origin || url.username || url.password || url.search || url.hash) continue
      parts = urlSegments(url.pathname)
    } catch { continue }
    if (parts.length !== parentPath.length + 1 || !parentPath.every((part, index) => part === parts[index])) continue
    const name = parts.at(-1)
    if (names.has(name)) continue
    names.add(name)
    const kind = props.has('collection') ? 'directory' : 'file'
    const length = props.get('getcontentlength') ?? ''
    const size = /^\d+$/.test(length) && Number.isSafeInteger(Number(length)) ? Number(length) : null
    const updatedAt = Date.parse(props.get('getlastmodified'))
    const etag = props.get('getetag')
    const cacheVersion = typeof etag === 'string' && etag.length <= 512 && /^"[\x21\x23-\x7e]*"$/.test(etag) ?
      createHash('sha256').update(etag).digest('hex') : null
    const overDownloadLimit = kind === 'file' && exceedsMaxDownloadBytes(length)
    entries.push({ name, kind, size: kind === 'file' ? size : null, updatedAt: Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString() : null,
      ...(overDownloadLimit && { capabilities: { download: false } }),
      ...(cacheVersion && { cacheVersion }) })
  }
  entries.sort((first, second) => Number(second.kind === 'directory') - Number(first.kind === 'directory') || first.name.localeCompare(second.name))
  return { entries: entries.slice(0, maxRows), truncated: entries.length > maxRows }
}

async function smallBody(body) {
  if (!body) throw new ExternalStorageError('invalid_response', 502)
  const chunks = []
  let total = 0
  for await (const chunk of body) {
    total += chunk.byteLength
    if (total > maxDirectoryBytes) throw new ExternalStorageError('limit', 413)
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

function parameters(request, allowFile, extra = []) {
  const query = new URL(request.url, 'http://localhost').searchParams
  if ([...query.keys()].some(key => !['source', 'path', ...extra].includes(key) || query.getAll(key).length !== 1)) throw invalidPath()
  const raw = query.get('path') ?? ''
  const id = query.get('source')
  const parts = raw ? id?.startsWith('gdrive-') ? googleSegments(raw.split('/')) : checkedSegments(raw.split('/')) : []
  if (allowFile && !parts.length) throw invalidPath()
  return { id, parts, ...(extra.includes('version') && { version: query.get('version') }) }
}

function googleSegments(parts) {
  if (parts.length > 32) throw invalidPath()
  try { for (const part of parts) decodeGoogleSegment(part) } catch { throw invalidPath() }
  return parts
}

function hasOwnPermission(principal, permission) {
  const permissions = new Set(principal.permissions ?? [])
  return permissions.has(permission) || permissions.has(permission + ':user:' + principal.id)
}

async function davRequest(fetcher, source, parts, directory, signal, quota = false) {
  const url = resourceUrl(source, parts, directory)
  const headers = { 'Accept-Encoding': 'identity' }
  const password = source.password ?? (source.passwordEnv && process.env[source.passwordEnv])
  if (source.passwordEnv && !password) throw new ExternalStorageError('credentials_unavailable', 503)
  if (source.username) headers.Authorization = 'Basic ' + Buffer.from(source.username + ':' + (password ?? '')).toString('base64')
  let response
  try { response = await fetcher(url, {
    method: directory ? 'PROPFIND' : 'GET', redirect: 'error', signal,
    headers: directory ? { ...headers, Depth: quota ? '0' : '1', 'Content-Type': 'application/xml; charset=utf-8' } : headers,
    ...(directory ? { body: quota ? quotaPropfindBody : propfindBody } : {}),
  }) } catch (error) {
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error
    throw new ExternalStorageError('upstream_unavailable', 502)
  }
  if (response.status !== (directory ? 207 : 200)) {
    await response.body?.cancel()
    if (quota && [400, 405, 501].includes(response.status)) throw new ExternalStorageError('quota_unsupported', 502)
    if ([401, 403].includes(response.status)) {
      const error = new ExternalStorageError('forbidden', 403)
      if (response.status === 401) error.sourceDenied = true
      throw error
    }
    if (response.status === 404) throw new ExternalStorageError('not_found', 404)
    if (response.status === 429 || response.status >= 500) throw new ExternalStorageError('upstream_unavailable', 502)
    throw new ExternalStorageError('unavailable', 502)
  }
  return { response, url }
}

async function openDavFile(fetcher, source, parts, signal) {
  const { response } = await davRequest(fetcher, source, parts, false, signal)
  const length = response.headers.get('content-length')
  if (!response.body || !/^\d+$/.test(length ?? '') || Number(length) > maxDownloadBytes ||
      ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
    await response.body?.cancel()
    throw new ExternalStorageError('limit', 413)
  }
  return { body: response.body, size: Number(length), length, contentType: response.headers.get('content-type'), etag: response.headers.get('etag') }
}

async function checkDavThumbnail(fetcher, source, parts, version, signal) {
  if (!/^[a-f0-9]{64}$/.test(version ?? '')) throw invalidPath()
  const { response, url } = await davRequest(fetcher, source, parts.slice(0, -1), true, signal)
  const entries = projectWebDavListing(await smallBody(response.body), url).entries
  const item = entries.find(entry => entry.name === parts.at(-1) && entry.kind === 'file' && entry.cacheVersion === version)
  if (!item || !imageMimeByName(item.name) || item.size === null || item.size > thumbnailByteLimit) throw new ExternalStorageError('not_found', 404)
  const target = resourceUrl(source, parts, false)
  const password = source.password ?? (source.passwordEnv && process.env[source.passwordEnv])
  if (source.passwordEnv && !password) throw new ExternalStorageError('credentials_unavailable', 503)
  const headers = { 'Accept-Encoding': 'identity', Range: 'bytes=0-0', ...(source.username && {
    Authorization: 'Basic ' + Buffer.from(source.username + ':' + (password ?? '')).toString('base64'),
  }) }
  let probe
  try { probe = await fetcher(target, { method: 'GET', headers, redirect: 'error', signal }) }
  catch (error) {
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error
    throw new ExternalStorageError('upstream_unavailable', 502)
  }
  try {
    const etag = probe.headers.get('etag')
    const range = /^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') ?? '')
    if ([401, 403].includes(probe.status)) {
      const error = new ExternalStorageError('forbidden', 403)
      if (probe.status === 401) error.sourceDenied = true
      throw error
    }
    if (probe.status === 404) throw new ExternalStorageError('not_found', 404)
    if (probe.status === 429 || probe.status >= 500) throw new ExternalStorageError('upstream_unavailable', 502)
    if (probe.status !== 206 || !range || Number(range[1]) !== item.size || probe.headers.get('content-length') !== '1' ||
        ![null, 'identity'].includes(probe.headers.get('content-encoding')) ||
        typeof etag !== 'string' || etag.length > 512 || !/^"[\x21\x23-\x7e]*"$/.test(etag) ||
        createHash('sha256').update(etag).digest('hex') !== version) throw new ExternalStorageError('unavailable', 502)
  } finally { await probe.body?.cancel() }
}

async function* trackImport(stream, size, signal, reportProgress, reauthorize) {
  let bytes = 0
  let lastProgress = 0
  for await (const chunk of stream) {
    signal.throwIfAborted()
    bytes += chunk.byteLength
    if (bytes > size) throw new ExternalStorageError('invalid_response', 502)
    yield chunk
    if (bytes - lastProgress >= transferStep && bytes < size) {
      lastProgress = bytes
      await reportProgress({ phase: 'importing', completed: bytes, total: size })
    }
  }
  if (bytes !== size) throw new ExternalStorageError('invalid_response', 502)
  if (await reauthorize() !== true) throw new ExternalStorageError('forbidden', 403)
  signal.throwIfAborted()
  await reportProgress({ phase: 'saving', completed: bytes, total: size })
}

// `trustedOrigin` is supplied by the host from a verified listener, never from
// plugin-visible request headers. Unknown or non-loopback HTTP callers may use
// the namespace for local authorization, but cannot receive a cache key.
function disclosedCacheContext(cache, trustedOrigin, trustedTransport) {
  if (!cache) return undefined
  return isConfidentialBrowserOrigin(trustedOrigin, trustedTransport) ? { namespace: cache.namespace, key: cache.key } : { namespace: cache.namespace }
}

export function createExternalStoragePlugin({ sources, respond, state, origin, googleCallbackOrigin, getBackupDelegation, fetcher = fetch, thumbnailTransport }) {
  const configured = normalizeExternalSources(sources)
  const managementAvailable = Boolean(state && typeof state.read === 'function' && typeof state.update === 'function')
  const store = managementAvailable ? state : { read: () => ({}), update() { throw new ExternalStorageError('external_source_unavailable', 503) } }
  function settings(root) {
    if (root.version === undefined) Object.assign(root, { version: 1, overrides: [], removed: [] })
    if (root.version !== 1 || !Array.isArray(root.overrides) || !Array.isArray(root.removed)) throw new Error('Invalid WebDAV settings')
    return root
  }
  const thumbnailSecret = managementAvailable ? ensureThumbnailSecret({ update(fn) {
    return store.update(root => { settings(root); return fn(root) })
  } }) : null
  let cacheSafety = null
  const cacheOwner = (principal, source) => createHash('sha256').update(JSON.stringify([principal.id, source.id])).digest('hex')
  const cacheBinding = (principal, source) => thumbnailCacheContext(thumbnailSecret, principal, source)?.namespace
  function rejectedItem(source, parts) {
    if (!parts.length) return null
    const identity = source.type === 'google-drive' ? decodeGoogleSegment(parts.at(-1)).id : parts
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  }
  function cacheSnapshot(principal, source) {
    if (!cacheSafety) return { cache: null, sharedEpoch: null }
    return cacheSafety.read(source.id, (root, sharedEpoch) => {
      const record = root.thumbnailCacheRevocations?.[cacheOwner(principal, source)]
      const epoch = record?.binding === cacheBinding(principal, source) ? record.epoch : ''
      return { cache: thumbnailCacheContext(thumbnailSecret, principal, source, process.env, [sharedEpoch, epoch]), sharedEpoch }
    })
  }
  const cacheFor = (principal, source) => cacheSnapshot(principal, source).cache
  function rejectedItems(principal, source) {
    if (!cacheSafety) return []
    return cacheSafety.read(source.id, root => {
      const record = root.thumbnailCacheRevocations?.[cacheOwner(principal, source)]
      return record?.binding === cacheBinding(principal, source) && Array.isArray(record.denied) ? record.denied : []
    })
  }
  function revokeCache(principal, source, parts, blockItem, snapshot, sourceDenied) {
    if (!thumbnailSecret || !cacheSafety || !principal?.id || !source?.id) return false
    try {
      cacheSafety.updateAndInvalidate(source.id, snapshot.sharedEpoch, root => {
        settings(root)
        root.thumbnailCacheRevocations ??= {}
        const current = locations(root).find(candidate => candidate.id === source.id && visible(principal, candidate))
        const owner = cacheOwner(principal, source), binding = current && cacheBinding(principal, current)
        const previous = root.thumbnailCacheRevocations[owner]
        const oldEpoch = previous?.binding === binding ? previous.epoch : ''
        const context = current && thumbnailCacheContext(thumbnailSecret, principal, current, process.env, [snapshot.sharedEpoch, oldEpoch])
        if (!current || !sameConnection(source, current) || context?.namespace !== snapshot.cache?.namespace) {
          throw Object.assign(new Error('cache_context_changed'), { code: 'cache_context_changed', status: 409 })
        }
        const denied = previous?.binding === binding && Array.isArray(previous.denied) ? previous.denied : []
        const item = blockItem && parts ? rejectedItem(source, parts) : null
        const next = item ? [...new Set([...denied, item])] : denied
        root.thumbnailCacheRevocations[owner] = { binding, epoch: randomBytes(16).toString('base64url'),
          denied: next.length > 5000 ? ['*'] : next }
        if (sourceDenied) for (const [key, value] of Object.entries(root.quotaCache ?? {})) {
          if (value?.sourceId === source.id) delete root.quotaCache[key]
        }
      }, sourceDenied, () => sourceDenied)
      return sourceDenied
    } catch (error) {
      if (error?.code === 'cache_context_changed') throw error
      cacheSafety.failClosed()
      return false
    }
  }
  function restoreItems(principal, source, items, snapshot) {
    if (!items.length || !cacheSafety) return true
    try {
      cacheSafety.update(source.id, snapshot.sharedEpoch, root => {
        const current = locations(root).find(candidate => candidate.id === source.id && visible(principal, candidate))
        const owner = cacheOwner(principal, source), record = root.thumbnailCacheRevocations?.[owner]
        const binding = current && cacheBinding(principal, current)
        const itemEpoch = record?.binding === binding ? record.epoch : ''
        const context = current && thumbnailCacheContext(thumbnailSecret, principal, current, process.env, [snapshot.sharedEpoch, itemEpoch])
        if (!current || !sameConnection(source, current) || context?.namespace !== snapshot.cache?.namespace) {
          throw Object.assign(new Error('cache_context_changed'), { code: 'cache_context_changed', status: 409 })
        }
        if (record?.binding === binding && Array.isArray(record.denied)) record.denied = record.denied.filter(item => !items.includes(item))
      })
      return true
    } catch { return false }
  }
  const explicitRefusal = error => ['credentials_unavailable', 'forbidden', 'not_found', 'conflict'].includes(error?.code) ||
    [401, 403, 404, 409].includes(error?.status)
  function locations(root = store.read()) {
    const current = settings(root)
    const overrides = new Map(current.overrides.map(source => [source.id, source]))
    const removed = new Set(current.removed)
    return [...configured.filter(source => !removed.has(source.id)).map(source => {
      const override = overrides.get(source.id)
      return override ? { ...override, subjects: source.subjects } : { ...source, revision: 0 }
    }),
      ...current.overrides.filter(source => !configured.some(item => item.id === source.id) && !removed.has(source.id))]
  }
  function manager(principal) {
    return managementAvailable && principal?.kind === 'user' && principal.credential?.kind === 'session' &&
      hasOwnPermission(principal, 'storage:read') && hasOwnPermission(principal, 'storage:access') &&
      new Set(principal.permissions ?? []).has('plugins:develop')
  }
  function visible(principal, source) {
    return principal?.kind === 'user' && principal.credential?.kind === 'session' && source.subjects.includes(principal.id) &&
      hasOwnPermission(principal, 'storage:read')
  }
  function sameConnection(first, second) {
    if (first.type === 'google-drive' || second.type === 'google-drive') return first.type === second.type &&
      first.google?.grantId === second.google?.grantId && JSON.stringify(first.subjects) === JSON.stringify(second.subjects)
    return first.url === second.url && first.username === second.username && first.password === second.password &&
      first.passwordEnv === second.passwordEnv && JSON.stringify(first.subjects) === JSON.stringify(second.subjects)
  }
  function sourceInput(input, previous, principal) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['id', 'revision', 'label', 'url', 'username', 'password'].includes(key)) ||
        typeof input.label !== 'string' || !input.label.trim() || input.label.length > 100 || /[\p{Cc}\p{Cs}]/u.test(input.label) ||
        typeof input.url !== 'string' || input.url.length > 2048 || /[\s\\]/u.test(input.url) ||
        typeof input.username !== 'string' || input.username.length > 200 || /[:\p{Cc}\p{Cs}]/u.test(input.username) || input.password && !input.username.trim() ||
        input.password !== undefined && (typeof input.password !== 'string' || input.password.length > 1024 || /[\p{Cc}\p{Cs}]/u.test(input.password))) {
      throw new ExternalStorageError('invalid_input', 400)
    }
    let url
    try { url = new URL(input.url); urlSegments(url.pathname) } catch { throw new ExternalStorageError('invalid_input', 400) }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.href.length > 2048) {
      throw new ExternalStorageError('invalid_input', 400)
    }
    const username = input.username.trim()
    const password = username ? (input.password || previous?.password) : undefined
    const passwordEnv = username && !input.password && !previous?.password ? previous?.passwordEnv : undefined
    return { id: previous?.id ?? `dav-${randomUUID().replaceAll('-', '')}`, label: input.label.trim(), url: url.href,
      subjects: previous?.subjects ?? [principal.id], ...(username && { username }), ...(password && { password }),
      ...(passwordEnv && { passwordEnv }), revision: (previous?.revision ?? 0) + 1 }
  }
  function details(source) {
    return { id: source.id, label: source.label, url: source.url, username: source.username ?? '',
      hasPassword: Boolean(source.password || source.passwordEnv && process.env[source.passwordEnv]), revision: source.revision ?? 0 }
  }
  return {
    name: 'external-storage',
    inject: ['platformRoutes', 'platformActions', 'platformStorage', 'platformTasks'],
    apply(ctx) {
      const lifecycle = new AbortController()
      let activeImports = 0
      let activeImages = 0
      const imageOwners = new Map()
      let activePreviews = 0
      const previewOwners = new Map()
      const pendingOwners = new Set()
      const activeSources = new Map()
      const quotaWrittenHere = new Set()
      cacheSafety = managementAvailable ? openCacheSafety(store) : null
      ctx.effect(() => () => {
        lifecycle.abort()
        cacheSafety?.close()
      })
      const canSee = visible
      function leaseSource(id, signal) {
        const controller = new AbortController()
        const active = activeSources.get(id) ?? new Set()
        active.add(controller); activeSources.set(id, active)
        return { signal: AbortSignal.any([signal, controller.signal]), release() {
          active.delete(controller)
          if (!active.size && activeSources.get(id) === active) activeSources.delete(id)
        } }
      }
      let invalidateQuota = () => {}
      let invalidateAvatar = () => {}
      function invalidateSource(id, persisted = false) {
        for (const controller of activeSources.get(id) ?? []) controller.abort()
        activeSources.delete(id)
        invalidateQuota(id, false, persisted)
        invalidateAvatar(id)
      }
      function purgeSourceSnapshots(root, id) {
        for (const [key, value] of Object.entries(root.quotaCache ?? {})) if (value?.sourceId === id) {
          delete root.quotaCache[key]; quotaWrittenHere.delete(key)
        }
      }
      function commitSourceChange(id, mutate, shouldInvalidate = () => true) {
        const expected = cacheSafety.epoch(id)
        const result = cacheSafety.updateAndInvalidate(id, expected, root => {
          const value = mutate(root)
          if (shouldInvalidate(value)) purgeSourceSnapshots(root, id)
          return value
        }, false, shouldInvalidate)
        if (shouldInvalidate(result)) invalidateSource(id, true)
        return result
      }
      const google = managementAvailable ? registerGoogleDrive(ctx, { store, locations, visible, manager, fetcher, thumbnailTransport, respond,
        origin: googleCallbackOrigin, lifecycle, commitSourceChange }) : null
      invalidateAvatar = registerGoogleAccountAvatar(ctx, { locations, visible, sameConnection, connectionBinding: cacheBinding,
        cacheFor, snapshotFor: cacheSnapshot, isDenied: id => cacheSafety?.denied(id) ?? true,
        recordDenial(principal, source, snapshot) {
          const recorded = revokeCache(principal, source, [], false, snapshot, true)
          if (recorded) { invalidateQuota(source.id, true, true); invalidateAvatar(source.id) }
          return recorded
        }, google, lifecycle, leaseSource, respond })
      const quotaSecret = thumbnailSecret ?? randomBytes(32).toString('base64url')
      invalidateQuota = registerExternalQuota(ctx, { locations, visible, lifecycle, leaseSource, respond,
        bindingFor: (principal, source) => {
          const namespace = thumbnailCacheContext(quotaSecret, principal, source)?.namespace
          return namespace && cacheSafety ? JSON.stringify([namespace, ...cacheSafety.epoch(source.id)]) : null
        },
        isDenied: id => cacheSafety?.denied(id) ?? true,
        ...(managementAvailable && {
          load: (binding, id) => cacheSafety.mayRestore || quotaWrittenHere.has(binding) ? cacheSafety.read(id, (root, epoch) =>
            JSON.stringify(JSON.parse(binding).slice(1)) === JSON.stringify(epoch) ? root.quotaCache?.[binding] : null) : null,
          save(binding, id, data, stale, readAt, updatedAt) {
            const expected = JSON.parse(binding).slice(1)
            cacheSafety.update(id, expected, root => {
                settings(root); root.quotaCache ??= {}
                if (root.externalCacheSafety.sources[id]) root.externalCacheSafety.sources[id].denied = false
                root.quotaCache[binding] = { sourceId: id, data, stale, readAt, updatedAt }
                const ordered = Object.entries(root.quotaCache).sort((a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0))
                for (const [key] of ordered.slice(0, Math.max(0, ordered.length - 128))) delete root.quotaCache[key]
            })
            quotaWrittenHere.add(binding)
          },
          remove(binding) {
            cacheSafety.mutate(root => { delete root.quotaCache?.[binding] }); quotaWrittenHere.delete(binding)
          },
          removeSource(id, denied) {
            cacheSafety.invalidate(id, root => purgeSourceSnapshots(root, id), denied)
          },
        }),
        async readQuota(source, signal) {
          if (source.type === 'google-drive') {
            if (!google) throw new ExternalStorageError('credentials_unavailable', 503)
            return google.quota(source, signal)
          }
          try {
            const { response, url } = await davRequest(fetcher, source, [], true, signal, true)
            return { quota: projectWebDavQuota(await smallBody(response.body), url), account: null }
          } catch (error) {
            if (error?.code === 'quota_unsupported') return { quota: { provider: 'webdav', kind: 'unknown' }, account: null }
            throw error
          }
        },
      })
      if (managementAvailable && typeof getBackupDelegation === 'function') registerCloudBackups(ctx, {
        store, locations, visible, sameConnection, fetcher, google, lifecycle, getBackupDelegation, respond,
      })
      function requireManager(principal) {
        if (!manager(principal)) throw new ExternalStorageError('forbidden', 403)
      }
      function getManaged(id, principal, root) {
        const source = locations(root).find(candidate => candidate.id === id && canSee(principal, candidate))
        if (!source) throw new ExternalStorageError('external_source_not_found', 404)
        return source
      }
      const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
      const identity = { id: { type: 'string', pattern: sourceId.source }, revision: { type: 'integer', minimum: 0 } }
      const fields = { ...identity, label: { type: 'string', minLength: 1, maxLength: 100 },
        url: { type: 'string', minLength: 1, maxLength: 2048 }, username: { type: 'string', maxLength: 200 },
        password: { type: 'string', maxLength: 1024 } }
      const sourceDetail = object({ id: identity.id, label: fields.label, url: fields.url, username: fields.username,
        hasPassword: { type: 'boolean' }, revision: identity.revision })
      ctx.platformActions.register('source-details', {
        title: '查看 WebDAV 位置设置', description: '查看可管理的 WebDAV 位置，不返回密码。', permission: 'plugins:develop',
        readOnly: true, exposeToAi: false, inputSchema: object({ id: identity.id }), outputSchema: sourceDetail,
      }, ({ input, principal }) => { requireManager(principal); const source = getManaged(input.id, principal)
        if (source.type === 'google-drive') throw new ExternalStorageError('invalid_input', 400)
        return details(source) })
      ctx.platformActions.register('save-source', {
        title: '保存 WebDAV 位置', description: '为当前账户添加或更新授权位置。', permission: 'plugins:develop',
        readOnly: false, exposeToAi: false, inputSchema: object(fields, ['label', 'url', 'username']), outputSchema: sourceDetail,
      }, async ({ input, principal, reauthorize }) => {
        requireManager(principal)
        if (!await reauthorize()) throw new ExternalStorageError('forbidden', 403)
        const change = root => {
          const current = settings(root)
          const previous = input.id ? getManaged(input.id, principal, current) : undefined
          if (input.id && input.revision !== (previous.revision ?? 0) || !input.id && input.revision !== undefined) {
            throw new ExternalStorageError('external_source_conflict', 409)
          }
          if (!previous && locations(current).length >= 128) throw new ExternalStorageError('invalid_input', 400)
          const next = sourceInput(input, previous, principal)
          current.overrides = current.overrides.filter(source => source.id !== next.id)
          current.overrides.push(next)
          current.removed = current.removed.filter(id => id !== next.id)
          return { saved: details(next), connectionChanged: Boolean(previous && !sameConnection(previous, next)) }
        }
        const result = input.id ? commitSourceChange(input.id, change, value => value.connectionChanged) : store.update(change)
        return result.saved
      })
      ctx.platformActions.register('remove-source', {
        title: '移除 WebDAV 位置', description: '移除位置配置，不删除远程文件。', permission: 'plugins:develop',
        readOnly: false, exposeToAi: false, inputSchema: object(identity), outputSchema: object({ ok: { type: 'boolean' } }),
      }, async ({ input, principal, reauthorize }) => {
        requireManager(principal)
        if (!await reauthorize()) throw new ExternalStorageError('forbidden', 403)
        commitSourceChange(input.id, root => {
          const current = settings(root)
          const source = getManaged(input.id, principal, current)
          if (input.revision !== (source.revision ?? 0)) throw new ExternalStorageError('external_source_conflict', 409)
          current.overrides = current.overrides.filter(item => item.id !== source.id)
          if (configured.some(item => item.id === source.id) && !current.removed.includes(source.id)) current.removed.push(source.id)
        })
        return { ok: true }
      })
      ctx.platformActions.register('test-source', {
        title: '测试 WebDAV 连接', description: '测试位置地址和凭据，不保存设置。', permission: 'plugins:develop',
        readOnly: false, exposeToAi: false, inputSchema: object(fields, ['label', 'url', 'username']), outputSchema: object({ ok: { type: 'boolean' } }),
      }, async ({ input, principal, reauthorize, signal }) => {
        requireManager(principal)
        const previous = input.id ? getManaged(input.id, principal) : undefined
        if (previous && input.revision !== (previous.revision ?? 0)) throw new ExternalStorageError('external_source_conflict', 409)
        const draft = sourceInput(input, previous, principal)
        if (!await reauthorize()) throw new ExternalStorageError('forbidden', 403)
        try {
          const { response, url } = await davRequest(fetcher, draft, [], true, AbortSignal.any([signal, lifecycle.signal, AbortSignal.timeout(10_000)]))
          projectWebDavListing(await smallBody(response.body), url)
          if (!await reauthorize()) throw new ExternalStorageError('forbidden', 403)
          if (previous && (getManaged(input.id, principal).revision ?? 0) !== input.revision) throw new ExternalStorageError('external_source_conflict', 409)
          return { ok: true }
        } catch (error) {
          if (['forbidden', 'external_source_conflict', 'external_source_not_found'].includes(error?.code)) throw error
          throw new ExternalStorageError('external_source_unavailable', 503)
        }
      })
      ctx.platformRoutes.register('sources', { permission: 'storage:access' }, (_request, { principal }) =>
        locations().filter(source => canSee(principal, source)).map(source => ({ id: source.id, label: source.label,
          type: source.type === 'google-drive' ? source.type : 'webdav',
          configured: source.type === 'google-drive' ? Boolean(source.google?.refreshToken) : Boolean(source.url),
          ...(manager(principal) && { editable: true }) })))

      function handler(download) {
        return async (request, { principal, signal: requestSignal, reauthorize, trustedOrigin, trustedTransport }) => {
          let source, parts, snapshot
          try {
            const parsed = parameters(request, download), id = parsed.id
            parts = parsed.parts
            source = locations().find(candidate => candidate.id === id && canSee(principal, candidate))
            if (!source) return respond(404, { error: 'not_found' })
            snapshot = cacheSnapshot(principal, source)
            const lease = leaseSource(source.id, AbortSignal.any([lifecycle.signal, requestSignal, AbortSignal.timeout(download ? 300_000 : 10_000)]))
            const signal = lease.signal
            if (!download) {
              try {
                const cache = snapshot.cache
                let result
                if (source.type === 'google-drive') result = await google.listing(source, parts, signal)
                else {
                  const { response, url } = await davRequest(fetcher, source, parts, true, signal)
                  result = projectWebDavListing(await smallBody(response.body), url)
                }
                const denied = new Set(rejectedItems(principal, source)), restored = []
                const itemParts = entry => [...parts, source.type === 'google-drive' ? entry.pathSegment : entry.name]
                for (const entry of result.entries.filter(entry => entry.kind === 'file' && entry.cacheVersion &&
                  denied.has(rejectedItem(source, itemParts(entry)))).slice(0, 4)) {
                  try {
                    if (source.type === 'google-drive') await google.checkThumbnail(source, itemParts(entry), entry.cacheVersion, signal)
                    else await checkDavThumbnail(fetcher, source, itemParts(entry), entry.cacheVersion, signal)
                    restored.push(rejectedItem(source, itemParts(entry)))
                  } catch { signal.throwIfAborted() }
                }
                if (cache?.namespace === cacheFor(principal, source)?.namespace && restoreItems(principal, source, restored, snapshot)) {
                  for (const item of restored) denied.delete(item)
                }
                result.entries = result.entries.filter(entry => !denied.has('*') && !denied.has(rejectedItem(source, itemParts(entry))))
                if (typeof reauthorize !== 'function' || await reauthorize() !== true) {
                  throw Object.assign(new Error('cache_context_changed'), { code: 'cache_context_changed', status: 409 })
                }
                const current = locations().find(candidate => candidate.id === id && canSee(principal, candidate))
                if (!current || !sameConnection(source, current) ||
                    cache?.namespace !== cacheFor(principal, current)?.namespace) {
                  throw Object.assign(new Error('cache_context_changed'), { code: 'cache_context_changed', status: 409 })
                }
                return { ...result, ...(cache && { thumbnailCache: disclosedCacheContext(cache, trustedOrigin, trustedTransport) }) }
              } finally { lease.release() }
            }
            let file
            try { file = source.type === 'google-drive' ? await google.openFile(source, parts, signal) : await openDavFile(fetcher, source, parts, signal) } catch (error) { lease.release(); throw error }
            const { body, length } = file
            const stream = Readable.fromWeb(body, { signal }); stream.once('close', lease.release)
            const filename = encodeURIComponent(file.name ?? parts.at(-1)).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
            return respond(200, stream, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': length,
              'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
              'X-Content-Type-Options': 'nosniff',
            })
          } catch (error) {
            if (source && !['cache_context_changed', 'cache_instance_fenced'].includes(error?.code) && explicitRefusal(error)) {
              const sourceDenied = Boolean(!download && !parts?.length || error?.code === 'credentials_unavailable' || error?.sourceDenied)
              try {
                if (revokeCache(principal, source, parts, error?.code !== 'conflict' && error?.status !== 409, snapshot, sourceDenied)) {
                  invalidateQuota(source.id, true, true)
                  invalidateAvatar(source.id)
                }
              } catch (failure) {
                if (failure?.code === 'cache_context_changed') return respond(409, { error: 'conflict' })
                cacheSafety?.failClosed()
              }
            }
            if (['cache_context_changed', 'cache_instance_fenced'].includes(error?.code)) return respond(409, { error: 'conflict' })
            if (error instanceof ExternalStorageError) return respond(error.status, { error: error.code })
            if (error?.code === 'credentials_unavailable' || error?.code === 'forbidden') return respond(403, { error: error.code })
            if (error?.code === 'not_found') return respond(404, { error: 'not_found' })
            if (error?.code === 'upstream_unavailable') return respond(502, { error: 'upstream_unavailable' })
            return respond(502, { error: 'unavailable' })
          }
        }
      }
      ctx.platformRoutes.register('listing', { permission: 'storage:access' }, handler(false))
      ctx.platformRoutes.register('content', { permission: 'storage:access' }, handler(true))
      ctx.platformRoutes.register('thumbnail-cache-context', { permission: 'storage:access' }, async (request, { principal, reauthorize, trustedOrigin, trustedTransport }) => {
        try {
          const query = new URL(request.url, 'http://localhost').searchParams
          if ([...query.keys()].some(key => key !== 'source' || query.getAll(key).length !== 1)) throw invalidPath()
          const id = query.get('source')
          const source = locations().find(candidate => candidate.id === id && canSee(principal, candidate))
          if (!source) return respond(404, { error: 'not_found' })
          if (typeof reauthorize !== 'function' || await reauthorize() !== true) return respond(403, { error: 'forbidden' })
          const cache = cacheFor(principal, source)
          const current = locations().find(candidate => candidate.id === id && canSee(principal, candidate))
          if (!cache || !current || !sameConnection(source, current) || cache.namespace !== cacheFor(principal, current)?.namespace ||
              await reauthorize() !== true) return respond(403, { error: 'forbidden' })
          return { thumbnailCache: disclosedCacheContext(cache, trustedOrigin, trustedTransport) }
        } catch (error) {
          if (['cache_context_changed', 'cache_instance_fenced'].includes(error?.code)) return respond(409, { error: 'conflict' })
          if (error instanceof ExternalStorageError) return respond(error.status, { error: error.code })
          return respond(503, { error: 'unavailable' })
        }
      })
      function imageHandler(mode) {
        return async (request, { principal, signal: requestSignal, reauthorize }) => {
          let lease, source, parts, snapshot, ownerAdded = false
          try {
            const parsed = parameters(request, true, mode === 'check' || mode === 'thumbnail' ? ['version'] : []), id = parsed.id, version = parsed.version
            parts = parsed.parts
            source = locations().find(candidate => candidate.id === id && canSee(principal, candidate))
            if (!source) return respond(404, { error: 'not_found' })
            if (activeImages >= 16 || (imageOwners.get(principal.id) ?? 0) >= 6) return respond(503, { error: 'unavailable' })
            if (mode === 'preview' && (activePreviews >= 4 || (previewOwners.get(principal.id) ?? 0) >= 2)) return respond(503, { error: 'unavailable' })
            activeImages++; ownerAdded = true
            imageOwners.set(principal.id, (imageOwners.get(principal.id) ?? 0) + 1)
            if (mode === 'preview') { activePreviews++; previewOwners.set(principal.id, (previewOwners.get(principal.id) ?? 0) + 1) }
            lease = leaseSource(source.id, AbortSignal.any([lifecycle.signal, requestSignal, AbortSignal.timeout(30_000)]))
            const signal = lease.signal
            snapshot = cacheSnapshot(principal, source)
            const initialCache = snapshot.cache
            const authorize = async () => {
              const changed = () => { throw Object.assign(new Error('cache_context_changed'), { code: 'cache_context_changed', status: 409 }) }
              signal.throwIfAborted()
              if (typeof reauthorize !== 'function' || await reauthorize() !== true) {
                throw Object.assign(new Error('session_forbidden'), { code: 'session_forbidden', status: 403 })
              }
              const current = locations().find(candidate => candidate.id === id && canSee(principal, candidate))
              if (!current || !sameConnection(source, current)) return changed()
              const next = cacheFor(principal, current)
              if (initialCache?.namespace !== next?.namespace) return changed()
              return true
            }
            if (!await authorize()) throw new ExternalStorageError('forbidden', 403)
            if (mode === 'check') {
              if (source.type === 'google-drive') await google.checkThumbnail(source, parts, version, signal)
              else await checkDavThumbnail(fetcher, source, parts, version, signal)
              if (!await authorize()) throw new ExternalStorageError('forbidden', 403)
              return { ok: true }
            }
            let image
            if (source.type === 'google-drive') {
              image = mode === 'thumbnail' ? await google.openThumbnail(source, parts, signal, authorize, version) :
                await google.openPreview(source, parts, signal, authorize)
            } else {
              const mime = imageMimeByName(parts.at(-1)), file = await openDavFile(fetcher, source, parts, signal)
              const limit = mode === 'thumbnail' ? thumbnailByteLimit : previewByteLimit
              const contentType = file.contentType?.split(';', 1)[0].trim().toLowerCase()
              if (mode === 'thumbnail' && version && (typeof file.etag !== 'string' || !/^"[\x21\x23-\x7e]*"$/.test(file.etag) ||
                  createHash('sha256').update(file.etag).digest('hex') !== version)) {
                await file.body?.cancel(); throw new ExternalStorageError('conflict', 409)
              }
              if (!mime || file.size > limit || contentType && contentType !== 'application/octet-stream' && rasterMime(contentType) !== mime) {
                await file.body?.cancel(); throw new ExternalStorageError('unsupported_media_type', 415)
              }
              try { image = await readRaster(file.body, mime, limit, signal, authorize) }
              finally { await file.body?.cancel().catch(() => {}) }
              if (image.bytes.length !== file.size) throw new ExternalStorageError('unavailable', 502)
            }
            if (!await authorize()) throw new ExternalStorageError('forbidden', 403)
            return respond(200, image.bytes, { 'Content-Type': image.mime, 'Content-Length': String(image.bytes.length),
              'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff',
              'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' })
          } catch (error) {
            if (source && !['cache_context_changed', 'cache_instance_fenced', 'session_forbidden'].includes(error?.code) && explicitRefusal(error)) {
              const sourceDenied = Boolean(error?.code === 'credentials_unavailable' || error?.sourceDenied)
              try {
                if (revokeCache(principal, source, parts, error?.code !== 'conflict' && error?.status !== 409, snapshot, sourceDenied)) {
                  invalidateQuota(source.id, true, true)
                  invalidateAvatar(source.id)
                }
              } catch (failure) {
                if (failure?.code === 'cache_context_changed') return respond(409, { error: 'conflict' })
                cacheSafety?.failClosed()
              }
            }
            if (error instanceof ExternalStorageError) return respond(error.status, { error: error.code })
            if (error?.code === 'session_forbidden') return respond(403, { error: 'forbidden' })
            if (['cache_context_changed', 'cache_instance_fenced'].includes(error?.code)) return respond(409, { error: 'conflict' })
            if (error?.code === 'not_found') return respond(404, { error: 'not_found' })
            if (error?.code === 'conflict') return respond(409, { error: 'conflict' })
            if (error?.code === 'forbidden') return respond(403, { error: 'forbidden' })
            if (error?.code === 'credentials_unavailable') return respond(403, { error: 'credentials_unavailable' })
            if (error?.code === 'upstream_unavailable') return respond(502, { error: 'upstream_unavailable' })
            return respond(502, { error: 'unavailable' })
          } finally {
            lease?.release()
            if (ownerAdded) {
              activeImages--
              const count = imageOwners.get(principal.id) - 1
              if (count) imageOwners.set(principal.id, count); else imageOwners.delete(principal.id)
              if (mode === 'preview') {
                activePreviews--
                const count = previewOwners.get(principal.id) - 1
                if (count) previewOwners.set(principal.id, count); else previewOwners.delete(principal.id)
              }
            }
          }
        }
      }
      ctx.platformRoutes.register('thumbnail-check', { permission: 'storage:access' }, imageHandler('check'))
      ctx.platformRoutes.register('thumbnail', { permission: 'storage:access' }, imageHandler('thumbnail'))
      ctx.platformRoutes.register('preview', { permission: 'storage:access' }, imageHandler('preview'))
      ctx.platformActions.register('import', importAction, async ({ input, principal, reauthorize }) => {
        const source = locations().find(item => item.id === input.source && canSee(principal, item))
        if (!source || !hasOwnPermission(principal, 'storage:access') || !hasOwnPermission(principal, 'storage:write')) {
          throw new ExternalStorageError('forbidden', 403)
        }
        const parts = source.type === 'google-drive' ? googleSegments(input.path.split('/')) : checkedSegments(input.path.split('/'))
        const name = source.type === 'google-drive' ? decodeGoogleSegment(parts.at(-1)).name : parts.at(-1)
        if (!name.trim() || Buffer.byteLength(name.normalize('NFC')) > 255) throw invalidPath()
        const namespace = 'user:' + principal.id
        const stillAuthorized = () => locations().some(item => item.id === source.id && canSee(principal, item) && sameConnection(item, source))
        const saturated = () => activeImports >= maxActiveImports || pendingOwners.has(principal.id)
        if (saturated()) throw new ExternalStorageError('task_unavailable', 503)
        const taskId = await ctx.platformTasks.start(principal, {
          kind: 'external-storage.import',
          signal: lifecycle.signal,
          async run({ signal: taskSignal, reportProgress }) {
            if (saturated()) throw new ExternalStorageError('task_unavailable', 503)
            activeImports++
            pendingOwners.add(principal.id)
            const transfer = new AbortController()
            const lease = leaseSource(source.id, AbortSignal.any([lifecycle.signal, taskSignal, transfer.signal, AbortSignal.timeout(300_000)]))
            const signal = lease.signal
            let remote
            try {
              if (await reauthorize() !== true || !stillAuthorized()) throw new ExternalStorageError('forbidden', 403)
              signal.throwIfAborted()
              await reportProgress({ phase: 'connecting' })
              const probe = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
              const entries = source.type === 'google-drive' ? (await google.listing(source, parts.slice(0, -1), probe)).entries : await (async () => {
                const { response, url } = await davRequest(fetcher, source, parts.slice(0, -1), true, probe)
                return projectWebDavListing(await smallBody(response.body), url).entries
              })()
              if (!entries.some(item => item.kind === 'file' && (source.type === 'google-drive' ? item.pathSegment === parts.at(-1) : item.name === name))) throw new ExternalStorageError('not_found', 404)
              if (await reauthorize() !== true || !stillAuthorized()) throw new ExternalStorageError('forbidden', 403)
              remote = source.type === 'google-drive' ? await google.openFile(source, parts, signal) : await openDavFile(fetcher, source, parts, signal)
              await reportProgress({ phase: 'importing', completed: 0, total: remote.size })
              const saved = await ctx.platformStorage.write(principal, namespace, {
                parentId: input.parentId, name: remote.native ? remote.name : name, size: remote.size, signal,
                body: Readable.from(trackImport(remote.body, remote.size, signal, reportProgress,
                  async () => await reauthorize() && stillAuthorized())),
              })
              return { fileId: saved.id, name: saved.name, size: saved.size, parentId: saved.parentId }
            } catch (error) {
              taskSignal.throwIfAborted()
              if (error?.code === 'credentials_unavailable' || error?.sourceDenied) invalidateQuota(source.id, true)
              if (error?.code === 'conflict' || error?.code === 'quota_exceeded') await reportProgress({ phase: error.code })
              else await reportProgress({ phase: 'source_failed' })
              throw error
            } finally {
              transfer.abort()
              lease.release()
              await remote?.body.cancel().catch(() => {})
              pendingOwners.delete(principal.id)
              activeImports--
            }
          },
        })
        return { taskId }
      })
    },
  }
}
