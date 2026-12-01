import { validateManifest } from '../sdk/manifest.mjs'
import { catalogPath, pluginAssetPath } from './asset-path.mjs'

function loadStyle(document, href, signal) {
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.media = 'not all'
  link.href = href
  const ready = new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    link.addEventListener('load', resolve, { once: true })
    link.addEventListener('error', () => reject(new Error('Plugin stylesheet failed to load: ' + href)), { once: true })
  })
  document.head.append(link)
  return { link, ready }
}

export async function fetchLocalPlugins(fetcher = globalThis.fetch, { signal } = {}) {
  const response = await fetcher(catalogPath, { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Plugin catalog request failed: ' + response.status)
  const payload = await response.json()
  if (!Array.isArray(payload.plugins)) throw new Error('Invalid local plugin catalog response')
  return payload.plugins
}

// Fetch static plugin assets concurrently, without evaluating modules or
// changing the order in which plugins are mounted into the registry.
export function preloadBrowserPlugin({ manifest: input, revision }, { document = globalThis.document } = {}) {
  const manifest = validateManifest(input)
  if (!manifest.entries.browser || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw new Error('Invalid installed browser plugin: ' + manifest.id)
  }
  const origin = new URL(document.URL).origin
  const asset = file => new URL(pluginAssetPath(manifest.id, revision, file), origin).href
  const links = []
  const module = document.createElement('link')
  module.rel = 'modulepreload'; module.href = asset(manifest.entries.browser); links.push(module)
  for (const file of manifest.entries.styles) {
    const style = document.createElement('link')
    style.rel = 'preload'; style.as = 'style'; style.href = asset(file); links.push(style)
  }
  try { for (const link of links) document.head.append(link) }
  catch (error) { for (const link of links) link.remove(); throw error }
  return () => { for (const link of links) link.remove() }
}

export function createBrowserPluginLoader({ registry, document = globalThis.document }) {
  const plugins = new Map()
  let disposal

  function mount({ manifest: input, revision, grants }, config) {
    const manifest = validateManifest(input)
    const { id, entries } = manifest
    if (disposal) throw new Error('Browser plugin loader is closing')
    if (!entries.browser || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
      throw new Error('Invalid installed browser plugin: ' + id)
    }
    if (plugins.has(id)) throw new Error('Browser plugin is already loading or mounted: ' + id)

    const origin = new URL(document.URL).origin
    const asset = file => new URL(pluginAssetPath(id, revision, file), origin).href
    const controller = new AbortController()
    const styles = []
    const record = { controller, styles }
    plugins.set(id, record)
    record.loading = (async () => {
      try {
        for (const file of entries.styles) styles.push(loadStyle(document, asset(file), controller.signal))
        const [module] = await Promise.all([
          import(/* @vite-ignore */ asset(entries.browser)),
          ...styles.map(style => style.ready),
        ])
        controller.signal.throwIfAborted()
        record.unmount = await registry.mount(manifest, module.default, grants, config)
        controller.signal.throwIfAborted()
        for (const style of styles) style.link.media = 'all'
      } catch (error) {
        controller.abort(error)
        try {
          await record.unmount?.()
        } finally {
          for (const style of styles) style.link.remove()
          plugins.delete(id)
        }
        throw error
      }
    })()
    return record.loading
  }

  async function unmount(id) {
    const record = plugins.get(id)
    if (!record) return false
    if (record.disposal) return record.disposal
    record.controller.abort()
    record.disposal = (async () => {
      try {
        await record.loading.catch(() => {})
        if (plugins.get(id) === record) await record.unmount()
      } finally {
        for (const style of record.styles) style.link.remove()
        if (plugins.get(id) === record) plugins.delete(id)
      }
      return true
    })()
    return record.disposal
  }

  function dispose() {
    disposal ??= (async () => {
      const results = await Promise.allSettled([...plugins.keys()].map(id => unmount(id)))
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length) throw new AggregateError(failures, 'Browser plugin disposal failed')
    })()
    return disposal
  }

  return { mount, unmount, dispose }
}
