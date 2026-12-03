import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { readLocalPlugin, readPackageBytes } from '../sdk/local-package.mjs'
import { catalogPath, pluginAssetPath } from './asset-path.mjs'

const mime = new Map([
  ['.mjs', 'text/javascript; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.svg', 'image/svg+xml'], ['.webp', 'image/webp'], ['.gif', 'image/gif'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.avif', 'image/avif'],
])

function writeResponse(request, response, body, type, cacheControl) {
  response.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(request.method === 'HEAD' ? undefined : body)
}

export function createLocalPluginCatalog({ mountBackend, temporaryDirectory = tmpdir(), maxPackageBytes = 64 * 1024 * 1024 } = {}) {
  const plugins = new Map()
  const snapshots = new WeakMap()
  const retained = new Map()
  let disposal
  function list() {
    return [...plugins.values()].filter(record => record.state === 'ready' && record.client).map(record => record.client)
  }

  function listActiveManifests() {
    return [...plugins.values()].filter(record => record.state === 'ready').map(record => record.manifest)
  }

  function listDocumentation() {
    return [...plugins.values()].filter(record => record.state === 'ready' && record.documentation)
      .map(record => record.documentation)
  }

  async function prepare(packageRoot, { trusted, permissions = [], scopes = [], config } = {}) {
    if (trusted !== true) throw new Error('Explicit trust is required to install a local plugin')
    if (disposal) throw new Error('Plugin catalog is closing')
    const { manifest, files } = await readLocalPlugin(packageRoot)
    if (disposal) throw new Error('Plugin catalog is closing')
    if (files.backend && typeof mountBackend !== 'function') throw new Error('Backend plugin mounting is unavailable')

    if (!Array.isArray(permissions) || !Array.isArray(scopes)) throw new TypeError('Expected plugin-specific grant lists')
    const grants = Object.freeze({
      permissions: Object.freeze([...new Set(permissions)]),
      scopes: Object.freeze([...new Set(scopes)]),
    })
    if (grants.permissions.length !== manifest.permissions.length || grants.scopes.length !== manifest.routeScopes.length ||
        !manifest.permissions.every(permission => grants.permissions.includes(permission)) ||
        !manifest.routeScopes.every(scope => grants.scopes.includes(scope))) {
      throw new Error('Plugin installation requires host grants for declared permissions and route scopes: ' + manifest.id)
    }

    const revisionHash = createHash('sha256').update(JSON.stringify(manifest))
    const assets = new Map()
    const observed = new Map()
    let size = 0
    async function read(name, file) {
      const info = await lstat(file, { bigint: true })
      if (!info.isFile()) throw new Error('Plugin build file changed type while reading: ' + name)
      if (size + Number(info.size) > maxPackageBytes) throw new Error('Plugin package exceeds host size limit')
      const bytes = await readPackageBytes(file, maxPackageBytes - size)
      size += bytes.length
      if (size > maxPackageBytes) throw new Error('Plugin package exceeds host size limit')
      revisionHash.update(JSON.stringify([name, bytes.length])).update(bytes)
      observed.set(file, info)
      return bytes
    }

    const backend = files.backend && await read(manifest.entries.backend, files.backend)
    if (files.browser) {
      const styles = manifest.entries.styles.map((name, index) => [name, files.styles[index]])
      const resources = manifest.entries.assets.map((name, index) => [name, files.assets[index]])
      for (const [name, file] of [[manifest.entries.browser, files.browser], ...styles, ...resources]) {
        assets.set(name, await read(name, file))
      }
    }
    let documentation
    if (manifest.documentation) {
      const pages = []
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      for (const [index, page] of manifest.documentation.pages.entries()) {
        const content = decoder.decode(await read('handbook/' + page.path, files.documentation[index]))
        pages.push(Object.freeze({ ...page, content }))
      }
      documentation = Object.freeze({ id: manifest.id, version: manifest.version,
        title: manifest.documentation.title, pages: Object.freeze(pages) })
    }
    for (const [file, before] of observed) {
      const after = await lstat(file, { bigint: true })
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
        throw new Error('Plugin build changed while taking a snapshot')
      }
    }
    if (disposal) throw new Error('Plugin catalog is closing')
    const revision = revisionHash.digest('hex')
    // Existing browser SDKs reject unknown manifest fields. Documentation
    // belongs to the server and is discovered separately through /docs/.
    const { documentation: _published, ...browserManifest } = manifest
    const client = files.browser ? Object.freeze({ manifest: Object.freeze(browserManifest), revision, grants }) : undefined
    const snapshot = Object.freeze({ manifest, revision, client })
    snapshots.set(snapshot, { assets, backend, grants, config, documentation })
    return snapshot
  }

  function getSnapshot(snapshot) {
    const content = snapshots.get(snapshot)
    if (!content) throw new TypeError('Expected a snapshot from this plugin catalog')
    return content
  }

  function retain(snapshot) {
    if (disposal) throw new Error('Plugin catalog is closing')
    const { assets } = getSnapshot(snapshot)
    if (!snapshot.client) return () => {}
    const key = pluginAssetPath(snapshot.manifest.id, snapshot.revision, '')
    const lease = retained.get(key) ?? { assets, count: 0 }
    retained.set(key, lease)
    lease.count++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--lease.count === 0) retained.delete(key)
    }
  }

  async function activate(snapshot) {
    if (disposal) throw new Error('Plugin catalog is closing')
    const { assets, backend, grants, config, documentation } = getSnapshot(snapshot)
    const { manifest, client } = snapshot
    if (plugins.has(manifest.id)) throw new Error('Plugin is already installed: ' + manifest.id)
    const record = { state: 'installing', manifest, assets, client, documentation }
    plugins.set(manifest.id, record)
    record.installation = (async () => {
      try {
        if (backend) {
          record.root = await mkdtemp(join(temporaryDirectory, 'cordiss-local-'))
          const modulePath = join(record.root, manifest.entries.backend)
          await mkdir(dirname(modulePath), { recursive: true })
          await writeFile(modulePath, backend, { mode: 0o600 })
          record.unmount = await mountBackend({ manifest, modulePath, grants, config })
          if (typeof record.unmount !== 'function') throw new TypeError('Backend mount did not return a disposer')
        }
        record.state = 'ready'
        return manifest
      } catch (error) {
        plugins.delete(manifest.id)
        if (record.root) await rm(record.root, { recursive: true, force: true })
        throw error
      }
    })()
    return record.installation
  }

  async function install(packageRoot, options) {
    return activate(await prepare(packageRoot, options))
  }

  async function uninstall(id) {
    const record = plugins.get(id)
    if (!record) return false
    await record.installation.catch(() => {})
    if (plugins.get(id) !== record) return false
    if (record.disposal) return record.disposal
    record.state = 'uninstalling'
    record.disposal = (async () => {
      try {
        await record.unmount?.()
      } finally {
        plugins.delete(id)
        if (record.root) await rm(record.root, { recursive: true, force: true })
      }
      return true
    })()
    return record.disposal
  }

  async function handle(request, response, pathname) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return false
    if (pathname === catalogPath) {
      writeResponse(request, response, Buffer.from(JSON.stringify({ plugins: list() })),
        'application/json; charset=utf-8', 'no-store')
      return true
    }
    if (!pathname.startsWith(catalogPath + '/')) return false
    const [id, revision, ...path] = pathname.slice(catalogPath.length + 1).split('/')
    const filename = path.join('/')
    const record = plugins.get(id)
    const active = record?.state === 'ready' && revision === record.client?.revision ? record.assets : undefined
    const assets = active ?? retained.get(pluginAssetPath(id, revision, ''))?.assets
    const asset = assets?.get(filename)
    if (!asset || pathname !== pluginAssetPath(id, revision, filename)) return false
    writeResponse(request, response, asset, mime.get(extname(filename).toLowerCase()) ?? 'application/octet-stream',
      'public, max-age=31536000, immutable')
    return true
  }

  function dispose() {
    disposal ??= (async () => {
      retained.clear()
      const results = await Promise.allSettled([...plugins.keys()].map(id => uninstall(id)))
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length) throw new AggregateError(failures, 'Local plugin catalog disposal failed')
    })()
    return disposal
  }

  return { prepare, activate, retain, install, uninstall, handle, list, listActiveManifests, listDocumentation, dispose }
}
