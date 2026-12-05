import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { Readable } from 'node:stream'
import { authorize, isIdentifier, ServiceError, validateNamespace } from './access.js'
import { isObjectId, openLocalStorage } from './local-storage-driver.js'
import { createObjectOperations, isLogicalObjectId, maxObjectBytes, objectKey } from './objects.js'

const forbiddenName = /[\/\\\p{Cc}\p{Cs}]/u
const maxSelectedEntries = 100
const maxCopiedEntries = 1_000
const maxTreeEntries = 1_500
const maxTreeDepth = 64
const maxTreeBytes = 64 * 1024 ** 2
const maxTransferSnapshots = 4_096
const maxUserTransferSnapshots = 200
const transferSnapshotLifetime = 60 * 60 * 1_000
const maxEmptyTrashSnapshots = 256
const maxUserEmptyTrashSnapshots = 4
const emptyTrashPageSize = 100
const maxTransferPermissions = 16
const permissionName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?::[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/
const defaultHomeFolders = ['图库', '音乐', '文档', '视频', '下载']

function entryName(value) {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' ||
      forbiddenName.test(value)) {
    throw new ServiceError('invalid_input')
  }
  const name = value.normalize('NFC')
  if (Buffer.byteLength(name) > 255) throw new ServiceError('invalid_input')
  return name
}

function byteCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new ServiceError('invalid_input')
  return value
}

function quotaEntries(values, parseKey, parseValue) {
  if (values === undefined) return new Map()
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    throw new ServiceError('invalid_input')
  }
  return new Map(Object.entries(values).map(([key, value]) => [parseKey(key), parseValue(value)]))
}

function quotaIdentifier(value) {
  if (!isIdentifier(value)) throw new ServiceError('invalid_input')
  return value
}

function currentGroups(getGroupIds, owner) {
  try {
    const groups = getGroupIds(owner)
    if (Array.isArray(groups) && groups.every(isIdentifier)) return groups
  } catch {
    // Authorization must not broaden if current membership is unavailable.
  }
  throw new ServiceError('unavailable')
}

function quotaPolicy(quotas, getGroupIds) {
  const defaultBytes = quotas.defaultBytes === undefined ? null : byteCount(quotas.defaultBytes)
  const users = quotaEntries(quotas.users, quotaIdentifier, byteCount)
  const groups = quotaEntries(quotas.groups, quotaIdentifier, byteCount)
  const namespaces = quotaEntries(quotas.namespaces, key => {
    const scope = validateNamespace(key)
    if (scope.startsWith('user:')) throw new ServiceError('invalid_input')
    return scope
  }, byteCount)
  const memberships = quotaEntries(quotas.memberships, quotaIdentifier, value => {
    if (!Array.isArray(value)) throw new ServiceError('invalid_input')
    return value.map(quotaIdentifier)
  })
  return namespace => {
    if (!namespace.startsWith('user:')) return namespaces.get(namespace) ?? defaultBytes
    const owner = namespace.slice('user:'.length)
    if (users.has(owner)) return users.get(owner)
    if (groups.size === 0) return defaultBytes
    const ownerGroups = getGroupIds ? currentGroups(getGroupIds, owner) : memberships.get(owner) ?? []
    let smallest = null
    for (const group of ownerGroups) {
      const limit = groups.get(group)
      if (limit !== undefined && (smallest === null || limit < smallest)) smallest = limit
    }
    return smallest ?? defaultBytes
  }
}

function publicEntry(entry) {
  return {
    id: entry.id, parentId: entry.parentId, name: entry.name, kind: entry.kind,
    size: entry.size, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
  }
}

function directoryEntry(scope, parentId, name) {
  const now = new Date().toISOString()
  return {
    scope, parentId, name, id: randomUUID(), kind: 'directory',
    size: 0, blobId: null, createdAt: now, updatedAt: now,
  }
}

function findEntry(entries, scope, id) {
  if (!isObjectId(id)) throw new ServiceError('invalid_input')
  const entry = entries.get(id)
  if (entry?.scope !== scope) throw new ServiceError('not_found')
  return entry
}

function checkFolder(entries, scope, id) {
  if (id === null) return
  if (findEntry(entries, scope, id).kind !== 'directory') throw new ServiceError('conflict')
}

function nameKey({ scope, parentId, name }) {
  return JSON.stringify([scope, parentId, name])
}

function childrenByParent(entries, scope) {
  const children = new Map()
  for (const entry of entries.values()) {
    if (entry.scope !== scope || entry.parentId === null) continue
    if (!children.has(entry.parentId)) children.set(entry.parentId, [])
    children.get(entry.parentId).push(entry)
  }
  return children
}

function transferSnapshotDigest(snapshot) {
  if (typeof snapshot !== 'string' || snapshot.length !== 43 || !/^[\w-]{43}$/.test(snapshot)) {
    throw new ServiceError('invalid_input')
  }
  return createHash('sha256').update(snapshot).digest('hex')
}

function transferPermissions(value) {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > maxTransferPermissions) throw new ServiceError('invalid_input')
  const permissions = [...value]
  if (permissions.some(permission => typeof permission !== 'string' || permission.length > 128 ||
      permissionName.exec(permission)?.[0] !== permission) || new Set(permissions).size !== permissions.length) {
    throw new ServiceError('invalid_input')
  }
  return Object.freeze(permissions)
}

function authorizeTransferPermissions(principal, permissions) {
  const granted = principal?.permissions
  if (!permissions.every(permission => Array.isArray(granted) ? granted.includes(permission) :
    granted instanceof Set && granted.has(permission))) throw new ServiceError('forbidden')
}

function markChangedTrees(affected, tree, entry) {
  for (let item = entry; item && !affected.has(item.id); item = tree.get(item.parentId)) {
    affected.add(item.id)
  }
}

// Entries are immutable after insertion. Compare object identity in checked
// commits, so even a sequence that restores the original tree invalidates it.
function invalidatedTransferSnapshots(snapshots, previous, next) {
  if (snapshots.size === 0 || previous === next) return []
  const changed = new Set()
  const affectedBefore = new Set()
  const affectedAfter = new Set()
  for (const [id, entry] of previous) {
    const updated = next.get(id)
    if (updated === entry) continue
    changed.add(id)
    markChangedTrees(affectedBefore, previous, entry)
    markChangedTrees(affectedAfter, next, updated)
  }
  for (const [id, entry] of next) {
    if (!previous.has(id)) markChangedTrees(affectedAfter, next, entry)
  }

  const invalidated = []
  for (const [digest, snapshot] of snapshots) {
    const roots = snapshot.ids ?? [snapshot.id]
    const invalid = roots.some(id => {
      if (affectedBefore.has(id) || affectedAfter.has(id)) return true
      // A change above any selected root can change its location as well.
      for (let item = previous.get(id); item; item = previous.get(item.parentId)) {
        if (changed.has(item.id)) return true
      }
      return false
    })
    if (invalid) invalidated.push(digest)
  }
  return invalidated
}

// Trash records are immutable after insertion. Invalidate immediately on any
// change for a user's scope, even if a later change recreates the same set.
function invalidatedEmptyTrashSnapshots(snapshots, previous, next) {
  if (!snapshots.size || previous === next) return []
  const changedScopes = new Set()
  for (const [id, record] of previous) {
    const updated = next.get(id)
    if (updated === record) continue
    changedScopes.add(record.root.scope)
    if (updated) changedScopes.add(updated.root.scope)
  }
  for (const [id, record] of next) {
    if (!previous.has(id)) changedScopes.add(record.root.scope)
  }
  return [...snapshots].filter(([, snapshot]) => changedScopes.has(snapshot.scope)).map(([digest]) => digest)
}

function publicTrash(record) {
  const { id, name, kind } = record.root
  return { id, name, kind, size: record.size, originalParentId: record.originalParentId,
    originalPath: [...record.originalPath], deletedAt: record.deletedAt }
}

function requireOwnTrash(principal, namespace) {
  if (principal?.kind !== 'user' || principal.plugin !== undefined || namespace !== 'user:' + principal.id) {
    throw new ServiceError('forbidden')
  }
}

function trashSelection(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new ServiceError('invalid_input')
  if (ids.length > maxSelectedEntries) throw new ServiceError('transfer_limit_exceeded')
  const selection = [...ids]
  if (!selection.every(isObjectId) || new Set(selection).size !== selection.length) {
    throw new ServiceError('invalid_input')
  }
  return selection
}

async function loadEntries(snapshot, driver) {
  if (!snapshot || ![1, 2, 3, 4].includes(snapshot.version) || !Array.isArray(snapshot.entries) ||
      (snapshot.version >= 2 && !Array.isArray(snapshot.objects)) ||
      (snapshot.version >= 3 && (!Array.isArray(snapshot.initializedHomes) ||
        !snapshot.initializedHomes.every(isIdentifier))) ||
      (snapshot.version === 4 && !Array.isArray(snapshot.trash))) {
    throw new ServiceError('unavailable')
  }
  const initializedHomes = new Set(snapshot.version >= 3 ? snapshot.initializedHomes : undefined)
  const entryIds = new Set()
  const references = new Set()
  async function loadTree(rows) {
    const tree = new Map()
    const names = new Set()
    for (const entry of rows) {
      if (!entry || !isObjectId(entry.id) || entryIds.has(entry.id) ||
          entry.name !== entryName(entry.name) ||
          typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt)) ||
          typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt))) {
        throw new ServiceError('unavailable')
      }
      validateNamespace(entry.scope)
      byteCount(entry.size)
      if (entry.kind === 'file') {
        if (!isObjectId(entry.blobId) || references.has(entry.blobId)) throw new ServiceError('unavailable')
        await driver.verifyBlob(entry.blobId, entry.size)
        references.add(entry.blobId)
      } else if (entry.kind !== 'directory' || entry.blobId !== null || entry.size !== 0) {
        throw new ServiceError('unavailable')
      }
      const key = nameKey(entry)
      if (names.has(key)) throw new ServiceError('unavailable')
      entryIds.add(entry.id)
      names.add(key)
      tree.set(entry.id, entry)
    }
    const checked = new Set()
    for (const entry of tree.values()) {
      const visited = new Set()
      let current = entry
      while (current && !checked.has(current.id)) {
        if (visited.has(current.id)) throw new ServiceError('unavailable')
        visited.add(current.id)
        checkFolder(tree, entry.scope, current.parentId)
        current = tree.get(current.parentId)
      }
      for (const id of visited) checked.add(id)
    }
    return tree
  }

  const entries = await loadTree(snapshot.entries)
  const trash = new Map()
  for (const record of snapshot.version === 4 ? snapshot.trash : []) {
    if (!record || !Array.isArray(record.entries) || !record.entries.length ||
        !isObjectId(record.id) || (record.originalParentId !== null && !isObjectId(record.originalParentId)) ||
        !Array.isArray(record.originalPath) || record.originalPath.some(part => entryName(part) !== part) ||
        (record.transferSnapshotDigest !== undefined && (typeof record.transferSnapshotDigest !== 'string' ||
          record.transferSnapshotDigest.length !== 64 || !/^[a-f0-9]{64}$/.test(record.transferSnapshotDigest))) ||
        typeof record.deletedAt !== 'string' || !Number.isFinite(Date.parse(record.deletedAt))) {
      throw new ServiceError('unavailable')
    }
    const tree = await loadTree(record.entries)
    const root = tree.get(record.id)
    if (root?.parentId !== null || !root.scope.startsWith('user:') || tree.has(record.originalParentId) ||
        record.entries.some(entry => entry.scope !== root.scope || (entry.id !== root.id && entry.parentId === null))) {
      throw new ServiceError('unavailable')
    }
    const size = byteCount(record.entries.reduce((total, entry) => total + entry.size, 0))
    trash.set(root.id, { ...record, root, size })
  }
  const objects = new Map()
  for (const object of snapshot.version >= 2 ? snapshot.objects : []) {
    if (!object || !isLogicalObjectId(object.id, true) ||
        !isObjectId(object.version) || !isObjectId(object.blobId) || references.has(object.blobId) ||
        !Number.isSafeInteger(object.size) || object.size <= 0 || object.size > maxObjectBytes) {
      throw new ServiceError('unavailable')
    }
    const owner = validateNamespace(object.owner)
    validateNamespace(object.scope)
    const key = objectKey(object.scope, owner, object.id)
    if (owner.startsWith('plugin:') || objects.has(key)) throw new ServiceError('unavailable')
    await driver.verifyBlob(object.blobId, object.size)
    references.add(object.blobId)
    objects.set(key, object)
  }
  return { entries, objects, references, initializedHomes, trash }
}

function verifyCurrentPermission(current, owner, scope, {
  requiresDelete, requiresRead, capability = 'storage:write', requiredPermissions = [],
} = {}) {
  if (!current) throw new ServiceError('unauthenticated')
  if (owner.kind !== current.kind || owner.id !== current.id || owner.pluginId !== current.plugin?.id) {
    throw new ServiceError('forbidden')
  }
  authorize(current, scope, capability)
  if (requiresDelete) authorize(current, scope, 'storage:delete')
  if (requiresRead) authorize(current, scope, 'storage:read')
  authorizeTransferPermissions(current, requiredPermissions)
}

async function verifyCommitPermission(refreshPrincipal, owner, scope, signal, options = {}) {
  const aborted = Promise.withResolvers()
  const listener = addAbortListener(signal, () => aborted.resolve(null))
  try {
    const current = await Promise.race([Promise.resolve().then(refreshPrincipal), aborted.promise])
    if (signal.aborted) throw new ServiceError('aborted')
    verifyCurrentPermission(current, owner, scope, options)
  } catch (error) {
    if (error instanceof ServiceError) throw error
    throw new ServiceError('unavailable')
  } finally {
    listener[Symbol.dispose]()
  }
}

function identityOf(principal) {
  return { id: principal?.id, kind: principal?.kind, pluginId: principal?.plugin?.id }
}

export async function createStorageService({ directory, quotas = {}, getGroupIds, initializeUserHomes = false } = {}, preparedLease) {
  if (!quotas || typeof quotas !== 'object' || Array.isArray(quotas) ||
      (getGroupIds !== undefined && typeof getGroupIds !== 'function') ||
      typeof initializeUserHomes !== 'boolean') {
    throw new ServiceError('invalid_input')
  }
  const limitFor = quotaPolicy(quotas, getGroupIds)
  const driver = await openLocalStorage(directory, preparedLease)
  let entries
  let objects
  let initializedHomes
  let trash
  try {
    const initial = { version: 2, entries: [], objects: [] }
    const snapshot = await driver.readInventory()
    if (snapshot === null && !(await driver.commitInventory(initial))) throw new ServiceError('unavailable')

    // Validate the committed state before removing any debris.
    const state = await loadEntries(snapshot ?? initial, driver)
    entries = state.entries
    objects = state.objects
    initializedHomes = state.initializedHomes
    trash = state.trash
    await driver.recover(state.references)
  } catch {
    await driver.close().catch(() => {})
    throw new ServiceError('unavailable')
  }

  const reservations = new Set()
  const downloads = new Map()
  // Version receipts remain process-local and are weakly held; they never
  // expose blob identifiers and cannot outlive the consumer that holds one.
  const readVersions = new WeakMap()
  const transferSnapshots = new Map()
  const emptyTrashSnapshots = new Map()
  const lifetime = new AbortController()
  let tail = Promise.resolve()
  let closing
  let healthy = true
  function dropEmptyTrashSnapshot(digest) {
    const pending = emptyTrashSnapshots.get(digest)
    if (!pending) return
    clearTimeout(pending.timer)
    emptyTrashSnapshots.delete(digest)
  }
  const objectOperations = createObjectOperations({
    driver, perform, checkCapacity,
    readObjects: () => objects,
    persistObjects: next => persist(entries, next),
    signal: lifetime.signal,
    verifyCommitPermission: (refresh, actor, scope, signal, requiresDelete) =>
      verifyCommitPermission(refresh, identityOf(actor), scope, signal, { requiresDelete }),
  })

  function serial(operation) {
    const next = tail.then(operation)
    tail = next.catch(() => {})
    return next
  }

  async function perform(principal, namespace, capability, operation) {
    const scope = authorize(principal, namespace, capability)
    try {
      return await serial(async () => {
        if (closing || !healthy) throw new ServiceError('unavailable')
        await objectOperations.prune()
        return operation(scope)
      })
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError('io_error')
    }
  }

  async function persist(next, nextObjects = objects, nextHomes = initializedHomes, nextTrash = trash, beforeCommit) {
    const invalidated = invalidatedTransferSnapshots(transferSnapshots, entries, next)
    const invalidatedEmpty = invalidatedEmptyTrashSnapshots(emptyTrashSnapshots, trash, nextTrash)
    const durable = await driver.commitInventory({
      version: nextTrash.size ? 4 : nextHomes.size ? 3 : 2,
      entries: [...next.values()], objects: [...nextObjects.values()],
      ...((nextTrash.size || nextHomes.size) && { initializedHomes: [...nextHomes] }),
      ...(nextTrash.size && { trash: [...nextTrash.values()].map(({
        id, originalParentId, originalPath, deletedAt, entries, transferSnapshotDigest,
      }) => ({
        id, originalParentId, originalPath, deletedAt, entries, transferSnapshotDigest,
      })) }),
    }, beforeCommit)
    entries = next
    objects = nextObjects
    initializedHomes = nextHomes
    trash = nextTrash
    for (const digest of invalidated) transferSnapshots.delete(digest)
    for (const digest of invalidatedEmpty) dropEmptyTrashSnapshot(digest)
    healthy = durable
    return durable
  }

  async function initializeHome(scope, owner) {
    if (initializedHomes.has(owner)) return
    const names = new Set([...entries.values()]
      .filter(entry => entry.scope === scope && entry.parentId === null)
      .map(entry => entry.name))
    const missing = defaultHomeFolders.filter(name => !names.has(name))
    // Wait for any upload already using a default name to commit or abort.
    if ([...reservations].some(entry => entry.scope === scope && entry.parentId === null && missing.includes(entry.name))) return
    const next = new Map(entries)
    for (const name of missing) {
      const entry = directoryEntry(scope, null, name)
      next.set(entry.id, entry)
    }
    if (!(await persist(next, objects, new Set(initializedHomes).add(owner)))) throw new ServiceError('unavailable')
  }

  function quotaFor(scope) {
    let usedBytes = 0
    let reservedBytes = objectOperations.reservedBytes(scope)
    for (const entry of entries.values()) {
      if (entry.scope === scope) usedBytes += entry.size
    }
    for (const record of trash.values()) {
      if (record.root.scope === scope) usedBytes += record.size
    }
    for (const reservation of reservations) {
      if (reservation.scope === scope) reservedBytes += reservation.size
    }
    for (const object of objects.values()) {
      if (object.scope === scope || object.owner === scope) usedBytes += object.size
    }
    return { usedBytes, reservedBytes, limitBytes: limitFor(scope) }
  }

  function checkCapacity(scope, size) {
    const { usedBytes, reservedBytes, limitBytes } = quotaFor(scope)
    if (size > (limitBytes ?? Number.MAX_SAFE_INTEGER) - usedBytes - reservedBytes) {
      throw new ServiceError('quota_exceeded')
    }
  }

  function checkAvailableName(candidate, exceptId, exceptReservation) {
    const key = nameKey(candidate)
    for (const entry of entries.values()) {
      if (entry.id !== exceptId && nameKey(entry) === key) throw new ServiceError('conflict')
    }
    for (const reservation of reservations) {
      if (reservation !== exceptReservation && nameKey(reservation) === key) throw new ServiceError('conflict')
    }
  }

  function checkIdle(id) {
    if ([...reservations].some(reservation => reservation.id === id)) {
      throw new ServiceError('conflict')
    }
  }

  async function upload(principal, namespace, {
    parentId = null, name, size, body, signal, refreshPrincipal,
  } = {}, replaceId) {
    if (!(body instanceof Readable) && typeof body?.[Symbol.asyncIterator] !== 'function') {
      throw new ServiceError('invalid_input')
    }
    const unknownSize = size === undefined
    if (!unknownSize) byteCount(size)
    if ((signal !== undefined && !(signal instanceof AbortSignal)) ||
        (refreshPrincipal !== undefined && typeof refreshPrincipal !== 'function')) {
      throw new ServiceError('invalid_input')
    }
    const controller = new AbortController()
    const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const blobId = randomUUID()
    const done = Promise.withResolvers()
    const owner = identityOf(principal)
    const pendingError = () => {}
    const source = body instanceof Readable ? body : null
    source?.on('error', pendingError)
    let reservation
    try {
      reservation = await perform(principal, namespace, 'storage:write', scope => {
        if (activeSignal.aborted) throw new ServiceError('aborted')
        const existing = replaceId === undefined ? null : findEntry(entries, scope, replaceId)
        if (existing && existing.kind !== 'file') throw new ServiceError('conflict')
        const target = existing ?? { scope, parentId, name: entryName(name) }
        checkFolder(entries, scope, target.parentId)
        checkAvailableName(target, existing?.id)
        checkCapacity(scope, unknownSize ? 0 : size)
        const record = {
          scope, parentId: target.parentId, name: target.name, size: unknownSize ? 0 : size,
          id: existing?.id ?? randomUUID(), existing, controller, done: done.promise,
          owner,
        }
        reservations.add(record)
        return record
      })
    } finally {
      source?.removeListener('error', pendingError)
    }

    let visible = false, reserveFailure
    const stagedBody = unknownSize ? Readable.from((async function* () {
      for await (const value of body) {
        const chunk = typeof value === 'string' ? Buffer.from(value) : value
        if (!(chunk instanceof Uint8Array)) throw new ServiceError('invalid_input')
        try {
          await serial(() => {
            if (activeSignal.aborted || closing) throw new ServiceError('aborted')
            if (!healthy || !reservations.has(reservation)) throw new ServiceError('unavailable')
            checkCapacity(reservation.scope, chunk.byteLength)
            reservation.size += chunk.byteLength
          })
        } catch (error) { reserveFailure = error; throw error }
        yield chunk
      }
    })()) : body
    try {
      const stagedBytes = await driver.stage(blobId, stagedBody, size, activeSignal)
      if (unknownSize) {
        if (!Number.isSafeInteger(stagedBytes) || stagedBytes !== reservation.size) throw new ServiceError('io_error')
        size = stagedBytes
      }
      return await serial(async () => {
        if (activeSignal.aborted || closing) throw new ServiceError('aborted')
        if (!healthy) throw new ServiceError('unavailable')
        await driver.publish(blobId)
        if (refreshPrincipal) {
          await verifyCommitPermission(refreshPrincipal, reservation.owner, reservation.scope, activeSignal)
        }
        if (activeSignal.aborted) throw new ServiceError('aborted')

        const now = new Date().toISOString()
        const entry = {
          scope: reservation.scope, id: reservation.id, parentId: reservation.parentId,
          name: reservation.name, kind: 'file', size, blobId,
          createdAt: reservation.existing?.createdAt ?? now, updatedAt: now,
        }
        const next = new Map(entries).set(entry.id, entry)
        const durable = await persist(next)
        visible = true
        reservations.delete(reservation)
        if (!durable) throw new ServiceError('unavailable')
        if (reservation.existing) await driver.discardBlob(reservation.existing.blobId)
        return publicEntry(entry)
      })
    } catch (error) {
      if (!visible && activeSignal.aborted) throw new ServiceError('aborted')
      if (reserveFailure instanceof ServiceError) throw reserveFailure
      if (error instanceof ServiceError) throw error
      throw new ServiceError('io_error')
    } finally {
      if (!visible) await driver.discardUncommitted(blobId)
      await serial(() => { reservations.delete(reservation) })
      done.resolve()
    }
  }

  function transferSources(scope, ids, parentId, mode) {
    checkFolder(entries, scope, parentId)
    const selected = new Set(ids)
    const names = new Set()
    for (let parent = parentId; parent !== null; parent = entries.get(parent).parentId) {
      if (selected.has(parent)) throw new ServiceError('conflict')
    }

    return ids.map(id => {
      const entry = findEntry(entries, scope, id)
      for (let ancestor = entry.parentId; ancestor !== null; ancestor = entries.get(ancestor).parentId) {
        if (selected.has(ancestor)) throw new ServiceError('conflict')
      }
      if (names.has(entry.name)) throw new ServiceError('conflict')
      names.add(entry.name)
      checkAvailableName({ ...entry, parentId }, mode === 'move' ? id : undefined)
      if (mode === 'move') checkIdle(id)
      return entry
    })
  }

  async function commitTreeEntries(next, staged, assertPermission, signal) {
    await assertPermission()
    for (const id of staged) {
      if (signal.aborted) throw new ServiceError('aborted')
      await driver.publish(id)
    }
    await assertPermission()
    if (signal.aborted) throw new ServiceError('aborted')
    return persist(next)
  }

  async function copyEntries(scope, sources, parentId, assertPermission, signal) {
    const children = childrenByParent(entries, scope)

    const now = new Date().toISOString()
    function copySpec(before, targetParent) {
      const after = {
        ...before,
        id: randomUUID(),
        parentId: targetParent,
        blobId: before.kind === 'file' ? randomUUID() : null,
        createdAt: now,
        updatedAt: now,
      }
      return { before, after }
    }

    const copies = sources.map(entry => copySpec(entry, parentId))
    let additionalBytes = 0
    for (let index = 0; index < copies.length; index++) {
      const { before, after } = copies[index]
      const descendants = children.get(before.id) ?? []
      if (copies.length + descendants.length > maxCopiedEntries) throw new ServiceError('transfer_limit_exceeded')
      copies.push(...descendants.map(entry => copySpec(entry, after.id)))
      additionalBytes += after.size
    }
    checkCapacity(scope, additionalBytes)

    const next = new Map(entries)
    const staged = []
    let visible = false
    try {
      for (const { before, after } of copies) {
        if (signal.aborted) throw new ServiceError('aborted')
        if (after.blobId !== null) {
          staged.push(after.blobId)
          await driver.copy(before.blobId, after.blobId, after.size, signal)
        }
        next.set(after.id, after)
      }
      const durable = await commitTreeEntries(next, staged, assertPermission, signal)
      visible = true
      if (!durable) throw new ServiceError('unavailable')
      return copies.slice(0, sources.length).map(({ after }) => publicEntry(after))
    } catch (error) {
      if (!visible && signal.aborted) throw new ServiceError('aborted')
      throw error
    } finally {
      if (!visible) {
        for (const id of staged) await driver.discardUncommitted(id)
      }
    }
  }

  async function writeTree(principal, namespace, {
    parentId = null, name, items, signal, refreshPrincipal, onProgress,
  } = {}) {
    const rootName = entryName(name)
    if (!Array.isArray(items) || items.length > maxTreeEntries ||
        (signal !== undefined && !(signal instanceof AbortSignal)) ||
        (refreshPrincipal !== undefined && typeof refreshPrincipal !== 'function') ||
        (onProgress !== undefined && typeof onProgress !== 'function')) {
      throw new ServiceError('invalid_input')
    }
    const activeSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    const owner = identityOf(principal)
    return perform(principal, namespace, 'storage:write', async scope => {
      if (scope !== `user:${principal.id}` || principal.kind !== 'user') throw new ServiceError('forbidden')
      async function assertPermission() {
        if (activeSignal.aborted) throw new ServiceError('aborted')
        if (refreshPrincipal) await verifyCommitPermission(refreshPrincipal, owner, scope, activeSignal)
      }
      await assertPermission()
      checkFolder(entries, scope, parentId)
      const root = directoryEntry(scope, parentId, rootName)
      checkAvailableName(root)

      const paths = new Set()
      let bytes = 0
      const ready = items.map(item => {
        if (!Array.isArray(item?.path) || item.path.length < 1 || item.path.length > maxTreeDepth ||
            (item.kind !== 'directory' && item.kind !== 'file') ||
            (item.kind === 'file' && !(item.bytes instanceof Uint8Array)) ||
            (item.kind === 'directory' && item.bytes !== undefined) ||
            (item.updatedAt !== undefined && (typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))))) {
          throw new ServiceError('invalid_input')
        }
        const path = item.path.map(entryName)
        const key = path.join('/')
        if (paths.has(key)) throw new ServiceError('invalid_input')
        paths.add(key)
        const size = item.bytes?.byteLength ?? 0
        bytes += size
        if (bytes > maxTreeBytes) throw new ServiceError('invalid_input')
        return { path, key, size, kind: item.kind, bytes: item.bytes, updatedAt: item.updatedAt }
      }).sort((left, right) => left.path.length - right.path.length)
      checkCapacity(scope, bytes)

      const folders = new Map([['', root.id]])
      const next = new Map(entries).set(root.id, root)
      const staged = []
      let visible = false
      try {
        for (const [index, item] of ready.entries()) {
          if (activeSignal.aborted) throw new ServiceError('aborted')
          const destination = folders.get(item.path.slice(0, -1).join('/'))
          if (!destination) throw new ServiceError('invalid_input')
          const entry = directoryEntry(scope, destination, item.path.at(-1))
          if (item.updatedAt) entry.updatedAt = item.updatedAt
          if (item.kind === 'directory') {
            folders.set(item.key, entry.id)
          } else {
            entry.kind = 'file'
            entry.size = item.size
            entry.blobId = randomUUID()
            staged.push(entry.blobId)
            await driver.stage(entry.blobId, Readable.from([item.bytes]), item.size, activeSignal)
          }
          next.set(entry.id, entry)
          if (onProgress && ((index + 1) % 25 === 0 || index + 1 === ready.length)) {
            await onProgress(index + 1, ready.length)
          }
        }
        const durable = await commitTreeEntries(next, staged, assertPermission, activeSignal)
        visible = true
        if (!durable) throw new ServiceError('unavailable')
        return publicEntry(root)
      } catch (error) {
        if (!visible && activeSignal.aborted) throw new ServiceError('aborted')
        throw error
      } finally {
        if (!visible) {
          for (const id of staged) await driver.discardUncommitted(id)
        }
      }
    })
  }

  // Stream a validated tree into private staging. Reserve the destination
  // name and each file's quota before writing; publish the index only after
  // every item, archive check, and final authorization succeeds.
  async function writeTreeStream(principal, namespace, {
    parentId = null, name, items, signal, refreshPrincipal, onProgress,
  } = {}) {
    const rootName = entryName(name)
    if (!items || typeof items[Symbol.asyncIterator] !== 'function' ||
        (signal !== undefined && !(signal instanceof AbortSignal)) ||
        (refreshPrincipal !== undefined && typeof refreshPrincipal !== 'function') ||
        (onProgress !== undefined && typeof onProgress !== 'function')) throw new ServiceError('invalid_input')
    const controller = new AbortController(), done = Promise.withResolvers()
    const activeSignal = signal ? AbortSignal.any([signal, lifetime.signal, controller.signal]) : AbortSignal.any([lifetime.signal, controller.signal])
    const owner = identityOf(principal)
    const reservation = await perform(principal, namespace, 'storage:write', scope => {
      if (scope !== `user:${principal.id}` || principal.kind !== 'user' || activeSignal.aborted) throw new ServiceError('forbidden')
      checkFolder(entries, scope, parentId)
      const root = directoryEntry(scope, parentId, rootName)
      checkAvailableName(root)
      const record = { scope, parentId, name: rootName, id: root.id, root, size: 0, controller, done: done.promise, owner }
      reservations.add(record)
      return record
    })
    const staged = [], ready = [], paths = new Set()
    let visible = false, finished = false, iterator
    const aborted = Promise.withResolvers()
    const listener = addAbortListener(activeSignal, () => aborted.reject(new ServiceError('aborted')))
    aborted.promise.catch(() => {})
    async function assertPermission() {
      if (activeSignal.aborted) throw new ServiceError('aborted')
      if (refreshPrincipal) await verifyCommitPermission(refreshPrincipal, owner, reservation.scope, activeSignal)
    }
    try {
      await assertPermission()
      iterator = items[Symbol.asyncIterator]()
      if (!iterator || typeof iterator.next !== 'function') throw new ServiceError('invalid_input')
      for (;;) {
        const step = await Promise.race([Promise.resolve().then(() => iterator.next()), aborted.promise])
        if (!step || typeof step !== 'object') throw new ServiceError('invalid_input')
        if (step.done) { finished = true; break }
        const item = step.value
        if (ready.length >= maxTreeEntries || !Array.isArray(item?.path) || item.path.length < 1 || item.path.length > maxTreeDepth ||
            (item.kind !== 'directory' && item.kind !== 'file') ||
            (item.updatedAt !== undefined && (typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))))) {
          throw new ServiceError('invalid_input')
        }
        const path = item.path.map(entryName), key = path.join('/')
        if (paths.has(key)) throw new ServiceError('invalid_input')
        paths.add(key)
        let blobId = null, size = 0
        if (item.kind === 'file') {
          size = byteCount(item.size)
          if (!(item.body instanceof Readable) && typeof item.body?.[Symbol.asyncIterator] !== 'function') throw new ServiceError('invalid_input')
          await serial(() => {
            if (activeSignal.aborted || closing) throw new ServiceError('aborted')
            if (!healthy || !reservations.has(reservation)) throw new ServiceError('unavailable')
            checkCapacity(reservation.scope, size)
            reservation.size += size
          })
          blobId = randomUUID(); staged.push(blobId)
          await driver.stage(blobId, item.body, size, activeSignal)
        } else if (item.body !== undefined || item.size !== undefined) throw new ServiceError('invalid_input')
        ready.push({ path, key, kind: item.kind, size, blobId, updatedAt: item.updatedAt })
        if (onProgress && ready.length % 25 === 0) await onProgress(ready.length)
      }
      if (onProgress) await onProgress(ready.length, ready.length)
      return await serial(async () => {
        await assertPermission()
        if (closing || !healthy) throw new ServiceError('unavailable')
        checkFolder(entries, reservation.scope, parentId)
        checkAvailableName(reservation.root, undefined, reservation)
        const next = new Map(entries).set(reservation.root.id, reservation.root)
        const folders = new Map([['', reservation.root.id]])
        for (const item of ready.sort((left, right) => left.path.length - right.path.length)) {
          const destination = folders.get(item.path.slice(0, -1).join('/'))
          if (!destination) throw new ServiceError('invalid_input')
          const entry = directoryEntry(reservation.scope, destination, item.path.at(-1))
          if (item.updatedAt) entry.updatedAt = item.updatedAt
          if (item.kind === 'directory') folders.set(item.key, entry.id)
          else { entry.kind = 'file'; entry.size = item.size; entry.blobId = item.blobId }
          next.set(entry.id, entry)
        }
        const durable = await commitTreeEntries(next, staged, assertPermission, activeSignal)
        visible = true
        if (!durable) throw new ServiceError('unavailable')
        return publicEntry(reservation.root)
      })
    } catch (error) {
      if (!visible && activeSignal.aborted) throw new ServiceError('aborted')
      throw error
    } finally {
      listener[Symbol.dispose]()
      if (!finished) {
        try { Promise.resolve(iterator?.return?.()).catch(() => {}) } catch {}
      }
      if (!visible) for (const id of staged) await driver.discardUncommitted(id)
      await serial(() => { reservations.delete(reservation) })
      done.resolve()
    }
  }

  function getTrash(scope, id) {
    if (!isObjectId(id)) throw new ServiceError('invalid_input')
    const record = trash.get(id)
    if (record?.root.scope !== scope) throw new ServiceError('not_found')
    return record
  }

  async function mutateTrash(principal, namespace, capability, { signal, refreshPrincipal, withCurrentPrincipal }, change, {
    requiresRead = false, requiredPermissions = [],
  } = {}) {
    requireOwnTrash(principal, namespace)
    if ((signal !== undefined && !(signal instanceof AbortSignal)) ||
        (refreshPrincipal !== undefined && typeof refreshPrincipal !== 'function') ||
        (withCurrentPrincipal !== undefined && typeof withCurrentPrincipal !== 'function')) {
      throw new ServiceError('invalid_input')
    }
    authorizeTransferPermissions(principal, requiredPermissions)
    if (requiresRead) {
      authorize(principal, namespace, 'storage:read')
      if (!refreshPrincipal) throw new ServiceError('unavailable')
    }
    const owner = identityOf(principal)
    const activeSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    return perform(principal, namespace, capability, async scope => {
      async function assertPermission(additional = requiredPermissions) {
        if (activeSignal.aborted) throw new ServiceError('aborted')
        if (refreshPrincipal) {
          await verifyCommitPermission(refreshPrincipal, owner, scope, activeSignal, {
            capability, requiresRead, requiredPermissions: additional,
          })
        }
      }

      async function publishWithPermission(additional, publish) {
        const aborted = Promise.withResolvers()
        const listener = addAbortListener(activeSignal, () => aborted.resolve())
        let open = true
        let published = false
        const useCurrent = current => {
          if (!open || activeSignal.aborted) throw new ServiceError('aborted')
          open = false
          verifyCurrentPermission(current, owner, scope, {
            capability, requiresRead, requiredPermissions: additional,
          })
          publish()
          published = true
        }
        try {
          const run = () => {
            if (withCurrentPrincipal) return withCurrentPrincipal(useCurrent)
            // A synchronous refresh alone does not exclude another process's
            // revocation between that refresh and inventory publication.
            throw new ServiceError('unavailable')
          }
          await Promise.race([Promise.resolve().then(run), aborted.promise])
          if (!published) throw new ServiceError(activeSignal.aborted ? 'aborted' : 'unavailable')
        } catch (error) {
          if (error instanceof ServiceError) throw error
          throw new ServiceError('unavailable')
        } finally {
          open = false
          listener[Symbol.dispose]()
        }
      }
      await assertPermission()
      return change(scope, assertPermission, publishWithPermission)
    })
  }

  async function commitTrash(scope, selection, { beforeCommit, transferSnapshotDigest } = {}) {
    const children = childrenByParent(entries, scope)
    const deletedAt = new Date().toISOString()
    const removedIds = new Set()
    const records = selection.map(id => {
      const entry = findEntry(entries, scope, id)
      const root = { ...entry, parentId: null }
      const subtree = [root]
      let size = 0
      for (let index = 0; index < subtree.length; index++) {
        const item = subtree[index]
        if (removedIds.has(item.id)) throw new ServiceError('conflict')
        removedIds.add(item.id)
        size += item.size
        for (const child of children.get(item.id) ?? []) subtree.push(child)
      }
      const originalPath = []
      for (let parent = entry.parentId; parent !== null; parent = entries.get(parent).parentId) {
        originalPath.push(entries.get(parent).name)
      }
      return { id, root, originalParentId: entry.parentId, originalPath: originalPath.reverse(),
        deletedAt, entries: subtree, size, transferSnapshotDigest }
    })
    for (const reservation of reservations) {
      if (removedIds.has(reservation.id) || removedIds.has(reservation.parentId)) throw new ServiceError('conflict')
    }

    const next = new Map(entries)
    const nextTrash = new Map(trash)
    for (const id of removedIds) next.delete(id)
    for (const record of records) nextTrash.set(record.id, record)
    if (!(await persist(next, objects, initializedHomes, nextTrash, beforeCommit))) throw new ServiceError('unavailable')
    return records.map(publicTrash)
  }

  function trashEntries(principal, namespace, ids, options) {
    const selection = trashSelection(ids)
    return mutateTrash(principal, namespace, 'storage:delete', options, (scope, _assert, publishWithPermission) => {
      const beforeCommit = options.withCurrentPrincipal ? publish => publishWithPermission([], publish) : undefined
      return commitTrash(scope, selection, { beforeCommit })
    }, { requiresRead: Boolean(options.withCurrentPrincipal) })
  }

  function emptySnapshot(scope, digest) {
    const pending = emptyTrashSnapshots.get(digest)
    if (!pending || pending.scope !== scope) throw new ServiceError('conflict')
    if (pending.expiresAt <= performance.now()) {
      dropEmptyTrashSnapshot(digest)
      throw new ServiceError('conflict')
    }
    return pending
  }

  function emptySnapshotPage(pending, offset) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > pending.records.length) throw new ServiceError('invalid_input')
    const records = pending.records.slice(offset, offset + emptyTrashPageSize)
    const next = offset + records.length
    return { count: pending.records.length, entries: records.map(publicTrash),
      nextOffset: next < pending.records.length ? next : null }
  }

  function prepareEmptyTrash(principal, namespace, options = {}) {
    return mutateTrash(principal, namespace, 'storage:delete', options, scope => {
      const now = performance.now()
      for (const [digest, pending] of emptyTrashSnapshots) if (pending.expiresAt <= now) dropEmptyTrashSnapshot(digest)
      const own = [...emptyTrashSnapshots].filter(([, pending]) => pending.scope === scope)
      while (own.length >= maxUserEmptyTrashSnapshots) dropEmptyTrashSnapshot(own.shift()[0])
      if (emptyTrashSnapshots.size >= maxEmptyTrashSnapshots) throw new ServiceError('transfer_limit_exceeded')
      const records = [...trash.values()].filter(record => record.root.scope === scope)
        .sort((first, second) => Date.parse(second.deletedAt) - Date.parse(first.deletedAt) || first.id.localeCompare(second.id))
      const token = randomBytes(32).toString('base64url')
      const digest = transferSnapshotDigest(token)
      const pending = { scope, records, expiresAt: now + transferSnapshotLifetime,
        timer: setTimeout(() => dropEmptyTrashSnapshot(digest), transferSnapshotLifetime) }
      pending.timer.unref?.()
      emptyTrashSnapshots.set(digest, pending)
      return { snapshot: token, ...emptySnapshotPage(pending, 0) }
    }, { requiresRead: true })
  }

  function pageEmptyTrash(principal, namespace, snapshot, offset, options = {}) {
    const digest = transferSnapshotDigest(snapshot)
    return mutateTrash(principal, namespace, 'storage:delete', options, scope =>
      emptySnapshotPage(emptySnapshot(scope, digest), offset), { requiresRead: true })
  }

  function cancelEmptyTrash(principal, namespace, snapshot, options = {}) {
    const digest = transferSnapshotDigest(snapshot)
    return mutateTrash(principal, namespace, 'storage:delete', options, scope => {
      const pending = emptyTrashSnapshots.get(digest)
      if (pending?.scope === scope) dropEmptyTrashSnapshot(digest)
      return { ok: true }
    }, { requiresRead: true })
  }

  function commitEmptyTrash(principal, namespace, snapshot, options = {}) {
    const digest = transferSnapshotDigest(snapshot)
    return mutateTrash(principal, namespace, 'storage:delete', options, async (scope, _assertPermission, publishWithPermission) => {
      const pending = emptySnapshot(scope, digest)
      const assertCurrent = () => {
        if (emptySnapshot(scope, digest) !== pending || pending.records.some(record => trash.get(record.id) !== record)) {
          throw new ServiceError('conflict')
        }
      }
      assertCurrent()
      const nextTrash = new Map(trash)
      for (const record of pending.records) nextTrash.delete(record.id)
      if (!(await persist(entries, objects, initializedHomes, nextTrash, publish =>
        publishWithPermission([], () => { assertCurrent(); publish() })))) throw new ServiceError('unavailable')
      dropEmptyTrashSnapshot(digest)
      const blobs = []
      for (const record of pending.records) for (const entry of record.entries) if (entry.blobId !== null) blobs.push(entry.blobId)
      if (blobs.length) await driver.discardBlobsStrict(blobs)
      return { deleted: pending.records.length }
    }, { requiresRead: true })
  }

  function issueTransferSnapshot(scope, binding, leaseSignal) {
    const now = performance.now()
    let outstanding = 0
    for (const [digest, pending] of transferSnapshots) {
      if (pending.expiresAt <= now) transferSnapshots.delete(digest)
      else if (pending.scope === scope) outstanding++
    }
    if (outstanding >= maxUserTransferSnapshots || transferSnapshots.size >= maxTransferSnapshots) {
      throw new ServiceError('transfer_limit_exceeded')
    }
    if (leaseSignal?.aborted) throw new ServiceError('aborted')
    const snapshot = randomBytes(32).toString('base64url')
    const digest = transferSnapshotDigest(snapshot)
    const pending = { scope, ...binding, expiresAt: leaseSignal ? Infinity : now + transferSnapshotLifetime }
    transferSnapshots.set(digest, pending)
    leaseSignal?.addEventListener('abort', () => {
      if (transferSnapshots.get(digest) === pending) transferSnapshots.delete(digest)
    }, { once: true })
    return snapshot
  }

  function collectPermanentEntries(scope, selection) {
    const children = childrenByParent(entries, scope)
    const removed = [], seen = new Set()
    for (const id of selection) {
      const tree = [findEntry(entries, scope, id)]
      for (let index = 0; index < tree.length; index++) {
        const entry = tree[index]
        if (seen.has(entry.id)) throw new ServiceError('conflict')
        seen.add(entry.id)
        removed.push(entry)
        for (const child of children.get(entry.id) ?? []) tree.push(child)
      }
    }
    for (const reservation of reservations) {
      if (seen.has(reservation.id) || seen.has(reservation.parentId)) throw new ServiceError('conflict')
    }
    return removed
  }

  function preparePermanentDelete(principal, namespace, ids, options = {}) {
    const selection = trashSelection(ids)
    return mutateTrash(principal, namespace, 'storage:delete', options, scope => {
      collectPermanentEntries(scope, selection)
      const snapshot = issueTransferSnapshot(scope, { purpose: 'permanent-delete', ids: selection })
      return { snapshot, entries: selection.map(id => publicEntry(findEntry(entries, scope, id))) }
    }, { requiresRead: true })
  }

  function cancelPermanentDelete(principal, namespace, snapshot, options = {}) {
    const digest = transferSnapshotDigest(snapshot)
    return mutateTrash(principal, namespace, 'storage:delete', options, scope => {
      const pending = transferSnapshots.get(digest)
      if (pending?.scope === scope && pending.purpose === 'permanent-delete') transferSnapshots.delete(digest)
      return { ok: true }
    }, { requiresRead: true })
  }

  function commitPermanentDelete(principal, namespace, snapshot, options = {}) {
    const digest = transferSnapshotDigest(snapshot)
    return mutateTrash(principal, namespace, 'storage:delete', options, async (scope, _assertPermission, publishWithPermission) => {
      const pending = transferSnapshots.get(digest)
      if (pending?.scope !== scope || pending.purpose !== 'permanent-delete') throw new ServiceError('conflict')
      function assertCurrent() {
        if (transferSnapshots.get(digest) !== pending || pending.expiresAt <= performance.now()) {
          transferSnapshots.delete(digest)
          throw new ServiceError('conflict')
        }
      }
      assertCurrent()
      const removed = collectPermanentEntries(scope, pending.ids)
      const next = new Map(entries)
      for (const entry of removed) next.delete(entry.id)
      if (!(await persist(next, objects, initializedHomes, trash, publish =>
        publishWithPermission([], () => { assertCurrent(); publish() })))) throw new ServiceError('unavailable')
      const blobs = removed.flatMap(entry => entry.blobId === null ? [] : [entry.blobId])
      if (blobs.length) await driver.discardBlobsStrict(blobs)
      return { deleted: pending.ids.length }
    }, { requiresRead: true })
  }

  function createTransferSnapshot(principal, namespace, id, options = {}) {
    const requiredPermissions = transferPermissions(options.requiredPermissions)
    if (options.leaseSignal !== undefined && !(options.leaseSignal instanceof AbortSignal)) {
      throw new ServiceError('invalid_input')
    }
    return mutateTrash(principal, namespace, 'storage:delete', options, scope => {
      const entry = findEntry(entries, scope, id)
      const snapshot = issueTransferSnapshot(scope, { id, requiredPermissions }, options.leaseSignal)
      return { snapshot, entry: publicEntry(entry) }
    }, { requiresRead: true, requiredPermissions })
  }

  function trashTransferSnapshot(principal, namespace, id, snapshot, options = {}) {
    const suppliedTarget = options.requiredObject
    const target = suppliedTarget && typeof suppliedTarget === 'object' && !Array.isArray(suppliedTarget)
      ? { ...suppliedTarget } : suppliedTarget
    return mutateTrash(principal, namespace, 'storage:delete', options, async (scope, assertPermission, publishWithPermission) => {
      if (!isObjectId(id)) throw new ServiceError('invalid_input')
      const digest = transferSnapshotDigest(snapshot)
      const existing = trash.get(id)
      if (existing?.root.scope === scope && existing.transferSnapshotDigest === digest) {
        return publicTrash(existing)
      }
      const pending = transferSnapshots.get(digest)
      if (pending?.scope !== scope || pending.id !== id) throw new ServiceError('conflict')
      let targetKey
      if (target !== undefined) {
        if (!target || typeof target !== 'object' || Array.isArray(target) ||
            Object.keys(target).sort().join(',') !== 'id,namespace,version' ||
            typeof target.namespace !== 'string' || !target.namespace.startsWith('plugin:') ||
            !isLogicalObjectId(target.id) || !isObjectId(target.version)) {
          throw new ServiceError('invalid_input')
        }
        validateNamespace(target.namespace)
        if (!pending.requiredPermissions.includes('storage:read:' + target.namespace)) {
          throw new ServiceError('forbidden')
        }
        targetKey = objectKey(target.namespace, scope, target.id)
      }
      const assertTarget = () => {
        if (targetKey && objects.get(targetKey)?.version !== target.version) throw new ServiceError('conflict')
      }
      function assertUnexpired() {
        if (pending.expiresAt > performance.now()) return
        transferSnapshots.delete(digest)
        throw new ServiceError('conflict')
      }
      assertUnexpired()
      assertTarget()
      if (pending.requiredPermissions.length) await assertPermission(pending.requiredPermissions)
      const [record] = await commitTrash(scope, [id], {
        transferSnapshotDigest: digest,
        async beforeCommit(publish) {
          if (pending.requiredPermissions.length) {
            await publishWithPermission(pending.requiredPermissions, () => {
              assertUnexpired()
              assertTarget()
              publish()
            })
          } else {
            await assertPermission()
            assertUnexpired()
            publish()
          }
        },
      })
      return record
    }, { requiresRead: true })
  }

  async function restoreEntries(principal, namespace, ids, options, name) {
    const selection = trashSelection(ids)
    return mutateTrash(principal, namespace, 'storage:write', options, async (scope, _assert, publishWithPermission) => {
      const records = selection.map(id => getTrash(scope, id))
      const next = new Map(entries)
      const nextTrash = new Map(trash)
      const updatedAt = new Date().toISOString()
      const claimedNames = new Set()

      // Include restored descendants so a selected item can return to a folder
      // being restored in the same batch, regardless of selection order.
      for (const record of records) {
        for (const entry of record.entries) {
          next.set(entry.id, entry)
          if (entry.id !== record.id) claimedNames.add(nameKey(entry))
        }
      }
      const restored = records.map(record => {
        const parent = next.get(record.originalParentId)
        const restoredToRoot = record.originalParentId !== null && (parent?.kind !== 'directory' || parent.scope !== scope)
        const root = { ...record.root, parentId: restoredToRoot ? null : record.originalParentId,
          name: name === undefined ? record.root.name : entryName(name), updatedAt }
        checkAvailableName(root)
        const key = nameKey(root)
        if (claimedNames.has(key)) throw new ServiceError('conflict')
        claimedNames.add(key)
        next.set(root.id, root)
        nextTrash.delete(record.id)
        return { entry: publicEntry(root), restoredToRoot }
      })
      for (const { entry } of restored) {
        const seen = new Set([entry.id])
        for (let parent = entry.parentId; parent !== null; parent = next.get(parent).parentId) {
          if (seen.has(parent)) throw new ServiceError('conflict')
          seen.add(parent)
        }
      }
      const beforeCommit = options.withCurrentPrincipal ? publish => publishWithPermission([], publish) : undefined
      if (!(await persist(next, objects, initializedHomes, nextTrash, beforeCommit))) throw new ServiceError('unavailable')
      return restored
    }, { requiresRead: Boolean(options.withCurrentPrincipal) })
  }

  return Object.freeze({
    entry(principal, namespace, id) {
      return perform(principal, namespace, 'storage:read', scope => publicEntry(findEntry(entries, scope, id)))
    },
    list(principal, namespace, { parentId = null } = {}) {
      return perform(principal, namespace, 'storage:read', async scope => {
        checkFolder(entries, scope, parentId)
        if (initializeUserHomes && parentId === null && principal.kind === 'user' &&
            principal.credential?.kind === 'session' && principal.plugin === undefined && scope === 'user:' + principal.id) {
          await initializeHome(scope, principal.id)
        }
        return [...entries.values()]
          .filter(entry => entry.scope === scope && entry.parentId === parentId)
          .map(publicEntry)
          .sort((left, right) => left.name.localeCompare(right.name))
      })
    },

    mkdir(principal, namespace, { parentId = null, name } = {}) {
      return perform(principal, namespace, 'storage:write', async scope => {
        checkFolder(entries, scope, parentId)
        const entry = directoryEntry(scope, parentId, entryName(name))
        checkAvailableName(entry)
        if (!(await persist(new Map(entries).set(entry.id, entry)))) throw new ServiceError('unavailable')
        return publicEntry(entry)
      })
    },

    write(principal, namespace, input) {
      return upload(principal, namespace, input)
    },

    writeTree,
    writeTreeStream,

    createTransferSnapshot,

    trashTransferSnapshot,

    preparePermanentDelete,

    cancelPermanentDelete,

    commitPermanentDelete,

    replace(principal, namespace, id, input) {
      if (!isObjectId(id)) return Promise.reject(new ServiceError('invalid_input'))
      return upload(principal, namespace, input, id)
    },

    read(principal, namespace, id, options = {}) {
      if (!options || typeof options !== 'object' || Array.isArray(options)) {
        return Promise.reject(new ServiceError('invalid_input'))
      }
      const { range, version: receipt, includeVersion } = options
      if (![undefined, true, false].includes(includeVersion) ||
          (range !== undefined && (!range || typeof range !== 'object' || Array.isArray(range))) ||
          (range !== undefined && (!receipt || typeof receipt !== 'object')) ||
          (range === undefined && receipt !== undefined)) return Promise.reject(new ServiceError('invalid_input'))
      const requestedRange = range === undefined ? undefined : { start: range.start, end: range.end }
      if (requestedRange && (!Number.isSafeInteger(requestedRange.start) || !Number.isSafeInteger(requestedRange.end) ||
          requestedRange.start < 0 || requestedRange.end < requestedRange.start)) return Promise.reject(new ServiceError('invalid_input'))
      return perform(principal, namespace, 'storage:read', async scope => {
        const entry = findEntry(entries, scope, id)
        if (entry.kind !== 'file') throw new ServiceError('conflict')
        const version = requestedRange && readVersions.get(receipt)
        if (requestedRange && (!version || version.scope !== scope || version.id !== entry.id ||
            version.blobId !== entry.blobId || version.size !== entry.size || version.name !== entry.name ||
            version.parentId !== entry.parentId || version.updatedAt !== entry.updatedAt)) throw new ServiceError('conflict')
        if (requestedRange && requestedRange.end >= entry.size) throw new ServiceError('invalid_input')
        if (requestedRange && driver.rangeReadContractVersion !== 1) throw new ServiceError('unavailable')
        const opened = await driver.readBlob(entry.blobId, entry.size, requestedRange)
        const { stream, done } = opened
        if (requestedRange && (opened.range?.start !== requestedRange.start || opened.range?.end !== requestedRange.end)) {
          stream.destroy()
          throw new ServiceError('unavailable')
        }
        downloads.set(stream, done.then(() => downloads.delete(stream)))
        const result = { entry: publicEntry(entry), stream }
        if (includeVersion) {
          const receipt = Object.freeze({})
          readVersions.set(receipt, { scope, id: entry.id, blobId: entry.blobId, size: entry.size,
            name: entry.name, parentId: entry.parentId, updatedAt: entry.updatedAt })
          result.version = receipt
        }
        if (requestedRange) result.range = { start: requestedRange.start, end: requestedRange.end }
        return result
      })
    },

    move(principal, namespace, id, { parentId, name } = {}) {
      return perform(principal, namespace, 'storage:write', async scope => {
        const current = findEntry(entries, scope, id)
        checkIdle(id)
        const entry = {
          ...current,
          parentId: parentId === undefined ? current.parentId : parentId,
          name: name === undefined ? current.name : entryName(name),
        }
        checkFolder(entries, scope, entry.parentId)
        for (let parent = entry.parentId; parent !== null; parent = entries.get(parent).parentId) {
          if (parent === id) throw new ServiceError('conflict')
        }
        if (entry.parentId === current.parentId && entry.name === current.name) return publicEntry(current)
        checkAvailableName(entry, id)
        entry.updatedAt = new Date().toISOString()
        if (!(await persist(new Map(entries).set(id, entry)))) throw new ServiceError('unavailable')
        return publicEntry(entry)
      })
    },

    async transfer(principal, namespace, { ids, mode, parentId, signal, refreshPrincipal } = {}) {
      if (!Array.isArray(ids) || ids.length === 0 ||
          (mode !== 'copy' && mode !== 'move') || (parentId !== null && !isObjectId(parentId)) ||
          (signal !== undefined && !(signal instanceof AbortSignal)) ||
          (refreshPrincipal !== undefined && typeof refreshPrincipal !== 'function')) {
        throw new ServiceError('invalid_input')
      }
      if (ids.length > maxSelectedEntries) throw new ServiceError('transfer_limit_exceeded')
      const selection = [...ids]
      if (!selection.every(isObjectId) || new Set(selection).size !== selection.length) {
        throw new ServiceError('invalid_input')
      }
      const scope = authorize(principal, namespace, 'storage:read')
      if (!scope.startsWith('user:')) throw new ServiceError('forbidden')
      const activeSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      const owner = identityOf(principal)
      async function assertPermission() {
        if (activeSignal.aborted) throw new ServiceError('aborted')
        if (refreshPrincipal) {
          await verifyCommitPermission(refreshPrincipal, owner, scope, activeSignal, { requiresRead: true })
        }
      }

      return perform(principal, scope, 'storage:write', async () => {
        await assertPermission()
        const sources = transferSources(scope, selection, parentId, mode)
        if (mode === 'copy') return copyEntries(scope, sources, parentId, assertPermission, activeSignal)
        const now = new Date().toISOString()
        const moved = sources.map(entry => entry.parentId === parentId
          ? entry
          : { ...entry, parentId, updatedAt: now })
        if (moved.some((entry, index) => entry !== sources[index])) {
          const next = new Map(entries)
          for (const entry of moved) next.set(entry.id, entry)
          if (activeSignal.aborted) throw new ServiceError('aborted')
          if (!(await persist(next))) throw new ServiceError('unavailable')
        }
        return moved.map(publicEntry)
      })
    },

    remove(principal, namespace, id) {
      return perform(principal, namespace, 'storage:delete', async scope => {
        const entry = findEntry(entries, scope, id)
        checkIdle(id)
        if ([...entries.values(), ...reservations].some(child => child.parentId === id)) {
          throw new ServiceError('conflict')
        }
        const next = new Map(entries)
        next.delete(id)
        if (!(await persist(next))) throw new ServiceError('unavailable')
        if (entry.blobId !== null) await driver.discardBlob(entry.blobId)
      })
    },

    async listTrash(principal, namespace) {
      requireOwnTrash(principal, namespace)
      return perform(principal, namespace, 'storage:read', scope => [...trash.values()]
        .filter(record => record.root.scope === scope)
        .sort((left, right) => Date.parse(right.deletedAt) - Date.parse(left.deletedAt))
        .map(publicTrash))
    },

    async moveToTrash(principal, namespace, id, options = {}) {
      const [entry] = await trashEntries(principal, namespace, [id], options)
      return entry
    },

    moveManyToTrash(principal, namespace, ids, options = {}) {
      return trashEntries(principal, namespace, ids, options)
    },

    async restoreTrash(principal, namespace, id, { name, ...options } = {}) {
      const [entry] = await restoreEntries(principal, namespace, [id], options, name)
      return entry
    },

    restoreManyFromTrash(principal, namespace, ids, options = {}) {
      return restoreEntries(principal, namespace, ids, options)
    },

    purgeTrash(principal, namespace, id, options = {}) {
      const guarded = options.refreshPrincipal !== undefined || options.withCurrentPrincipal !== undefined
      return mutateTrash(principal, namespace, 'storage:delete', options, async (scope, _assertPermission, publishWithPermission) => {
        const record = getTrash(scope, id)
        const nextTrash = new Map(trash)
        nextTrash.delete(id)
        const beforeCommit = guarded ? publish => publishWithPermission([], publish) : undefined
        if (!(await persist(entries, objects, initializedHomes, nextTrash, beforeCommit))) throw new ServiceError('unavailable')
        const blobs = record.entries.flatMap(entry => entry.blobId === null ? [] : [entry.blobId])
        if (blobs.length) await driver.discardBlobsStrict(blobs)
      })
    },

    prepareEmptyTrash,
    pageEmptyTrash,
    cancelEmptyTrash,
    commitEmptyTrash,

    quota(principal, namespace) {
      return perform(principal, namespace, 'storage:quota', quotaFor)
    },

    openObjects: objectOperations.open,

    close() {
      closing ??= (async () => {
        lifetime.abort()
        for (const entry of reservations) entry.controller.abort()
        const pending = await serial(async () => {
          for (const entry of reservations) entry.controller.abort()
          for (const stream of downloads.keys()) stream.destroy(new ServiceError('aborted'))
          transferSnapshots.clear()
          for (const digest of emptyTrashSnapshots.keys()) dropEmptyTrashSnapshot(digest)
          await objectOperations.clear()
          return [...downloads.values(), ...[...reservations].map(entry => entry.done)]
        })
        await Promise.all(pending)
        await driver.close()
      })()
      return closing
    },
  })
}
