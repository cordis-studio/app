import { imageMimeByName, thumbnailByteLimit } from './image-types.js'

function segmentName(source, segment) {
  if (source?.type !== 'google-drive' || !segment.startsWith('gd-')) return segment
  try {
    const raw = segment.slice(3).replace(/-/g, '+').replace(/_/g, '/')
    const bytes = Uint8Array.from(atob(raw + '='.repeat((4 - raw.length % 4) % 4)), char => char.charCodeAt(0))
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return Array.isArray(value) && typeof value[1] === 'string' ? value[1] : segment
  } catch { return segment }
}

export function remoteTrail(source, segments) {
  return segments.map((segment, index) => ({
    id: segments.slice(0, index + 1).join('/'), name: segmentName(source, segment), segment,
  }))
}

export function remoteListing(source, parent, listing) {
  if (!Array.isArray(listing?.entries)) throw new TypeError('Invalid remote listing')
  const entries = listing.entries.map(entry => {
    const segment = entry.pathSegment ?? (source.type === 'google-drive' ? null : entry.name)
    if (typeof entry.name !== 'string' || !['file', 'directory'].includes(entry.kind) ||
        typeof segment !== 'string' || !segment || segment.includes('/')) throw new TypeError('Invalid remote entry')
    const download = entry.kind === 'file' && (source.type === 'sftp' || source.type === 'google-drive' ? entry.capabilities?.download === true :
      source.type !== 'webdav' || entry.capabilities?.download !== false)
    const id = parent ? `${parent}/${segment}` : segment
    const isDavImage = source.type === 'webdav' && entry.kind === 'file' && Boolean(imageMimeByName(entry.name))
    const thumbnail = source.type === 'google-drive' ? entry.capabilities?.thumbnail === true : isDavImage &&
      Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= thumbnailByteLimit
    const preview = source.type === 'google-drive' ? entry.capabilities?.preview === true : isDavImage
    return { ...entry, id, segment, ...(source.type !== 'google-drive' && entry.cacheVersion && { cacheId: id }),
      capabilities: { download, thumbnail, preview } }
  })
  return { entries, capabilities: {}, truncated: listing.truncated === true, thumbnailCache: listing.thumbnailCache,
    ...(source.type === 'sftp' && Number.isSafeInteger(listing.nextCursor) && listing.nextCursor >= 0 && { nextCursor: listing.nextCursor }) }
}

export function remoteDownloadHref(sourceId, entry) {
  return '/v1/plugins/external-storage/content?' + new URLSearchParams({ source: sourceId, path: entry.id })
}

export function remotePreviewHref(sourceId, entry) {
  return '/v1/plugins/external-storage/preview?' + new URLSearchParams({ source: sourceId, path: entry.id })
}
