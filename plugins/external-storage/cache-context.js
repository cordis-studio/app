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
