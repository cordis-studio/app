import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { Reader } from 'mmdb-lib'

// The operator supplies this private local database; it is never downloaded by the plugin.
export async function loadGeoIpDatabase(dataDirectory) {
  if (!dataDirectory) return null
  const path = join(dataDirectory, 'proxy-services', 'geoip', 'Country.mmdb')
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1024 || info.size > 64 * 1024 * 1024 ||
        typeof process.getuid === 'function' && ![0, process.getuid()].includes(info.uid) || (info.mode & 0o022)) throw new Error('Invalid GeoIP database')
    const bytes = await handle.readFile()
    const reader = new Reader(bytes)
    return { bytes, lookupCountry(address) {
      const value = reader.get(address)?.country?.iso_code
      return typeof value === 'string' ? value.toUpperCase() : null
    } }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  } finally { await handle?.close() }
}
