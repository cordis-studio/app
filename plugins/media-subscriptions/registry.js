const typePattern = /^[a-z][a-z0-9-]{0,47}$/
const fieldPattern = /^[a-z][a-zA-Z0-9]{0,47}$/

function text(value, fallback) {
  if (typeof value === 'string' && value.trim()) return { 'zh-CN': value, en: value }
  if (!value || typeof value !== 'object') return { 'zh-CN': fallback, en: fallback }
  return { 'zh-CN': String(value['zh-CN'] || fallback).slice(0, 100), en: String(value.en || fallback).slice(0, 100) }
}

// Providers are registered by trusted plugins through the versioned Cordis
// service, and disappear as soon as the provider's disposer is called.
export function createMediaSourceRegistry() {
  const adapters = new Map()
  let active = true
  return Object.freeze({
    register(adapter) {
      if (!active || !adapter || !typePattern.test(adapter.type ?? '') || adapters.has(adapter.type) ||
          typeof adapter.search !== 'function' || typeof adapter.prepare !== 'function') throw new TypeError('Invalid media adapter')
      const fields = adapter.fields ?? []
      if (!Array.isArray(fields) || fields.length > 30 || new Set(fields.map(field => field.name)).size !== fields.length ||
          fields.some(field => !fieldPattern.test(field.name ?? '') || !['text', 'url', 'secret'].includes(field.type))) {
        throw new TypeError('Invalid media adapter fields')
      }
      const descriptor = Object.freeze({ type: adapter.type, title: text(adapter.title, adapter.type),
        fields: fields.map(field => ({ name: field.name, type: field.type, label: text(field.label, field.name),
          required: field.required === true, ...(typeof field.placeholder === 'string' && { placeholder: field.placeholder.slice(0, 200) }) })),
        capabilities: { search: true, playback: adapter.capabilities?.playback === true,
          download: adapter.capabilities?.download === true },
      })
      const entry = Object.freeze({ ...adapter, descriptor })
      adapters.set(adapter.type, entry)
      return () => { if (adapters.get(adapter.type) === entry) adapters.delete(adapter.type) }
    },
    get(type) { return active ? adapters.get(type) : undefined },
    list() { return active ? [...adapters.values()].map(adapter => adapter.descriptor) : [] },
    close() { active = false; adapters.clear() },
  })
}
