import { randomBytes } from 'node:crypto'

const randomId = () => randomBytes(16).toString('base64url')
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
const valid = journal => plain(journal) && journal.version === 1 && typeof journal.generation === 'string' &&
  plain(journal.active) && plain(journal.sources) && Object.keys(journal.active).length <= 128 && Object.keys(journal.sources).length <= 128

// Encrypted plugin state uses an immediate SQLite transaction across processes.
// A stale instance cannot issue or publish cache material after a generation changes.
export function openCacheSafety(store) {
  const run = randomId()
  let writable = true, closed = false
  const started = store.update(root => {
    let journal = root.externalCacheSafety
    const existed = journal !== undefined
    if (journal === undefined) journal = root.externalCacheSafety = { version: 1, generation: randomId(), active: {}, sources: {} }
    else if (!valid(journal)) throw new Error('invalid_external_cache_safety')
    const active = Object.keys(journal.active), mayRestore = existed && active.length === 0 && root.externalCacheInitialized === true
    if (active.length) {
      journal.generation = randomId()
      root.quotaCache = {}
    }
    // Unknown prior instances are never assumed dead; compact their markers
    // into one permanent fence rather than exhausting plugin state.
    if (active.length >= 128) journal.active = { unverified: true }
    journal.active[run] = true
    root.externalCacheInitialized = true
    return { generation: journal.generation, mayRestore }
  })
  const fail = () => { throw Object.assign(new Error('cache_context_changed'), { code: 'cache_context_changed', status: 409 }) }
  const fenced = () => { throw Object.assign(new Error('cache_instance_fenced'), { code: 'cache_instance_fenced', status: 409 }) }
  function get(root, source) {
    const journal = root.externalCacheSafety
    if (closed || !writable || !valid(journal) || journal.generation !== started.generation || journal.active[run] !== true) return fenced()
    return [journal.generation, journal.sources[source]?.epoch ?? '']
  }
  function transaction(fn) {
    if (closed || !writable) return fail()
    let callbackError
    try { return store.update(root => {
      try { return fn(root) } catch (error) { callbackError = error; throw error }
    }) } catch (error) {
      if (error !== callbackError || error?.code === 'cache_instance_fenced') writable = false
      throw error
    }
  }
  function read(source, project) {
    try { const root = store.read(), epoch = get(root, source); return project(root, epoch) }
    catch (error) { writable = false; throw error }
  }
  function rotate(root, source, denied) {
    const journal = root.externalCacheSafety
    if (!Object.hasOwn(journal.sources, source) && Object.keys(journal.sources).length >= 128) {
      journal.generation = randomId(); journal.sources = {}; root.quotaCache = {}
    }
    journal.sources[source] = { epoch: randomId(), denied: Boolean(denied) }
  }
  return {
    mayRestore: started.mayRestore,
    failClosed() { writable = false },
    read,
    epoch(source) { return read(source, (_root, epoch) => epoch) },
    // Read the shared epoch from an already-open plugin-state transaction.
    // This does not mutate or fence the cloud cache when a photo operation fails.
    epochFrom(root, source) { return get(root, source) },
    denied(source) { return read(source, root => root.externalCacheSafety.sources[source]?.denied === true) },
    update(source, expected, mutate) { return transaction(root => {
      if (JSON.stringify(get(root, source)) !== JSON.stringify(expected)) return fail()
      return mutate(root)
    }) },
    mutate(mutate) { return transaction(root => { get(root, ''); return mutate(root) }) },
    updateAndInvalidate(source, expected, mutate, denied = false, shouldRotate = () => true) {
      const result = transaction(root => {
        if (JSON.stringify(get(root, source)) !== JSON.stringify(expected)) return fail()
        const value = mutate(root)
        if (shouldRotate(value)) rotate(root, source, denied)
        return { value, generation: root.externalCacheSafety.generation }
      })
      started.generation = result.generation
      return result.value
    },
    invalidate(source, mutate = () => {}, denied = false) {
      const result = transaction(root => {
        get(root, source)
        rotate(root, source, denied)
        return { value: mutate(root), generation: root.externalCacheSafety.generation }
      })
      started.generation = result.generation
      return result.value
    },
    close() {
      if (closed) return
      closed = true
      if (!writable) return
      try { store.update(root => {
        const journal = root.externalCacheSafety
        if (valid(journal)) delete journal.active[run]
      }) } catch { /* An uncleared run forces a new generation on the next start. */ }
    },
  }
}
