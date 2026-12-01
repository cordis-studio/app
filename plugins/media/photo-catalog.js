import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { Readable, addAbortSignal } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { rasterMimeByName, rasterSignature } from '../../src/raster-preview.js'
import { Cr2PreviewError, readCr2Preview } from './cr2-preview.js'
import { readCr3Thumbnail } from './cr3-preview.js'
import { readJpegThumbnail } from './jpeg-thumbnail.js'
import { photoCacheIdentity } from '../external-storage/cache-context.js'

const maxPhotoPage = 120
const maxProviderPage = 500
const maxExamined = 1000
const maxDepth = 32
const maxTokenLength = 6000
const tokenLifetimeMs = 15 * 60 * 1000
const cacheRefLifetimeMs = 7 * 24 * 60 * 60 * 1000
const recheckBytes = 4 * 1024 * 1024
const recheckMs = 5000
const maxConcurrentPages = 8
// Discovery by extension only; these formats are listed but never opened as
// an inline preview until a separately validated preview path is available.
const unsupportedPhotoExtensions = new Set([
  'heic', 'heif', 'hif', '3fr', 'arw', 'cr2', 'cr3', 'crw', 'dcr', 'dng', 'erf', 'fff', 'iiq', 'kdc',
  'mef', 'mos', 'mrw', 'nef', 'nrw', 'orf', 'pef', 'ptx', 'raf', 'raw', 'rw2', 'rwl', 'sr2', 'srf', 'srw', 'x3f',
])
const unsupportedPhoto = name => {
  const suffix = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()
  return suffix !== undefined && unsupportedPhotoExtensions.has(suffix)
}

export class PhotoCatalogError extends Error {
  constructor(code, status = 503) { super(code); this.code = code; this.status = status }
}
const fault = (code, status) => { throw new PhotoCatalogError(code, status) }
const component = value => typeof value === 'string' && value !== '' && value !== '.' && value !== '..' &&
  !/[\/\\\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value) <= 255
const sourceId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const providerCursor = value => value === null || typeof value === 'string' && value.length <= 2048
const isCr2 = name => typeof name === 'string' && /\.cr2$/i.test(name)
const isCr3 = name => typeof name === 'string' && /\.cr3$/i.test(name)
const isJpeg = name => typeof name === 'string' && /\.jpe?g$/i.test(name)

// Provider methods are trusted backend-only interfaces. `resolve` must enforce
// current visibility, selected-root policy and source revision, and its binding
// must change when any of those change. `list` must return at most 500 entries;
// `open` must confine paths to that same explicitly selected root.
export function createPhotoCatalog({ provider, now = Date.now } = {}) {
  if (!provider || !['sources', 'resolve', 'list', 'open'].every(key => typeof provider[key] === 'function')) {
    throw new TypeError('Invalid photo provider')
  }
  const key = randomBytes(32)
  const lifetime = new AbortController()
  let activePages = 0
  const owners = new Map()
  const waitingPages = []
  let activeEmbedded = 0
  const embeddedOwners = new Map()
  let activeJpegThumbnails = 0
  const jpegThumbnailOwners = new Map()

  function signalFor(signal) {
    if (!(signal instanceof AbortSignal)) fault('invalid_input', 400)
    return AbortSignal.any([signal, lifetime.signal])
  }
  function validatePrincipal(principal) {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' ||
        typeof principal.id !== 'string' || !principal.id) fault('forbidden', 403)
  }
  async function resolve(principal, id, signal, reauthorize, virtualOnly = false) {
    validatePrincipal(principal)
    if (!sourceId(id) || typeof reauthorize !== 'function') fault('invalid_input', 400)
    signal.throwIfAborted()
    if (await reauthorize() !== true) fault('forbidden', 403)
    const source = await provider.resolve({ principal, sourceId: id, signal })
    if (!source || source.id !== id || virtualOnly && source.kind !== 'virtual' ||
        typeof source.binding !== 'string' || !source.binding || source.binding.length > 512) {
      fault('not_found', 404)
    }
    signal.throwIfAborted()
    return source
  }
  function associated(kind, principal, source) {
    return Buffer.from(JSON.stringify([kind, principal.id, source.id, source.binding]))
  }
  async function optionalMaterial(principal, source, signal, reauthorize) {
    if (typeof provider.cache !== 'function') return null
    try {
      const result = await provider.cache({ principal, sourceId: source.id, signal, reauthorize })
      if (!result || result.source.binding !== source.binding) fault('conflict', 409)
      return result.material
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted()
      if (error?.code === 'forbidden') throw error
      if (['external_source_not_found', 'external_source_conflict', 'conflict'].includes(error?.code)) {
        // A cache-generation race alone must not break an otherwise valid
        // gallery; re-check actual source/session before dropping the cache.
        await recheck(principal, source, signal, reauthorize)
      }
      return null
    }
  }
  function sealCacheRef(material, principal, source, data) {
    const iv = randomBytes(12), refKey = Buffer.from(material.refKey, 'base64url')
    try {
      const cipher = createCipheriv('aes-256-gcm', refKey, iv)
      cipher.setAAD(associated('persistent-reference', principal, source))
      const payload = Buffer.from(JSON.stringify({ v: 1, expires: now() + cacheRefLifetimeMs, ...data }))
      const result = Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString('base64url')
      if (result.length > maxTokenLength) fault('photo_path_too_deep', 413)
      return result
    } finally { refKey.fill(0) }
  }
  function unsealCacheRef(material, principal, source, token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token) || token.length > maxTokenLength) return { state: 'cache_ref_invalid' }
    const refKey = Buffer.from(material.refKey, 'base64url')
    try {
      const data = Buffer.from(token, 'base64url')
      if (data.length < 29 || data.toString('base64url') !== token) return { state: 'cache_ref_invalid' }
      const decipher = createDecipheriv('aes-256-gcm', refKey, data.subarray(0, 12))
      decipher.setAAD(associated('persistent-reference', principal, source)); decipher.setAuthTag(data.subarray(-16))
      const payload = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8'))
      if (!payload || payload.v !== 1 || !Number.isSafeInteger(payload.expires) || !validatePath(payload.path) ||
          !Number.isSafeInteger(payload.size) || payload.size < 0 || typeof payload.updatedAt !== 'string' ||
          !Number.isFinite(Date.parse(payload.updatedAt))) return { state: 'cache_ref_invalid' }
      return payload.expires <= now() ? { state: 'cache_ref_expired' } : { payload }
    } catch { return { state: 'cache_ref_invalid' } }
    finally { refKey.fill(0) }
  }
  function seal(kind, principal, source, data) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(associated(kind, principal, source))
    const plaintext = Buffer.from(JSON.stringify({ v: 1, expires: now() + tokenLifetimeMs, ...data }))
    const encrypted = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString('base64url')
    if (encrypted.length > maxTokenLength) fault('photo_path_too_deep', 413)
    return encrypted
  }
  function unseal(kind, principal, source, token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token) || token.length > maxTokenLength) fault('invalid_cursor', 409)
    try {
      const data = Buffer.from(token, 'base64url')
      if (data.length < 29) throw new Error()
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      decipher.setAAD(associated(kind, principal, source)); decipher.setAuthTag(data.subarray(-16))
      const parsed = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8'))
      if (!parsed || parsed.v !== 1 || !Number.isSafeInteger(parsed.expires) || parsed.expires <= now()) throw new Error()
      return parsed
    } catch { fault('invalid_cursor', 409) }
  }
  function validateFrames(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > maxDepth + 1) fault('invalid_cursor', 409)
    for (let i = 0; i < value.length; i++) {
      const frame = value[i]
      if (!frame || typeof frame !== 'object' || (i === 0 ? frame.name !== null : !component(frame.name)) ||
          !providerCursor(frame.cursor) || !Number.isSafeInteger(frame.index) || frame.index < 0 || frame.index > maxProviderPage) {
        fault('invalid_cursor', 409)
      }
    }
    return value
  }
  function validatePath(parts) {
    return Array.isArray(parts) && parts.length >= 1 && parts.length <= maxDepth + 1 && parts.every(component)
  }
  function directoryParts(principal, source, directory) {
    if (directory === undefined) return []
    const parts = unseal('directory', principal, source, directory).parts
    if (!validatePath(parts) || parts.length > maxDepth) fault('invalid_cursor', 409)
    return parts
  }
  async function recheck(principal, source, signal, reauthorize) {
    const current = await resolve(principal, source.id, signal, reauthorize)
    if (current.binding !== source.binding) fault('conflict', 409)
  }
  async function sources({ principal, signal, reauthorize, virtualOnly = false }) {
    validatePrincipal(principal)
    const task = signalFor(signal)
    if (typeof reauthorize !== 'function' || await reauthorize() !== true) fault('forbidden', 403)
    const values = await provider.sources({ principal, signal: task })
    if (!Array.isArray(values) || values.length > 128 || values.some(value => !sourceId(value?.id) ||
      typeof value?.label !== 'string' || value.label.length > 200)) fault('unavailable', 503)
    const result = []
    for (const { id, label, kind, canManage } of values) {
      if (virtualOnly && kind !== 'virtual') continue
      const source = await resolve(principal, id, task, reauthorize)
      const material = await optionalMaterial(principal, source, task, reauthorize)
      const cacheNamespace = material?.namespace ?? createHmac('sha256', key).update(associated('cache-namespace', principal, source)).digest('base64url')
      result.push({ id, label, cacheNamespace, kind: kind === 'virtual' ? 'virtual' : 'ordinary',
        ...(kind === 'virtual' && { canManage: canManage === true }) })
    }
    task.throwIfAborted()
    if (await reauthorize() !== true) fault('forbidden', 403)
    return { sources: result, canManageVirtual: typeof provider.canManageVirtual === 'function' && provider.canManageVirtual(principal) === true }
  }
  function drainPages() {
    for (let index = 0; index < waitingPages.length && activePages < maxConcurrentPages;) {
      const item = waitingPages[index]
      if (item.signal.aborted) {
        waitingPages.splice(index, 1)
        item.signal.removeEventListener('abort', item.cancel)
        item.reject(item.signal.reason ?? new DOMException('Aborted', 'AbortError'))
        continue
      }
      if ((owners.get(item.principal.id) ?? 0) >= 2) { index++; continue }
      waitingPages.splice(index, 1)
      item.signal.removeEventListener('abort', item.cancel)
      activePages++; owners.set(item.principal.id, (owners.get(item.principal.id) ?? 0) + 1)
      let released = false
      item.resolve(() => {
        if (released) return
        released = true; activePages--
        const remaining = (owners.get(item.principal.id) ?? 1) - 1
        if (remaining) owners.set(item.principal.id, remaining); else owners.delete(item.principal.id)
        drainPages()
      })
    }
  }
  function reservePage(principal, signal) {
    validatePrincipal(principal)
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const item = { principal, signal, resolve, reject, cancel() {
        const index = waitingPages.indexOf(item)
        if (index < 0) return
        waitingPages.splice(index, 1)
        signal.removeEventListener('abort', item.cancel)
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        drainPages()
      } }
      waitingPages.push(item)
      signal.addEventListener('abort', item.cancel, { once: true })
      if (signal.aborted) item.cancel(); else drainPages()
    })
  }
  const combinedRequest = Symbol('combined photo request')
  async function directories({ principal, sourceId: id, directory, cursor, signal, reauthorize, virtualOnly = false }, internal) {
    const task = signalFor(signal)
    const release = internal?.token === combinedRequest ? () => {} : await reservePage(principal, task)
    const list = internal?.token === combinedRequest ? internal.list : provider.list.bind(provider)
    try {
      const source = await resolve(principal, id, task, reauthorize, virtualOnly)
      const parts = directoryParts(principal, source, directory)
      let providerOffset = null
      if (cursor !== undefined) {
        const decoded = unseal('directory-cursor', principal, source, cursor)
        if (JSON.stringify(decoded.parts) !== JSON.stringify(parts) || !providerCursor(decoded.cursor) || decoded.cursor === null) fault('invalid_cursor', 409)
        providerOffset = decoded.cursor
      }
      const listing = await list({ principal, source, parts, cursor: providerOffset, limit: maxProviderPage, signal: task })
      await recheck(principal, source, task, reauthorize)
      if (!listing || !Array.isArray(listing.entries) || listing.entries.length > maxProviderPage ||
          !providerCursor(listing.nextCursor) || listing.nextCursor !== null && listing.nextCursor === providerOffset) fault('unavailable', 503)
      const entries = listing.entries.filter(entry => entry && entry.kind === 'directory' && !entry.link && !entry.special && component(entry.name))
        .map(entry => ({ id: seal('directory', principal, source, { parts: [...parts, entry.name] }), label: entry.name, kind: 'directory' }))
      return { entries, nextCursor: listing.nextCursor === null ? null :
        seal('directory-cursor', principal, source, { parts, cursor: listing.nextCursor }) }
    } finally { release() }
  }
  async function page({ principal, sourceId: id, directory, cursor, limit = 60, signal, reauthorize, virtualOnly = false }, internal) {
    validatePrincipal(principal)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxPhotoPage) fault('invalid_input', 400)
    const task = signalFor(signal)
    const release = internal?.token === combinedRequest ? () => {} : await reservePage(principal, task)
    const list = internal?.token === combinedRequest ? internal.list : provider.list.bind(provider)
    try {
      const source = await resolve(principal, id, task, reauthorize, virtualOnly)
      const material = await optionalMaterial(principal, source, task, reauthorize)
      const base = directoryParts(principal, source, directory)
      const shallow = source.kind === 'virtual' || directory !== undefined
      let frames
      if (cursor === undefined) frames = [{ name: null, cursor: null, index: 0 }]
      else {
        const decoded = unseal('cursor', principal, source, cursor)
        if (JSON.stringify(decoded.base ?? []) !== JSON.stringify(base)) fault('invalid_cursor', 409)
        frames = validateFrames(decoded.frames)
      }
      const entries = [], pages = new Map()
      let examined = 0, providerReads = 0, directoryVersion, versionStable = true
      while (frames.length && entries.length < limit && examined < maxExamined) {
        task.throwIfAborted()
        const frame = frames.at(-1), parts = [...base, ...frames.slice(1).map(value => value.name)]
        const cacheKey = JSON.stringify([parts, frame.cursor])
        let result = pages.get(cacheKey)
        if (!result) {
          // A deterministic I/O budget keeps cursor replay stable and returns
          // partial pages without scanning the complete tree first.
          if (providerReads >= (internal?.token === combinedRequest ? 1 : 2)) break
          providerReads++
          result = await list({ principal, source, parts, cursor: frame.cursor, limit: maxProviderPage, signal: task })
          await recheck(principal, source, task, reauthorize)
          if (shallow) {
            const candidate = result?.directoryVersion
            if (typeof candidate !== 'string' || !candidate || candidate.length > 128 ||
                directoryVersion !== undefined && directoryVersion !== candidate) versionStable = false
            else directoryVersion = candidate
          }
          if (pages.size >= 16) pages.delete(pages.keys().next().value)
          pages.set(cacheKey, result)
        }
        if (!result || !Array.isArray(result.entries) || result.entries.length > maxProviderPage ||
            !providerCursor(result.nextCursor) || result.nextCursor !== null && result.nextCursor === frame.cursor ||
            frame.index > result.entries.length) fault('unavailable', 503)
        if (frame.index >= result.entries.length) {
          if (result.nextCursor === null) frames.pop()
          else { frame.cursor = result.nextCursor; frame.index = 0 }
          examined++
          continue
        }
        const entry = result.entries[frame.index++]
        examined++
        if (!entry || !component(entry.name) || entry.link === true || entry.special || !['directory', 'file'].includes(entry.kind)) continue
        if (entry.kind === 'directory') {
          if (shallow) continue
          if (base.length + frames.length > maxDepth) fault('photo_path_too_deep', 413)
          frames.push({ name: entry.name, cursor: null, index: 0 })
          continue
        }
        if (entry.name.startsWith('._')) continue
        const raster = rasterMimeByName(entry.name)
        const embedded = !raster && (isCr2(entry.name) || isCr3(entry.name))
        if (!raster && !embedded && !unsupportedPhoto(entry.name)) continue
        const photoPath = [...parts, entry.name]
        const photoId = seal('image', principal, source, { path: photoPath })
        const params = raster || embedded ? new URLSearchParams({ source: source.id, id: photoId }) : null
        const previewUrl = params ? `/v1/plugins/media/${virtualOnly ? 'shared-photo-content' : 'photo-content'}?` + params : null
        const thumbnailUrl = isJpeg(entry.name) ? `/v1/plugins/media/${virtualOnly ? 'shared-photo-thumbnail' : 'photo-thumbnail'}?` + params :
          embedded ? previewUrl : null
        let identity = material ? photoCacheIdentity(material, photoPath, entry.size, entry.updatedAt) : null
        let cacheRef = null
        if (identity) {
          try { cacheRef = sealCacheRef(material, principal, source, { path: photoPath, size: entry.size, updatedAt: entry.updatedAt }) }
          catch { identity = null }
        }
        const cacheId = identity?.cacheId ?? createHmac('sha256', key).update(associated('cache-id', principal, source)).update(JSON.stringify(photoPath)).digest('base64url')
        const cacheVersion = identity?.cacheVersion ?? createHmac('sha256', key).update(associated('cache-version', principal, source))
          .update(JSON.stringify([photoPath, entry.size ?? null, entry.updatedAt ?? null])).digest('base64url')
        entries.push({ id: photoId, name: entry.name, kind: 'file', mediaType: 'image',
          size: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null,
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
          cacheId, cacheVersion, ...(cacheRef && { cacheRef }), previewUrl, thumbnailUrl,
          ...(!raster && { previewSupport: embedded ? 'embedded' : 'unsupported' }),
          ...(isCr3(entry.name) && { previewKind: 'thumbnail' }) })
      }
      await recheck(principal, source, task, reauthorize)
      if (material && (await optionalMaterial(principal, source, task, reauthorize))?.namespace !== material.namespace) {
        for (const entry of entries) {
          delete entry.cacheRef
          entry.cacheId = createHmac('sha256', key).update('fallback-id\0').update(entry.id).digest('base64url')
          entry.cacheVersion = createHmac('sha256', key).update('fallback-version\0').update(entry.id).digest('base64url')
        }
      }
      return { entries, nextCursor: frames.length ? seal('cursor', principal, source, { frames, ...(base.length && { base }) }) : null,
        ...(shallow && versionStable && directoryVersion && { directoryVersion }) }
    } finally { release() }
  }
  // The two projections are built inside one authenticated HTTP request. No
  // listing is shared across requests, sessions, users, or permission scopes.
  async function firstPage({ principal, sourceId, directory, photoLimit = 60, signal, reauthorize, virtualOnly = false }) {
    if (!Number.isSafeInteger(photoLimit) || photoLimit < 1 || photoLimit > maxPhotoPage) fault('invalid_input', 400)
    const task = signalFor(signal), controller = new AbortController()
    const combinedSignal = AbortSignal.any([task, controller.signal])
    const release = await reservePage(principal, combinedSignal), reads = new Map()
    let sharedSource, photoResult, photoSettled = false, released = false
    const releaseOnce = () => { if (!released) { released = true; release() } }
    const internal = { token: combinedRequest, list(input) {
      if (sharedSource && (sharedSource.id !== input.source.id || sharedSource.binding !== input.source.binding)) fault('conflict', 409)
      sharedSource = input.source
      const k = JSON.stringify([input.source.id, input.source.binding, input.parts, input.cursor, input.limit])
      if (!reads.has(k)) reads.set(k, provider.list({ ...input, signal: combinedSignal }))
      return reads.get(k)
    } }
    try {
      const common = { principal, sourceId, directory, limit: photoLimit, signal: combinedSignal, reauthorize, virtualOnly }
      // Directory results must not wait for a slow photo cache or another
      // provider window. If projection is not ready immediately after the
      // first listing, return folders and let the caller fetch photos normally.
      photoResult = page(common, internal).then(value => ({ value }), () => ({ failed: true }))
      photoResult.then(() => { photoSettled = true })
      const folders = await directories(common, internal)
      let timer
      const photo = await Promise.race([photoResult, new Promise(resolve => { timer = setTimeout(() => resolve({ deferred: true }), 20) })])
      clearTimeout(timer)
      if (photo.deferred) controller.abort()
      task.throwIfAborted()
      if (!sharedSource) fault('unavailable', 503)
      await recheck(principal, sharedSource, task, reauthorize)
      return { ...folders, ...(photo.value && { photos: photo.value }) }
    } catch (error) { controller.abort(); throw error }
    finally {
      // A canceled backend may need time to close its SFTP handle. Keep the
      // request slot charged until that work settles, even if folders returned.
      if (photoResult && !photoSettled) photoResult.then(releaseOnce, releaseOnce)
      else releaseOnce()
    }
  }
  async function open({ principal, sourceId: id, imageId, signal, reauthorize, virtualOnly = false }) {
    const task = signalFor(signal)
    const source = await resolve(principal, id, task, reauthorize, virtualOnly)
    const { path } = unseal('image', principal, source, imageId)
    if (!validatePath(path)) fault('invalid_input', 400)
    if (isCr2(path.at(-1)) || isCr3(path.at(-1))) return openEmbedded({ principal, source, path, task, reauthorize })
    const mime = rasterMimeByName(path.at(-1))
    if (!mime) fault('unsupported_media_type', 415)
    const opened = await provider.open({ principal, source, parts: path, signal: task })
    const input = opened?.body
    if (!(input instanceof Readable)) fault('unavailable', 503)
    let output, handedOff = false
    try {
      const iterator = input[Symbol.asyncIterator](), prefix = []
      let observed = 0
      while (observed < 512) {
        const item = await iterator.next()
        if (item.done) break
        if (!(item.value instanceof Uint8Array)) fault('unsupported_media_type', 415)
        prefix.push(item.value); observed += item.value.byteLength
      }
      if (rasterSignature(Buffer.concat(prefix, Math.min(observed, 512))) !== mime) fault('unsupported_media_type', 415)
      await recheck(principal, source, task, reauthorize)
      output = Readable.from((async function* () {
        let pending, bytes = 0, checkedAt = performance.now()
        async function* all() {
          yield* prefix
          for (;;) { const item = await iterator.next(); if (item.done) break; yield item.value }
        }
        try {
          for await (const chunk of all()) {
            task.throwIfAborted()
            if (!(chunk instanceof Uint8Array)) fault('unavailable', 503)
            bytes += chunk.byteLength
            if (bytes >= recheckBytes || performance.now() - checkedAt >= recheckMs) {
              await recheck(principal, source, task, reauthorize); bytes = 0; checkedAt = performance.now()
            }
            if (pending) yield pending
            pending = chunk
          }
          await recheck(principal, source, task, reauthorize)
          if (pending) yield pending
        } finally { input.destroy() }
      })(), { objectMode: false })
      output.on('error', () => {})
      let checking = false
      const monitor = setInterval(() => {
        if (checking || output.destroyed) return
        checking = true
        recheck(principal, source, task, reauthorize).catch(error => output.destroy(error)).finally(() => { checking = false })
      }, recheckMs)
      monitor.unref()
      output.once('close', () => { clearInterval(monitor); input.destroy() })
      addAbortSignal(task, output)
      handedOff = true
      return { body: output, mime }
    } finally { if (!handedOff) { input.destroy(); output?.destroy() } }
  }
  async function thumbnail({ principal, sourceId: id, imageId, signal, reauthorize, virtualOnly = false }) {
    const task = signalFor(signal)
    const source = await resolve(principal, id, task, reauthorize, virtualOnly)
    const { path } = unseal('image', principal, source, imageId)
    if (!validatePath(path) || !isJpeg(path.at(-1))) fault('unsupported_media_type', 415)
    return openEmbedded({ principal, source, path, task, reauthorize, jpegThumbnail: true })
  }
  async function openEmbedded({ principal, source, path, task, reauthorize, jpegThumbnail = false }) {
    if(typeof provider.openRange!=='function')fault('unsupported_media_type',415)
    const owners = jpegThumbnail ? jpegThumbnailOwners : embeddedOwners
    if ((jpegThumbnail ? activeJpegThumbnails >= 16 : activeEmbedded >= 4) ||
        (owners.get(principal.id) ?? 0) >= (jpegThumbnail ? 8 : 2)) fault('unavailable', 503)
    if (jpegThumbnail) activeJpegThumbnails++; else activeEmbedded++
    owners.set(principal.id,(owners.get(principal.id)??0)+1)
    let reader,output,handedOff=false,checking=false,released=false
    const controller=new AbortController()
    const current=AbortSignal.any([task,controller.signal,AbortSignal.timeout(30_000)])
    const check=()=>recheck(principal,source,current,reauthorize)
    const monitor=setInterval(()=>{
      if(checking||current.aborted)return
      checking=true;check().catch(error=>controller.abort(error)).finally(()=>{checking=false})
    },2000)
    monitor.unref()
    function release(){
      if(released)return;released=true;clearInterval(monitor)
      if (jpegThumbnail) activeJpegThumbnails--; else activeEmbedded--
      const remaining=(owners.get(principal.id)??1)-1
      if(remaining)owners.set(principal.id,remaining);else owners.delete(principal.id)
    }
    try {
      reader=await provider.openRange({principal,source,parts:path,signal:current})
      const extract = jpegThumbnail ? readJpegThumbnail : isCr3(path.at(-1)) ? readCr3Thumbnail : readCr2Preview
      const jpeg=await extract(reader,{signal:current,recheck:check})
      await check();await reader.close();reader=undefined
      output=Readable.from((async function*(){
        for(let at=0;at<jpeg.length;at+=64*1024){
          current.throwIfAborted()
          if(at && at%(1024*1024)===0)await check()
          if(at+64*1024>=jpeg.length)await check()
          yield jpeg.subarray(at,Math.min(jpeg.length,at+64*1024))
        }
      })(),{objectMode:false})
      output.on('error',()=>{});output.once('close',release);addAbortSignal(current,output)
      handedOff=true
      return {body:output,mime:'image/jpeg'}
    } catch(error) {
      if(error instanceof Cr2PreviewError || error?.code==='unsupported_file_type')fault('unsupported_media_type',415)
      throw error
    } finally {
      try { await reader?.close() } finally { if(!handedOff)release() }
    }
  }
  async function cacheContext({ principal, sourceId: id, signal, reauthorize }) {
    validatePrincipal(principal)
    const task = signalFor(signal)
    if (id !== undefined && !sourceId(id)) fault('invalid_input', 400)
    if (typeof provider.cache !== 'function') fault('unavailable', 503)
    const result = await provider.cache({ principal, sourceId: id, signal: task, reauthorize })
    if (!result) return { sourceId: null, label: null, thumbnailCache: null, invalidated: [] }
    return { sourceId: result.source.id, label: result.source.label,
      thumbnailCache: { namespace: result.material.namespace, key: result.material.key }, invalidated: result.invalidated }
  }
  async function checkCacheRef({ principal, sourceId: id, cacheRef, signal, reauthorize }) {
    validatePrincipal(principal)
    const task = signalFor(signal), source = await resolve(principal, id, task, reauthorize)
    if (typeof provider.cache !== 'function' || typeof provider.check !== 'function') return { state: 'upstream_unavailable' }
    let initial
    try { initial = await provider.cache({ principal, sourceId: source.id, signal: task, reauthorize }) }
    catch (error) {
      if (task.aborted) task.throwIfAborted()
      if (['forbidden', 'external_source_not_found', 'external_source_conflict', 'conflict'].includes(error?.code)) throw error
      return { state: 'upstream_unavailable' }
    }
    if (!initial || initial.source.binding !== source.binding) return { state: 'upstream_unavailable' }
    const material = initial.material
    const decoded = unsealCacheRef(material, principal, source, cacheRef)
    if (decoded.state) return { state: decoded.state }
    const { path, size, updatedAt } = decoded.payload
    if (!rasterMimeByName(path.at(-1)) && !isCr2(path.at(-1)) && !isCr3(path.at(-1))) return { state: 'cache_ref_invalid' }
    let checked
    try { checked = await provider.check({ principal, source, parts: path, signal: task }) }
    catch (error) {
      if (task.aborted) task.throwIfAborted()
      if (['forbidden', 'external_source_not_found', 'external_source_conflict', 'conflict'].includes(error?.code)) throw error
      return { state: 'upstream_unavailable' }
    }
    await recheck(principal, source, task, reauthorize)
    let after
    try { after = await provider.cache({ principal, sourceId: source.id, signal: task, reauthorize }) }
    catch (error) {
      if (task.aborted) task.throwIfAborted()
      if (['forbidden', 'external_source_not_found', 'external_source_conflict', 'conflict'].includes(error?.code)) throw error
      return { state: 'upstream_unavailable' }
    }
    if (!after || after.source.binding !== source.binding) fault('conflict', 409)
    if (after.material.namespace !== material.namespace) return { state: 'cache_ref_invalid' }
    const identity = photoCacheIdentity(material, path, size, updatedAt)
    if (!identity) return { state: 'upstream_unavailable' }
    if (checked?.state === 'photo_unavailable' || checked?.state === 'source_changed') {
      if (typeof provider.recordOutcome === 'function') await provider.recordOutcome({ principal, source, signal: task, reauthorize, identity,
        expectedEpoch: after.cacheEpoch, outcome: checked.state === 'source_changed' ? 'source_changed' : 'invalidate' })
      await recheck(principal, source, task, reauthorize)
      return { state: checked.state }
    }
    if (checked?.state !== 'available') return { state: 'upstream_unavailable' }
    if (checked.size !== size || checked.updatedAt !== updatedAt) {
      if (typeof provider.recordOutcome === 'function') await provider.recordOutcome({ principal, source, signal: task, reauthorize, identity, expectedEpoch: after.cacheEpoch, outcome: 'invalidate' })
      await recheck(principal, source, task, reauthorize)
      return { state: 'photo_changed' }
    }
    if (after.invalidated?.some(item => item.cacheId === identity.cacheId && item.cacheVersion === identity.cacheVersion) &&
        typeof provider.recordOutcome === 'function' &&
        !await provider.recordOutcome({ principal, source, signal: task, reauthorize, identity, expectedEpoch: after.cacheEpoch, outcome: 'restore', expectedRevision: after.invalidationRevision })) {
      return { state: 'upstream_unavailable' }
    }
    await recheck(principal, source, task, reauthorize)
    let final
    try { final = await provider.cache({ principal, sourceId: source.id, signal: task, reauthorize }) }
    catch (error) {
      if (task.aborted) task.throwIfAborted()
      if (['forbidden', 'external_source_not_found', 'external_source_conflict', 'conflict'].includes(error?.code)) throw error
      return { state: 'upstream_unavailable' }
    }
    if (!final || final.source.binding !== source.binding) fault('conflict', 409)
    if (final.material.namespace !== material.namespace) return { state: 'cache_ref_invalid' }
    const idToken = seal('image', principal, source, { path })
    const query = new URLSearchParams({ source: source.id, id: idToken })
    return { state: 'available', id: idToken, previewUrl: '/v1/plugins/media/photo-content?' + query,
      ...(isJpeg(path.at(-1)) && { thumbnailUrl: '/v1/plugins/media/photo-thumbnail?' + query }),
      cacheId: identity.cacheId, cacheVersion: identity.cacheVersion, cacheRef }
  }
  function close() { lifetime.abort(); key.fill(0) }
  return Object.freeze({ sources, directories, page, firstPage, open, thumbnail, cacheContext, checkCacheRef, close })
}
