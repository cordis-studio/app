const entryId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const changeEvent = 'cordiss:media-playback'
const maxBookmarks = 48
const maxSnapshotLength = 16_384

function storageKey(owner) {
  return 'cordiss.media-playback.v1.' + encodeURIComponent(owner)
}

function versionOf(file) {
  if (entryId.test(file?.id ?? '') && Number.isSafeInteger(file.size) && file.size >= 0 &&
      typeof file.updatedAt === 'string' && Number.isFinite(Date.parse(file.updatedAt))) {
    return file.updatedAt + '|' + file.size
  }
  return null
}

function bookmarkable(seconds, duration) {
  const endMargin = Math.min(15, Math.max(0.5, duration * 0.05))
  return Number.isFinite(seconds) && Number.isFinite(duration) && seconds >= 1 && seconds < duration - endMargin
}

export function decodePlayback(raw) {
  if (!raw || raw.length > maxSnapshotLength) return []
  try {
    const records = JSON.parse(raw)
    if (!Array.isArray(records)) return []
    const unique = new Map()
    for (const item of records.slice(0, maxBookmarks)) {
      if (entryId.test(item?.id ?? '') && typeof item.version === 'string' && item.version.length <= 64 &&
          bookmarkable(item.seconds, item.duration) && !unique.has(item.id)) {
        unique.set(item.id, { id: item.id, version: item.version, seconds: item.seconds, duration: item.duration })
      }
    }
    return [...unique.values()]
  } catch {
    return []
  }
}

export function playbackSnapshot(owner) {
  if (!owner) return ''
  try { return window.localStorage.getItem(storageKey(owner)) ?? '' } catch { return '' }
}

export function subscribePlayback(owner, listener) {
  if (!owner) return () => {}
  const key = storageKey(owner)
  function changed(event) {
    if (event.type === changeEvent ? event.detail === key : event.key === key || event.key === null) listener()
  }
  window.addEventListener(changeEvent, changed)
  window.addEventListener('storage', changed)
  return () => {
    window.removeEventListener(changeEvent, changed)
    window.removeEventListener('storage', changed)
  }
}

export function playbackMatches(bookmark, file) {
  const version = versionOf(file)
  return Boolean(version && bookmark?.id === file.id && bookmark.version === version)
}

export function resumeTime(bookmarks, file, duration) {
  const bookmark = bookmarks.find(item => playbackMatches(item, file))
  if (!bookmark || !bookmarkable(bookmark.seconds, duration)) return null
  return bookmark.seconds
}

export function updatePlayback(bookmarks, file, seconds, duration) {
  const version = versionOf(file)
  if (!version || !Number.isFinite(seconds) || !Number.isFinite(duration) || duration <= 0) return bookmarks
  const remaining = bookmarks.filter(item => item.id !== file.id)
  if (!bookmarkable(seconds, duration)) return remaining.length === bookmarks.length ? bookmarks : remaining
  const position = Math.floor(seconds * 10) / 10
  const first = bookmarks[0]
  if (playbackMatches(first, file) && first.seconds === position && first.duration === duration) return bookmarks
  return [{ id: file.id, version, seconds: position, duration }, ...remaining].slice(0, maxBookmarks)
}

export function savePlayback(owner, file, seconds, duration) {
  if (!owner) return
  const bookmarks = decodePlayback(playbackSnapshot(owner))
  const next = updatePlayback(bookmarks, file, seconds, duration)
  if (next === bookmarks) return
  const key = storageKey(owner)
  try {
    if (next.length) window.localStorage.setItem(key, JSON.stringify(next))
    else window.localStorage.removeItem(key)
    window.dispatchEvent(new CustomEvent(changeEvent, { detail: key }))
  } catch {
    // Playback remains available if private-mode storage is unavailable.
  }
}
