import {
  VaultError, decodeJson, encodeJson, fileKey, importMaster, seal, unseal, uploadBindingKey, uploadMailbox, uploadMailboxProof, uploadWriter,
} from './crypto.js'
import { DERIVED_CHUNKS, createDirectory, indexValue, readTree, requireEntryName } from './index-tree.js'
import { MAX_OBJECT_BYTES, decodeBytes, encodeBytes, isObjectId } from './protocol.js'

export const uploadFilePrefix = 'c0d155de90517ed0'
export const isUploadFile = id => isObjectId(id) && id.startsWith(uploadFilePrefix)

export function readMailbox(data) {
  const value = decodeJson(data)
  if (value?.format !== 'cordiss-upload-inbox-1' || !Array.isArray(value.files) ||
      !value.files.every(isUploadFile) || new Set(value.files).size !== value.files.length) throw new VaultError('integrity')
  return value.files
}
export function writeMailbox(files) {
  const bytes = encodeJson({ format: 'cordiss-upload-inbox-1', files })
  if (bytes.byteLength > MAX_OBJECT_BYTES) throw new VaultError('limit')
  return bytes
}
export function folderParts(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || new TextEncoder().encode(path).length > 4096) throw new VaultError('invalid_folder')
  const parts = path === '/' ? [] : path.slice(1).split('/').map(s => s.normalize('NFC'))
  for (const part of parts) requireEntryName(part)
  return parts
}
export function uploadName(name) {
  requireEntryName(name)
  if (/[\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw new VaultError('invalid_name')
  return name.normalize('NFC')
}

async function unsealJson(key, encoded, purpose, ...ids) {
  const data = await unseal(key, decodeBytes(encoded), purpose, ...ids)
  try { return decodeJson(data) } finally { data.fill(0) }
}

export async function prepareUpload(master, grant, path, tree) {
  if (!isObjectId(grant)) throw new VaultError('integrity')
  const parts = folderParts(path)
  let parentId = null
  for (const part of parts) {
    const entry = tree.byParent.get(parentId)?.find(e => e.kind === 'directory' && e.name.normalize('NFC') === part)
    if (!entry) throw new VaultError('folder_missing')
    parentId = entry.id
  }
  const mailbox = await uploadMailbox(master)
  const key = await uploadBindingKey(master, grant)
  const binding = await seal(key, encodeJson({ parentId, parts }), 'agent-upload-binding', mailbox, grant)
  const writer = await uploadWriter(master, grant)
  const proof = await uploadMailboxProof(master)
  try { return { mailbox, proof: encodeBytes(proof), writer: encodeBytes(writer), binding: encodeBytes(binding) } }
  finally { writer.fill(0); proof.fill(0) }
}

// The owner-only binding fixes the destination. The server receives just one
// fresh grant's writer, which cannot unlock the index or any earlier grant.
export async function uploadRecord(writer, grant, mailbox, binding, entry) {
  const key = await fileKey(writer, entry.id)
  const meta = await seal(key, encodeJson(entry), 'agent-upload-entry', mailbox, grant, entry.id)
  return encodeJson({ format: 1, grant, binding, meta: encodeBytes(meta) })
}

async function openRecord(master, mailbox, id, bytes) {
  const record = decodeJson(bytes)
  if (record?.format !== 1 || !isObjectId(record.grant) || !isUploadFile(id)) throw new VaultError('integrity')
  const grant = record.grant
  const destination = await unsealJson(await uploadBindingKey(master, grant), record.binding, 'agent-upload-binding', mailbox, grant)
  if (!destination || !(destination.parentId === null || isObjectId(destination.parentId)) || !Array.isArray(destination.parts) ||
      (destination.parts.length === 0) !== (destination.parentId === null)) throw new VaultError('integrity')
  try { for (const name of destination.parts) requireEntryName(name) }
  catch { throw new VaultError('integrity') }
  const raw = await uploadWriter(master, grant)
  let writer
  try { writer = await importMaster(raw) } finally { raw.fill(0) }
  const entry = await unsealJson(await fileKey(writer, id), record.meta, 'agent-upload-entry', mailbox, grant, id)
  if (entry?.id !== id || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
      !Number.isSafeInteger(entry.modifiedAt) || entry.modifiedAt < 0 || entry.modifiedAt > 8_640_000_000_000_000) throw new VaultError('integrity')
  try { uploadName(entry.name) } catch { throw new VaultError('integrity') }
  return { writer, destination, entry }
}

// An authenticated sidecar distinguishes an incoming file from an old random
// id with the same prefix. Ordinary files need no additional object read.
export async function fileMaterial(master, file, get, signal) {
  if (!isUploadFile(file.id) || file.chunkScheme !== DERIVED_CHUNKS) return { master }
  const record = await get(file.id, signal)
  if (!record) return { master }
  const incoming = await openRecord(master, await uploadMailbox(master), file.id, record.bytes)
  if (incoming.entry.size !== file.size) throw new VaultError('integrity')
  return { master: incoming.writer, sidecar: file.id }
}

function uniqueName(name, taken) {
  if (!taken.has(name.normalize('NFC'))) return name
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : ''
  let stem = extension ? name.slice(0, dot) : name
  const encoder = new TextEncoder()
  for (let sequence = 2; ; sequence++) {
    const suffix = ' (' + sequence + ')' + extension
    while (encoder.encode(stem + suffix).length > 1024) stem = Array.from(stem).slice(0, -1).join('')
    const result = stem + suffix
    if (!taken.has(result.normalize('NFC'))) return result
  }
}

export async function receiveUploads({ master, signal, get, readIndex, publish, compact, viewOnlyFallback }) {
  const mailbox = await uploadMailbox(master)
  for (let attempt = 0; attempt < 4; attempt++) {
    const box = await get(mailbox, signal)
    if (!box) return
    const ids = readMailbox(box.bytes)
    if (!ids.length) return
    const tree = await readIndex()
    const entries = [...tree.entries]
    const siblings = new Map()
    const children = parent => {
      if (!siblings.has(parent)) siblings.set(parent, new Map((tree.byParent.get(parent) ?? []).map(e => [e.name.normalize('NFC'), e])))
      return siblings.get(parent)
    }
    const retained = []
    for (let offset = 0; offset < ids.length; offset += 8) {
      const records = await Promise.all(ids.slice(offset, offset + 8).map(async id => {
        if (tree.byId.has(id)) return null
        const obj = await get(id, signal)
        if (!obj) return null
        try { return await openRecord(master, mailbox, id, obj.bytes) }
        catch (error) {
          if (error.code !== 'integrity' && !(error instanceof SyntaxError)) throw error
          return { unreadable: id }
        }
      }))
      for (const item of records) {
        if (!item) continue
        if (item.unreadable) { retained.push(item.unreadable); continue }
        const { destination, entry } = item
        let parent = destination.parentId
        if (parent !== null && tree.byId.get(parent)?.kind !== 'directory') {
          // If the original folder was removed, restore only the authorized path.
          // A file occupying that path leaves the receipt queued in this space.
          parent = null
          for (const part of destination.parts) {
            const bucket = children(parent)
            let directory = bucket.get(part)
            if (directory && directory.kind !== 'directory') { parent = undefined; break }
            if (!directory) { directory = createDirectory(part, parent); entries.push(directory); bucket.set(part, directory) }
            parent = directory.id
          }
          if (parent === undefined) { retained.push(entry.id); continue }
        }
        const bucket = children(parent)
        const name = uniqueName(entry.name, bucket)
        const file = { id: entry.id, name, parentId: parent, kind: 'file', size: entry.size,
          modifiedAt: entry.modifiedAt, type: 'application/octet-stream', chunkScheme: DERIVED_CHUNKS }
        entries.push(file); bucket.set(name.normalize('NFC'), file)
      }
    }
    const view = entries.length === tree.entries.length ? tree : readTree(indexValue(entries))
    try {
      if (entries.length !== tree.entries.length) {
        await publish(tree.version, entries)
      }
      if (retained.length !== ids.length) await compact(mailbox, box.version, writeMailbox(retained))
      return view
    } catch (error) {
      if (viewOnlyFallback && ['forbidden','limit'].includes(error.code)) {
        // A read-only owner can still view committed files. Reauthorize the
        // read in case the failure was caused by a wider permission change.
        if ((await readIndex()).version === tree.version) return view
        continue
      }
      if (error.code !== 'conflict' || attempt === 3) throw error
    }
  }
  throw new VaultError('conflict')
}
