import { buildPhotoFolderIndex } from './photo-folder-index.js'

const pageSize = 120
const autoOriginalLimit = 8 * 1024 ** 2
const thumbnailDimension = 160
const thumbnailItemLimit = 128 * 1024
const thumbnailCacheLimit = 8 * 1024 ** 2
const thumbnailCountLimit = 80
const emptyPageBudget = 3
const maxCachedPhotos = 256
const snapshotInitialPhotos = 120
const snapshotBudgetBytes = 12 * 1024 * 1024
const snapshotFreshMs = 15 * 60 * 1000

function waitForRetry(signal, ms) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const finish = () => { signal.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, ms)
    function abort() { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

async function retryTransient(read, signal) {
  for (let attempt = 0;; attempt++) {
    try { return await read() } catch (error) {
      const status = error?.status
      if (signal.aborted || attempt >= 2 || !(status === undefined || status === 408 || status === 429 || status >= 500)) throw error
      await waitForRetry(signal, attempt ? 900 : 300)
    }
  }
}

function waitForVisibleOnline(signal) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      document.removeEventListener('visibilitychange', ready)
      window.removeEventListener('online', ready)
      signal.removeEventListener('abort', abort)
    }
    function ready() {
      if (document.hidden || navigator.onLine === false) return
      cleanup(); resolve()
    }
    function abort() { cleanup(); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
    document.addEventListener('visibilitychange', ready); window.addEventListener('online', ready)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort(); else ready()
  })
}

function photoHref(value, source, id, sharedOnly = false, allowThumbnail = false) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value, window.location.origin)
    const keys = [...url.searchParams.keys()]
    const contentPath = sharedOnly ? '/v1/plugins/media/shared-photo-content' : '/v1/plugins/media/photo-content'
    const thumbnailPath = sharedOnly ? '/v1/plugins/media/shared-photo-thumbnail' : '/v1/plugins/media/photo-thumbnail'
    if (url.origin !== window.location.origin || url.username || url.password || url.hash ||
        !(url.pathname === contentPath || allowThumbnail && url.pathname === thumbnailPath) || keys.length !== 2 ||
        url.searchParams.getAll('source').length !== 1 || url.searchParams.get('source') !== source ||
        url.searchParams.getAll('id').length !== 1 || url.searchParams.get('id') !== id) return null
    return url.pathname + url.search
  } catch { return null }
}

function validatePage(value, source, sharedOnly = false) {
  if (!value || !Array.isArray(value.entries) || value.entries.length > pageSize ||
      !(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length > 0 && value.nextCursor.length <= 16384)) {
    throw new TypeError('Invalid photo page')
  }
  const ids = new Set()
  const entries = value.entries.map(entry => {
    if (!entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 16384 || ids.has(entry.id) ||
        typeof entry.name !== 'string' || !entry.name || entry.kind !== 'file' || entry.mediaType !== 'image') {
      throw new TypeError('Invalid photo entry')
    }
    ids.add(entry.id)
    const unsupported = entry.previewSupport === 'unsupported'
    return { ...entry, path: Array.isArray(entry.path) ? entry.path.filter(value => typeof value === 'string') : [],
      safePreview: unsupported ? null : photoHref(entry.previewUrl, source, entry.id, sharedOnly),
      safeThumbnail: unsupported ? null : photoHref(entry.thumbnailUrl ?? entry.previewUrl, source, entry.id, sharedOnly, true) }
  })
  return { entries, nextCursor: value.nextCursor,
    directoryVersion: typeof value.directoryVersion === 'string' && value.directoryVersion.length <= 128 ? value.directoryVersion : null }
}

function cachedPageView(page) {
  if (!page || !Array.isArray(page.entries)) return null
  return { optimistic: true, cachedFirst: true, nextCursor: null, entries: page.entries.map(entry => ({ ...entry,
    id: JSON.stringify(['cached', entry.cacheId, entry.cacheVersion]), kind: 'file', mediaType: 'image', path: [],
    safePreview: null, safeThumbnail: null, fromCache: true })) }
}
const itemKey = entry => JSON.stringify([entry.cacheId, entry.cacheVersion])
const persistable = entry => typeof entry.cacheId === 'string' && Boolean(entry.cacheId) &&
  typeof entry.cacheVersion === 'string' && Boolean(entry.cacheVersion) && typeof entry.cacheRef === 'string' &&
  entry.cacheRef.length > 0 && entry.cacheRef.length <= 6000 && /^[A-Za-z0-9_-]+$/.test(entry.cacheRef)

function mergePhotoRows(previous, incoming) {
  const key = entry => typeof entry.cacheId === 'string' && entry.cacheId ? 'cache:' + entry.cacheId : 'id:' + entry.id
  const rows = [...previous], positions = new Map(rows.map((entry, index) => [key(entry), index]))
  for (const entry of incoming) {
    const identity = key(entry), index = positions.get(identity)
    if (index === undefined) { positions.set(identity, rows.length); rows.push(entry) }
    else rows[index] = entry
  }
  return rows
}

function createLimiter(maximum) {
  let active = 0
  const waiting = []
  function drain() {
    while (active < maximum && waiting.length) {
      const next = waiting.shift()
      next.signal.removeEventListener('abort', next.cancel)
      if (next.signal.aborted) { next.reject(new Error('aborted')); continue }
      active++
      let released = false
      next.resolve(() => { if (!released) { released = true; active--; drain() } })
    }
  }
  return signal => new Promise((resolve, reject) => {
    const item = { signal, resolve, reject, cancel() {
      const index = waiting.indexOf(item)
      if (index >= 0) waiting.splice(index, 1)
      reject(new Error('aborted'))
    } }
    if (signal.aborted) return reject(new Error('aborted'))
    signal.addEventListener('abort', item.cancel, { once: true })
    waiting.push(item); drain()
  })
}

function createMemoryThumbnailCache() {
  const values = new Map()
  let bytes = 0
  function remove(key) {
    const item = values.get(key)
    if (!item) return
    values.delete(key); bytes -= item.size; URL.revokeObjectURL(item.url)
  }
  return {
    get(key) {
      const item = key && values.get(key)
      if (!item) return null
      values.delete(key); values.set(key, item)
      return item.url
    },
    put(key, blob) {
      if (!key || !blob || blob.size <= 0 || blob.size > thumbnailItemLimit) return null
      remove(key)
      const url = URL.createObjectURL(blob)
      values.set(key, { url, size: blob.size }); bytes += blob.size
      while (values.size > thumbnailCountLimit || bytes > thumbnailCacheLimit) remove(values.keys().next().value)
      return values.has(key) ? url : null
    },
    remove,
    clear() { for (const key of [...values.keys()]) remove(key) },
  }
}

async function readSmallRaster(url, signal, { jpegOnly = false } = {}) {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    const error = new Error('unavailable')
    error.status = response.status
    if (response.status === 415) error.code = 'unsupported'
    throw error
  }
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (!(jpegOnly ? type === 'image/jpeg' : ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'].includes(type))) {
    await response.body.cancel().catch(() => {}); throw new Error('invalid_image')
  }
  const length = response.headers.get('content-length')
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > autoOriginalLimit)) {
    await response.body.cancel().catch(() => {})
    throw new Error('invalid_image')
  }
  const reader = response.body.getReader(), parts = []
  let size = 0, finished = false
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array) || value.byteLength > autoOriginalLimit - size) throw new Error('invalid_image')
      parts.push(value); size += value.byteLength
    }
    if (!size || length !== null && size !== Number(length)) throw new Error('invalid_image')
    finished = true
    return new Blob(parts, { type })
  } finally {
    if (!finished) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Native image elements do not expose HTTP status. On failure only, inspect
// the same authorized route and cancel its body immediately after headers.
async function imageFailureStatus(url, signal) {
  try {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    const status = response.status
    await response.body?.cancel().catch(() => {})
    return status
  } catch { return 0 }
}

export function createPhotoGallery({ React, ui, icons = {}, MediaPreview }) {
  const { useEffect, useLayoutEffect, useMemo, useRef, useState } = React
  const { Button, Dialog, DialogPanel, StatusMessage } = ui
  const { Image, Download } = icons
  const limiter = createLimiter(2)
  const thumbnailLimiter = createLimiter(4)

  function PhotoThumbnail({ file, limiter, cache, cacheNamespace, sourceId, offlineStore, active, previewStatus, onPreviewStatus, onThumbnailStatus, onCacheState, iconView = false }) {
    const element = useRef(null)
    const [visible, setVisible] = useState(false)
    const [image, setImage] = useState(null)
    const [loading, setLoading] = useState(null)
    const effectiveNamespace = offlineStore?.namespace ?? cacheNamespace
    const stable = effectiveNamespace && typeof file.cacheId === 'string' && file.cacheId.length > 0 && file.cacheId.length <= 256 &&
      typeof file.cacheVersion === 'string' && file.cacheVersion.length > 0 && file.cacheVersion.length <= 256
    const cacheKey = stable ? JSON.stringify([effectiveNamespace, file.cacheId, file.cacheVersion,
      file.previewSupport === 'embedded' ? 'embedded' : 'regular']) :
      Number.isSafeInteger(file.size) && file.size >= 0 && typeof file.updatedAt === 'string' &&
      Number.isFinite(Date.parse(file.updatedAt)) ? JSON.stringify([file.id, file.size, file.updatedAt]) : null
    const embedded = file.previewSupport === 'embedded'
    const dedicatedThumbnail = Boolean(file.safeThumbnail && file.safePreview && file.safeThumbnail !== file.safePreview)
    const directRaster = !embedded && !dedicatedThumbnail && /\.(?:jpe?g|png|gif|webp|avif|bmp)$/i.test(file.name) &&
      (file.size == null || Number.isSafeInteger(file.size) && file.size > autoOriginalLimit)
    const url = file.safeThumbnail && (embedded ? previewStatus !== 'unsupported' :
      dedicatedThumbnail || directRaster ? previewStatus !== 'unsupported' : Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= autoOriginalLimit)
      ? file.safeThumbnail : null
    const hasLocalCache = file.previewSupport !== 'unsupported' && previewStatus !== 'unsupported' && Boolean(offlineStore) && stable
    useEffect(() => {
      const node = element.current
      if (!node) return
      if (typeof IntersectionObserver === 'function') {
        const observer = new IntersectionObserver(entries => setVisible(Boolean(entries[0]?.isIntersecting)))
        observer.observe(node)
        return () => observer.disconnect()
      }
      const check = () => {
        const rect = node.getBoundingClientRect()
        setVisible(rect.bottom >= 0 && rect.right >= 0 && rect.top <= window.innerHeight && rect.left <= window.innerWidth)
      }
      check(); window.addEventListener('scroll', check, true); window.addEventListener('resize', check)
      return () => { window.removeEventListener('scroll', check, true); window.removeEventListener('resize', check) }
    }, [])
    useEffect(() => {
      const cachedImage = visible && active && (url || hasLocalCache) ? cache.get(cacheKey) : null
      setImage(cachedImage)
      setLoading(null)
      if (!visible || !active) return
      onCacheState(cachedImage ? 'found' : hasLocalCache ? 'pending' : 'missing')
      if (!(url || hasLocalCache)) return
      const controller = new AbortController()
      let release, temporary, rawUrl, directNode, networkDone = false
      const cached = cachedImage ? Promise.resolve(cachedImage) : hasLocalCache ?
        offlineStore.readThumbnail(sourceId, file.cacheId, file.cacheVersion).catch(() => null) :
        Promise.resolve(null)
      void cached.then(value => {
        if (controller.signal.aborted) return
        const thumbnail = cachedImage ? value : value && cache.put(cacheKey, value)
        if (thumbnail) { setImage(thumbnail); onCacheState('found'); return }
        onCacheState('missing')
        if (!url) return
        return limiter(controller.signal).then(async done => {
          release = done
          if (controller.signal.aborted) return done()
          try {
            function loadDirect(target) {
              networkDone = true
              setLoading({ url: target, direct: true, release: done, controller,
                attach(node) { if (node) directNode = node }, temporary(value) { temporary = value },
                clearRaw() { if (directNode) { directNode.removeAttribute('src'); directNode = null } } })
            }
            if (directRaster) { loadDirect(url); return }
            let blob
            try { blob = await readSmallRaster(url, controller.signal, { jpegOnly: embedded || dedicatedThumbnail }) }
            catch (error) {
              if (!dedicatedThumbnail || error?.status !== 415 || !file.safePreview) throw error
              if (file.size == null || file.size > autoOriginalLimit) { loadDirect(file.safePreview); return }
              blob = await readSmallRaster(file.safePreview, controller.signal)
            }
            networkDone = true
            if (controller.signal.aborted) return done()
            rawUrl = URL.createObjectURL(blob)
            setLoading({ url: rawUrl, release: done, controller, temporary(value) { temporary = value },
              clearRaw() { if (rawUrl) { URL.revokeObjectURL(rawUrl); rawUrl = null } } })
          } catch (error) {
            done()
            if (!controller.signal.aborted) {
              if ([401, 403, 404, 415].includes(error?.status)) { cache.remove(cacheKey); setImage(null); onCacheState('missing') }
              else onThumbnailStatus(file.id, true)
              onPreviewStatus(file.id, error?.code === 'unsupported' ? 'unsupported' : 'unavailable')
            }
          }
        })
      }).catch(() => {})
      return () => {
        controller.abort()
        if (directNode) { directNode.removeAttribute('src'); directNode = null }
        if (networkDone) release?.()
        if (rawUrl) URL.revokeObjectURL(rawUrl)
        if (temporary) URL.revokeObjectURL(temporary)
      }
    }, [visible, active, url, limiter, cache, cacheKey, hasLocalCache, offlineStore, sourceId, embedded, directRaster, dedicatedThumbnail,
      file.id, file.size, file.safePreview, onPreviewStatus, onThumbnailStatus, onCacheState])
    function loaded(event) {
      const pending = loading, original = event.currentTarget
      if (!pending) return
      try {
        const width = original.naturalWidth, height = original.naturalHeight
        if (!width || !height) throw new Error('invalid_image')
        const scale = Math.min(1, thumbnailDimension / Math.max(width, height))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale))
        const context = canvas.getContext('2d')
        if (!context) throw new Error('unavailable')
        context.drawImage(original, 0, 0, canvas.width, canvas.height)
        if (offlineStore && persistable(file) && file.previewSupport !== 'unsupported') {
          void offlineStore.writeThumbnail(sourceId, file.cacheId, file.cacheVersion, canvas).catch(() => {})
        }
        canvas.toBlob(blob => {
          pending.release(); pending.clearRaw()
          if (pending.controller.signal.aborted) return
          let next = cache.put(cacheKey, blob)
          if (!next && blob && blob.size > 0 && blob.size <= thumbnailItemLimit) {
            next = URL.createObjectURL(blob); pending.temporary(next)
          }
          setImage(next); setLoading(null); onCacheState(next ? 'found' : 'missing')
          onThumbnailStatus(file.id, false); onPreviewStatus(file.id, 'ready')
        }, 'image/webp', 0.72)
      } catch {
        pending.release(); pending.clearRaw()
        if (!pending.controller.signal.aborted) { setLoading(null); onThumbnailStatus(file.id, true); onPreviewStatus(file.id, 'unavailable') }
      }
    }
    return <span ref={element} className={iconView ? 'storage-file-thumbnail-box media-photo-thumbnail' : 'media-card-cover'} data-media-kind="image">
      {image ? <img src={image} alt="" loading="lazy" decoding="async" /> :
        Image ? <Image aria-hidden="true" size={26} /> : <span aria-hidden="true">{file.name}</span>}
      {loading && <img className="media-photo-loader" src={loading.url} ref={loading.attach} alt="" decoding="async" referrerPolicy="no-referrer"
        onLoad={loaded} onError={() => {
          if (loading.direct) {
            const pending = loading
            if (pending.handled) return
            pending.handled = true; pending.clearRaw()
            void imageFailureStatus(pending.url, pending.controller.signal).then(status => {
              if (pending.controller.signal.aborted) return
              if ([401, 403, 404, 415].includes(status)) { cache.remove(cacheKey); setImage(null); onCacheState('missing') }
              else onThumbnailStatus(file.id, true)
              onPreviewStatus(file.id, status === 415 ? 'unsupported' : 'unavailable')
            }).finally(() => { pending.release(); if (!pending.controller.signal.aborted) setLoading(null) })
            return
          }
          loading.release(); loading.clearRaw()
          if (!loading.controller.signal.aborted) { setLoading(null); onThumbnailStatus(file.id, true); onPreviewStatus(file.id, 'unavailable') }
        }} />}
    </span>
  }

  function GalleryThumbnail({ file, cache, source, offlineStore, selected, previewStatus, onPreviewStatus, onThumbnailStatus }) {
    const [cacheState, setCacheState] = useState('pending')
    const activeLimiter = file.safeThumbnail && file.safePreview && file.safeThumbnail !== file.safePreview ? thumbnailLimiter : limiter
    return <PhotoThumbnail {...{ file, cache, offlineStore, previewStatus, onPreviewStatus, onThumbnailStatus }} limiter={activeLimiter}
      cacheNamespace={source.cacheNamespace} sourceId={source.id} active={!selected} onCacheState={setCacheState} iconView />
  }

  function PhotoCard({ file, cache, source, offlineStore, selected, previewStatus, onPreviewStatus, onThumbnailStatus, onSelect, t }) {
    const [cacheState, setCacheState] = useState('pending')
    const activeLimiter = file.safeThumbnail && file.safePreview && file.safeThumbnail !== file.safePreview ? thumbnailLimiter : limiter
    return <li><button type="button" className="media-card" onClick={() => onSelect(file)}>
      <PhotoThumbnail file={file} limiter={activeLimiter} cache={cache} cacheNamespace={source.cacheNamespace}
        sourceId={source.id} offlineStore={offlineStore} active={!selected} previewStatus={previewStatus}
        onPreviewStatus={onPreviewStatus} onThumbnailStatus={onThumbnailStatus} onCacheState={setCacheState} />
      <span className="media-card-name" title={file.name}>{file.name}</span>
      {file.previewSupport === 'unsupported' && <span className="media-card-note">{t('media.previewUnsupported')}</span>}
      {file.previewSupport !== 'unsupported' && previewStatus === 'unsupported' && <span className="media-card-note">{t('media.previewUnsupported')}</span>}
      {file.previewSupport !== 'unsupported' && previewStatus === 'unavailable' && cacheState === 'missing' &&
        <span className="media-card-note">{t('media.locationUnavailable')}</span>}
      <span className="media-card-meta"><span className="media-card-location" title={file.path.join(' / ')}>{file.path.join(' / ')}</span></span>
    </button></li>
  }

  function PhotoDialog({ file, t, locale, onClose, limiter, previewStatus, onPreviewStatus }) {
    const [error, setError] = useState(false)
    const [embeddedImage, setEmbeddedImage] = useState(null)
    const [embeddedError, setEmbeddedError] = useState(previewStatus === 'unsupported' ? 'unsupported' : null)
    const embedded = file.previewSupport === 'embedded'
    useEffect(() => {
      if (!embedded || !file.safePreview || previewStatus === 'unsupported') return
      const controller = new AbortController()
      let objectUrl
      limiter(controller.signal).then(async release => {
        try {
          const blob = await readSmallRaster(file.safePreview, controller.signal, { jpegOnly: true })
          if (controller.signal.aborted) return
          objectUrl = URL.createObjectURL(blob)
          setEmbeddedImage(objectUrl); setEmbeddedError(null); onPreviewStatus(file.id, 'ready')
        } catch (cause) {
          if (!controller.signal.aborted) {
            const status = cause?.code === 'unsupported' ? 'unsupported' : 'unavailable'
            setEmbeddedError(status); onPreviewStatus(file.id, status)
          }
        } finally { release() }
      }).catch(() => {})
      return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
    }, [embedded, file.id, file.safePreview, limiter, onPreviewStatus, previewStatus === 'unsupported'])
    const unavailable = file.previewSupport === 'unsupported' || embeddedError === 'unsupported' ? t('media.previewUnsupported') :
      embeddedError === 'unavailable' || embedded && error ? t('media.locationUnavailable') :
      !file.safePreview ? t('media.locationUnavailable') : t('media.previewFailed')
    const size = Number.isSafeInteger(file.size) && file.size >= 0
      ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(file.size / (1024 ** 2)) + ' MiB' : '—'
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPanel title={file.name} icon={Image ? <Image aria-hidden="true" /> : undefined} side="right" mobile="fullscreen"
        closeLabel={t('media.close')} description={size}
        footer={file.safePreview && !embedded && <Button asChild variant="outline"><a href={file.safePreview} download={file.name} referrerPolicy="no-referrer">
          {Download && <Download aria-hidden="true" />}{t('media.download')}
        </a></Button>}>
        <div className="media-preview-body" data-media-kind="image">
          {embedded && embeddedImage && !error && !embeddedError && file.previewKind === 'thumbnail' && <StatusMessage kind="info">{t('media.thumbnailOnly')}</StatusMessage>}
          {!file.safePreview || error || embeddedError ? <StatusMessage kind="info">{unavailable}</StatusMessage> :
            embedded ? embeddedImage && <MediaPreview file={file} imageSrc={embeddedImage} onError={() => setError(true)} /> :
              <MediaPreview file={file} imageSrc={file.safePreview} onError={() => setError(true)} />}
        </div>
      </DialogPanel>
    </Dialog>
  }

  return function PhotoGallery({ source, directory, sharedOnly = false, requestPlugin, t, locale, onLoadingChange, optimisticPage: providedSnapshot, offlineStore, cacheDirectoryKey,
    invalidatedEntries, checkCached, onStaleChange, onExplicitInvalid, onInvalidCursor, FilePage, renderToolbar, compact, directories = [],
    directoryLoading = false, directoryNextCursor = null, directoryError = false, loadMoreDirectories, initialListing,
    galleryTrail = [], onTrailChange, listDirectories, onDirectoryOpen, toolbarActions = [], toolbarStatus }) {
    const [localSnapshot, setLocalSnapshot] = useState(null)
    const [visibleCached, setVisibleCached] = useState(snapshotInitialPhotos)
    const optimisticSnapshot = localSnapshot ?? providedSnapshot
    const optimisticPage = useMemo(() => optimisticSnapshot ? { ...optimisticSnapshot,
      entries: optimisticSnapshot.entries.slice(0, visibleCached) } : null, [optimisticSnapshot, visibleCached])
    const [cursors, setCursors] = useState([null])
    const [index, setIndex] = useState(0)
    const initialPage = useMemo(() => cachedPageView(optimisticPage), [])
    const [state, setState] = useState(() => initialPage ? { phase: 'ready', value: initialPage } : { phase: 'loading' })
    const [accumulated, setAccumulated] = useState(() => initialPage?.entries ?? [])
    const accumulatedRef = useRef(accumulated); accumulatedRef.current = accumulated
    const directoriesRef = useRef(directories); directoriesRef.current = directories
    const [pageError, setPageError] = useState(null), [nearEnd, setNearEnd] = useState(false)
    const sentinel = useRef(null), requestedCursors = useRef(new Set()), pendingNext = useRef(null), requestedDirectory = useRef(null)
    const [updating, setUpdating] = useState(false)
    const [checking, setChecking] = useState(false)
    const [checkGeneration, setCheckGeneration] = useState(0)
    const [listingFailed, setListingFailed] = useState(false)
    const [checkingFailed, setCheckingFailed] = useState(false)
    const [thumbnailFailures, setThumbnailFailures] = useState(() => new Set())
    const thumbnailStatus = React.useCallback((id, failed) => setThumbnailFailures(previous => {
      if (previous.has(id) === failed) return previous
      const next = new Set(previous)
      if (failed) next.add(id); else next.delete(id)
      return next
    }), [])
    const [selected, setSelected] = useState(null)
    const [previewStatuses, setPreviewStatuses] = useState({})
    const setPreviewStatus = React.useCallback((id, status) => setPreviewStatuses(previous =>
      previous[id] === status ? previous : { ...previous, [id]: status }), [])
    const [generation, setGeneration] = useState(0)
    const cache = useRef(new Map())
    const storeRef = useRef(offlineStore)
    storeRef.current = offlineStore
    const invalidRef = useRef(onExplicitInvalid); invalidRef.current = onExplicitInvalid
    const foregroundBusy = useRef(false)
    const scanFirst = useRef(null), scanLive = useRef(null), completedScan = useRef(null)
    const [scanGeneration, setScanGeneration] = useState(0)
    const fresh = useRef(false)
    const validated = useRef(new Set())
    const latestFresh = useRef(null)
    const firstFresh = useRef(null)
    const denied = useRef(new Set((invalidatedEntries ?? []).map(itemKey)))
    const priorCachedKeys = useRef(new Set((optimisticPage?.entries ?? []).map(itemKey)))
    const savedFirst = useRef(Boolean(optimisticPage))
    const direction = useRef('forward')
    const remainingEmpty = useRef(emptyPageBudget)
    const thumbnails = useMemo(() => createMemoryThumbnailCache(), [])
    const livePage = useMemo(() => Symbol('live-page'), [])
    useEffect(() => () => thumbnails.clear(), [thumbnails])
    useEffect(() => { onStaleChange?.(listingFailed || checkingFailed || thumbnailFailures.size > 0) },
      [listingFailed, checkingFailed, thumbnailFailures, onStaleChange])
    useEffect(() => { onLoadingChange(!optimisticPage?.entries?.length && (state.phase === 'loading' || updating || checking)) },
      [state.phase, updating, checking, optimisticPage, onLoadingChange])
    useEffect(() => () => onLoadingChange(false), [onLoadingChange])
    const cursor = cursors[index]
    function appendEntries(entries) {
      if (!entries.length) return
      setAccumulated(previous => {
        const next = mergePhotoRows(previous, entries)
        accumulatedRef.current = next
        return next
      })
    }
    function updateCachedEntry(key, replacement) {
      function update(page) {
        if (!page || replacement && !page.optimistic) return page
        return { ...page, entries: page.entries.flatMap(entry => itemKey(entry) === key ? replacement ? [replacement] : [] : [entry]) }
      }
      for (const [token, page] of cache.current) cache.current.set(token, update(page))
      setState(previous => previous.value ? { ...previous, value: update(previous.value) } : previous)
      setAccumulated(previous => {
        const next = previous.flatMap(entry => itemKey(entry) === key ? replacement ? [replacement] : [] : [entry])
        accumulatedRef.current = next
        return next
      })
    }
    useLayoutEffect(() => {
      if (!optimisticPage) return
      const next = new Set(optimisticPage.entries.map(itemKey))
      for (const key of priorCachedKeys.current) if (!next.has(key)) updateCachedEntry(key, null)
      priorCachedKeys.current = next
    }, [optimisticPage])
    useLayoutEffect(() => {
      for (const entry of invalidatedEntries ?? []) {
        const key = itemKey(entry)
        denied.current.add(key)
        updateCachedEntry(key, null)
      }
    }, [invalidatedEntries])
    useEffect(() => {
      if (optimisticPage) savedFirst.current = true
      if (!optimisticPage) return
      const page = cachedPageView(optimisticPage)
      if (fresh.current || cursor !== null) {
        if (fresh.current && latestFresh.current?.nextCursor === null && !latestFresh.current?.entries?.length) return
        const existing = new Set(accumulatedRef.current.map(entry => entry.cacheId))
        const live = scanLive.current && Date.now() - scanLive.current.at < 12 * 60 * 1000 ? scanLive.current.entries : null
        const additional = page.entries.filter(entry => !existing.has(entry.cacheId) && !denied.current.has(itemKey(entry))).map(entry => {
          const match = live?.get(itemKey(entry))
          if (match) { validated.current.add(itemKey(match)); return match }
          return entry
        })
        appendEntries(additional)
        return
      }
      cache.current.set(null, page)
      appendEntries(page.entries)
      setState({ phase: 'ready', value: page })
    }, [optimisticPage, cursor])
    function saveFirst(page) {
      const store = storeRef.current
      if (!store || savedFirst.current || !page?.entries?.length) return
      const entries = page.entries.filter(persistable)
      if (!entries.length) return
      savedFirst.current = true
      void store.writeFirstPage({ sourceId: source.id, sourceLabel: source.label,
        cacheNamespace: source.cacheNamespace, entries }, cacheDirectoryKey).catch(() => { savedFirst.current = false })
    }
    function updateFirst(page) {
      const store = storeRef.current
      if (!store || !page?.entries?.length) return
      const entries = page.entries.filter(persistable).slice(0, maxCachedPhotos)
      if (entries.length) void store.writeFirstPage({ sourceId: source.id, sourceLabel: source.label,
        cacheNamespace: source.cacheNamespace, entries }, cacheDirectoryKey).catch(() => {})
    }
    useEffect(() => { if (offlineStore && !optimisticPage && latestFresh.current) saveFirst(latestFresh.current) },
      [cacheDirectoryKey, offlineStore, optimisticPage])
    useEffect(() => {
      if (!optimisticPage || !offlineStore || typeof checkCached !== 'function') return
      const controller = new AbortController(), entries = optimisticPage.entries.filter(entry =>
        entry.previewSupport !== 'unsupported' && !denied.current.has(itemKey(entry)))
      let index = 0, failed = false, retry
      if (entries.length) setChecking(true)
      async function worker() {
        while (!controller.signal.aborted && index < entries.length) {
          const entry = entries[index++], key = itemKey(entry)
          if (validated.current.has(key)) continue
          try {
            const result = await checkCached(entry, controller.signal)
            if (controller.signal.aborted) return
            if (result?.code === 'photo_unavailable' || result?.code === 'photo_changed') {
              denied.current.add(key)
              updateCachedEntry(key, null)
              try { await offlineStore.applyRefreshOutcome(result.code, { sourceId: source.id, cacheId: entry.cacheId, cacheVersion: entry.cacheVersion }) }
              catch { onExplicitInvalid?.('source_access_revoked'); return }
            } else if (['session_invalid', 'source_access_revoked', 'source_removed', 'source_changed'].includes(result?.code)) {
              onExplicitInvalid?.(result.code); return
            } else if (result?.code === 'valid' && result.entry) {
              const candidate = validatePage({ entries: [result.entry], nextCursor: null }, source.id, sharedOnly).entries[0]
              if (itemKey(candidate) === key) updateCachedEntry(key, candidate)
              else failed = true
            } else if (result?.code !== 'valid') failed = true
          } catch (error) {
            if (controller.signal.aborted) return
            if (['photo_unavailable', 'photo_changed'].includes(error?.code)) {
              denied.current.add(key)
              updateCachedEntry(key, null)
              try { await offlineStore.applyRefreshOutcome(error.code, { sourceId: source.id, cacheId: entry.cacheId, cacheVersion: entry.cacheVersion }) }
              catch { onExplicitInvalid?.('source_access_revoked'); return }
            } else if (['session_invalid', 'source_access_revoked', 'source_removed', 'source_changed'].includes(error?.code)) {
              onExplicitInvalid?.(error.code); return
            } else failed = true
          }
        }
      }
      void Promise.all(Array.from({ length: Math.min(2, entries.length) }, worker)).finally(() => {
        if (!controller.signal.aborted) {
          setChecking(false)
          setCheckingFailed(failed)
          if (failed) retry = setTimeout(() => setCheckGeneration(value => value + 1), 45_000)
        }
      })
      return () => { controller.abort(); clearTimeout(retry); setChecking(false) }
    }, [optimisticPage, offlineStore, checkCached, source.id, checkGeneration])
    useEffect(() => {
      const controller = new AbortController()
      let retry
      function show(page) {
        if (pendingNext.current === cursor) pendingNext.current = null
        if (page.nextCursor !== null && page.nextCursor === cursor) throw new TypeError('Invalid photo cursor')
        appendEntries(page.entries)
        if (!page.entries.length && page.nextCursor !== null && direction.current === 'forward' && remainingEmpty.current > 0) {
          if (requestedCursors.current.has(page.nextCursor)) throw new TypeError('Invalid photo cursor')
          requestedCursors.current.add(page.nextCursor)
          remainingEmpty.current--
          setState({ phase: 'loading' })
          setCursors(previous => [...previous.slice(0, index + 1), page.nextCursor])
          setIndex(index + 1)
          return
        }
        setState({ phase: 'ready', value: page })
      }
      const existing = cache.current.get(cursor) ?? (cursor === null ? initialPage : cursor === livePage ? firstFresh.current : null)
      if (existing && !existing.optimistic) {
        try { show(existing) } catch { thumbnails.clear(); setState({ phase: 'unavailable' }) }
        return () => controller.abort()
      }
      if (existing) { cache.current.set(cursor, existing); setState({ phase: 'ready', value: existing }) }
      else setState({ phase: 'loading' })
      setPageError(null)
      setUpdating(true)
      foregroundBusy.current = true
      const readPage = async () => {
        const parameters = { source: source.id, limit: pageSize, ...(directory && { directory }), ...(cursor !== null && { cursor }) }
        return retryTransient(async () => {
          try { return await requestPlugin('media', sharedOnly ? 'shared-photos' : 'photos', { parameters, signal: controller.signal }) }
          catch (error) {
            if (controller.signal.aborted || error?.status !== 400) throw error
            return requestPlugin('media', sharedOnly ? 'shared-photos' : 'photos', { parameters: { ...parameters, limit: 60 }, signal: controller.signal })
          }
        }, controller.signal)
      }
      const initial = cursor === null ? initialListing?.('photos', controller.signal) : null
      const request = initial ? initial.then(value => value ?? readPage()).catch(error => {
        if (!controller.signal.aborted && (error?.status === undefined || [400, 404, 405, 408, 429].includes(error?.status) || error?.status >= 500)) return readPage()
        throw error
      }) : readPage()
      request.then(value => {
        if (controller.signal.aborted) return
        foregroundBusy.current = false
        const page = validatePage(value, source.id, sharedOnly)
        page.entries = page.entries.filter(entry => !denied.current.has(itemKey(entry)))
        for (const entry of page.entries) validated.current.add(itemKey(entry))
        fresh.current = true; latestFresh.current = page
        if (cursor === null) { firstFresh.current = null; cache.current.delete(livePage); scanFirst.current = page; setScanGeneration(value => value + 1) }
        setListingFailed(false)
        const old = cache.current.get(cursor)
        // The cached first visible page may follow one or more empty provider
        // pages. Keep it on screen while advancing to its real cursor.
        if (old?.optimistic && old.cachedFirst && !page.entries.length && page.nextCursor !== null &&
            direction.current === 'forward' && remainingEmpty.current > 0) {
          if (page.nextCursor === cursor) throw new TypeError('Invalid photo cursor')
          remainingEmpty.current--
          cache.current.set(page.nextCursor, old)
          setUpdating(false)
          // An empty provider page was never visible, so replace its cursor
          // instead of adding a duplicate step to the previous-page history.
          setCursors(previous => [...previous.slice(0, index), page.nextCursor])
          return
        }
        let display = page
        if (old?.optimistic) {
          const matches = new Map(page.entries.filter(entry => entry.cacheId && entry.cacheVersion)
            .map(entry => [itemKey(entry), entry]))
          const used = new Set()
          const entries = old.entries.map(entry => {
            const key = itemKey(entry), match = matches.get(key)
            if (match) { used.add(key); return match }
            return entry
          })
          const extras = page.entries.filter(entry => {
            if (!entry.cacheId || !entry.cacheVersion) return true
            const key = itemKey(entry)
            if (used.has(key)) return false
            used.add(key); return true
          })
          const available = Math.max(0, pageSize - entries.length)
          const combined = [...entries, ...extras.slice(0, available)]
          const overflow = extras.slice(available)
          if (overflow.length) {
            firstFresh.current = { entries: overflow, nextCursor: page.nextCursor }
            cache.current.set(livePage, firstFresh.current)
          }
          display = { ...(overflow.length || combined.some(entry => entry.fromCache) ?
            { optimistic: true, cachedFirst: old.cachedFirst } : {}),
            entries: combined, nextCursor: overflow.length ? livePage : page.nextCursor }
          if (!display.optimistic) saveFirst(page)
        } else saveFirst(page)
        if (old?.optimistic && old.cachedFirst) updateFirst(display)
        const store = storeRef.current
        if (store && page.entries.length) {
          const entries = mergePhotoRows(accumulatedRef.current, display.entries).filter(persistable).slice(0, maxCachedPhotos)
          if (entries.length) void store.writeFirstPage({ sourceId: source.id, sourceLabel: source.label,
            cacheNamespace: source.cacheNamespace, entries }, cacheDirectoryKey).catch(() => {})
        }
        cache.current.delete(cursor); cache.current.set(cursor, display)
        while (cache.current.size > 2) cache.current.delete(cache.current.keys().next().value)
        foregroundBusy.current = false; setUpdating(false); show(display)
      }).catch(error => {
        if (controller.signal.aborted) return
        if (pendingNext.current === cursor) pendingNext.current = null
        foregroundBusy.current = false; setUpdating(false)
        const old = cache.current.get(cursor)
        const recovery = ['invalid_cursor', 'scan_expired', 'scan_capacity'].includes(error?.code) ? 'restart' : 'retry'
        const code = error?.code === 'session_invalid' || error?.status === 401 ? 'session_invalid' :
          ['source_access_revoked', 'source_removed', 'source_changed'].includes(error?.code) ? error.code :
            ['conflict', 'external_source_conflict'].includes(error?.code) ? 'source_changed' :
            error?.status === 404 ? 'source_removed' :
            error?.status === 403 ? 'source_access_revoked' : null
        if (code) { thumbnails.clear(); accumulatedRef.current = []; setAccumulated([]); setState({ phase: 'unavailable' }); onExplicitInvalid?.(code); return }
        if (error?.code === 'invalid_cursor') onInvalidCursor?.()
        if (old?.optimistic) {
          setState({ phase: 'page-error', value: old }); setListingFailed(true); setPageError(recovery)
          if (recovery === 'retry') retry = setTimeout(() => { setPageError(null); setGeneration(value => value + 1) }, 45_000)
        }
        else if (accumulatedRef.current.length || directoriesRef.current.length) {
          setPageError(recovery); setState({ phase: 'page-error' })
        } else { thumbnails.clear(); setState({ phase: 'unavailable' }) }
      })
      return () => { controller.abort(); clearTimeout(retry); foregroundBusy.current = false; setUpdating(false) }
    }, [source.id, directory, sharedOnly, cursor, index, requestPlugin, generation, thumbnails, initialListing])
    useEffect(() => {
      const firstPage = scanFirst.current, store = offlineStore
      if (!firstPage || !store || typeof store.writeFolderSnapshot !== 'function' || completedScan.current === scanGeneration) return
      const existing = optimisticSnapshot
      if (existing?.scannedAt > 0 && firstPage.directoryVersion &&
          existing.directoryVersion === firstPage.directoryVersion && Date.now() - existing.scannedAt < snapshotFreshMs &&
          Date.now() >= existing.scannedAt) return
      const controller = new AbortController(), started = Date.now()
      const connection = navigator.connection
      const saveData = () => connection?.saveData === true || ['slow-2g', '2g'].includes(connection?.effectiveType)
      async function waitForTurn(signal) {
        while (!signal.aborted) {
          if (saveData()) return false
          await waitForVisibleOnline(signal)
          if (foregroundBusy.current) { await waitForRetry(signal, 300); continue }
          await waitForRetry(signal, 250)
          if (!document.hidden && navigator.onLine !== false && !foregroundBusy.current && !saveData()) return true
        }
        return false
      }
      async function readPage(token, signal) {
        const parameters = { source: source.id, limit: pageSize, ...(directory && { directory }), cursor: token }
        const result = await retryTransient(async () => {
          try { return await requestPlugin('media', sharedOnly ? 'shared-photos' : 'photos', { parameters, signal }) }
          catch (error) {
            if (signal.aborted || error?.status !== 400) throw error
            return requestPlugin('media', sharedOnly ? 'shared-photos' : 'photos', { parameters: { ...parameters, limit: 60 }, signal })
          }
        }, signal)
        return validatePage(result, source.id, sharedOnly)
      }
      void (async () => {
        // Wait briefly so passing through a folder does not start a full scan.
        await waitForRetry(controller.signal, 1000)
        if (!await waitForTurn(controller.signal)) return
        const result = await buildPhotoFolderIndex({ firstPage, readPage, waitForTurn, signal: controller.signal,
          budgetBytes: snapshotBudgetBytes, scannedAt: started })
        if (!result || controller.signal.aborted) return
        result.entries = result.entries.filter(entry => !denied.current.has(itemKey(entry)))
        const snapshot = { sourceId: source.id, sourceLabel: source.label, cacheNamespace: source.cacheNamespace, ...result }
        await store.writeFolderSnapshot(snapshot, cacheDirectoryKey)
        if (controller.signal.aborted) return
        completedScan.current = scanGeneration
        const live = new Map(result.entries.map(entry => [itemKey(entry), entry]))
        const byId = new Map(result.entries.map(entry => [entry.cacheId, entry]))
        scanLive.current = { at: started, entries: live }
        setAccumulated(previous => {
          const next = previous.flatMap(entry => {
            if (!entry.cacheId) return [entry]
            const freshEntry = byId.get(entry.cacheId)
            if (freshEntry) { validated.current.add(itemKey(freshEntry)); return [freshEntry] }
            return result.complete ? [] : [entry]
          })
          accumulatedRef.current = next
          return next
        })
        setLocalSnapshot(snapshot)
      })().catch(error => {
        if (controller.signal.aborted) return
        if (error?.status === 401) invalidRef.current?.('session_invalid')
        else if (error?.status === 403) invalidRef.current?.('source_access_revoked')
      })
      return () => controller.abort()
    }, [scanGeneration, offlineStore, cacheDirectoryKey, source.id, source.label, source.cacheNamespace, directory,
      sharedOnly, requestPlugin, optimisticSnapshot])
    function next() {
      const token = state.value?.nextCursor
      if (typeof token !== 'string' && token !== livePage) return
      if (pendingNext.current === token) return
      if (requestedCursors.current.has(token)) { setPageError('restart'); setState({ phase: 'page-error' }); return }
      requestedCursors.current.add(token); pendingNext.current = token
      direction.current = 'forward'; remainingEmpty.current = emptyPageBudget
      setSelected(null)
      setCursors(previous => [...previous.slice(0, index + 1), token])
      setIndex(previous => previous + 1)
    }
    function refresh() { cache.current.clear(); thumbnails.clear(); direction.current = 'forward'; remainingEmpty.current = emptyPageBudget;
      requestedCursors.current.clear(); pendingNext.current = null; requestedDirectory.current = null; accumulatedRef.current = []; setAccumulated([])
      setPageError(null); setSelected(null); setCursors([null]); setIndex(0); setGeneration(value => value + 1) }
    function restartScan() {
      cache.current.clear(); direction.current = 'forward'; remainingEmpty.current = emptyPageBudget
      requestedCursors.current.clear(); pendingNext.current = null; requestedDirectory.current = null
      setPageError(null); setSelected(null); setCursors([null]); setIndex(0); setGeneration(value => value + 1)
    }
    useEffect(() => {
      const node = sentinel.current
      if (!node) return
      const root = node.closest('.app-main')
      if (typeof IntersectionObserver === 'function') {
        const observer = new IntersectionObserver(entries => setNearEnd(Boolean(entries[0]?.isIntersecting)),
          { root: root ?? null, rootMargin: '0px 0px 240px 0px' })
        observer.observe(node)
        return () => observer.disconnect()
      }
      const check = () => {
        const bottom = root ? root.getBoundingClientRect().bottom : window.innerHeight
        setNearEnd(node.getBoundingClientRect().top <= bottom + 240)
      }
      const target = root ?? window
      check(); target.addEventListener('scroll', check, { passive: true }); window.addEventListener('resize', check)
      return () => { target.removeEventListener('scroll', check); window.removeEventListener('resize', check) }
    }, [])
    useEffect(() => {
      const node = sentinel.current, root = node?.closest('.app-main')
      const bottom = root ? root.getBoundingClientRect().bottom : window.innerHeight
      if (!nearEnd || selected || !node || node.getBoundingClientRect().top > bottom + 240) return
      if (optimisticSnapshot && visibleCached < optimisticSnapshot.entries.length) {
        setVisibleCached(count => Math.min(count + snapshotInitialPhotos, optimisticSnapshot.entries.length))
        return
      }
      if (state.phase === 'ready' && !updating && !pageError && state.value?.nextCursor !== null) next()
      if (typeof directoryNextCursor === 'string' && !directoryLoading && !directoryError && typeof loadMoreDirectories === 'function') {
        if (requestedDirectory.current !== directoryNextCursor) {
          requestedDirectory.current = directoryNextCursor
          loadMoreDirectories()
        }
      } else if (!directoryLoading) requestedDirectory.current = null
    }, [nearEnd, selected, state.phase, state.value?.nextCursor, updating, pageError,
      directoryNextCursor, directoryLoading, directoryError, loadMoreDirectories, optimisticSnapshot, visibleCached])
    useEffect(() => {
      if (!optimisticPage?.entries?.length || !fresh.current || selected || state.phase !== 'ready' || updating || pageError) return
      if (optimisticPage.entries.some(entry => !validated.current.has(itemKey(entry)) && !denied.current.has(itemKey(entry)))) next()
    }, [optimisticPage, selected, state.phase, state.value?.nextCursor, updating, pageError])
    const directoryRows = directories.map(entry => ({ id: 'gallery-directory:' + entry.id, name: entry.label,
      kind: 'directory', galleryDirectory: entry }))
    const photoRows = accumulated
    const rows = [...directoryRows, ...photoRows]
    const unsupported = file => file.kind === 'file' && (file.previewSupport === 'unsupported' || previewStatuses[file.id] === 'unsupported')
    const info = icons.Info
    const gallery = FilePage.createReadOnlyGalleryAdapter({
      kind: 'gallery', folderKey: JSON.stringify([source.id, directory]), phase: state.phase === 'unavailable' && !rows.length ? 'unavailable' : 'ready',
      pending: state.phase === 'loading' || directoryLoading, entries: rows, busy: false, rootLabel: t('media.galleryRoot'),
      timeLabel: t('media.modified'), emptyTitle: t('media.empty'), emptyHint: '', errorLabel: t('media.locationUnavailable'),
      trail: galleryTrail, list: listDirectories, onTrailChange, toolbarActions, toolbarStatus,
      onOpen(file) { if (file.galleryDirectory) onDirectoryOpen(file.galleryDirectory) },
      openOnTouch: file => file.kind === 'file',
      describeEntry: file => unsupported(file) ? t('media.previewUnsupported') : undefined,
      previewUnavailableLabel: t('media.previewUnsupported'), previewHref: file => file.safePreview,
      canPreview: file => Boolean(file.safePreview) && !unsupported(file),
      canDownload: file => !sharedOnly && Boolean(file.safePreview) && file.previewSupport !== 'embedded',
      previewNotice: file => file.previewKind === 'thumbnail' ? t('media.thumbnailOnly') : null,
      onPreviewStateChange: setSelected,
      onDownload(file) {
        if (!file.safePreview || sharedOnly || file.previewSupport === 'embedded') return
        const link = document.createElement('a'); link.href = file.safePreview; link.download = file.name; link.rel = 'noreferrer'; link.click()
      },
      renderThumbnail(file) {
        return <GalleryThumbnail {...{ file, source, offlineStore }} selected={null} cache={thumbnails} previewStatus={previewStatuses[file.id]}
          onPreviewStatus={setPreviewStatus} onThumbnailStatus={thumbnailStatus} />
      },
      renderIcon(file, layout) {
        if (file.kind !== 'file' || layout !== 'grid') return undefined
        return <GalleryThumbnail {...{ file, source, offlineStore, selected }} cache={thumbnails} previewStatus={previewStatuses[file.id]}
          onPreviewStatus={setPreviewStatus} onThumbnailStatus={thumbnailStatus} />
      },
      renderBadge(file) { return unsupported(file) && info ? React.createElement(info, { className: 'media-file-badge',
        'aria-label': t('media.previewUnsupported'), role: 'img' }) : null },
    })
    return <>
      <FilePage specialAdapter={gallery} {...{ renderToolbar, compact }} />
      {state.phase === 'unavailable' && <Button type="button" variant="outline" onClick={refresh}>{t('media.refresh')}</Button>}
      {pageError && <div className="media-page-error"><StatusMessage kind="error">{t('media.moreLoadFailed')}</StatusMessage>
        <Button type="button" variant="outline" onClick={() => {
          if (pageError === 'restart') { if (!onInvalidCursor?.()) restartScan() }
          else { setPageError(null); setGeneration(value => value + 1) }
        }}>{t('media.retry')}</Button></div>}
      <div ref={sentinel} className="media-page-sentinel" aria-hidden="true" />
    </>
  }
}
