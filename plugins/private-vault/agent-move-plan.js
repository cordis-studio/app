import { VaultError } from './crypto.js'
import { requireEntryName } from './index-tree.js'

const identifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

// The source is one immutable description of a personal-storage subtree.
// A client cannot smuggle a second root or an unrelated entry into a move.
export function moveSourceTree(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new VaultError('invalid_source')
  const nodes = new Map()
  for (const value of entries) {
    if (!value || typeof value !== 'object' || !identifier.test(value.id) ||
        !(value.parentId === null || identifier.test(value.parentId)) ||
        !['file', 'directory'].includes(value.kind) || !Number.isSafeInteger(value.size) ||
        value.size < 0 || value.kind === 'directory' && value.size !== 0 ||
        typeof value.updatedAt !== 'string' || !Number.isSafeInteger(Date.parse(value.updatedAt)) ||
        Date.parse(value.updatedAt) < 0 || nodes.has(value.id)) {
      throw new VaultError('invalid_source')
    }
    try { requireEntryName(value.name) } catch { throw new VaultError('invalid_source') }
    nodes.set(value.id, { id: value.id, parentId: value.parentId, kind: value.kind, name: value.name,
      size: value.size, updatedAt: value.updatedAt, children: [] })
  }
  const root = nodes.get(entries[0].id)
  if (nodes.has(root.parentId)) throw new VaultError('invalid_source')
  for (const node of nodes.values()) {
    if (node === root) continue
    const parent = nodes.get(node.parentId)
    if (!parent || parent.kind !== 'directory') throw new VaultError('invalid_source')
    parent.children.push(node)
  }
  const pending = [root]
  const visited = new Set()
  while (pending.length) {
    const node = pending.pop()
    if (visited.has(node.id)) throw new VaultError('invalid_source')
    visited.add(node.id)
    pending.push(...node.children)
  }
  if (visited.size !== nodes.size) throw new VaultError('invalid_source')
  return root
}

export function moveSourceDescriptors(root) {
  const result = []
  const stack = [{ node: root, destination: result }]
  while (stack.length) {
    const { node, destination } = stack.pop()
    if (node.kind === 'file') {
      destination.push({ kind: 'file', name: node.name, openFile: async () => node })
    } else {
      const children = []
      destination.push({ kind: 'directory', name: node.name, children })
      for (const child of [...node.children].reverse()) stack.push({ node: child, destination: children })
    }
  }
  return result
}
