import { httpResponse } from './host.js'

const themes = new Set(['blue', 'green', 'purple', 'pink', 'gray', 'sand'])
const fonts = new Set(['system', 'sans', 'serif', 'mono'])
const sizes = new Set(['small', 'normal', 'large', 'extra-large'])
const fields = new Set(['theme', 'font', 'fontSize', 'locale', 'hiddenNavigation', 'pinnedNavigation', 'navigationOrder', 'listOpen', 'listWidth', 'tableDensity'])
const subjectId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const navigationHref = /^#(?:overview|\/app\/plugins\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)$/

export function defaultUserPreferences() {
  return { theme: 'blue', font: 'system', fontSize: 'normal', locale: null, hiddenNavigation: [], pinnedNavigation: [], navigationOrder: [],
    listOpen: true, listWidth: 228, tableDensity: 'standard' }
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.keys(patch).some(key => !fields.has(key))) throw new TypeError('Invalid preferences')
  if (patch.theme !== undefined && !themes.has(patch.theme) ||
      patch.font !== undefined && !fonts.has(patch.font) ||
      patch.fontSize !== undefined && !sizes.has(patch.fontSize) ||
      patch.tableDensity !== undefined && !['standard', 'compact'].includes(patch.tableDensity) ||
      patch.locale !== undefined && patch.locale !== null && !['zh-CN', 'en'].includes(patch.locale)) throw new TypeError('Invalid appearance')
  if (patch.listOpen !== undefined && typeof patch.listOpen !== 'boolean' ||
      patch.listWidth !== undefined && (!Number.isInteger(patch.listWidth) || patch.listWidth < 176 || patch.listWidth > 360)) {
    throw new TypeError('Invalid list layout')
  }
  for (const key of ['hiddenNavigation', 'pinnedNavigation', 'navigationOrder']) {
    const list = patch[key]
    if (list !== undefined && (!Array.isArray(list) || list.length > 200 ||
        list.some(href => typeof href !== 'string' || href.length > 160 || !navigationHref.test(href)) ||
        new Set(list).size !== list.length)) throw new TypeError('Invalid navigation preference')
  }
}

export function createUserPreferences(state) {
  function users(root, create = false) {
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('Invalid saved preferences')
    if (!Object.hasOwn(root, 'users')) {
      if (create) root.users = {}
      return root.users
    }
    if (!root.users || typeof root.users !== 'object' || Array.isArray(root.users)) throw new Error('Invalid saved preferences')
    return root.users
  }
  function existing(record) {
    if (record === undefined) return {}
    try { validatePatch(record); return record }
    catch { throw new Error('Invalid saved preferences') }
  }
  function resolved(record) {
    const saved = existing(record)
    const result = { ...defaultUserPreferences(), ...saved }
    // Older reordered layouts described all known destinations. Preserve their
    // visible entries; newly discovered destinations use the current defaults.
    if (!Object.hasOwn(saved, 'pinnedNavigation') && saved.navigationOrder?.length) {
      result.pinnedNavigation = saved.navigationOrder.filter(href => !result.hiddenNavigation.includes(href))
    }
    return result
  }
  function read(id) {
    if (!subjectId.test(id)) throw new TypeError('Invalid subject')
    const saved = users(state.read())?.[id]
    return resolved(saved)
  }
  function update(id, patch) {
    if (!subjectId.test(id)) throw new TypeError('Invalid subject')
    validatePatch(patch)
    return state.update(root => {
      const all = users(root, true)
      const previous = existing(all[id])
      const next = { ...resolved(previous), ...patch }
      all[id] = next
      return next
    })
  }
  return { read, update }
}

export function installUserPreferenceRoutes(host, preferences) {
  function register(method) {
    return host.registerSystemRoute('/v1/system/preferences', {
      public: true, authenticate: 'optional', method,
      ...(method === 'POST' && { body: 'json', maxBodyBytes: 48 * 1024 }),
    }, async (request, { principal, input, trustedOrigin }) => {
      if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return httpResponse(403, { error: 'forbidden' })
      if (method === 'POST' && (!trustedOrigin || request.headersDistinct?.origin?.length !== 1 || request.headers.origin !== trustedOrigin)) {
        return httpResponse(403, { error: 'forbidden' })
      }
      const refresh = host.context.get('platformRefreshPrincipal', false)
      const current = typeof refresh === 'function' ? await refresh(principal) : null
      if (!current || current.id !== principal.id || current.kind !== 'user' || current.credential?.kind !== 'session') {
        return httpResponse(403, { error: 'forbidden' })
      }
      try {
        if (method === 'GET') return { subjectId: current.id, preferences: preferences.read(current.id) }
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
            input.subjectId !== current.id || !Object.hasOwn(input, 'patch')) return httpResponse(403, { error: 'forbidden' })
        return { subjectId: current.id, preferences: preferences.update(current.id, input.patch) }
      } catch (error) {
        return httpResponse(error instanceof TypeError ? 400 : 503, { error: error instanceof TypeError ? 'invalid_input' : 'unavailable' })
      }
    })
  }
  const get = register('GET')
  const post = register('POST')
  return () => { post(); get() }
}
