import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip, createGunzip } from 'node:zlib'

export const archiveLimits = Object.freeze({ bytes: 64 * 1024 ** 2, entries: 1500, depth: 64 })
const blockSize = 512
const endOfArchive = Buffer.alloc(blockSize * 2)
export const maxCompressedBytes = archiveLimits.bytes + 8 * 1024 ** 2
const maxExtractedBytes = archiveLimits.bytes + 32 * 1024 ** 2
const maxPathRecordBytes = archiveLimits.depth * 256 + 32

function archiveError(code) {
  return Object.assign(new Error(code), { code })
}

function octal(buffer, value, offset, length) {
  buffer.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii')
}

function header(name, type, size, timestamp) {
  const buffer = Buffer.alloc(blockSize)
  buffer.write(name, 0, 100, 'ascii')
  octal(buffer, type === '5' ? 0o700 : 0o600, 100, 8)
  octal(buffer, 0, 108, 8)
  octal(buffer, 0, 116, 8)
  octal(buffer, size, 124, 12)
  octal(buffer, timestamp, 136, 12)
  buffer.fill(0x20, 148, 156)
  buffer.write(type, 156, 1, 'ascii')
  buffer.write('ustar\0', 257, 6, 'ascii')
  buffer.write('00', 263, 2, 'ascii')
  const checksum = buffer.reduce((sum, byte) => sum + byte, 0)
  buffer.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return buffer
}

function paxPath(path) {
  const field = ` path=${path}\n`
  const bytes = Buffer.byteLength(field)
  let length = bytes + 1
  while (bytes + String(length).length !== length) length = bytes + String(length).length
  return Buffer.from(String(length) + field)
}

function padding(size) {
  return Buffer.alloc((blockSize - size % blockSize) % blockSize)
}

function validSegment(value) {
  return typeof value === 'string' && value.trim() !== '' && value !== '.' && value !== '..' &&
    !/[\\/\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value) <= 255
}

export function validRestoreName(value) {
  return validSegment(value) && value !== '.cordiss-backups' && Buffer.byteLength(value.normalize('NFC')) <= 255
}

function sameEntries(left, right) {
  const key = entry => [entry.id, entry.name, entry.kind, entry.size, entry.updatedAt]
  return JSON.stringify(left.map(key)) === JSON.stringify(right.map(key))
}

export async function planArchive({ list, parentId, excludedRoot, signal }) {
  const remaining = [{ parentId, prefix: '', depth: 0 }]
  const snapshots = []
  const entries = []
  const visited = new Set()
  let bytes = 0
  while (remaining.length) {
    signal.throwIfAborted()
    const folder = remaining.pop()
    const children = await list(folder.parentId)
    const included = folder.parentId === null ? children.filter(entry => entry.name !== excludedRoot) : children
    snapshots.push({ parentId: folder.parentId, children: included })
    for (const entry of included) {
      if (entries.length >= archiveLimits.entries || folder.depth >= archiveLimits.depth) throw archiveError('backup_too_large')
      if (!validSegment(entry.name) || visited.has(entry.id)) throw archiveError('invalid_input')
      visited.add(entry.id)
      const path = folder.prefix + entry.name
      if (entry.kind === 'directory') {
        entries.push({ entry, path: path + '/' })
        remaining.push({ parentId: entry.id, prefix: path + '/', depth: folder.depth + 1 })
      } else if (entry.kind === 'file' && Number.isSafeInteger(entry.size) && entry.size >= 0) {
        bytes += entry.size
        if (bytes > archiveLimits.bytes) throw archiveError('backup_too_large')
        entries.push({ entry, path })
      } else {
        throw archiveError('invalid_input')
      }
    }
  }
  return { entries, snapshots }
}

export async function verifyArchiveSource({ list, snapshots, excludedRoot, signal }) {
  for (const { parentId, children } of snapshots) {
    signal.throwIfAborted()
    const current = await list(parentId)
    const included = parentId === null ? current.filter(entry => entry.name !== excludedRoot) : current
    if (!sameEntries(children, included)) throw archiveError('backup_source_changed')
  }
}

export async function createArchive({ entries, read, reportProgress, signal }) {
  async function* tar() {
    for (const [index, { entry, path }] of entries.entries()) {
      signal.throwIfAborted()
      const seconds = Math.floor(Date.parse(entry.updatedAt) / 1000)
      const timestamp = Number.isFinite(seconds) && seconds > 0 && seconds <= 0o77777777777 ? seconds : 0
      const directory = entry.kind === 'directory'
      // Keep plain ustar records for simple paths. PAX can represent the full UTF-8 path.
      const fits = /^[\u0020-\u007e]{1,100}$/.test(path)
      const alternate = 'entry-' + (index + 1)
      if (!fits) {
        const data = paxPath(path)
        yield header('PaxHeaders/' + alternate, 'x', data.length, timestamp)
        yield data
        yield padding(data.length)
      }
      yield header(fits ? path : alternate, directory ? '5' : '0', directory ? 0 : entry.size, timestamp)
      if (!directory) {
        const file = await read(entry.id)
        try {
          if (!sameEntries([entry], [file.entry])) throw archiveError('backup_source_changed')
          let size = 0
          for await (const chunk of file.stream) {
            signal.throwIfAborted()
            size += chunk.length
            if (size > entry.size) throw archiveError('backup_source_changed')
            yield chunk
          }
          if (size !== entry.size) throw archiveError('backup_source_changed')
        } finally {
          file.stream.destroy()
        }
        yield padding(entry.size)
      }
      if ((index + 1) % 25 === 0 || index + 1 === entries.length) {
        await reportProgress({ phase: 'archiving', completed: index + 1, total: entries.length })
      }
    }
    yield endOfArchive
  }

  const chunks = []
  let bytes = 0
  const destination = new Writable({
    write(chunk, _encoding, done) {
      bytes += chunk.length
      if (bytes > maxCompressedBytes) return done(archiveError('backup_too_large'))
      chunks.push(chunk)
      return done()
    },
  })
  await pipeline(Readable.from(tar()), createGzip(), destination, { signal })
  return { chunks, bytes }
}

function invalidArchive() {
  return archiveError('backup_invalid_archive')
}

function numberField(block, start, width, end = '\0') {
  const value = block.subarray(start, start + width).toString('latin1')
  if (!value.endsWith(end) || !/^[0-7]+$/.test(value.slice(0, -end.length))) throw invalidArchive()
  return Number.parseInt(value, 8)
}

function headerPath(block) {
  const field = block.subarray(0, 100)
  const end = field.indexOf(0)
  const name = (end === -1 ? field : field.subarray(0, end)).toString('latin1')
  if (!/^[\u0020-\u007e]{1,100}$/.test(name)) throw invalidArchive()
  return name
}

function readPaxPath(payload) {
  if (!payload.length || payload.length > maxPathRecordBytes ||
      payload.at(-1) !== 0x0a) throw invalidArchive()
  const separator = payload.indexOf(0x20)
  const length = payload.subarray(0, separator).toString('latin1')
  if (separator === -1 || !/^[1-9][0-9]*$/.test(length) || Number(length) !== payload.length ||
      payload.subarray(separator + 1, separator + 6).toString('latin1') !== 'path=') throw invalidArchive()
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload.subarray(separator + 6, -1))
}

function restoreEntries(tar, signal) {
  const items = []
  const seen = new Set()
  const directories = new Set([''])
  let pendingPath
  let bytes = 0
  for (let offset = 0; offset + blockSize <= tar.length;) {
    signal.throwIfAborted()
    const block = tar.subarray(offset, offset + blockSize)
    if (block.equals(endOfArchive.subarray(0, blockSize))) {
      if (pendingPath !== undefined || !tar.subarray(offset).equals(endOfArchive)) throw invalidArchive()
      if (!items.every(item => directories.has(normalizedPath(item.path.slice(0, -1))))) throw invalidArchive()
      return items
    }
    const magic = block.subarray(257, 265).toString('latin1')
    const checksum = block.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 0x20 : byte), 0)
    if (magic !== 'ustar\x0000' || numberField(block, 148, 8, '\0 ') !== checksum ||
        block.subarray(157, 257).some(byte => byte !== 0) ||
        block.subarray(345, 500).some(byte => byte !== 0)) throw invalidArchive()
    const size = numberField(block, 124, 12)
    const end = offset + blockSize + Math.ceil(size / blockSize) * blockSize
    if (end > tar.length) throw invalidArchive()
    const payload = tar.subarray(offset + blockSize, offset + blockSize + size)
    const type = String.fromCharCode(block[156])
    offset = end
    if (type === 'x') {
      if (pendingPath !== undefined || items.length >= archiveLimits.entries) throw invalidArchive()
      pendingPath = readPaxPath(payload)
      continue
    }
    if (type !== '0' && !(type === '5' && size === 0)) throw invalidArchive()
    const directory = type === '5'
    const pathName = pendingPath ?? headerPath(block)
    pendingPath = undefined
    if (directory !== pathName.endsWith('/')) throw invalidArchive()
    const path = (directory ? pathName.slice(0, -1) : pathName).split('/')
    if (path.length > archiveLimits.depth || !path.every(validSegment)) throw invalidArchive()
    const key = normalizedPath(path)
    if (seen.has(key)) throw invalidArchive()
    seen.add(key)
    if (directory) directories.add(key)
    bytes += size
    if (bytes > archiveLimits.bytes || items.length >= archiveLimits.entries) throw archiveError('backup_too_large')
    const time = numberField(block, 136, 12)
    const name = { path, ...(time > 0 ? { updatedAt: new Date(time * 1000).toISOString() } : {}) }
    items.push(directory ? { ...name, kind: 'directory' } : { ...name, kind: 'file', bytes: payload })
  }
  throw invalidArchive()
}

function normalizedPath(path) {
  return path.map(segment => segment.normalize('NFC')).join('/')
}

export async function readArchiveTree(stream, signal) {
  const chunks = []
  let length = 0
  const destination = new Writable({
    write(chunk, _encoding, done) {
      length += chunk.length
      if (length > maxExtractedBytes) return done(archiveError('backup_too_large'))
      chunks.push(chunk)
      return done()
    },
  })
  try {
    await pipeline(stream, createGunzip(), destination, { signal })
    return restoreEntries(Buffer.concat(chunks, length), signal)
  } catch (error) {
    if (signal.aborted || ['backup_too_large', 'backup_invalid_archive'].includes(error?.code)) throw error
    throw invalidArchive()
  }
}

export async function readArchiveContents(stream, signal) {
  const items = await readArchiveTree(stream, signal)
  const folders = new Map()
  for (const [id, item] of items.entries()) {
    if (item.kind === 'directory') folders.set(normalizedPath(item.path), id)
  }
  return items.map(({ path, kind, bytes, updatedAt }, id) => ({
    id,
    parentId: path.length > 1 ? folders.get(normalizedPath(path.slice(0, -1))) : null,
    name: path.at(-1),
    kind,
    size: bytes?.length ?? null,
    updatedAt: updatedAt ?? null,
  }))
}
