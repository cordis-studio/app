import { httpResponse } from './host.js'

const themes = new Set(['blue', 'green', 'purple', 'pink', 'gray', 'sand'])
const fonts = new Set(['system', 'sans', 'serif', 'mono'])
const sizes = new Set(['small', 'normal', 'large', 'extra-large'])
const fields = new Set(['theme', 'font', 'fontSize', 'locale', 'hiddenNavigation', 'pinnedNavigation', 'navigationOrder', 'listOpen', 'listWidth', 'tableDensity',
  'fileQuickOrder', 'fileLocationOrder', 'filePinnedOrder', 'filePinnedRegister', 'filePinnedMove'])
const subjectId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const navigationHref = /^#(?:overview|\/app\/plugins\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)$/
const fileOrderPatterns = {
  fileQuickOrder: /^(?:builtin:(?:home|recent|trash|media|gallery)|folder:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/,
  fileLocationOrder: /^(?:host:[a-z0-9][a-z0-9-]{0,63}|remote:[a-z][a-z0-9-]{0,39}:[a-z][a-z0-9-]{0,39})$/,
  filePinnedOrder: /^folder:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
}

export function defaultUserPreferences() {
  return { theme: 'blue', font: 'system', fontSize: 'normal', locale: null, hiddenNavigation: [], pinnedNavigation: [], navigationOrder: [],
    listOpen: true, listWidth: 228, tableDensity: 'standard', fileQuickOrder: [], fileLocationOrder: [], filePinnedOrder: [] }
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
  for (const [key, pattern] of Object.entries(fileOrderPatterns)) {
    const list = patch[key]
    if (list !== undefined && (!Array.isArray(list) || key !== 'filePinnedOrder' && list.length > 200 ||
        list.some(id => typeof id !== 'string' || !pattern.test(id)) || new Set(list).size !== list.length)) {
      throw new TypeError('Invalid file navigation preference')
    }
  }
  if (patch.filePinnedRegister !== undefined && (!Array.isArray(patch.filePinnedRegister) || patch.filePinnedRegister.length > 200 ||
      patch.filePinnedRegister.some(id => typeof id !== 'string' || !fileOrderPatterns.filePinnedOrder.test(id)) ||
      new Set(patch.filePinnedRegister).size !== patch.filePinnedRegister.length)) throw new TypeError('Invalid pinned registration')
  if (patch.filePinnedMove !== undefined) {
    const move = patch.filePinnedMove
    if (!move || typeof move !== 'object' || Array.isArray(move) || Object.keys(move).length !== 3 ||
        !Object.hasOwn(move, 'source') || !Object.hasOwn(move, 'target') || !Object.hasOwn(move, 'after') ||
        typeof move.source !== 'string' || !fileOrderPatterns.filePinnedOrder.test(move.source) ||
        typeof move.target !== 'string' || !fileOrderPatterns.filePinnedOrder.test(move.target) ||
        move.source === move.target || typeof move.after !== 'boolean') throw new TypeError('Invalid pinned move')
  }
  if (patch.filePinnedRegister !== undefined && patch.filePinnedMove !== undefined) throw new TypeError('Invalid pinned operation')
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
    try {
      validatePatch(record)
      if (Object.hasOwn(record, 'filePinnedRegister') || Object.hasOwn(record, 'filePinnedMove')) throw new Error('invalid')
      return record
    }
    catch { throw new Error('Invalid saved preferences') }
  }
  function fileOrders(root, create = false) {
    if (!Object.hasOwn(root, 'fileNavigationOrders')) {
      if (create) root.fileNavigationOrders = {}
      return root.fileNavigationOrders
    }
    if (!root.fileNavigationOrders || typeof root.fileNavigationOrders !== 'object' || Array.isArray(root.fileNavigationOrders)) {
      throw new Error('Invalid saved file navigation preferences')
    }
    return root.fileNavigationOrders
  }
  function resolved(record, savedOrder) {
    const saved = existing(record)
    if (savedOrder !== undefined && (!savedOrder || typeof savedOrder !== 'object' || Array.isArray(savedOrder) ||
        Object.keys(savedOrder).some(key => !Object.hasOwn(fileOrderPatterns, key)))) throw new Error('Invalid saved file navigation preferences')
    try { validatePatch(savedOrder ?? {}) } catch { throw new Error('Invalid saved file navigation preferences') }
    const result = { ...defaultUserPreferences(), ...saved, ...savedOrder }
    // Older reordered layouts described all known destinations. Preserve their
    // visible entries; newly discovered destinations use the current defaults.
    if (!Object.hasOwn(saved, 'pinnedNavigation') && saved.navigationOrder?.length) {
      result.pinnedNavigation = saved.navigationOrder.filter(href => !result.hiddenNavigation.includes(href))
    }
    return result
  }
  function read(id) {
    if (!subjectId.test(id)) throw new TypeError('Invalid subject')
    const root = state.read()
    return resolved(users(root)?.[id], fileOrders(root)?.[id])
  }
  function update(id, patch) {
    if (!subjectId.test(id)) throw new TypeError('Invalid subject')
    validatePatch(patch)
    return state.update(root => {
      const all = users(root, true)
      const previous = existing(all[id])
      const { filePinnedRegister, filePinnedMove, ...preferencePatch } = patch
      const next = { ...resolved(previous, fileOrders(root)?.[id]), ...preferencePatch }
      if (filePinnedRegister) next.filePinnedOrder = [...new Set([...next.filePinnedOrder, ...filePinnedRegister])]
      if (filePinnedMove) {
        const order = [...next.filePinnedOrder], index = order.indexOf(filePinnedMove.source)
        if (index < 0 || !order.includes(filePinnedMove.target)) throw new TypeError('Pinned entry unavailable')
        order.splice(index, 1)
        order.splice(order.indexOf(filePinnedMove.target) + Number(filePinnedMove.after), 0, filePinnedMove.source)
        next.filePinnedOrder = order
      }
      const { fileQuickOrder, fileLocationOrder, filePinnedOrder, ...compatible } = next
      // Keep old hosts able to read `users[id]` when rolling back. Unknown
      // top-level state is ignored by those hosts and survives their writes.
      all[id] = compatible
      if (filePinnedRegister || filePinnedMove || Object.keys(fileOrderPatterns).some(key => Object.hasOwn(patch, key) || Object.hasOwn(previous, key))) {
        fileOrders(root, true)[id] = { fileQuickOrder, fileLocationOrder, filePinnedOrder }
      }
      return next
    })
  }
  return { read, update }
}

export function installUserPreferenceRoutes(host, preferences, origin) {
  function register(method) {
    return host.registerSystemRoute('/v1/system/preferences', {
      public: true, authenticate: 'optional', method,
      ...(method === 'POST' && { body: 'json', maxBodyBytes: 48 * 1024 }),
    }, async (request, { principal, input }) => {
      if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return httpResponse(403, { error: 'forbidden' })
      if (method === 'POST' && (request.headersDistinct.origin?.length !== 1 || request.headers.origin !== origin)) {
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
