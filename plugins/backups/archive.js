import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip, createGunzip } from 'node:zlib'

export const archiveLimits = Object.freeze({ entries: 1500, depth: 64 })
const blockSize = 512
const endOfArchive = Buffer.alloc(blockSize * 2)
const maxPathRecordBytes = archiveLimits.depth * 256 + 128
const maxTarNumber = 0o77777777777
const authorizationStep = 4 * 1024 * 1024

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

function paxRecord(key, value) {
  const field = ` ${key}=${value}\n`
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

export function createArchive({ entries, read, reportProgress, signal, authorize, beforeFinish }) {
  async function* tar() {
    for (const [index, { entry, path }] of entries.entries()) {
      signal.throwIfAborted()
      const seconds = Math.floor(Date.parse(entry.updatedAt) / 1000)
      const timestamp = Number.isFinite(seconds) && seconds > 0 && seconds <= maxTarNumber ? seconds : 0
      const directory = entry.kind === 'directory'
      const fits = /^[\u0020-\u007e]{1,100}$/.test(path)
      const alternate = 'entry-' + (index + 1)
      const pax = []
      if (!fits) pax.push(paxRecord('path', path))
      if (!directory && entry.size > maxTarNumber) pax.push(paxRecord('size', String(entry.size)))
      if (pax.length) {
        const data = Buffer.concat(pax)
        yield header('PaxHeaders/' + alternate, 'x', data.length, timestamp)
        yield data
        yield padding(data.length)
      }
      yield header(fits ? path : alternate, directory ? '5' : '0', directory || entry.size > maxTarNumber ? 0 : entry.size, timestamp)
      if (!directory) {
        const file = await read(entry.id)
        try {
          if (!sameEntries([entry], [file.entry])) throw archiveError('backup_source_changed')
          let size = 0, checked = 0
          for await (const chunk of file.stream) {
            signal.throwIfAborted()
            size += chunk.length
            if (size > entry.size) throw archiveError('backup_source_changed')
            if (size - checked >= authorizationStep) {
              if (authorize && await authorize() !== true) throw archiveError('forbidden')
              checked = size
            }
            yield chunk
          }
          if (size !== entry.size) throw archiveError('backup_source_changed')
        } finally { file.stream.destroy() }
        yield padding(entry.size)
      }
      if ((index + 1) % 25 === 0 || index + 1 === entries.length) {
        await reportProgress({ phase: 'archiving', completed: index + 1, total: entries.length })
      }
    }
    if (beforeFinish) await beforeFinish()
    signal.throwIfAborted()
    yield endOfArchive
  }
  const gzip = createGzip()
  const pumping = pipeline(Readable.from(tar()), gzip, { signal })
  pumping.catch(() => {})
  return Readable.from((async function* () {
    try {
      for await (const chunk of gzip) yield chunk
      await pumping
    } finally {
      gzip.destroy()
      await pumping.catch(() => {})
    }
  })(), { objectMode: false })
}

function invalidArchive() { return archiveError('backup_invalid_archive') }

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

function readPax(payload) {
  if (!payload.length || payload.length > maxPathRecordBytes) throw invalidArchive()
  const result = {}
  for (let offset = 0; offset < payload.length;) {
    const space = payload.indexOf(0x20, offset)
    if (space === -1) throw invalidArchive()
    const text = payload.subarray(offset, space).toString('latin1')
    if (!/^[1-9][0-9]*$/.test(text)) throw invalidArchive()
    const end = offset + Number(text)
    if (!Number.isSafeInteger(end) || end > payload.length || end <= space + 1 || payload[end - 1] !== 0x0a) throw invalidArchive()
    const record = payload.subarray(space + 1, end - 1)
    const equals = record.indexOf(0x3d)
    if (equals < 1) throw invalidArchive()
    const key = record.subarray(0, equals).toString('latin1')
    if (!['path', 'size'].includes(key) || Object.hasOwn(result, key)) throw invalidArchive()
    const value = record.subarray(equals + 1)
    if (key === 'path') result.path = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value)
    else {
      const decimal = value.toString('latin1')
      if (!/^(?:0|[1-9][0-9]*)$/.test(decimal) || !Number.isSafeInteger(Number(decimal))) throw invalidArchive()
      result.size = Number(decimal)
    }
    offset = end
  }
  return result
}

function normalizedPath(path) { return path.map(segment => segment.normalize('NFC')).join('/') }

// Buffer only the small tar headers and PAX records; file payloads remain in
// the decompressor's backpressured stream and are consumed before the next item.
export async function* readArchiveTree(stream, signal, authorize) {
  const gunzip = createGunzip()
  const pumping = pipeline(stream, gunzip, { signal })
  pumping.catch(() => {})
  const iterator = gunzip[Symbol.asyncIterator]()
  let pending = Buffer.alloc(0), ended = false, checked = 0
  const seen = new Set(), directories = new Set(['']), parents = []
  let pax, count = 0
  async function take(maximum) {
    while (!pending.length && !ended) {
      signal.throwIfAborted()
      const part = await iterator.next()
      if (part.done) { ended = true; break }
      pending = Buffer.from(part.value)
    }
    if (!pending.length) return null
    const value = pending.subarray(0, maximum)
    pending = pending.subarray(value.length)
    return value
  }
  async function exact(size) {
    const buffer = Buffer.alloc(size)
    for (let offset = 0; offset < size;) {
      const chunk = await take(size - offset)
      if (!chunk) throw invalidArchive()
      chunk.copy(buffer, offset); offset += chunk.length
    }
    return buffer
  }
  try {
    for (;;) {
      signal.throwIfAborted()
      const block = await exact(blockSize)
      if (block.equals(endOfArchive.subarray(0, blockSize))) {
        if (pax !== undefined || !(await exact(blockSize)).equals(endOfArchive.subarray(0, blockSize)) ||
            await take(1) !== null || parents.some(parent => !directories.has(parent))) throw invalidArchive()
        await pumping
        return
      }
      const magic = block.subarray(257, 265).toString('latin1')
      const checksum = block.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 0x20 : byte), 0)
      if (magic !== 'ustar\x0000' || numberField(block, 148, 8, '\0 ') !== checksum ||
          block.subarray(157, 257).some(byte => byte !== 0) || block.subarray(345, 500).some(byte => byte !== 0)) throw invalidArchive()
      const headerSize = numberField(block, 124, 12)
      const type = String.fromCharCode(block[156])
      if (type === 'x') {
        if (pax !== undefined || count >= archiveLimits.entries || headerSize > maxPathRecordBytes) throw invalidArchive()
        pax = readPax(await exact(headerSize))
        await exact(padding(headerSize).length)
        continue
      }
      const size = pax?.size ?? headerSize
      if (type !== '0' && !(type === '5' && size === 0 && pax?.size === undefined)) throw invalidArchive()
      const directory = type === '5', pathName = pax?.path ?? headerPath(block)
      pax = undefined
      if (directory !== pathName.endsWith('/')) throw invalidArchive()
      const path = (directory ? pathName.slice(0, -1) : pathName).split('/')
      if (path.length > archiveLimits.depth || !path.every(validSegment)) throw invalidArchive()
      const key = normalizedPath(path)
      if (seen.has(key) || count >= archiveLimits.entries) throw invalidArchive()
      count++; seen.add(key); parents.push(normalizedPath(path.slice(0, -1)))
      if (directory) directories.add(key)
      const time = numberField(block, 136, 12)
      let updatedAt
      try { if (time > 0) updatedAt = new Date(time * 1000).toISOString() } catch { throw invalidArchive() }
      if (directory) {
        yield { path, kind: 'directory', ...(updatedAt && { updatedAt }) }
      } else {
        let remaining = size
        const body = (async function* () {
          while (remaining > 0) {
            const chunk = await take(remaining)
            if (!chunk) throw invalidArchive()
            remaining -= chunk.length; checked += chunk.length
            if (checked >= authorizationStep) {
              if (authorize && await authorize() !== true) throw archiveError('forbidden')
              checked = 0
            }
            yield chunk
          }
        })()
        yield { path, kind: 'file', size, body, ...(updatedAt && { updatedAt }) }
        if (remaining !== 0) throw invalidArchive()
        await exact(padding(size).length)
      }
    }
  } catch (error) {
    if (signal.aborted || ['backup_too_large', 'backup_invalid_archive', 'forbidden'].includes(error?.code)) throw error
    throw invalidArchive()
  } finally {
    stream.destroy(); gunzip.destroy()
    await pumping.catch(() => {})
  }
}

export async function readArchiveContents(stream, signal, authorize) {
  const items = [], folders = new Map()
  for await (const item of readArchiveTree(stream, signal, authorize)) {
    if (item.kind === 'file') for await (const _chunk of item.body) { /* discard payload */ }
    if (item.kind === 'directory') folders.set(normalizedPath(item.path), items.length)
    items.push(item)
  }
  return items.map(({ path, kind, size, updatedAt }, id) => ({
    id, parentId: path.length > 1 ? folders.get(normalizedPath(path.slice(0, -1))) : null,
    name: path.at(-1), kind, size: kind === 'file' ? size : null, updatedAt: updatedAt ?? null,
  }))
}
