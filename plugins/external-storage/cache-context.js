import { createHmac, randomBytes } from 'node:crypto'

export function ensureThumbnailSecret(store) {
  return store.update(root => {
    if (root.thumbnailCacheSecret === undefined) root.thumbnailCacheSecret = randomBytes(32).toString('base64url')
    if (typeof root.thumbnailCacheSecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(root.thumbnailCacheSecret)) {
      throw new Error('invalid_thumbnail_cache_state')
    }
    return root.thumbnailCacheSecret
  })
}

export function thumbnailCacheContext(secret, principal, source, env = process.env, authorizationEpoch = '') {
  if (!secret || !principal?.id || !source?.id) return null
  let connection
  if (source.type === 'google-drive') {
    if (!source.google?.grantId || !source.google?.refreshToken) return null
    connection = ['google-drive', source.google.grantId, source.google.clientId ?? '', source.google.clientSecret ?? '', source.google.refreshToken]
  } else {
    const password = source.password ?? (source.passwordEnv && env[source.passwordEnv]) ?? ''
    if (source.passwordEnv && !password) return null
    connection = ['webdav', source.url, source.username ?? '', source.passwordEnv ?? '', password, source.revision ?? 0]
  }
  const binding = JSON.stringify([principal.id, source.id, connection, [...(source.subjects ?? [])].sort(), authorizationEpoch])
  const derive = purpose => createHmac('sha256', Buffer.from(secret, 'base64url')).update(purpose).update('\0').update(binding).digest('base64url')
  return { namespace: derive('namespace'), key: derive('key') }
}

// Separate labels keep photo-root material independent from WebDAV/Google.
// idKey, versionKey and refKey are backend-only and must never be returned.
export function photoCacheMaterial(secret, principal, photo, epoch) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret) ||
      typeof principal?.id !== 'string' || typeof photo?.id !== 'string' ||
      typeof photo?.binding !== 'string' || !Array.isArray(epoch)) return null
  const root = Buffer.from(secret, 'base64url')
  if (root.length !== 32 || root.toString('base64url') !== secret) return null
  try {
    const binding = JSON.stringify(['nas-photo-v1', principal.id, photo.id, photo.binding, epoch])
    const derive = purpose => createHmac('sha256', root).update('nas-photo-v1\0').update(purpose).update('\0').update(binding).digest('base64url')
    return Object.freeze({ namespace: derive('namespace'), key: derive('browser-key'),
      idKey: derive('item-id'), versionKey: derive('version'), refKey: derive('reference') })
  } finally { root.fill(0) }
}

export function photoCacheIdentity(material, parts, size, updatedAt) {
  if (!material || !Array.isArray(parts) || !parts.length ||
      !Number.isSafeInteger(size) || size < 0 || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) return null
  const idKey = Buffer.from(material.idKey, 'base64url'), versionKey = Buffer.from(material.versionKey, 'base64url')
  try {
    const cacheId = createHmac('sha256', idKey).update(JSON.stringify(parts)).digest('base64url')
    const cacheVersion = createHmac('sha256', versionKey).update(JSON.stringify([parts, size, updatedAt])).digest('base64url')
    return { cacheId, cacheVersion }
  } finally { idKey.fill(0); versionKey.fill(0) }
}
