export const supportedLocales = Object.freeze(['zh-CN', 'en'])
export const localeStorageKey = 'cordiss.locale'

const defaultLocale = supportedLocales[0]
const placeholder = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g

function normalizeLocale(value) {
  if (typeof value !== 'string') return undefined
  try {
    const { language } = new Intl.Locale(value.trim().replaceAll('_', '-'))
    if (language === 'zh') return 'zh-CN'
    if (language === 'en') return 'en'
  } catch {
    // Invalid locale tags are treated as unsupported.
  }
}

function interpolate(message, values) {
  if (values == null) return message
  return message.replace(placeholder, (token, name) => {
    const value = Object.getOwnPropertyDescriptor(values, name)?.value
    return ['string', 'number', 'bigint', 'boolean'].includes(typeof value) ? String(value) : token
  })
}

function copyCatalogs(catalogs) {
  if (typeof catalogs !== 'object' || catalogs === null || Array.isArray(catalogs)) {
    throw new TypeError('Expected locale catalogs')
  }
  const messages = new Map()
  for (const locale of supportedLocales) {
    if (!Object.hasOwn(catalogs, locale)) continue
    const catalog = catalogs[locale]
    if (typeof catalog !== 'object' || catalog === null || Array.isArray(catalog)) {
      throw new TypeError(`Invalid message catalog for ${locale}`)
    }
    const entries = Object.entries(catalog)
    for (const [key, message] of entries) {
      if (!key.trim() || typeof message !== 'string') throw new TypeError(`Invalid message for ${locale}: ${key}`)
    }
    messages.set(locale, new Map(entries))
  }
  return messages
}

export function normalizeLabel(label) {
  if (typeof label === 'string' && label.trim()) return label
  if (label && Object.hasOwn(label, 'key') && Object.hasOwn(label, 'fallback')) {
    const { key, fallback } = label
    if (typeof key === 'string' && key.trim() && typeof fallback === 'string' && fallback.trim()) {
      return Object.freeze({ key, fallback })
    }
  }
  throw new TypeError('Expected a contribution label')
}

export function localizeLabel(scope, label) {
  if (typeof label === 'string') return label
  return scope?.t(label.key, undefined, label.fallback) ?? label.fallback
}

export function createLocaleStore({
  locale: initialLocale,
  fallbackLocale: requestedFallback,
  preferredLocales = [],
  storage,
  storageKey = localeStorageKey,
  onError = error => console.error(error),
} = {}) {
  const fallbackLocale = normalizeLocale(requestedFallback) ?? defaultLocale
  const scopes = new Map()
  const listeners = new Set()
  let storedLocale
  try {
    storedLocale = storage?.getItem(storageKey)
  } catch {
    // The language preference remains available in memory.
  }
  let locale = normalizeLocale(storedLocale) ?? normalizeLocale(initialLocale) ??
    preferredLocales.map(normalizeLocale).find(Boolean) ?? fallbackLocale

  const getSnapshot = () => locale

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('Expected a locale listener')
    const notify = () => listener()
    listeners.add(notify)
    return () => { listeners.delete(notify) }
  }

  function setLocale(value) {
    const next = normalizeLocale(value)
    if (!next) return
    const changed = next !== locale
    locale = next
    try {
      storage?.setItem(storageKey, next)
    } catch {
      // Switching works in this session when storage is restricted.
    }
    if (!changed) return
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue
      try {
        listener()
      } catch (error) {
        try {
          onError(error)
        } catch {
          // A listener failure cannot interrupt the remaining subscribers.
        }
      }
    }
  }

  function mountScope(id, catalogs = {}) {
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('Expected a locale scope ID')
    if (scopes.has(id)) throw new Error(`Locale scope already mounted: ${id}`)
    const messages = copyCatalogs(catalogs)
    const cleanups = new Set()
    let active = true
    const scope = Object.freeze({
      getSnapshot,
      subscribe(listener) {
        if (!active) return () => {}
        const unsubscribe = subscribe(listener)
        const cleanup = () => {
          unsubscribe()
          cleanups.delete(cleanup)
        }
        cleanups.add(cleanup)
        return cleanup
      },
      t(key, values, fallback) {
        const message = messages.get(locale)?.get(key) ?? messages.get(fallbackLocale)?.get(key) ?? fallback ?? key
        return interpolate(message, values)
      },
      formatNumber(value, options) {
        return new Intl.NumberFormat(locale, options).format(value)
      },
      formatDateTime(value, options) {
        return new Intl.DateTimeFormat(locale, options).format(value)
      },
      formatRelativeTime(value, unit, options) {
        return new Intl.RelativeTimeFormat(locale, options).format(value, unit)
      },
    })
    scopes.set(id, scope)
    return {
      scope,
      dispose() {
        if (!active) return
        active = false
        scopes.delete(id)
        messages.clear()
        for (const cleanup of cleanups) cleanup()
      },
    }
  }

  return Object.freeze({ getSnapshot, setLocale, subscribe, mountScope, getScope: id => scopes.get(id) })
}
