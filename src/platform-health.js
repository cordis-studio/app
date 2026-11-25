import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeHealthConfig, sampleService } from './health-probes.js'

export const healthDefaults = Object.freeze({
  localEnabled: false, localLabel: 'Local service', localPort: 11434, localPath: '/', intervalSeconds: 30,
})
const fields = Object.keys(healthDefaults)

function settings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(value, key))) {
    throw new TypeError('Invalid health settings')
  }
  normalizeHealthConfig(value)
  return { ...value }
}

// Existing plugin settings are read once and retained in the core's encrypted
// state. The old package and its record are never removed by this migration.
export async function createPlatformHealth({ dataDirectory, state, configured, sample = sampleService }) {
  let legacy
  try {
    legacy = JSON.parse(await readFile(join(dataDirectory, 'plugin-manager', 'service-health', 'installed.json'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('CordisS could not read previous service health settings')
  }
  const existing = state.read()
  if (existing.version === undefined) {
    let value = { ...healthDefaults }, services = [], revision = 0
    try {
      const supplied = configured && typeof configured === 'object' ? configured : {}
      value = settings({ ...healthDefaults, ...Object.fromEntries(fields.filter(key => Object.hasOwn(supplied, key))
        .map(key => [key, supplied[key]])), ...legacy?.settings })
      services = supplied.services ?? legacy?.config?.services ?? []
      normalizeHealthConfig({ ...value, services })
      if (Number.isSafeInteger(legacy?.settingsRevision) && legacy.settingsRevision >= 0) revision = legacy.settingsRevision
    } catch {
      console.error('CordisS preserved invalid previous service health settings without applying them')
      value = { ...healthDefaults }; services = []; revision = 0
    }
    state.update(root => { if (root.version === undefined) Object.assign(root, { version: 1, value, services, revision }) })
  }

  const lifetime = new AbortController()
  const cache = new Map()
  function configuration() {
    const current = state.read()
    if (current.version !== 1 || !Number.isSafeInteger(current.revision) || current.revision < 0 || !Array.isArray(current.services)) {
      throw new Error('Invalid stored service health state')
    }
    const value = settings(current.value)
    return { value, services: current.services, revision: current.revision,
      normalized: normalizeHealthConfig({ ...value, services: current.services }) }
  }
  function check(target, intervalSeconds) {
    const key = JSON.stringify(target)
    const now = performance.now()
    const previous = cache.get(key)
    if (previous && (previous.running || now - previous.at < intervalSeconds * 1000)) return previous.result
    const entry = { at: now, running: true }
    entry.result = sample(target, lifetime.signal).finally(() => { entry.running = false })
    cache.set(key, entry)
    return entry.result
  }
  function collect() {
    if (lifetime.signal.aborted) return
    try {
      const { normalized } = configuration()
      void Promise.allSettled(normalized.targets.map(target => check(target, normalized.intervalSeconds)))
    } catch { /* Keep the last good readings until configuration is repaired. */ }
  }
  const timer = setInterval(collect, 5_000)
  timer.unref()
  collect()

  return Object.freeze({
    async status(principal) {
      const { normalized } = configuration()
      const targets = normalized.targets.filter(target => !target.subjects || target.subjects.includes(principal.id))
      return { services: await Promise.all(targets.map(target => check(target, normalized.intervalSeconds))),
        intervalSeconds: normalized.intervalSeconds }
    },
    settings() {
      const { value, revision } = configuration()
      return { value, revision }
    },
    update(value, revision) {
      const next = settings(value)
      if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError('Invalid revision')
      return state.update(root => {
        if (root.version !== 1 || root.revision !== revision || root.revision === Number.MAX_SAFE_INTEGER) {
          return null
        }
        normalizeHealthConfig({ ...next, services: root.services })
        root.value = next
        root.revision++
        cache.clear()
        return { value: next, revision: root.revision }
      })
    },
    close() { clearInterval(timer); lifetime.abort(); cache.clear() },
  })
}
