// Build a folder snapshot one page at a time. The caller decides when a
// background read may run; no thumbnails or originals are fetched here.
export async function buildPhotoFolderIndex({ firstPage, readPage, waitForTurn, signal, budgetBytes, scannedAt = Date.now() }) {
  if (!firstPage || typeof readPage !== 'function' || typeof waitForTurn !== 'function' ||
      !(signal instanceof AbortSignal) || !Number.isSafeInteger(budgetBytes) || budgetBytes <= 0) throw new TypeError('invalid_folder_scan')
  const entries = [], ids = new Set(), cursors = new Set(), encoder = new TextEncoder()
  const version = firstPage.directoryVersion ?? null
  let complete = true, used = 0, limited = false, page = firstPage
  for (;;) {
    signal.throwIfAborted()
    if (version && page.directoryVersion !== version) return null
    for (const entry of page.entries) {
      if (typeof entry.cacheId !== 'string' || !entry.cacheId || entry.cacheId.length > 256 ||
          typeof entry.cacheVersion !== 'string' || !entry.cacheVersion || entry.cacheVersion.length > 256 ||
          typeof entry.cacheRef !== 'string' || !entry.cacheRef || entry.cacheRef.length > 6000 || !/^[A-Za-z0-9_-]+$/.test(entry.cacheRef)) {
        complete = false; continue
      }
      if (ids.has(entry.cacheId)) { complete = false; continue }
      const compact = { cacheId: entry.cacheId, cacheVersion: entry.cacheVersion, name: entry.name,
        size: entry.size, updatedAt: entry.updatedAt, cacheRef: entry.cacheRef,
        ...(entry.previewSupport && { previewSupport: entry.previewSupport }), ...(entry.previewKind && { previewKind: entry.previewKind }) }
      const bytes = encoder.encode(JSON.stringify(compact)).byteLength + 1
      if (used + bytes > budgetBytes) { limited = true; break }
      used += bytes; ids.add(entry.cacheId); entries.push(entry)
    }
    const cursor = page.nextCursor
    if (limited || cursor === null) break
    if (typeof cursor !== 'string' || cursors.has(cursor)) throw new TypeError('invalid_folder_scan_cursor')
    cursors.add(cursor)
    if (!await waitForTurn(signal)) return null
    page = await readPage(cursor, signal)
  }
  return { entries, complete: complete && !limited, capacityLimited: limited,
    directoryVersion: version, scannedAt }
}
