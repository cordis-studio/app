import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { MAX_OBJECT_BYTES, ROOT_ID, isObjectId } from './protocol.js'
import { VaultStoreError } from './server.js'

function requireCapacity(condition) {
  if (!condition) throw new VaultStoreError('capacity')
}

function requireCommit(condition) {
  if (!condition) throw new VaultStoreError('conflict')
}

function createOwner() {
  return {
    objects: new Map(),
    transactions: new Map(),
    committedBytes: 0,
    stagedBytes: 0,
    stagedObjects: 0,
  }
}

function checkData(data) {
  if (!(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > MAX_OBJECT_BYTES) {
    throw new VaultStoreError('unavailable')
  }
}

/**
 * Ephemeral storage v1 implementation for local fixtures. The configured limits are per owner.
 * Every operation runs synchronously so optimistic concurrency checks and writes share one turn.
 */
export function createMemoryVaultStorage({
  quotaBytes = 128 * 1024 * 1024,
  maxObjects = 8192,
  maxTransactions = 8,
  transactionTtlMs = 15 * 60_000,
  now = Date.now,
} = {}) {
  if (![quotaBytes, maxObjects, maxTransactions, transactionTtlMs]
    .every(value => Number.isSafeInteger(value) && value > 0) || typeof now !== 'function') {
    throw new RangeError('Invalid synthetic vault storage limits')
  }

  const owners = new Map()
  let closed = false

  function drop(owner, id) {
    const transaction = owner.transactions.get(id)
    if (!transaction) return
    owner.transactions.delete(id)
    owner.stagedBytes -= transaction.bytes
    owner.stagedObjects -= transaction.objects.size
  }

  function prune(ownerId, owner, at) {
    for (const [id, transaction] of owner.transactions) {
      if (transaction.expiresAt <= at) drop(owner, id)
    }
    if (!owner.objects.size && !owner.transactions.size) owners.delete(ownerId)
  }

  const timer = setInterval(() => {
    const at = now()
    for (const [ownerId, owner] of owners) prune(ownerId, owner, at)
  }, Math.min(transactionTtlMs, 60_000))
  timer.unref()

  function open({ ownerId, principal, signal }) {
    if (closed || signal?.aborted) throw new VaultStoreError('unavailable')
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' || principal.id !== ownerId ||
        typeof ownerId !== 'string' || ownerId.length === 0) {
      throw new VaultStoreError('forbidden')
    }

    function current() {
      if (closed || signal?.aborted) throw new VaultStoreError('unavailable')
      const owner = owners.get(ownerId)
      if (owner) {
        prune(ownerId, owner, now())
        return owners.get(ownerId)
      }
    }

    function get(id) {
      const object = current()?.objects.get(id)
      return object ? { version: object.version, data: Buffer.from(object.data) } : null
    }

    function begin() {
      const owner = current() ?? createOwner()
      requireCapacity(owner.transactions.size < maxTransactions)
      const id = randomBytes(32).toString('hex')
      owner.transactions.set(id, { objects: new Map(), bytes: 0, expiresAt: now() + transactionTtlMs })
      owners.set(ownerId, owner)
      return id
    }

    function stage({ transaction, id, data }) {
      const owner = current()
      const upload = owner?.transactions.get(transaction)
      requireCommit(upload && isObjectId(id) && !owner.objects.has(id))
      checkData(data)

      const staged = upload.objects.get(id)
      if (staged) {
        requireCommit(staged.equals(data))
      } else {
        requireCapacity(owner.committedBytes + owner.stagedBytes + data.byteLength <= quotaBytes)
        requireCapacity(owner.objects.size + owner.stagedObjects < maxObjects)
        upload.objects.set(id, Buffer.from(data))
        upload.bytes += data.byteLength
        owner.stagedBytes += data.byteLength
        owner.stagedObjects += 1
      }
      upload.expiresAt = now() + transactionTtlMs
    }

    function commit({ transaction, id, expected, data, remove = [] }) {
      const owner = current()
      const upload = owner?.transactions.get(transaction)
      requireCommit(upload && (id === ROOT_ID || isObjectId(id)))
      const previous = owner.objects.get(id)
      requireCommit((previous?.version ?? null) === expected)
      checkData(data)

      let removedBytes = 0
      requireCommit(new Set(remove).size === remove.length)
      for (const address of remove) {
        const object = owner.objects.get(address)
        requireCommit(object && isObjectId(address) && address !== id)
        removedBytes += object.data.byteLength
      }
      for (const address of upload.objects.keys()) {
        requireCommit(address !== id && !owner.objects.has(address))
      }

      const replacedBytes = previous?.data.byteLength ?? 0
      const nextBytes = owner.committedBytes + owner.stagedBytes + data.byteLength - replacedBytes - removedBytes
      const nextObjects = owner.objects.size + owner.stagedObjects + (previous ? 0 : 1) - remove.length
      requireCapacity(nextBytes <= quotaBytes && nextObjects <= maxObjects)

      // Construct all new records before publishing anything. No asynchronous work after validation.
      const version = randomBytes(16).toString('hex')
      const head = { version, data: Buffer.from(data) }
      const newObjects = new Map()
      for (const [address, bytes] of upload.objects) {
        newObjects.set(address, { version: randomBytes(16).toString('hex'), data: bytes })
      }

      for (const address of remove) owner.objects.delete(address)
      for (const [address, record] of newObjects) owner.objects.set(address, record)
      owner.objects.set(id, head)
      owner.committedBytes += upload.bytes + data.byteLength - replacedBytes - removedBytes
      drop(owner, transaction)
      return version
    }

    function abort(transaction) {
      const owner = current()
      if (!owner) return
      drop(owner, transaction)
      if (!owner.objects.size && !owner.transactions.size) owners.delete(ownerId)
    }

    return { get, begin, stage, commit, abort }
  }

  return {
    version: 1,
    open,
    close() {
      closed = true
      clearInterval(timer)
      owners.clear()
    },
  }
}
