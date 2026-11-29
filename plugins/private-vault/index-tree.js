import { VaultError, randomId } from './crypto.js'
import { isObjectId } from './protocol.js'

export const CHUNK_BYTES = 1024 * 1024
// File sizes must be represented exactly by JavaScript numbers.
export const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER
export const DERIVED_CHUNKS = 'hkdf-sha256-v1'
const MAX_NAME_BYTES = 1024
const MAX_MIME_BYTES = 256
const encoder = new TextEncoder()

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME_BYTES &&
    !/[\x00-\x1f\x7f]/.test(name) && encoder.encode(name).length <= MAX_NAME_BYTES
}

function validEntryName(name) {
  return validName(name) && name.trim().length > 0 && name !== '.' && name !== '..' && !/[\\/]/.test(name)
}

export function requireEntryName(name) {
  if (!validEntryName(name)) throw new VaultError('invalid_name')
}

function validFileMetadata(type, size, modifiedAt) {
  return typeof type === 'string' && type.length <= MAX_MIME_BYTES && /^[ -~]*$/.test(type) &&
    Number.isSafeInteger(size) && size >= 0 && validTime(modifiedAt)
}

function validTime(time) {
  return Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000
}

export function publicMetadata({ chunks, chunkScheme, ...entry }) {
  return entry
}

export function createDirectory(name, parentId) {
  return { id: randomId(), kind: 'directory', name, parentId, modifiedAt: Date.now() }
}

export function createFile(file, parentId, legacyName = false) {
  const { name, type, size, lastModified: modifiedAt } = file ?? {}
  if (!legacyName) requireEntryName(name)
  if (!validName(name) || !validFileMetadata(type, size, modifiedAt) || typeof file?.slice !== 'function') {
    throw new VaultError('limit')
  }
  return { id: randomId(), kind: 'file', name, parentId, type, size, modifiedAt, chunkScheme: DERIVED_CHUNKS }
}

export function readTree(index) {
  const legacy = index?.version === 1
  const values = legacy ? index.files : index?.entries
  if ((!legacy && index?.version !== 2 && index?.version !== 3) || !Array.isArray(values)) {
    throw new VaultError('integrity')
  }
  const byId = new Map()
  const byParent = new Map()
  const chunkIds = new Set()
  const siblingNames = new Map()
  const entries = values.map(value => {
    const { id, name, type, size, modifiedAt, chunks } = value ?? {}
    const kind = legacy ? 'file' : value?.kind
    const parentId = legacy ? null : value?.parentId
    if (!isObjectId(id) || byId.has(id) || (parentId !== null && !isObjectId(parentId)) ||
        !validName(name) || !validTime(modifiedAt)) throw new VaultError('integrity')

    let entry = { id, kind, name, parentId, modifiedAt }
    if (kind === 'file') {
      if (!validFileMetadata(type, size, modifiedAt)) throw new VaultError('integrity')
      if (index.version === 3 && value.chunkScheme === DERIVED_CHUNKS && chunks === undefined) {
        entry = { ...entry, type, size, chunkScheme: DERIVED_CHUNKS }
      } else {
        if (value.chunkScheme !== undefined || !Array.isArray(chunks) ||
            chunks.length !== Math.ceil(size / CHUNK_BYTES)) throw new VaultError('integrity')
        for (const chunkId of chunks) {
          if (!isObjectId(chunkId) || chunkIds.has(chunkId)) throw new VaultError('integrity')
          chunkIds.add(chunkId)
        }
        entry = { ...entry, type, size, chunks }
      }
    } else if (kind !== 'directory' || !validEntryName(name)) {
      throw new VaultError('integrity')
    }
    if (!byParent.has(parentId)) {
      byParent.set(parentId, [])
      siblingNames.set(parentId, new Map())
    }
    const names = siblingNames.get(parentId)
    const key = name.normalize('NFC')
    if (names.has(key) && !(parentId === null && names.get(key) === 'file' && kind === 'file')) {
      throw new VaultError('integrity')
    }
    names.set(key, kind)
    byParent.get(parentId).push(entry)
    byId.set(id, entry)
    return entry
  })

  const resolved = new Set([null])
  for (const { id } of entries) {
    if (resolved.has(id)) continue
    const path = new Set()
    for (let cursor = id; !resolved.has(cursor);) {
      if (path.has(cursor)) throw new VaultError('integrity')
      path.add(cursor)
      const { parentId } = byId.get(cursor)
      if (parentId !== null && byId.get(parentId)?.kind !== 'directory') throw new VaultError('integrity')
      cursor = parentId
    }
    for (const cursor of path) resolved.add(cursor)
  }
  return { entries, byId, byParent }
}

export function indexValue(entries) {
  if (entries.some(entry => entry.kind === 'file' && entry.chunkScheme === DERIVED_CHUNKS)) {
    return { version: 3, entries }
  }
  if (entries.some(entry => entry.kind === 'directory')) return { version: 2, entries }
  // Keep the flat format readable by older clients whenever there is no hierarchy to represent.
  return { version: 1, files: entries.map(({ kind, parentId, ...file }) => file) }
}

export function directoryEntries(tree, parentId) {
  if (parentId !== null && tree.byId.get(parentId)?.kind !== 'directory') throw new VaultError('invalid_parent')
  return tree.byParent.get(parentId) ?? []
}

export function requireUniqueName(siblings, name, legacyUpload = false) {
  const key = name.normalize('NFC')
  if (siblings.some(entry => entry.name.normalize('NFC') === key && (!legacyUpload || entry.kind === 'directory'))) {
    throw new VaultError('duplicate')
  }
}

export function moveEntries(tree, ids, parentId) {
  const siblings = directoryEntries(tree, parentId)
  if (!Array.isArray(ids)) throw new VaultError('missing')
  const selected = new Set(ids)
  for (const id of selected) {
    if (!tree.byId.has(id)) throw new VaultError('missing')
  }
  for (let cursor = parentId; cursor !== null; cursor = tree.byId.get(cursor).parentId) {
    if (selected.has(cursor)) throw new VaultError('cycle')
  }
  const names = new Set(siblings.map(entry => entry.name.normalize('NFC')))
  const moving = new Set()
  for (const id of selected) {
    const entry = tree.byId.get(id)
    if (entry.parentId === parentId) continue
    let ancestor = entry.parentId
    while (ancestor !== null && !selected.has(ancestor)) {
      ancestor = tree.byId.get(ancestor).parentId
    }
    // A selected descendant follows its selected folder.
    if (ancestor !== null) continue
    const key = entry.name.normalize('NFC')
    if (names.has(key)) throw new VaultError('duplicate')
    names.add(key)
    moving.add(id)
  }
  if (!moving.size) return tree.entries
  return tree.entries.map(entry => moving.has(entry.id) ? { ...entry, parentId } : entry)
}

export function subtree(tree, id) {
  if (!tree.byId.has(id)) throw new VaultError('missing')
  const pending = [tree.byId.get(id)]
  const removed = new Set()
  const files = []
  while (pending.length) {
    const entry = pending.pop()
    removed.add(entry.id)
    for (const child of tree.byParent.get(entry.id) ?? []) pending.push(child)
    if (entry.kind === 'file') files.push(entry)
  }
  return { entries: tree.entries.filter(entry => !removed.has(entry.id)), files }
}

export function planImport(tree, parentId, sources) {
  const stack = []
  const planned = []
  const active = new Set()

  function enter(items, destination, siblings = []) {
    if (!Array.isArray(items)) throw new VaultError('limit')
    if (active.has(items)) throw new VaultError('cycle')
    active.add(items)
    stack.push({ items, destination, names: new Set(siblings.map(entry => entry.name.normalize('NFC'))), next: 0 })
  }

  enter(sources, parentId, directoryEntries(tree, parentId))
  while (stack.length) {
    const frame = stack.at(-1)
    if (frame.next === frame.items.length) {
      active.delete(frame.items)
      stack.pop()
      continue
    }
    const source = frame.items[frame.next++]
    const { name, kind } = source ?? {}
    requireEntryName(name)
    const key = name.normalize('NFC')
    if (frame.names.has(key)) throw new VaultError('duplicate')
    frame.names.add(key)
    if (kind === 'directory') {
      const entry = createDirectory(name, frame.destination)
      planned.push(entry)
      enter(source.children, entry.id)
    } else {
      if (kind !== 'file' || typeof source.openFile !== 'function') throw new VaultError('limit')
      planned.push({ kind, name, parentId: frame.destination, openFile: source.openFile })
    }
  }
  return planned
}
