const databaseName = 'cordiss.remote-thumbnails.v1'
const maxEntries = 256
const maxPhotoDirectories = 32
const maxBytes = 32 * 1024 * 1024
const maxItemBytes = 2 * 1024 * 1024
const maxPhotoDirectoryBytes = 16 * 1024 * 1024
const maxAgeMs = 7 * 24 * 60 * 60 * 1000
const encoder = new TextEncoder()
const allowed = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'])
const pending = []
const epochs = new Map()
const invalidated = new Set()
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cordiss.remote-thumbnails.v1') : null
let active = 0
let lastTouch = 0

function cacheCryptoAvailable() {
  try {
    const cryptography = globalThis.crypto, subtle = cryptography?.subtle
    if (globalThis.isSecureContext !== true || typeof cryptography?.getRandomValues !== 'function' ||
        !['digest', 'importKey', 'encrypt', 'decrypt'].every(name => typeof subtle?.[name] === 'function')) return false
    cryptography.getRandomValues(new Uint8Array(1))
    return true
  } catch { return false }
}

function touchTime() {
  lastTouch = Math.max(Date.now() * 1000, lastTouch + 1)
  return lastTouch
}

export const thumbnailCacheEpoch = namespace => epochs.get(namespace) ?? 0
channel?.unref?.()
function invalidate(namespace, broadcast) {
  if (invalidated.has(namespace)) return
  invalidated.add(namespace)
  epochs.set(namespace, thumbnailCacheEpoch(namespace) + 1)
  if (broadcast) channel?.postMessage({ namespace, authorizationInvalid: true })
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cordiss:remote-cache-invalid', { detail: { namespace } }))
}
export function invalidateThumbnailNamespace(namespace) {
  if (typeof namespace === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(namespace)) invalidate(namespace, true)
}
if (channel) channel.onmessage = event => {
  const namespace = event.data?.namespace
  if (typeof namespace !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(namespace)) return
  if (event.data?.authorizationInvalid === true) invalidate(namespace, false)
  else epochs.set(namespace, thumbnailCacheEpoch(namespace) + 1)
}

function pump() {
  while (active < 4 && pending.length) {
    const item = pending.shift()
    if (item.signal.aborted) { item.reject(item.signal.reason); continue }
    active++
    Promise.resolve().then(() => item.run()).then(item.resolve, item.reject).finally(() => { active--; pump() })
  }
}

export function limitThumbnailWork(run, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const item = { run, signal, resolve, reject }
    const abort = () => {
      const index = pending.indexOf(item)
      if (index !== -1) { pending.splice(index, 1); reject(signal.reason) }
    }
    signal.addEventListener('abort', abort, { once: true })
    item.resolve = value => { signal.removeEventListener('abort', abort); resolve(value) }
    item.reject = error => { signal.removeEventListener('abort', abort); reject(error) }
    pending.push(item)
    pump()
  })
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function openCache() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('images', { keyPath: 'id' })
      request.result.createObjectStore('metadata', { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('cache_unavailable'))
  })
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('cache_unavailable'))
  })
}

const guardId = namespace => 'guard:' + namespace
export async function thumbnailCacheLease(namespace) {
  if (!cacheCryptoAvailable()) return null
  const db = await openCache()
  try {
    const row = await requestResult(db.transaction('metadata', 'readonly').objectStore('metadata').get(guardId(namespace)))
    return Number.isSafeInteger(row?.generation) && row.generation >= 0 ? row.generation : 0
  } finally { db.close() }
}

async function cacheKey(context, id, version) {
  if (!context || typeof context.namespace !== 'string' ||
      !(typeof context.key === 'string' || typeof CryptoKey === 'function' && context.key instanceof CryptoKey &&
        context.key.algorithm?.name === 'AES-GCM' && !context.key.extractable) ||
      typeof id !== 'string' || !id || typeof version !== 'string' || !version) throw new Error('invalid_cache_key')
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify([context.namespace, id, version])))
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
}

async function encryptionKey(context) {
  if (typeof CryptoKey === 'function' && context.key instanceof CryptoKey && context.key.algorithm?.name === 'AES-GCM' &&
      !context.key.extractable) return context.key
  const raw = context.key.replace(/-/g, '+').replace(/_/g, '/')
  const bytes = Uint8Array.from(atob(raw + '='.repeat((4 - raw.length % 4) % 4)), char => char.charCodeAt(0))
  if (bytes.byteLength !== 32) throw new Error('invalid_cache_key')
  try { return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']) }
  finally { bytes.fill(0) }
}

async function removeKey(db, id) {
  const transaction = db.transaction(['images', 'metadata'], 'readwrite')
  transaction.objectStore('images').delete(id)
  transaction.objectStore('metadata').delete(id)
  await transactionDone(transaction)
}

export async function hasThumbnailCache(context, id, version) {
  if (!cacheCryptoAvailable()) return false
  const key = await cacheKey(context, id, version), db = await openCache()
  try {
    const transaction = db.transaction('metadata', 'readonly')
    const row = await requestResult(transaction.objectStore('metadata').get(key))
    return Boolean(row && row.namespace === context.namespace && Number.isFinite(row.savedAt) &&
      row.savedAt <= Date.now() && Date.now() - row.savedAt <= maxAgeMs)
  } finally { db.close() }
}

async function readEncrypted(context, id, version, kind) {
  if (!cacheCryptoAvailable()) return null
  const key = await cacheKey(context, id, version), db = await openCache()
  try {
    const transaction = db.transaction('images', 'readonly')
    const row = await requestResult(transaction.objectStore('images').get(key))
    if (!row || row.namespace !== context.namespace || row.kind !== kind ||
        !(row.data instanceof ArrayBuffer) || !(row.iv instanceof Uint8Array) ||
        row.data.byteLength > (kind === 'photo-directory' ? maxPhotoDirectoryBytes : maxItemBytes) + 16 ||
        !Number.isFinite(row.savedAt) || row.savedAt > Date.now() || Date.now() - row.savedAt > maxAgeMs ||
        (kind === 'thumbnail' ? !allowed.has(row.mime) : row.mime !== 'application/json')) {
      if (row) await removeKey(db, key).catch(() => {})
      return null
    }
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv,
        additionalData: encoder.encode(key + ':' + row.mime + ':' + kind + ':' + row.savedAt) }, await encryptionKey(context), row.data)
      const touch = db.transaction('metadata', 'readwrite')
      const store = touch.objectStore('metadata')
      const lookup = store.get(key)
      lookup.onsuccess = () => {
        try { if (lookup.result) store.put({ ...lookup.result, touched: touchTime() }) }
        catch { try { touch.abort() } catch {} }
      }
      await transactionDone(touch)
      return new Blob([plain], { type: row.mime })
    } catch {
      await removeKey(db, key).catch(() => {})
      return null
    }
  } finally { db.close() }
}

export const readThumbnailCache = (context, id, version) => readEncrypted(context, id, version, 'thumbnail')

export async function readDirectoryCache(context, path) {
  const blob = await readEncrypted(context, 'directory:' + path, 'v1', 'directory')
  if (!blob) return null
  try {
    const result = JSON.parse(await blob.text())
    return Number.isFinite(result?.expiresAt) && result.expiresAt > Date.now() ? result : null
  } catch { return null }
}

async function writeEncrypted(context, id, version, blob, signal, epoch, kind, lease, observedAt) {
  signal?.throwIfAborted()
  if (!cacheCryptoAvailable()) return
  if (!(blob instanceof Blob) || blob.size <= 0 || blob.size > (kind === 'photo-directory' ? maxPhotoDirectoryBytes : maxItemBytes) ||
      (kind === 'thumbnail' ? !allowed.has(blob.type) : blob.type !== 'application/json')) return
  if (epoch !== thumbnailCacheEpoch(context.namespace)) return
  const key = await cacheKey(context, id, version), iv = crypto.getRandomValues(new Uint8Array(12)), savedAt = Date.now()
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: encoder.encode(key + ':' + blob.type + ':' + kind + ':' + savedAt) }, await encryptionKey(context), await blob.arrayBuffer())
  signal?.throwIfAborted()
  if (epoch !== thumbnailCacheEpoch(context.namespace)) return
  const db = await openCache()
  try {
    signal?.throwIfAborted()
    if (epoch !== thumbnailCacheEpoch(context.namespace)) return
    const transaction = db.transaction(['images', 'metadata'], 'readwrite')
    const abort = () => { try { transaction.abort() } catch {} }
    signal?.addEventListener('abort', abort, { once: true })
    const images = transaction.objectStore('images'), metadata = transaction.objectStore('metadata')
    const guard = metadata.get(guardId(context.namespace))
    guard.onsuccess = () => {
      const generation = Number.isSafeInteger(guard.result?.generation) ? guard.result.generation : 0
      if (generation !== lease || Array.isArray(guard.result?.denied) && guard.result.denied.includes(key)) return
      const read = metadata.getAll()
      read.onsuccess = () => {
        try {
          const prior = read.result.find(row => row.id === key)
          if (kind === 'photo-directory' && Number.isFinite(prior?.observedAt) && prior.observedAt > observedAt) return
          const rows = read.result.filter(row => row.kind !== 'guard' && row.id !== key).sort((a, b) => a.touched - b.touched)
          let bytes = rows.reduce((sum, row) => sum + row.size, 0) + encrypted.byteLength
          for (;;) {
            const photoRows = rows.filter(row => row.kind === 'photo-directory').length
            const folders = photoRows + Number(kind === 'photo-directory')
            const ordinary = rows.length - photoRows + Number(kind !== 'photo-directory')
            let index = ordinary > maxEntries ? rows.findIndex(row => row.kind !== 'photo-directory') :
              folders > maxPhotoDirectories ? rows.findIndex(row => row.kind === 'photo-directory') : bytes > maxBytes ? 0 : -1
            if (index < 0 || !rows.length) break
            const [oldest] = rows.splice(index, 1)
            bytes -= oldest.size
            images.delete(oldest.id); metadata.delete(oldest.id)
          }
          images.put({ id: key, namespace: context.namespace, mime: blob.type, kind, iv, data: encrypted, savedAt })
          metadata.put({ id: key, namespace: context.namespace, kind, size: encrypted.byteLength, touched: touchTime(), savedAt,
            ...(kind === 'photo-directory' && { observedAt }) })
        } catch { try { transaction.abort() } catch {} }
      }
    }
    try { await transactionDone(transaction) } finally { signal?.removeEventListener('abort', abort) }
  } finally { db.close() }
}

export async function writeThumbnailCache(context, id, version, blob, signal, epoch = thumbnailCacheEpoch(context.namespace), lease) {
  signal?.throwIfAborted()
  if (!cacheCryptoAvailable()) return
  const generation = lease ?? await thumbnailCacheLease(context.namespace)
  return writeEncrypted(context, id, version, blob, signal, epoch, 'thumbnail', generation)
}

export async function writeDirectoryCache(context, path, listing, signal) {
  signal?.throwIfAborted()
  if (!cacheCryptoAvailable()) return
  const lease = await thumbnailCacheLease(context.namespace)
  const entries = listing.entries.map(entry => ({
    id: entry.id, name: entry.name, kind: entry.kind, size: entry.size, updatedAt: entry.updatedAt,
    ...(entry.pathSegment && { pathSegment: entry.pathSegment }), ...(entry.cacheId && { cacheId: entry.cacheId }),
    ...(entry.cacheVersion && { cacheVersion: entry.cacheVersion }), capabilities: entry.capabilities,
    ...(typeof entry.cacheRef === 'string' && entry.cacheRef.length <= 6000 && /^[A-Za-z0-9_-]+$/.test(entry.cacheRef) &&
      { cacheRef: entry.cacheRef }),
  }))
  const blob = new Blob([JSON.stringify({ entries, truncated: listing.truncated === true, expiresAt: Date.now() + maxAgeMs })], { type: 'application/json' })
  return writeEncrypted(context, 'directory:' + path, 'v1', blob, signal, thumbnailCacheEpoch(context.namespace), 'directory', lease)
}

// A photo folder is one LRU entry, so evicting old thumbnails never leaves a
// partially written collection of directory chunks. The common byte budget
// still applies across all sources and thumbnails.
export async function readPhotoDirectoryCache(context, path) {
  const blob = await readEncrypted(context, 'photo-directory:' + path, 'v1', 'photo-directory')
  if (!blob) return null
  try {
    const value = JSON.parse(await blob.text())
    return Number.isFinite(value?.expiresAt) && value.expiresAt > Date.now() ? value : null
  } catch { return null }
}

export async function writePhotoDirectoryCache(context, path, listing, signal) {
  signal?.throwIfAborted()
  if (!cacheCryptoAvailable()) return
  const lease = await thumbnailCacheLease(context.namespace)
  const blob = new Blob([JSON.stringify({ ...listing, expiresAt: Date.now() + maxAgeMs })], { type: 'application/json' })
  if (blob.size > maxPhotoDirectoryBytes) throw new Error('photo_cache_capacity')
  await writeEncrypted(context, 'photo-directory:' + path, 'v1', blob, signal,
    thumbnailCacheEpoch(context.namespace), 'photo-directory', lease, listing.scannedAt)
}

export async function clearThumbnailCache(namespace, { includeDirectories = false } = {}) {
  if (typeof namespace !== 'string' || !namespace) throw new Error('invalid_cache_key')
  epochs.set(namespace, thumbnailCacheEpoch(namespace) + 1)
  channel?.postMessage({ namespace })
  const db = await openCache()
  try {
    const transaction = db.transaction(['images', 'metadata'], 'readwrite')
    const images = transaction.objectStore('images'), metadata = transaction.objectStore('metadata')
    const guard = metadata.get(guardId(namespace))
    guard.onsuccess = () => {
      const current = Number.isSafeInteger(guard.result?.generation) ? guard.result.generation : 0
      metadata.put({ id: guardId(namespace), namespace, kind: 'guard', generation: current + 1 })
    }
    const cursor = metadata.openCursor()
    cursor.onsuccess = () => {
      const item = cursor.result
      if (!item) return
      if (item.value.namespace === namespace && item.value.kind !== 'guard' &&
          (includeDirectories || !['directory', 'photo-directory'].includes(item.value.kind))) { images.delete(item.key); item.delete() }
      item.continue()
    }
    await transactionDone(transaction)
  } finally { db.close() }
}

// A denied item stays hidden even if an older encrypted directory write races
// with the denial in another tab. The guard is scoped to the source namespace.
export async function denyThumbnailCacheEntry(context, id, version) {
  const key = await cacheKey(context, id, version), db = await openCache()
  try {
    const transaction = db.transaction(['images', 'metadata'], 'readwrite')
    const images = transaction.objectStore('images'), metadata = transaction.objectStore('metadata')
    const lookup = metadata.get(guardId(context.namespace))
    lookup.onsuccess = () => {
      try {
        const guard = lookup.result ?? { id: guardId(context.namespace), namespace: context.namespace, kind: 'guard', generation: 0 }
        const denied = Array.isArray(guard.denied) ? guard.denied : []
        if (!denied.includes(key) && denied.length >= maxEntries) { transaction.abort(); return }
        metadata.put({ ...guard, denied: [...new Set([...denied, key])] })
        images.delete(key); metadata.delete(key)
      } catch { try { transaction.abort() } catch {} }
    }
    await transactionDone(transaction)
  } finally { db.close() }
}

export async function filterDeniedThumbnailCacheEntries(context, entries) {
  const keys = await Promise.all(entries.map(entry => cacheKey(context, entry.cacheId, entry.cacheVersion)))
  const db = await openCache()
  try {
    const guard = await requestResult(db.transaction('metadata', 'readonly').objectStore('metadata').get(guardId(context.namespace)))
    const denied = new Set(Array.isArray(guard?.denied) ? guard.denied : [])
    return entries.filter((entry, index) => !denied.has(keys[index]))
  } finally { db.close() }
}
