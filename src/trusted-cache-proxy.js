import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

// Optional proof shared only with the local TLS gateway. Missing or unsafe
// files disable key delivery; they must never stop normal file access.
export const trustedCacheProxyFilename = '.trusted-https-proxy'

export async function readTrustedCacheProxyToken(dataDirectory) {
  if (!Number.isInteger(constants.O_NOFOLLOW) || typeof process.getuid !== 'function') return undefined
  let handle
  try {
    handle = await open(join(dataDirectory, trustedCacheProxyFilename), constants.O_RDONLY | constants.O_NOFOLLOW)
    const metadata = await handle.stat()
    if (!metadata.isFile() || metadata.uid !== process.getuid() || metadata.nlink !== 1 ||
        ![0o400, 0o600].includes(metadata.mode & 0o7777) || metadata.size !== 43) return undefined
    const value = await handle.readFile('utf8')
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return undefined
    const bytes = Buffer.from(value, 'base64url')
    return bytes.length === 32 && bytes.toString('base64url') === value ? value : undefined
  } catch { return undefined }
  finally { await handle?.close().catch(() => {}) }
}
