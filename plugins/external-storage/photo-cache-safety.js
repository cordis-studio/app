import { randomBytes } from 'node:crypto'

const randomId = bytes => randomBytes(bytes).toString('base64url')
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value)
const isDigest = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const conflict = () => Object.assign(new Error('photo_cache_context_changed'), { code: 'photo_cache_context_changed' })
const valid = journal => plain(journal) && journal.version === 1 && isId(journal.generation) &&
  isDigest(journal.secret) && Buffer.from(journal.secret, 'base64url').length === 32 &&
  Buffer.from(journal.secret, 'base64url').toString('base64url') === journal.secret &&
  plain(journal.active) && Object.keys(journal.active).length <= 128 &&
  Object.entries(journal.active).every(([id, value]) => isId(id) && value === true) &&
  plain(journal.records) && Object.keys(journal.records).length <= 128

// This journal lives in the existing encrypted plugin state, but its fence,
// generation, key and failures are independent of the cloud-cache journal.
export function openPhotoCacheSafety(store, cloudSafety) {
  if (!cloudSafety || typeof cloudSafety.epochFrom !== 'function') throw new Error('photo_cache_unavailable')
  const run = randomId(16)
  let writable = true, closed = false
  const started = store.update(root => {
    let journal = root.photoCacheJournal
    if (journal === undefined) journal = root.photoCacheJournal = {
      version: 1, generation: randomId(16), secret: randomId(32), active: {}, records: {},
    }
    else if (!valid(journal)) throw new Error('invalid_photo_cache_journal')
    // A surviving marker might be an active peer or a failed prior run. Fence
    // both without changing the existing cloud generation or quota state.
    if (Object.keys(journal.active).length) {
      journal.generation = randomId(16); journal.secret = randomId(32); journal.records = {}; journal.active = {}
    }
    journal.active[run] = true
    return { generation: journal.generation, secret: journal.secret }
  })
  function get(root) {
    const journal = root.photoCacheJournal
    if (closed || !writable || !valid(journal) || journal.generation !== started.generation ||
        journal.secret !== started.secret || journal.active[run] !== true) throw conflict()
    return journal
  }
  function recordOf(journal, id) {
    if (!isDigest(id)) throw new Error('invalid_photo_cache_record')
    if (!Object.hasOwn(journal.records, id) && Object.keys(journal.records).length >= 128) throw new Error('photo_cache_records_full')
    const record = journal.records[id] ?? { revision: 0, blocked: false, invalidated: [] }
    if (!plain(record) || !Number.isSafeInteger(record.revision) || record.revision < 0 || typeof record.blocked !== 'boolean' ||
        !Array.isArray(record.invalidated) || record.invalidated.length > 256 || record.invalidated.some(item =>
          !plain(item) || !isDigest(item.cacheId) || !isDigest(item.cacheVersion))) throw new Error('invalid_photo_cache_record')
    return record
  }
  function project(root, sourceId, id) {
    const journal = get(root), record = recordOf(journal, id)
    return { epoch: [cloudSafety.epochFrom(root, sourceId), journal.generation], record }
  }
  function read(sourceId, id) {
    try { return project(store.read(), sourceId, id) }
    catch (error) { writable = false; throw error }
  }
  function update(sourceId, id, expectedEpoch, expectedRevision, mutate) {
    if (closed || !writable) throw conflict()
    let callbackError
    try {
      return store.update(root => {
        try {
          const snapshot = project(root, sourceId, id)
          if (JSON.stringify(snapshot.epoch) !== JSON.stringify(expectedEpoch) ||
              expectedRevision !== undefined && snapshot.record.revision !== expectedRevision) throw conflict()
          const next = mutate(root, snapshot.record)
          root.photoCacheJournal.records[id] = next
          recordOf(root.photoCacheJournal, id)
          return true
        } catch (error) { callbackError = error; throw error }
      })
    } catch (error) {
      if (error !== callbackError || error?.code !== 'photo_cache_context_changed') writable = false
      throw error
    }
  }
  return Object.freeze({ secret: started.secret, read, update,
    close() {
      if (closed) return
      closed = true
      if (!writable) return
      try { store.update(root => {
        const journal = root.photoCacheJournal
        if (valid(journal) && journal.generation === started.generation && journal.active[run] === true) delete journal.active[run]
      }) } catch { /* A remaining marker rotates only the photo key on restart. */ }
    },
  })
}
