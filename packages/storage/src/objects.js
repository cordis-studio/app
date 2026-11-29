import { randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { authorize, ServiceError } from './access.js'
import { isObjectId } from './local-storage-driver.js'

export const maxObjectBytes = 2 * 1024 * 1024
const removalBatchLimit = 8192
const globalTransactionLimit = 128
const ownerTransactionLimit = 8
const transactionIdleTime = 30 * 60 * 1000

export function isLogicalObjectId(id, allowRoot = false) {
  return (allowRoot && id === 'root') ||
    (typeof id === 'string' && id.length === 64 && /^[0-9a-f]+$/.test(id))
}

export function objectKey(scope, owner, id) {
  return JSON.stringify([scope, owner, id])
}

function requireId(id, allowRoot) {
  if (!isLogicalObjectId(id, allowRoot)) throw new ServiceError('invalid_input')
}

function sizeOf(data) {
  if (!(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > maxObjectBytes) {
    throw new ServiceError('invalid_input')
  }
  return data.byteLength
}

function removeIds(remove) {
  if (!Array.isArray(remove) || remove.length > removalBatchLimit) throw new ServiceError('invalid_input')
  const ids = new Set()
  for (const id of remove) {
    requireId(id)
    if (ids.has(id)) throw new ServiceError('invalid_input')
    ids.add(id)
  }
  return ids
}

async function discardBlobs(blobIds, discard) {
  const ids = [...blobIds]
  for (let offset = 0; offset < ids.length; offset += 32) {
    await Promise.all(ids.slice(offset, offset + 32).map(id => discard(id)))
  }
}

async function readObject(driver, object) {
  const data = new Uint8Array(object.size)
  const { stream, done } = await driver.readBlob(object.blobId, object.size)
  let offset = 0
  try {
    for await (const chunk of stream) {
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > data.byteLength - offset) {
        throw new ServiceError('io_error')
      }
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
    if (offset !== data.byteLength) throw new ServiceError('io_error')
    return { version: object.version, data }
  } finally {
    stream.destroy()
    await done
  }
}

// The host calls every operation and both maintenance hooks under the same
// storage mutex. Each object is small and buffered before writing to disk.
export function createObjectOperations({
  driver, perform, readObjects, persistObjects, checkCapacity, verifyCommitPermission, signal: lifetime,
}) {
  const transactions = new Map()

  function getTransaction(token, scope, owner) {
    requireId(token)
    const record = transactions.get(token)
    if (record?.scope !== scope || record.owner !== owner) return null
    return record
  }

  function requireTransaction(token, scope, owner) {
    const record = getTransaction(token, scope, owner)
    if (!record) throw new ServiceError('not_found')
    return record
  }

  function checkPartitionCapacity(scope, owner, size) {
    checkCapacity(scope, size)
    if (scope !== owner) checkCapacity(owner, size)
  }

  async function discardTransaction(record) {
    await discardBlobs([...record.staged.values()].map(item => item.blobId), id => driver.discardUncommitted(id))
    transactions.delete(record.token)
  }

  async function prune() {
    const cutoff = performance.now() - transactionIdleTime
    for (const record of transactions.values()) {
      if (record.touchedAt <= cutoff) await discardTransaction(record)
    }
  }

  function createTransaction(scope, owner) {
    if (transactions.size >= globalTransactionLimit) throw new ServiceError('quota_exceeded')
    let owned = 0
    for (const record of transactions.values()) {
      if (record.owner === owner) owned += 1
    }
    if (owned >= ownerTransactionLimit) throw new ServiceError('quota_exceeded')
    const token = randomBytes(32).toString('hex')
    transactions.set(token, {
      token, scope, owner, touchedAt: performance.now(), bytes: 0, staged: new Map(), removals: new Set(),
    })
    return token
  }

  async function stageObject(scope, owner, options, signal) {
    const { transaction, id, data } = options ?? {}
    const record = requireTransaction(transaction, scope, owner)
    requireId(id)
    const size = sizeOf(data)
    if (record.staged.has(id) || record.removals.has(id) || readObjects().has(objectKey(scope, owner, id))) {
      throw new ServiceError('conflict')
    }
    checkPartitionCapacity(scope, owner, size)

    const blobId = randomUUID()
    try {
      await driver.stage(blobId, Readable.from([Buffer.from(data)]), size, signal)
      if (signal.aborted) throw new ServiceError('aborted')
    } catch (error) {
      await driver.discardUncommitted(blobId)
      throw error
    }
    record.staged.set(id, { scope, owner, id, size, blobId, version: randomUUID() })
    record.bytes += size
    record.touchedAt = performance.now()
  }

  function stageRemovals(scope, owner, options) {
    const { transaction, remove } = options ?? {}
    const record = requireTransaction(transaction, scope, owner)
    const removals = removeIds(remove)
    if (!removals.size) throw new ServiceError('invalid_input')
    for (const id of removals) {
      if (record.staged.has(id)) throw new ServiceError('conflict')
    }
    const objects = readObjects()
    for (const id of removals) {
      // Existing objects already count against this owner's quota. Ignore
      // missing IDs so callers cannot reserve arbitrary memory for removals.
      if (objects.has(objectKey(scope, owner, id))) record.removals.add(id)
    }
    record.touchedAt = performance.now()
  }

  async function commitTransaction(principal, scope, owner, options, signal, refreshPrincipal) {
    const { transaction, id, expected, data, remove = [] } = options ?? {}
    const record = requireTransaction(transaction, scope, owner)
    requireId(id, true)
    if (expected !== null && !isObjectId(expected)) throw new ServiceError('invalid_input')
    const size = sizeOf(data)
    const removals = removeIds(remove)
    for (const removed of record.removals) removals.add(removed)
    if (removals.size) authorize(principal, scope, 'storage:delete')
    if (removals.has(id)) throw new ServiceError('invalid_input')
    if (record.staged.has(id)) throw new ServiceError('conflict')

    const objects = readObjects()
    const headKey = objectKey(scope, owner, id)
    const current = objects.get(headKey)
    if ((current?.version ?? null) !== expected) throw new ServiceError('conflict')

    const next = new Map(objects)
    for (const staged of record.staged.values()) {
      const key = objectKey(scope, owner, staged.id)
      if (objects.has(key) || removals.has(staged.id)) throw new ServiceError('conflict')
      next.set(key, staged)
    }
    checkPartitionCapacity(scope, owner, size)

    const superseded = new Set()
    if (current) superseded.add(current.blobId)
    for (const removed of removals) {
      const key = objectKey(scope, owner, removed)
      const existing = objects.get(key)
      if (existing) superseded.add(existing.blobId)
      next.delete(key)
    }
    const head = { scope, owner, id, size, blobId: randomUUID(), version: randomUUID() }
    next.set(headKey, head)
    let visible = false
    try {
      await driver.stage(head.blobId, Readable.from([Buffer.from(data)]), size, signal)
      for (const staged of record.staged.values()) {
        if (signal.aborted) throw new ServiceError('aborted')
        await driver.publish(staged.blobId)
      }
      await driver.publish(head.blobId)
      if (refreshPrincipal) {
        await verifyCommitPermission(refreshPrincipal, principal, scope, signal, removals.size > 0)
      }
      if (signal.aborted) throw new ServiceError('aborted')
      const durable = await persistObjects(next)
      visible = true
      transactions.delete(transaction)
      if (!durable) throw new ServiceError('unavailable')
      await discardBlobs(superseded, id => driver.discardBlob(id))
      return head.version
    } finally {
      if (!visible) {
        await driver.discardUncommitted(head.blobId)
        await discardTransaction(record)
      }
    }
  }

  function open(principal, namespace, { signal, refreshPrincipal } = {}) {
    if ((signal !== undefined && !(signal instanceof AbortSignal)) ||
        (refreshPrincipal !== undefined && typeof refreshPrincipal !== 'function')) {
      throw new ServiceError('invalid_input')
    }
    const active = signal ? AbortSignal.any([signal, lifetime]) : lifetime
    function dispatch(capability, operation) {
      const owner = principal && `${principal.kind}:${principal.id}`
      return perform(principal, namespace, capability, scope => {
        if (active.aborted) throw new ServiceError('aborted')
        return operation(scope, owner)
      })
    }

    return Object.freeze({
      get(id) {
        return dispatch('storage:read', (scope, owner) => {
          requireId(id, true)
          const object = readObjects().get(objectKey(scope, owner, id))
          return object ? readObject(driver, object) : null
        })
      },
      begin() {
        return dispatch('storage:write', createTransaction)
      },
      stage(options) {
        return dispatch('storage:write', (scope, owner) => stageObject(scope, owner, options, active))
      },
      stageRemove(options) {
        return dispatch('storage:delete', (scope, owner) => stageRemovals(scope, owner, options))
      },
      commit(options) {
        return dispatch('storage:write', (scope, owner) =>
          commitTransaction(principal, scope, owner, options, active, refreshPrincipal),
        )
      },
      abort(transaction) {
        return dispatch('storage:write', async (scope, owner) => {
          const record = getTransaction(transaction, scope, owner)
          if (record) await discardTransaction(record)
        })
      },
    })
  }

  return {
    open,
    prune,
    reservedBytes(scope) {
      let bytes = 0
      for (const record of transactions.values()) {
        if (record.scope === scope || record.owner === scope) bytes += record.bytes
      }
      return bytes
    },
    async clear() {
      for (const record of transactions.values()) await discardTransaction(record)
    },
  }
}
