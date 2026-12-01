import { clearThumbnailCache, denyThumbnailCacheEntry, filterDeniedThumbnailCacheEntries, invalidateThumbnailNamespace,
  readDirectoryCache, readPhotoDirectoryCache, readThumbnailCache, writeDirectoryCache, writePhotoDirectoryCache,
  writeThumbnailCache } from '../external-storage/thumbnail-cache.js'

// The old first-page cache contained recursive descendants. The directory
// view is now level-scoped, so its first page needs an independent key; image
// thumbnail keys and their encrypted values remain unchanged.
const firstPageKey = 'gallery:first-page:level:v1'
const channelName = 'cordiss.photo-cache-session.v1'
const maxThumbBytes = 128 * 1024

function pageKey(directoryKey) {
  if (directoryKey == null) return firstPageKey
  if (typeof directoryKey !== 'string' || !directoryKey || directoryKey.length > 16384) throw new TypeError('invalid_directory_cache_key')
  return 'gallery:directory:first-page:v1:' + directoryKey
}

function subdirectoriesKey(directoryKey) {
  if (directoryKey !== null && (typeof directoryKey !== 'string' || !directoryKey || directoryKey.length > 16384)) {
    throw new TypeError('invalid_directory_cache_key')
  }
  return 'gallery:subdirectories:v1:' + JSON.stringify(directoryKey)
}

function safeSubdirectories(entries) {
  if (!Array.isArray(entries) || entries.length > 1000) throw new TypeError('invalid_subdirectories')
  const seen = new Set()
  return entries.map(entry => {
    if (!entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 6000 ||
        typeof entry.label !== 'string' || !entry.label || entry.label.length > 1024 || seen.has(entry.label)) {
      throw new TypeError('invalid_subdirectory')
    }
    seen.add(entry.label)
    return { id: entry.id, label: entry.label }
  })
}

function safePage(page) {
  if (!page || typeof page.sourceId !== 'string' || !page.sourceId || page.sourceId.length > 256 ||
      typeof page.sourceLabel !== 'string' || page.sourceLabel.length > 512 ||
      !Array.isArray(page.entries)) throw new TypeError('invalid_page')
  return { sourceId: page.sourceId, sourceLabel: page.sourceLabel,
    ...(typeof page.cacheNamespace === 'string' && page.cacheNamespace.length <= 256 && { cacheNamespace: page.cacheNamespace }),
    entries: page.entries.filter(entry => !entry?.name?.startsWith('._')).map(entry => {
      if (!entry || typeof entry.cacheId !== 'string' || !entry.cacheId || entry.cacheId.length > 256 ||
          typeof entry.cacheVersion !== 'string' || !entry.cacheVersion || entry.cacheVersion.length > 256 ||
          typeof entry.name !== 'string' || !entry.name || entry.name.length > 1024) throw new TypeError('invalid_entry')
      return { cacheId: entry.cacheId, cacheVersion: entry.cacheVersion, name: entry.name,
        size: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null,
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
        ...(typeof entry.cacheRef === 'string' && entry.cacheRef.length <= 6000 && /^[A-Za-z0-9_-]+$/.test(entry.cacheRef) &&
          { cacheRef: entry.cacheRef }),
        ...(['unsupported', 'embedded'].includes(entry.previewSupport) && { previewSupport: entry.previewSupport }),
        ...(entry.previewKind === 'thumbnail' && { previewKind: 'thumbnail' }) }
    }) }
}

// Host material is issued for the authenticated principal and this particular
// source/root/authorization epoch. It is never written into IndexedDB.
export async function createOptimisticPhotoCache({ principalId, sourceId, sourceLabel, namespace, hostSecret, onInvalidated }) {
  let available = false
  try { available = globalThis.isSecureContext === true && Boolean(globalThis.crypto?.subtle && globalThis.indexedDB) } catch {}
  if (!available || typeof principalId !== 'string' || !principalId || typeof sourceId !== 'string' || !sourceId ||
      typeof sourceLabel !== 'string' || !sourceLabel || typeof namespace !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(namespace) ||
      !(hostSecret instanceof Uint8Array) || hostSecret.length !== 32) {
    if (hostSecret instanceof Uint8Array) hostSecret.fill(0)
    return null
  }
  let key
  try { key = await crypto.subtle.importKey('raw', hostSecret, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']) }
  finally { hostSecret.fill(0) }
  const context = { namespace, key }, controller = new AbortController()
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName) : null
  const pageWrites = new Map()
  let active = true
  function snapshot() {
    if (!active || controller.signal.aborted || !context.key) throw new Error('cache_invalidated')
    return { namespace, key: context.key }
  }
  function check() { if (!active || controller.signal.aborted || !context.key) throw new Error('cache_invalidated') }
  function close(notify = null) {
    if (!active) return
    active = false; controller.abort(); context.key = null; key = null; channel?.close()
    if (notify) { try { onInvalidated?.(notify) } catch {} }
  }
  async function erase() { await clearThumbnailCache(namespace, { includeDirectories: true }) }
  if (channel) channel.onmessage = event => {
    if (event.data?.kind === 'session' && event.data?.principalId === principalId) {
      invalidateThumbnailNamespace(namespace); close('session_invalid'); void erase().catch(() => {})
    } else if (event.data?.kind === 'source' && event.data?.namespace === namespace) {
      invalidateThumbnailNamespace(namespace); close('source_access_revoked'); void erase().catch(() => {})
    }
  }
  async function invalidate() {
    if (!active) return
    channel?.postMessage({ kind: 'session', principalId })
    invalidateThumbnailNamespace(namespace); close(); await erase()
  }
  async function invalidateSource() {
    if (!active) return
    channel?.postMessage({ kind: 'source', namespace })
    invalidateThumbnailNamespace(namespace); close(); await erase()
  }
  async function readFirstPage(directoryKey = null) {
    const name = pageKey(directoryKey), pending = pageWrites.get(name)
    if (pending) await pending.catch(() => {})
    const ctx = snapshot(), folder = await readPhotoDirectoryCache(ctx, name)
    const listing = folder ?? await readDirectoryCache(ctx, name)
    check()
    if (!listing) return null
    const entries = folder ? listing.entries : (listing.entries ?? []).map(entry => ({ ...entry,
      previewSupport: entry.capabilities?.previewSupport, previewKind: entry.capabilities?.previewKind }))
    const safe = safePage({ sourceId, sourceLabel, cacheNamespace: namespace, entries })
    safe.entries = await filterDeniedThumbnailCacheEntries(ctx, safe.entries)
    safe.complete = folder?.complete === true
    safe.capacityLimited = folder?.capacityLimited === true
    safe.scannedAt = Number.isSafeInteger(folder?.scannedAt) ? folder.scannedAt : 0
    safe.directoryVersion = typeof folder?.directoryVersion === 'string' && folder.directoryVersion.length <= 128 ? folder.directoryVersion : null
    check()
    return safe
  }
  async function writeFolderSnapshot(page, directoryKey = null) {
    const value = safePage(page), name = pageKey(directoryKey)
    if (value.sourceId !== sourceId || !Number.isSafeInteger(page.scannedAt) || page.scannedAt < 0) throw new TypeError('invalid_source')
    const listing = { entries: value.entries, complete: page.complete === true, capacityLimited: page.capacityLimited === true, scannedAt: page.scannedAt,
      ...(typeof page.directoryVersion === 'string' && page.directoryVersion.length <= 128 && { directoryVersion: page.directoryVersion }) }
    const previous = pageWrites.get(name) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const ctx = snapshot()
      await writePhotoDirectoryCache(ctx, name, listing, controller.signal)
      check()
    })
    pageWrites.set(name, pending)
    try { await pending } finally { if (pageWrites.get(name) === pending) pageWrites.delete(name) }
  }
  async function writeFirstPage(page, directoryKey = null) {
    const value = safePage(page), name = pageKey(directoryKey)
    if (value.sourceId !== sourceId) throw new TypeError('invalid_source')
    const entries = value.entries.map(entry => ({ ...entry, id: entry.cacheId, kind: 'file',
      capabilities: { previewSupport: entry.previewSupport ?? null, previewKind: entry.previewKind ?? null } }))
    const previous = pageWrites.get(name) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const ctx = snapshot()
      await writeDirectoryCache(ctx, name, { entries, truncated: false }, controller.signal)
      check()
    })
    pageWrites.set(name, pending)
    try { await pending } finally { if (pageWrites.get(name) === pending) pageWrites.delete(name) }
  }
  async function readSubdirectories(directoryKey = null) {
    const name = subdirectoriesKey(directoryKey), pending = pageWrites.get(name)
    if (pending) await pending.catch(() => {})
    const listing = await readDirectoryCache(snapshot(), name)
    check()
    if (!listing || !Array.isArray(listing.entries)) return null
    try { return safeSubdirectories(listing.entries.map(entry => ({ id: entry.id, label: entry.name }))) }
    catch { return null }
  }
  async function writeSubdirectories(entries, directoryKey = null) {
    const name = subdirectoriesKey(directoryKey), safe = safeSubdirectories(entries)
    const previous = pageWrites.get(name) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      await writeDirectoryCache(snapshot(), name, { entries: safe.map(entry => ({ id: entry.id, name: entry.label,
        kind: 'directory', size: null, updatedAt: null })), truncated: false }, controller.signal)
      check()
    })
    pageWrites.set(name, pending)
    try { await pending } finally { if (pageWrites.get(name) === pending) pageWrites.delete(name) }
  }
  async function writeThumbnail(actualSource, id, version, canvas) {
    if (actualSource !== sourceId || typeof id !== 'string' || !id || typeof version !== 'string' || !version ||
        !(canvas instanceof HTMLCanvasElement) || canvas.width < 1 || canvas.height < 1 || canvas.width > 160 || canvas.height > 160) return
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!blob || blob.type !== 'image/png' || blob.size > maxThumbBytes) return
    const ctx = snapshot()
    await writeThumbnailCache(ctx, id, version, blob, controller.signal)
    check()
  }
  async function readThumbnail(actualSource, id, version) {
    if (actualSource !== sourceId || typeof id !== 'string' || !id || typeof version !== 'string' || !version) return null
    const ctx = snapshot(), allowed = await filterDeniedThumbnailCacheEntries(ctx, [{ cacheId: id, cacheVersion: version }])
    check()
    if (!allowed.length) return null
    const blob = await readThumbnailCache(ctx, id, version)
    check()
    return blob && blob.type === 'image/png' && blob.size <= maxThumbBytes ? blob : null
  }
  async function removePhoto(detail = {}) {
    if (detail.sourceId !== sourceId || typeof detail.cacheId !== 'string' || !detail.cacheId ||
        typeof detail.cacheVersion !== 'string' || !detail.cacheVersion) throw new TypeError('invalid_photo')
    const ctx = snapshot()
    await denyThumbnailCacheEntry(ctx, detail.cacheId, detail.cacheVersion)
    check()
  }
  return {
    namespace, readFirstPage, writeFirstPage, writeFolderSnapshot, readSubdirectories, writeSubdirectories,
    writeThumbnail, readThumbnail, invalidate, invalidateSource, close,
    async applyRefreshOutcome(outcome, detail) {
      if (outcome === 'session_invalid') { await invalidate(); return 'invalid' }
      if (['source_access_revoked', 'source_removed', 'source_changed'].includes(outcome)) { await invalidateSource(); return 'invalid' }
      if (outcome === 'photo_unavailable' || outcome === 'photo_changed') { await removePhoto(detail); return 'item_removed' }
      if (['upstream_unavailable', 'timeout', 'cursor_expired', 'cursor_invalid', 'cache_ref_expired',
        'cache_ref_invalid', 'unknown_409'].includes(outcome)) return 'stale'
      if (outcome === 'fresh') return 'fresh'
      throw new TypeError('unsupported_refresh_outcome')
    },
    get active() { return active },
  }
}
