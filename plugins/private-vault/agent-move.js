import { createHash, timingSafeEqual } from 'node:crypto'
import { CHUNK_BYTES } from './index-tree.js'
import { derivedChunkId, fileKey, seal, unseal } from './crypto.js'
import { uploadRecord, isUploadFile } from './agent-inbox.js'
import { blocks } from './agent-stream.js'
import { moveSourceTree } from './agent-move-plan.js'
import { MAX_OBJECT_BYTES, decodeBytes, isObjectId } from './protocol.js'

const vaultPermissions = Object.freeze([
  'storage:access', 'storage:read', 'storage:delete', 'private-vault:use',
  'storage:read:plugin:private-vault', 'storage:write:plugin:private-vault',
])
const fail = code => Object.assign(new Error(code), { code })
const same = (a, b) => a?.id === b?.id && a?.parentId === b?.parentId && a?.name === b?.name &&
  a?.kind === b?.kind && a?.size === b?.size && a?.updatedAt === b?.updatedAt

export function validateAgentMovePlan(entries, plan) {
  moveSourceTree(entries)
  if (!plan || !isObjectId(plan.indexId) || typeof plan.expected !== 'string' ||
      !isObjectId(plan.mailbox) || !Array.isArray(plan.files)) throw fail('invalid_plan')
  let index
  try { index = decodeBytes(plan.index, MAX_OBJECT_BYTES) } catch { throw fail('invalid_plan') }
  if (index.byteLength < 29) throw fail('invalid_plan')
  const sources = new Map(entries.filter(entry => entry.kind === 'file').map(entry => [entry.id, entry]))
  if (sources.size !== plan.files.length) throw fail('invalid_plan')
  const ids = new Set(), seen = new Set()
  for (const file of plan.files) {
    const entry = sources.get(file?.sourceId)
    if (!entry || seen.has(entry.id) || !isUploadFile(file.id) || ids.has(file.id) ||
        file.name !== entry.name || file.size !== entry.size || file.modifiedAt !== Date.parse(entry.updatedAt)) {
      throw fail('invalid_plan')
    }
    ids.add(file.id)
    seen.add(entry.id)
  }
  return index
}

async function currentSource(storage, principal, scope, entries, signal) {
  const expected = new Map(entries.map(entry => [entry.id, entry]))
  const queue = [entries[0]]
  const seen = new Set()
  for (let offset = 0; offset < queue.length; offset++) {
    signal.throwIfAborted()
    const node = queue[offset]
    if (seen.has(node.id)) throw fail('changed')
    seen.add(node.id)
    if (node.kind !== 'directory') continue
    const children = await storage.list(principal, scope, { parentId: node.id })
    for (const child of children) {
      const original = expected.get(child.id)
      if (!original || !same(original, child)) throw fail('changed')
      queue.push(original)
    }
  }
  if (seen.size !== expected.size) throw fail('changed')
}

async function checkCurrent(guard, principal, signal) {
  signal.throwIfAborted()
  const current = await guard.refreshPrincipal()
  if (!current || current.id !== principal.id || current.kind !== 'user' || current.credential?.kind !== 'session' ||
      !Array.isArray(current.permissions) || !vaultPermissions.every(permission => current.permissions.includes(permission))) {
    throw fail('authorization_revoked')
  }
}

// This runs entirely on the NAS after the owner-approved page has prepared an
// encrypted target index. The grant's writer cannot read older vault files.
export async function executeAgentMove({ entries, plan, grant, writer, principal, storage, guard, provider, signal }) {
  const index = validateAgentMovePlan(entries, plan)
  if (!isObjectId(grant) || !writer || !principal || !storage || !guard || !provider || !(signal instanceof AbortSignal)) {
    throw fail('invalid_plan')
  }
  const scope = 'user:' + principal.id
  const root = entries[0]
  let transaction, store, committed = false, trashAttempted = false
  const digests = new Map(), records = new Map()
  const sourceById = new Map(entries.map(entry => [entry.id, entry]))
  try {
    await checkCurrent(guard, principal, signal)
    const snapshot = await storage.createTransferSnapshot(principal, scope, root.id, {
      ...guard, leaseSignal: signal, requiredPermissions: vaultPermissions,
    })
    if (!same(root, snapshot.entry)) throw fail('changed')
    await currentSource(storage, principal, scope, entries, signal)
    store = await provider.open({ ownerId: principal.id, principal, signal })
    transaction = await store.begin()
    for (const file of plan.files) {
      await checkCurrent(guard, principal, signal)
      const opened = await storage.read(principal, scope, file.sourceId)
      if (!same(sourceById.get(file.sourceId), opened.entry)) {
        opened.stream.destroy()
        throw fail('changed')
      }
      const digest = createHash('sha256')
      const key = await fileKey(writer, file.id)
      let ordinal = 0
      try {
        for await (const block of blocks(opened.stream, file.size, signal)) {
          await checkCurrent(guard, principal, signal)
          digest.update(block)
          const id = await derivedChunkId(writer, file.id, ordinal)
          await store.stage({ transaction, id,
            data: await seal(key, block, 'chunk', file.id, id, ordinal, block.byteLength, file.size) })
          ordinal++
        }
      } finally {
        opened.stream.destroy()
      }
      digests.set(file.id, digest.digest())
      const record = await uploadRecord(writer, grant, plan.mailbox, plan.binding,
        { id: file.id, name: file.name, size: file.size, modifiedAt: file.modifiedAt })
      records.set(file.id, createHash('sha256').update(record).digest())
      await store.stage({ transaction, id: file.id, data: record })
    }
    await checkCurrent(guard, principal, signal)
    try {
      await store.commit({ transaction, id: plan.indexId, expected: plan.expected, data: index })
    } catch (error) {
      const head = await store.get(plan.indexId).catch(() => null)
      if (!head || !Buffer.from(head.data).equals(Buffer.from(index))) throw error
    }
    transaction = undefined
    committed = true
    const head = await store.get(plan.indexId)
    if (!head || !Buffer.from(head.data).equals(Buffer.from(index))) throw fail('unverified')

    // Re-read and authenticate every stored block before the source can be trashed.
    for (const file of plan.files) {
      const digest = createHash('sha256')
      const key = await fileKey(writer, file.id)
      const record = await store.get(file.id)
      if (!record || !timingSafeEqual(createHash('sha256').update(record.data).digest(), records.get(file.id))) {
        throw fail('unverified')
      }
      for (let ordinal = 0; ordinal < Math.ceil(file.size / CHUNK_BYTES); ordinal++) {
        await checkCurrent(guard, principal, signal)
        const id = await derivedChunkId(writer, file.id, ordinal)
        const object = await store.get(id)
        if (!object) throw fail('unverified')
        const length = Math.min(CHUNK_BYTES, file.size - ordinal * CHUNK_BYTES)
        const plain = await unseal(key, object.data, 'chunk', file.id, id, ordinal, length, file.size)
        try {
          if (plain.byteLength !== length) throw fail('unverified')
          digest.update(plain)
        } finally {
          plain.fill(0)
        }
      }
      const actual = digest.digest()
      try {
        if (!timingSafeEqual(actual, digests.get(file.id))) throw fail('unverified')
      } finally {
        actual.fill(0)
      }
    }
    await checkCurrent(guard, principal, signal)
    trashAttempted = true
    const receipt = await storage.trashTransferSnapshot(principal, scope, root.id, snapshot.snapshot, {
      ...guard, requiredObject: { namespace: 'plugin:private-vault', id: plan.indexId, version: head.version },
    })
    if (!receipt || receipt.id !== root.id || receipt.name !== root.name || receipt.kind !== root.kind ||
        receipt.originalParentId !== root.parentId) throw fail('unknown')
    return { moved: true, source_id: root.id }
  } catch (error) {
    if (committed && !trashAttempted) throw fail('source_retained')
    if (trashAttempted) throw fail(['conflict', 'forbidden', 'unauthenticated', 'aborted'].includes(error?.code)
      ? 'source_retained' : 'outcome_unknown')
    throw error
  } finally {
    for (const digest of digests.values()) digest.fill(0)
    for (const digest of records.values()) digest.fill(0)
    if (transaction && store) await store.abort(transaction).catch(() => {})
  }
}
