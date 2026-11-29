import { lstat, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const pluginId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function validateReleaseManagedPlugins(value) {
  if (value === undefined) return Object.freeze({})
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length > 128) {
    throw new Error('Invalid release-managed plugins')
  }
  const result = {}
  for (const [id, revision] of Object.entries(value)) {
    if (id.length > 63 || !pluginId.test(id) || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new Error('Invalid release-managed plugins')
    }
    result[id] = revision
  }
  return Object.freeze(result)
}

export async function readReleaseManagedPlugins() {
  const file = fileURLToPath(new URL('../scripts/release-managed-plugins.json', import.meta.url))
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022) !== 0 || info.size > 32 * 1024) {
    throw new Error('Invalid release-managed plugins')
  }
  const value = JSON.parse(await readFile(file, 'utf8'))
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).sort().join(',') !== 'plugins,version' || value.version !== 1) {
    throw new Error('Invalid release-managed plugins')
  }
  return validateReleaseManagedPlugins(value.plugins)
}
