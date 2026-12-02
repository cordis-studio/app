import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const trees = Object.freeze(['src', 'plugins/external-storage', 'plugins/proxy-services', 'node_modules/undici', 'dist'])
export const fixed = Object.freeze([
  'package.json', 'package-lock.json',
  'src/main.js', 'src/application.js', 'src/configuration.js', 'src/host.js', 'src/host-files.js',
  'src/drivers/host-directory.js', 'src/google-egress.js', 'src/google-proxy-contract.js',
  'src/credential-plugin-factory.js',
  'packages/plugin-sdk/server/definition.mjs', 'packages/plugin-sdk/server/runtime.mjs',
  'packages/plugin-sdk/server/trusted-transport.mjs',
  'plugins/external-storage/server.js', 'plugins/external-storage/google-drive.js',
  'plugins/external-storage/image-proxy.js', 'plugins/external-storage/google-proxy-fetch.js',
  'plugins/external-storage/google-proxy-dns.js',
  'plugins/downloads/transport.js',
  'plugins/proxy-services/cordiss.plugin.json', 'plugins/proxy-services/dist/backend.mjs',
  'plugins/proxy-services/dist/browser.mjs', 'plugins/proxy-services/dist/style.css',
  'node_modules/undici/package.json', 'dist/index.html', 'dist/sw.js', 'dist/manifest.webmanifest',
  'scripts/start-google-only-egress.mjs', 'scripts/google-private-egress-guard.mjs',
  'scripts/verify-google-only-release.mjs', 'scripts/google-only-release-lib.mjs',
  'scripts/seal-google-only-release.mjs', 'scripts/release-managed-plugins.json',
])
export const invalid = () => new Error('Google-only release verification failed')
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function trustedPath(path, { directory = false } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw invalid()
  for (let current = directory ? path : dirname(path); ; current = dirname(current)) {
    const info = lstatSync(current)
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) throw invalid()
    if (current === '/') break
  }
}

export function readSealed(path, maximum, { nonempty = false } = {}) {
  trustedPath(path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || (before.mode & 0o022n) !== 0n ||
        before.size > BigInt(maximum) || (nonempty && before.size === 0n)) throw invalid()
    const bytes = readFileSync(fd)
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true })
    for (const field of ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs']) {
      if (before[field] !== after[field] || before[field] !== named[field]) throw invalid()
    }
    if (BigInt(bytes.length) !== before.size) throw invalid()
    return bytes
  } finally { closeSync(fd) }
}

function safeName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 1024 &&
    /^[A-Za-z0-9_./-]+$/.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..')
}

export function filePath(root, name) {
  if (!safeName(name)) throw invalid()
  const path = resolve(root, name), inside = relative(root, path)
  if (!inside || inside === '..' || inside.startsWith('..' + sep)) throw invalid()
  return path
}

export function collectPaths(root) {
  trustedPath(root, { directory: true })
  const names = new Set(fixed)
  let count = 0
  function walk(name, depth) {
    if (!safeName(name) || depth > 32 || ++count > 4096) throw invalid()
    const path = filePath(root, name)
    trustedPath(path, { directory: true })
    for (const item of readdirSync(path, { withFileTypes: true })) {
      const child = `${name}/${item.name}`
      if (!safeName(child) || item.isSymbolicLink()) throw invalid()
      if (item.isDirectory()) walk(child, depth + 1)
      else if (item.isFile()) {
        if (++count > 4096) throw invalid()
        names.add(child)
      } else throw invalid()
    }
  }
  for (const tree of trees) walk(tree, 0)
  const result = [...names].sort()
  if (result.length > 4096) throw invalid()
  return result
}

export function validateManifest(manifest, raw) {
  if (!manifest || Object.getPrototypeOf(manifest) !== Object.prototype ||
      Object.keys(manifest).join(',') !== 'version,gatewayPort,gatewayCertificateSha256,preflightSha256,files' ||
      manifest.version !== 1 || !Number.isSafeInteger(manifest.gatewayPort) || manifest.gatewayPort < 1 ||
      manifest.gatewayPort > 65535 || !isHash(manifest.gatewayCertificateSha256) || !isHash(manifest.preflightSha256) ||
      !manifest.files || Object.getPrototypeOf(manifest.files) !== Object.prototype ||
      !Buffer.from(JSON.stringify(manifest) + '\n').equals(raw)) throw invalid()
  const names = Object.keys(manifest.files)
  if (names.length > 4096 || names.length < fixed.length || names.some((name, index) =>
      !safeName(name) || (index && names[index - 1] >= name) || !isHash(manifest.files[name])) ||
      fixed.some(name => !Object.hasOwn(manifest.files, name))) throw invalid()
  return names
}
