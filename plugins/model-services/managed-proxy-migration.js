import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { parseDocument } from 'yaml'

// The pinned CLI Proxy releases are single-architecture Mach-O or ELF files.
// Unknown formats deliberately do not imply a platform migration.
export function proxyBinaryPlatform(header) {
  if (!Buffer.isBuffer(header) || header.length < 20) return null
  if (header[0] === 0x7f && header.subarray(1, 4).toString('ascii') === 'ELF' && header[4] === 2) {
    const machine = header[5] === 1 ? header.readUInt16LE(18) : header[5] === 2 ? header.readUInt16BE(18) : 0
    return machine === 62 ? 'linux-x64' : machine === 183 ? 'linux-arm64' : null
  }
  const magic = header.readUInt32BE(0)
  if (magic === 0xcffaedfe || magic === 0xfeedfacf) {
    const cpu = magic === 0xcffaedfe ? header.readUInt32LE(4) : header.readUInt32BE(4)
    return cpu === 0x01000007 ? 'darwin-x64' : cpu === 0x0100000c ? 'darwin-arm64' : null
  }
  return null
}

function managedRoot(value, leaf) {
  if (typeof value !== 'string' || !isAbsolute(value)) return null
  const path = normalize(value), root = dirname(path)
  return basename(path) === leaf && basename(root) === 'cli-proxy' && basename(dirname(root)) === 'model-services' ? root : null
}

// Rewrite only the two paths originally owned by CordisS. A custom path or an
// ambiguous mixture is never silently redirected to a different account.
export function relocateProxyConfig(source, directory) {
  const doc = parseDocument(source)
  if (doc.errors.length) throw new Error('Invalid proxy configuration')
  const auth = doc.getIn(['oauth', 'auth-dir']), plugins = doc.getIn(['plugins', 'dir'])
  const authRoot = managedRoot(auth, 'auth'), pluginRoot = managedRoot(plugins, 'plugins')
  const current = normalize(directory)
  const oldAuth = authRoot && authRoot !== current, oldPlugins = pluginRoot && pluginRoot !== current
  if (!oldAuth && !oldPlugins) return { changed: false, text: source, authPath: auth }
  if (oldAuth && oldPlugins && authRoot !== pluginRoot || oldAuth && !oldPlugins && pluginRoot !== current ||
      oldPlugins && !oldAuth && authRoot !== current) throw new Error('Ambiguous managed proxy paths')
  if (oldAuth) doc.setIn(['oauth', 'auth-dir'], join(current, 'auth'))
  if (oldPlugins) doc.setIn(['plugins', 'dir'], join(current, 'plugins'))
  return { changed: true, text: doc.toString(), needsAuth: Boolean(oldAuth), authPath: oldAuth ? join(current, 'auth') : auth }
}
