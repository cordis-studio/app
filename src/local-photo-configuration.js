import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { createLocalPhotoBridge } from './drivers/local-photo-bridge.js'

const photoId = /^photo-[0-9a-f]{32}$/
const locationId = /^[a-z0-9-]{1,80}$/
const subjectId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Optional, administrator-provisioned configuration. Old releases ignore
// this file, so a normal image rollback does not inherit a new config schema.
export async function readLocalPhotoConfiguration(dataDirectory) {
  const directory = join(dataDirectory, '.local-photo-bridge')
  let file
  try { file = await open(join(directory, 'config.json'), constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) { if (error?.code === 'ENOENT') return null; throw new Error('Local photo configuration unavailable') }
  let value
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 32768) throw new Error()
    value = JSON.parse(await file.readFile('utf8'))
  } catch { throw new Error('Invalid local photo configuration') }
  finally { await file.close() }
  if (!value || value.version !== 1 || !Array.isArray(value.roots) || !value.roots.length || value.roots.length > 16 ||
      typeof value.socketPath !== 'string' || !value.socketPath.startsWith('/') ||
      posix.normalize(value.socketPath) !== value.socketPath || /[\p{Cc}\p{Cs}]/u.test(value.socketPath) ||
      Object.keys(value).some(key => !['version', 'roots', 'socketPath'].includes(key))) throw new Error('Invalid local photo configuration')
  const ids = new Set(), photoIds = new Set()
  const roots = value.roots.map(root => {
    if (!root || Object.keys(root).some(key => !['photoId', 'locationId', 'label', 'canonicalRoot', 'subjects'].includes(key)) ||
        !photoId.test(root.photoId) || photoIds.has(root.photoId) || !locationId.test(root.locationId) || ids.has(root.locationId) ||
        typeof root.label !== 'string' || !root.label.trim() || root.label.length > 80 || /[\p{Cc}\p{Cs}]/u.test(root.label) ||
        typeof root.canonicalRoot !== 'string' || !root.canonicalRoot.startsWith('/') || root.canonicalRoot === '/' ||
        posix.normalize(root.canonicalRoot) !== root.canonicalRoot || /[\p{Cc}\p{Cs}]/u.test(root.canonicalRoot) ||
        !Array.isArray(root.subjects) || !root.subjects.length || root.subjects.length > 128 ||
        root.subjects.some(subject => !subjectId.test(subject))) throw new Error('Invalid local photo configuration')
    ids.add(root.locationId); photoIds.add(root.photoId)
    return { ...root, label: root.label.trim(), subjects: [...new Set(root.subjects)] }
  })
  const bridge = createLocalPhotoBridge(value.socketPath)
  const locations = roots.map(root => ({ id: root.locationId, label: root.label,
    root: root.canonicalRoot, subjects: root.subjects,
    operations: ['download', 'createDirectory', 'upload', 'rename', 'move', 'delete'] }))
  return Object.freeze({ bridge, roots, locations })
}
