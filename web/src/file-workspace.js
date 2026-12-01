import { createContext } from 'react'
import { requestPlugin } from './platform-client.js'

export const filesPath = '/app/plugins/storage'
export const FileWorkspace = createContext(null)
export const recentHref = `#${filesPath}/recent`
export const trashHref = `#${filesPath}/trash`

const entryIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/
const subjectIdPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/
const recentLimit = 25

function decodeSegments(value) {
  if (!value) return []
  const encoded = value.split('/')
  if (encoded.length > 64 || value.length > 16384) return null
  try {
    const parts = encoded.map(part => decodeURIComponent(part))
    return parts.every(part => part && part !== '.' && part !== '..' && !part.includes('/') && !part.includes('\0')) ? parts : null
  } catch { return null }
}

function encodedSegments(parts) {
  return parts.length ? '/' + parts.map(part => encodeURIComponent(part)).join('/') : ''
}

export function userFolderPath(ownerId, trail = []) {
  return `${filesPath}/users/${encodeURIComponent(ownerId)}` + encodedSegments(trail.map(entry => entry.name))
}

export function hostFolderPath(root, trail = []) {
  const rootParts = root.split('/').filter(Boolean)
  return `${filesPath}/filesystem` + encodedSegments([...rootParts, ...trail.map(entry => entry.name)])
}

export function remoteFolderPath(sourceId, trail = []) {
  return `${filesPath}/remote/${encodeURIComponent(sourceId)}` + encodedSegments(trail.map(entry =>
    typeof entry === 'string' ? entry : entry.pathSegment ?? entry.segment ?? entry.name))
}

export function remoteTasksPath(sourceId) {
  return `${filesPath}/remote-tasks/${encodeURIComponent(sourceId)}`
}

export function remoteDetailsPath(sourceId) {
  return `${filesPath}/remote-details/${encodeURIComponent(sourceId)}`
}

export function hostLocationForPath(locations, parts) {
  return locations.filter(location => typeof location.root === 'string' && location.root.startsWith('/'))
    .map(location => ({ location, root: location.root.split('/').filter(Boolean) }))
    .filter(({ root }) => root.every((part, index) => parts[index] === part))
    .sort((a, b) => b.root.length - a.root.length)[0]
}

export function resolveFileView(path) {
  if (path === filesPath || path === `${filesPath}/query`) return { type: 'home' }
  if (path === `${filesPath}/recent`) return { type: 'recent' }
  if (path === `${filesPath}/trash`) return { type: 'trash' }
  if (path === `${filesPath}/media`) return { type: 'media' }
  if (path?.startsWith(`${filesPath}/remote-details/`)) {
    const remoteId = path.slice(`${filesPath}/remote-details/`.length)
    return /^[a-z][a-z0-9-]{0,39}$/.test(remoteId) ? { type: 'remote-details', remoteId } : { type: 'invalid' }
  }
  if (path?.startsWith(`${filesPath}/remote-tasks/`)) {
    const remoteId = path.slice(`${filesPath}/remote-tasks/`.length)
    return /^[a-z][a-z0-9-]{0,39}$/.test(remoteId) ? { type: 'remote-tasks', remoteId } : { type: 'invalid' }
  }
  if (path?.startsWith(`${filesPath}/users/`)) {
    const [ownerId, ...raw] = path.slice(`${filesPath}/users/`.length).split('/')
    const parts = decodeSegments(raw.join('/'))
    return subjectIdPattern.test(ownerId) && parts ? { type: 'user-path', ownerId, parts } : { type: 'invalid' }
  }
  if (path === `${filesPath}/filesystem` || path?.startsWith(`${filesPath}/filesystem/`)) {
    const parts = decodeSegments(path.slice(`${filesPath}/filesystem`.length).replace(/^\//, ''))
    return parts ? { type: 'host-path', parts } : { type: 'invalid' }
  }
  if (path?.startsWith(`${filesPath}/remote/`)) {
    const [remoteId, ...raw] = path.slice(`${filesPath}/remote/`.length).split('/')
    const parts = decodeSegments(raw.join('/'))
    return /^[a-z][a-z0-9-]{0,39}$/.test(remoteId) && parts ? { type: 'remote', remoteId, parts } : { type: 'invalid' }
  }
  const fileId = path?.startsWith(`${filesPath}/recent/files/`) && path.slice(`${filesPath}/recent/files/`.length)
  if (fileId && entryIdPattern.test(fileId)) return { type: 'recent-file', fileId }
  const folderId = path?.startsWith(`${filesPath}/home/`) && path.slice(`${filesPath}/home/`.length)
  if (folderId && entryIdPattern.test(folderId)) return { type: 'folder', folderId }
  const locationId = path?.startsWith(`${filesPath}/locations/`) && path.slice(`${filesPath}/locations/`.length)
  return locationId && /^[a-z0-9-]+$/.test(locationId) ? { type: 'location', locationId } : null
}

export function homeFolderHref(folderId) {
  return `#${filesPath}/home/${folderId}`
}

export function recentFileHref(fileId) {
  return `${recentHref}/files/${fileId}`
}

export function hostLocationHref(locationId) {
  return `#${filesPath}/locations/${locationId}`
}

export function listHostLocations(signal) {
  return requestPlugin('host-files', 'locations', { signal })
}

export function listRemoteLocations(signal) {
  return requestPlugin('external-storage', 'sources', { signal })
}

export function remoteLocationHref(id) {
  return `#${filesPath}/remote/${id}`
}

function listHomeEntries(subjectId, signal, parentId) {
  return requestPlugin('storage', `user/${encodeURIComponent(subjectId)}/entries`, {
    signal, parameters: parentId ? { parentId } : undefined,
  })
}

export async function readDirectoryPath({ ownerId, locationId, parts }, signal) {
  signal.throwIfAborted()
  // The file view loads the destination itself. Resolve only the ancestors
  // needed to obtain signed IDs, avoiding a duplicate destination listing.
  if (parts.length === 0) return []
  let trail = []
  const list = async parentId => {
    if (locationId) {
      const result = await requestPlugin('host-files', 'listing', {
        parameters: { location: locationId, ...(parentId && { parentId }) }, signal,
      })
      return result.entries ?? []
    }
    return listHomeEntries(ownerId, signal, parentId)
  }
  let entries = await list()
  for (const [index, name] of parts.entries()) {
    signal.throwIfAborted()
    const entry = entries.find(item => item.kind === 'directory' && item.name === name)
    if (!entry) return null
    trail = [...trail, entry]
    if (index + 1 < parts.length) entries = await list(entry.id)
  }
  return trail
}

export async function listHomeFolders(subjectId, signal, parentId) {
  const entries = await listHomeEntries(subjectId, signal, parentId)
  return entries.filter(entry => entry.kind === 'directory')
}

const recentKey = subjectId => 'cordiss.storage.recent-folders.' + encodeURIComponent(subjectId)
const pinnedKey = subjectId => 'cordiss.storage.pinned-folders.' + encodeURIComponent(subjectId)

function validEntry(entry) {
  return typeof entry?.id === 'string' && entryIdPattern.test(entry.id) && typeof entry.name === 'string'
}

export function readPinnedFolders(subjectId) {
  try {
    const paths = JSON.parse(localStorage.getItem(pinnedKey(subjectId)) ?? '[]')
    return paths.filter(path => Array.isArray(path) && path.length > 0 && path.every(validEntry))
  } catch {
    return []
  }
}

export function writePinnedFolders(subjectId, paths) {
  try {
    if (paths.length) localStorage.setItem(pinnedKey(subjectId), JSON.stringify(paths))
    else localStorage.removeItem(pinnedKey(subjectId))
  } catch { /* Pins remain available in the current session without local storage. */ }
}

export function togglePinnedFolder(paths, trail, entry) {
  if (entry?.kind !== 'directory' || !validEntry(entry) || !trail.every(validEntry)) return paths
  if (paths.some(path => path.at(-1).id === entry.id)) return paths.filter(path => path.at(-1).id !== entry.id)
  return [[...trail, entry].map(({ id, name }) => ({ id, name })), ...paths]
}

export function recentVisitId(record) {
  return record.file?.id ?? record.trail.at(-1)?.id
}

export function readRecentVisits(subjectId) {
  try {
    const records = JSON.parse(localStorage.getItem(recentKey(subjectId)) ?? '[]')
    return records.filter(record => record && Number.isFinite(record.visitedAt) &&
      record.visitedAt > 0 && record.visitedAt <= 8_640_000_000_000_000 &&
      Array.isArray(record.trail) && record.trail.every(validEntry) &&
      (record.file === undefined ? record.trail.length > 0 : validEntry(record.file)))
      .slice(0, recentLimit)
  } catch {
    return []
  }
}

export function writeRecentVisits(subjectId, records) {
  try {
    localStorage.setItem(recentKey(subjectId), JSON.stringify(records))
  } catch { /* The current session can still show visits without local storage. */ }
}

export function addRecentVisit(records, path, file) {
  if (!file && !path.length) return records
  const trail = path.map(({ id, name }) => ({ id, name }))
  const record = { trail, visitedAt: Date.now(), ...(file && { file: { id: file.id, name: file.name } }) }
  return [record, ...records.filter(previous => recentVisitId(previous) !== recentVisitId(record))].slice(0, recentLimit)
}

export async function readRecentTarget(subjectId, trailKey, fileId, signal) {
  const trail = []
  let parentId
  for (const id of trailKey ? trailKey.split('/') : []) {
    const entries = await listHomeFolders(subjectId, signal, parentId)
    const folder = entries.find(entry => entry.id === id)
    if (!folder) return null
    trail.push(folder)
    parentId = folder.id
  }
  if (fileId) {
    const entries = await listHomeEntries(subjectId, signal, parentId)
    if (!entries.some(entry => entry.id === fileId && entry.kind === 'file')) return null
  }
  return trail
}

// Recent records are hints, not live entries. Resolve their IDs against the
// current user's authorized storage before presenting any action.
export async function readRecentWorkspace(subjectId, records, signal) {
  const listings = new Map()
  const list = parentId => {
    const key = parentId ?? ''
    if (!listings.has(key)) listings.set(key, listHomeEntries(subjectId, signal, parentId))
    return listings.get(key)
  }
  const result = []
  for (const record of records) {
    signal.throwIfAborted()
    let parentId, trail = [], valid = true
    for (const hint of record.trail) {
      const entries = await list(parentId)
      const folder = entries.find(entry => entry.kind === 'directory' && entry.id === hint.id)
      if (!folder) { valid = false; break }
      trail.push(folder); parentId = folder.id
    }
    if (!valid) continue
    let entry = trail.at(-1)
    if (record.file) {
      entry = (await list(parentId)).find(item => item.kind === 'file' && item.id === record.file.id)
      if (!entry) continue
    }
    if (!entry) continue
    const parents = record.file ? trail : trail.slice(0, -1)
    result.push({ id: entry.id, name: entry.name, kind: entry.kind, size: entry.size ?? null,
      updatedAt: new Date(record.visitedAt).toISOString(), origin: ['Home', ...parents.map(item => item.name)].join(' / '),
      hidden: entry.name.startsWith('.') || parents.some(item => item.name.startsWith('.')),
      trail, fileId: record.file ? entry.id : null })
  }
  signal.throwIfAborted()
  return result
}
