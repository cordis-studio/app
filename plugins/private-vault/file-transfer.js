import { sha256 } from '@noble/hashes/sha2.js'
import { requireVaultCrypto, vaultCryptoIssue } from './crypto.js'
import { CHUNK_BYTES, MAX_FILE_BYTES } from './index-tree.js'

// The managed object store accepts at most this many staged objects per transaction.
const MAX_TRANSACTION_CHUNKS = 8192
// Match the vault page's Blob-download fallback when no save picker exists.
const MAX_FALLBACK_DOWNLOAD_BYTES = 64 * 1024 ** 2
const COMMIT_TIMEOUT_MS = 20_000
const mimeType = 'application/octet-stream'

function fail(code) {
  return Object.assign(new Error('Private vault transfer failed'), { code })
}

export function transferSupported({ target, locationId, entry }) {
  return target === 'entry' && locationId === null && entry?.capabilities?.delete === true &&
    (entry.kind === 'directory' || (entry.kind === 'file' && entry.capabilities.download === true))
}

function validName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name !== '.' && name !== '..' &&
    !/[\/\\\x00-\x1f\x7f]/u.test(name)
}

function sameSelectedEntry(entry, context) {
  const selected = context.entry
  return entry?.id === selected.id && entry.parentId === context.parentId && entry.name === selected.name &&
    entry.kind === selected.kind && entry.size === selected.size && entry.updatedAt === selected.updatedAt
}

function sourceNode(entry, parentId) {
  if (!entry || typeof entry.id !== 'string' || !entry.id || entry.parentId !== parentId ||
      !validName(entry.name) || !['file', 'directory'].includes(entry.kind)) throw fail('unsupported')
  const modifiedAt = Date.parse(entry.updatedAt)
  if (!Number.isSafeInteger(modifiedAt) || modifiedAt < 0) throw fail('unsupported')
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || (entry.kind === 'directory' && entry.size !== 0)) {
    throw fail('unsupported')
  }
  if (entry.kind === 'file' && entry.size > MAX_FILE_BYTES) throw fail('limit')
  return { entry, modifiedAt, children: [], digest: null }
}

async function planTree(root, list, signal, largeFileDownloadAvailable) {
  const plan = sourceNode(root, root.parentId)
  const pending = [plan]
  const visited = new Set()
  let chunks = 0
  while (pending.length) {
    signal.throwIfAborted()
    const node = pending.pop()
    if (visited.has(node.entry.id)) throw fail('unsupported')
    visited.add(node.entry.id)
    if (node.entry.kind === 'file') {
      if (!largeFileDownloadAvailable && node.entry.size > MAX_FALLBACK_DOWNLOAD_BYTES) throw fail('downloadLimit')
      chunks += Math.ceil(node.entry.size / CHUNK_BYTES)
      if (chunks > MAX_TRANSACTION_CHUNKS) throw fail('limit')
      continue
    }
    const rows = await list(node.entry.id, signal)
    signal.throwIfAborted()
    if (!Array.isArray(rows)) throw fail('unsupported')
    const names = new Set()
    for (const entry of rows) {
      const child = sourceNode(entry, node.entry.id)
      const key = child.entry.name.normalize('NFC')
      if (names.has(key)) throw fail('unsupported')
      names.add(key)
      node.children.push(child)
      pending.push(child)
    }
  }
  return plan
}

// uploadTree asks for one sequential 1 MiB slice at a time. Adapt the source
// stream to that interface without retaining the complete file or directory.
async function openSource(node, download, signal, active) {
  signal.throwIfAborted()
  if (node.opened) throw fail('unverified')
  node.opened = true
  const stream = await download(node.entry.id, signal)
  if (signal.aborted) await stream?.cancel?.().catch(() => {})
  signal.throwIfAborted()
  if (!stream || typeof stream.getReader !== 'function') throw fail('unverified')
  const reader = stream.getReader()
  const hash = sha256.create()
  let pending
  let pendingOffset = 0
  let offset = 0
  let closed = false

  async function close() {
    if (closed) return
    closed = true
    active.delete(close)
    signal.removeEventListener('abort', abort)
    if (pending) pending.fill(0)
    pending = undefined
    hash.destroy()
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  function abort() { void close() }
  active.add(close)
  signal.addEventListener('abort', abort, { once: true })

  async function next() {
    for (;;) {
      signal.throwIfAborted()
      const result = await reader.read()
      signal.throwIfAborted()
      if (result.done) return null
      if (!(result.value instanceof Uint8Array)) throw fail('unverified')
      if (result.value.byteLength) return result.value
    }
  }

  async function finish() {
    if (pending && pendingOffset < pending.byteLength) throw fail('changed')
    const extra = await next()
    if (extra) {
      extra.fill(0)
      throw fail('changed')
    }
    node.digest = hash.digest()
    await close()
  }

  async function slice(start, end) {
    signal.throwIfAborted()
    if (closed || start !== offset || !Number.isSafeInteger(end) || end <= start ||
        end > node.entry.size || end - start > CHUNK_BYTES) throw fail('unverified')
    const output = new Uint8Array(end - start)
    let written = 0
    try {
      while (written < output.length) {
        if (!pending || pendingOffset === pending.length) {
          pending = await next()
          pendingOffset = 0
          if (!pending) throw fail('changed')
        }
        const length = Math.min(output.length - written, pending.length - pendingOffset)
        const part = pending.subarray(pendingOffset, pendingOffset + length)
        output.set(part, written)
        part.fill(0)
        pendingOffset += length
        written += length
      }
      hash.update(output)
      offset = end
      if (offset === node.entry.size) await finish()
      return output.buffer
    } catch (error) {
      output.fill(0)
      await close()
      throw error
    }
  }

  try {
    if (node.entry.size === 0) await finish()
    return {
      name: node.entry.name, type: mimeType, size: node.entry.size, lastModified: node.modifiedAt,
      slice: (start, end) => ({ arrayBuffer: () => slice(start, end) }),
    }
  } catch (error) {
    await close()
    throw error
  }
}

function treeSources(root, download, active) {
  function make(node) {
    if (node.entry.kind === 'file') {
      return { kind: 'file', name: node.entry.name, openFile: ({ signal }) => openSource(node, download, signal, active) }
    }
    return { kind: 'directory', name: node.entry.name, children: [] }
  }
  const result = make(root)
  const pending = [{ node: root, source: result }]
  while (pending.length) {
    const { node, source } = pending.pop()
    if (node.entry.kind !== 'directory') continue
    for (const child of node.children) {
      const childSource = make(child)
      source.children.push(childSource)
      pending.push({ node: child, source: childSource })
    }
  }
  return [result]
}

async function verifyFile(node, target, layer, signal) {
  if (!node.digest || target.size !== node.entry.size || target.type !== mimeType ||
      target.modifiedAt !== node.modifiedAt) throw fail('unverified')
  const stream = await layer.download(target.id)
  if (signal.aborted) await stream?.cancel?.().catch(() => {})
  signal.throwIfAborted()
  if (!stream || typeof stream.getReader !== 'function') throw fail('unverified')
  const reader = stream.getReader()
  const hash = sha256.create()
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (!(value instanceof Uint8Array)) throw fail('unverified')
      try {
        size += value.byteLength
        if (size > node.entry.size) throw fail('unverified')
        hash.update(value)
      } finally {
        value.fill(0)
      }
    }
    const actual = hash.digest()
    try {
      if (size !== node.entry.size || !actual.every((byte, index) => byte === node.digest[index])) {
        throw fail('unverified')
      }
    } finally {
      actual.fill(0)
    }
  } finally {
    signal.removeEventListener('abort', abort)
    hash.destroy()
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function verifyTree(root, saved, layer, signal) {
  const roots = await layer.list()
  if (!Array.isArray(roots) || !Array.isArray(saved) || saved.length !== 1) throw fail('unverified')
  const rootMatches = roots.filter(entry => entry.id === saved[0]?.id)
  if (rootMatches.length !== 1) throw fail('unverified')
  const pending = [{ node: root, target: rootMatches[0], parentId: null }]
  const visited = new Set()
  while (pending.length) {
    signal.throwIfAborted()
    const { node, target, parentId } = pending.pop()
    if (!target?.id || visited.has(target.id) || target.parentId !== parentId ||
        target.name !== node.entry.name || target.kind !== node.entry.kind) throw fail('unverified')
    visited.add(target.id)
    if (node.entry.kind === 'file') {
      await verifyFile(node, target, layer, signal)
      continue
    }
    const children = await layer.list(target.id)
    if (!Array.isArray(children) || children.length !== node.children.length) throw fail('unverified')
    const byName = new Map(children.map(child => [child.name, child]))
    if (byName.size !== children.length) throw fail('unverified')
    for (const child of node.children) {
      pending.push({ node: child, target: byName.get(child.entry.name), parentId: target.id })
    }
  }
}

function isReceipt(receipt, root) {
  return receipt?.id === root.id && receipt.name === root.name && receipt.kind === root.kind &&
    receipt.originalParentId === root.parentId && typeof receipt.deletedAt === 'string'
}

// A 4xx response from the first attempt means no conditional trash was committed.
function definiteRejection(error) {
  return Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 && error.status !== 408
}

async function commitTrash(root, snapshot, trashSnapshot, checkAuthorization, signature, signal, onCommit) {
  signal.throwIfAborted()
  try {
    if (vaultCryptoIssue()) throw fail('retained')
    if (await checkAuthorization(signal) !== signature) throw fail('forbidden')
    if (vaultCryptoIssue()) throw fail('retained')
    signal.throwIfAborted()
  } catch {
    signal.throwIfAborted()
    throw fail('retained')
  }
  onCommit?.()
  let ambiguous = false
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      signal.throwIfAborted()
      const operation = AbortSignal.any([signal, AbortSignal.timeout(COMMIT_TIMEOUT_MS)])
      if (attempt && await checkAuthorization(operation) !== signature) throw fail('forbidden')
      signal.throwIfAborted()
      operation.throwIfAborted()
      if (vaultCryptoIssue()) throw fail('retained')
      const receipt = await trashSnapshot(root.id, snapshot, operation)
      if (!isReceipt(receipt, root)) throw fail('unknown')
      return receipt
    } catch (error) {
      if (ambiguous || signal.aborted) throw fail('unknown')
      if (error?.code === 'retained') throw error
      if (definiteRejection(error)) {
        throw fail(error.code === 'conflict' ? 'changed' : 'retained')
      }
      ambiguous = true
    }
  }
  throw fail('unknown')
}

export async function moveIntoVault({ context, layer, list, download, createSnapshot, trashSnapshot,
  checkAuthorization, signal = new AbortController().signal, onCommit, largeFileDownloadAvailable = false }) {
  requireVaultCrypto()
  if (!transferSupported(context)) throw fail('unsupported')
  const active = new Set()
  let plan
  try {
    signal.throwIfAborted()
    const signature = await checkAuthorization(signal)
    signal.throwIfAborted()
    let result
    try {
      result = await createSnapshot(context.entry.id, signal)
    } catch (error) {
      if (error?.code === 'transfer_limit_exceeded') throw fail('limit')
      throw error
    }
    signal.throwIfAborted()
    // Older hosts can ignore the request body. Never move unless the host
    // confirms that it binds the permissions to a locked commit.
    if (result?.authorization !== 'locked-v1') throw fail('unsupported')
    if (typeof result?.snapshot !== 'string' || !/^[\w-]{43}$/.test(result.snapshot)) throw fail('failed')
    if (!sameSelectedEntry(result.entry, context)) throw fail('changed')
    plan = await planTree(result.entry, list, signal, largeFileDownloadAvailable)
    let saved
    try {
      saved = await layer.uploadTree(treeSources(plan, download, active), { signal })
    } catch (error) {
      signal.throwIfAborted()
      if (['limit', 'duplicate', 'changed', 'unsupported'].includes(error?.code)) throw error
      // A lost commit response can leave a published copy; never delete in this case.
      throw fail('unverified')
    }
    signal.throwIfAborted()
    try {
      await verifyTree(plan, saved, layer, signal)
    } catch {
      signal.throwIfAborted()
      throw fail('unverified')
    }
    const receipt = await commitTrash(result.entry, result.snapshot, trashSnapshot, checkAuthorization, signature, signal, onCommit)
    return { saved: saved[0], receipt }
  } finally {
    await Promise.allSettled([...active].map(close => close()))
    if (plan) {
      const nodes = [plan]
      while (nodes.length) {
        const node = nodes.pop()
        node.digest?.fill(0)
        nodes.push(...node.children)
      }
    }
  }
}
