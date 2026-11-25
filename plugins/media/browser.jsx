import { maximumMediaBytes, mediaFormat, mediaTypes } from './formats.js'
import { decodePlayback, playbackMatches, playbackSnapshot, resumeTime, savePlayback, subscribePlayback } from './playback-state.js'
import './media.css'

export const mediaMessages = {
  'zh-CN': {
    'module.media': '媒体库',
    'media.all': '全部',
    'media.image': '图片',
    'media.audio': '音频',
    'media.video': '视频',
    'media.filter': '媒体类型',
    'media.search': '搜索媒体文件',
    'media.refresh': '刷新媒体库',
    'media.loading': '正在读取媒体',
    'media.unavailable': '暂时无法读取媒体库。',
    'media.empty': '没有找到匹配的媒体。',
    'media.large': '文件超过 256 MiB，下载后查看。',
    'media.previewFailed': '浏览器无法播放或预览此文件，可以下载后查看。',
    'media.download': '下载',
    'media.close': '关闭',
    'media.truncated': '本次扫描或结果已达上限。可缩小搜索范围。',
    'media.continue': '继续播放',
    'media.continueItem': '继续播放 {name}',
  },
  en: {
    'module.media': 'Media library',
    'media.all': 'All',
    'media.image': 'Images',
    'media.audio': 'Audio',
    'media.video': 'Video',
    'media.filter': 'Media type',
    'media.search': 'Search media files',
    'media.refresh': 'Refresh media library',
    'media.loading': 'Loading media',
    'media.unavailable': 'The media library is temporarily unavailable.',
    'media.empty': 'No matching media files.',
    'media.large': 'This file is larger than 256 MiB. Download it to view it.',
    'media.previewFailed': 'Your browser could not play or preview this file. You can download it instead.',
    'media.download': 'Download',
    'media.close': 'Close',
    'media.truncated': 'The scan or result limit was reached. Narrow your search to see more relevant results.',
    'media.continue': 'Continue playing',
    'media.continueItem': 'Continue playing {name}',
  },
}

function mediaUrl(id) {
  return '/v1/plugins/media/content/' + encodeURIComponent(id)
}

export function createMediaPreview(React, useSession) {
  const { useEffect, useRef } = React

  function Player({ file, format, owner, onError }) {
    const element = useRef(null)
    const began = useRef(false)
    const seekingToBookmark = useRef(false)
    const lastWrite = useRef(-Infinity)

    function save(node) {
      if (!began.current || !owner || node.seeking) return
      savePlayback(owner, file, node.currentTime, node.duration)
      lastWrite.current = performance.now()
    }

    useEffect(() => {
      const node = element.current
      function flush() { if (node) save(node) }
      window.addEventListener('pagehide', flush)
      return () => {
        window.removeEventListener('pagehide', flush)
        flush()
      }
    }, [owner, file])

    return React.createElement(format.kind, {
      ref: element, src: mediaUrl(file.id), className: 'media-player', onError,
      controls: true, preload: 'metadata', 'aria-label': file.name,
      ...(format.kind === 'video' && { playsInline: true }),
      onLoadedMetadata(event) {
        const node = event.currentTarget
        const offset = resumeTime(decodePlayback(playbackSnapshot(owner)), file, node.duration)
        if (offset === null || Math.abs(node.currentTime - offset) < 0.1) return
        try {
          seekingToBookmark.current = true
          node.currentTime = offset
        } catch {
          seekingToBookmark.current = false
        }
      },
      onPlay() { began.current = true },
      onPause(event) { save(event.currentTarget) },
      onTimeUpdate(event) {
        if (!event.currentTarget.paused && performance.now() - lastWrite.current >= 4_000) save(event.currentTarget)
      },
      onSeeked(event) {
        if (seekingToBookmark.current) { seekingToBookmark.current = false; return }
        began.current = true
        save(event.currentTarget)
      },
      onEnded(event) {
        began.current = true
        save(event.currentTarget)
      },
    })
  }

  return function MediaPreview({ file, onError, ownerId, imageSrc, imageProps }) {
    const principal = useSession?.().principal
    const owner = principal?.kind === 'user' ? principal.id : ownerId
    const format = imageSrc ? { kind: 'image' } : mediaFormat(file)
    if (!format || (typeof file.size === 'number' && file.size > maximumMediaBytes)) return null
    const props = { src: imageSrc ?? mediaUrl(file.id), onError }
    if (format.kind === 'image') return <img {...imageProps} className="media-image-preview" {...props} alt={file.name} />
    return <Player key={JSON.stringify([owner, file.id, file.updatedAt, file.size])} {...{ file, format, owner, onError }} />
  }
}

function sizeText(size, locale) {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  const power = size >= 1 ? Math.min(units.length - 1, Math.floor(Math.log2(size) / 10)) : 0
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(size / (1024 ** power)) + ' ' + units[power]
}

export function createMediaPage({ React, ui, icons = {}, useSession, requestPlugin, useTranslation, useRevalidatedResource }) {
  const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
  const { Button, Dialog, DialogPanel, StatusMessage } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const { Download, Film, Image, Music2, Search } = icons
  const kindIcons = { image: Image, audio: Music2, video: Film }
  const MediaPreview = createMediaPreview(React)

  function playbackClock(value, locale) {
    const seconds = Math.floor(value)
    const format = (number, minimumIntegerDigits) => new Intl.NumberFormat(locale, {
      minimumIntegerDigits, useGrouping: false,
    }).format(number)
    return format(Math.floor(seconds / 60), 1) + ':' + format(seconds % 60, 2)
  }

  function ContinueCard({ file, bookmark, t, locale, open }) {
    const Icon = kindIcons[file.mediaType]
    const elapsed = playbackClock(bookmark.seconds, locale)
    const total = playbackClock(bookmark.duration, locale)
    return <button type="button" className="media-continue-card" onClick={open}
      aria-label={t('media.continueItem', { name: file.name }) + ' · ' + elapsed + ' / ' + total}>
      {Icon && <Icon aria-hidden="true" size={18} />}
      <span className="media-continue-info">
        <strong title={file.name}>{file.name}</strong>
        <small>{elapsed} / {total}</small>
      </span>
      <span className="media-continue-track" aria-hidden="true">
        <span style={{ inlineSize: `${bookmark.seconds / bookmark.duration * 100}%` }} />
      </span>
    </button>
  }

  function MediaCard({ file, t, locale, open }) {
    const [coverFailed, setCoverFailed] = useState(false)
    const Icon = kindIcons[file.mediaType]
    return <button type="button" className="media-card" onClick={open}>
      <span className="media-card-cover" data-media-kind={file.mediaType}>
        {file.mediaType === 'image' && file.playable && file.size <= 5 * 1024 ** 2 && !coverFailed
          ? <img src={mediaUrl(file.id)} alt="" loading="lazy" decoding="async" onError={() => setCoverFailed(true)} />
          : Icon ? <Icon aria-hidden="true" size={26} /> : <span>{t('media.' + file.mediaType)}</span>}
      </span>
      <span className="media-card-name" title={file.name}>{file.name}</span>
      <span className="media-card-meta">
        <span className="media-card-location" title={file.path.join(' / ')}>{file.path.join(' / ') || t('media.' + file.mediaType)}</span>
        <span>{sizeText(file.size, locale)}</span>
      </span>
    </button>
  }

  function PreviewDialog({ file, principal, locale, t, close }) {
    const [error, setError] = useState(false)
    const Icon = kindIcons[file.mediaType]
    const downloadUrl = '/v1/plugins/storage/user/' + encodeURIComponent(principal.id) + '/entries/' + encodeURIComponent(file.id) + '/content'
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogPanel title={file.name} icon={Icon ? <Icon aria-hidden="true" /> : undefined} side="right" mobile="fullscreen"
        closeLabel={t('media.close')} description={sizeText(file.size, locale)}
        footer={<Button asChild variant="outline"><a href={downloadUrl} download>
          {Download && <Download aria-hidden="true" />}{t('media.download')}
        </a></Button>}>
        <div className="media-preview-body" data-media-kind={file.mediaType}>
          {!file.playable || error
            ? <StatusMessage kind="info">{t(file.playable ? 'media.previewFailed' : 'media.large')}</StatusMessage>
            : <MediaPreview file={file} ownerId={principal.id} onError={() => setError(true)} />}
        </div>
      </DialogPanel>
    </Dialog>
  }

  function MediaPage({ principal }) {
    const { t, locale } = useTranslation()
    const [type, setType] = useState('all')
    const [input, setInput] = useState('')
    const [query, setQuery] = useState('')
    const [selected, setSelected] = useState(null)
    const opener = useRef(null)
    const search = useRef(null)
    const subscribe = useCallback(listener => subscribePlayback(principal.id, listener), [principal.id])
    const getSnapshot = useCallback(() => playbackSnapshot(principal.id), [principal.id])
    const saved = useSyncExternalStore(subscribe, getSnapshot, () => '')
    const bookmarks = useMemo(() => decodePlayback(saved).slice(0, 12), [saved])
    const resumeIds = bookmarks.map(item => item.id).sort().join(',')
    const readResume = useCallback(signal => requestPlugin('media', 'resume', {
      parameters: { ids: resumeIds }, signal,
    }), [resumeIds])
    const resume = useRevalidatedResource(resumeIds ? readResume : null, 45_000, { keepLastValue: true })
    const resumeEntries = new Map((resume.state.value?.entries ?? []).map(file => [file.id, file]))
    const continuing = bookmarks.flatMap(bookmark => {
      const file = resumeEntries.get(bookmark.id)
      return file && playbackMatches(bookmark, file) ? [{ file, bookmark }] : []
    }).slice(0, 6)
    useEffect(() => {
      const pending = setTimeout(() => setQuery(input.trim()), 220)
      return () => clearTimeout(pending)
    }, [input])
    const read = useCallback(signal => requestPlugin('media', 'library', {
      parameters: { type: type === 'all' ? undefined : type, q: query || undefined },
      signal,
    }), [type, query])
    const { state } = useRevalidatedResource(read, 45_000, { keepLastValue: true })
    const { entries, truncated } = state.value ?? {}
    const loading = state.phase === 'loading'
    const failed = state.phase === 'unavailable'
    function openPreview(file, event) {
      opener.current = event.currentTarget
      setSelected(file)
    }
    function closePreview() {
      setSelected(null)
      requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : search.current)?.focus())
    }
    return <section className="media-workspace" aria-label={t('module.media')}>
      <PageToolbar className="media-toolbar">
        {ui.ToolbarSearch ? <ui.ToolbarSearch ref={search} label={t('media.search')} value={input} maxLength={100} onChange={setInput} /> : <div className="media-search-area">
          <label className="media-search">
            {Search && <Search aria-hidden="true" size={16} />}
            <input ref={search} type="search" aria-label={t('media.search')} placeholder={t('media.search')}
              value={input} maxLength={100} onChange={event => setInput(event.target.value)} />
          </label>
        </div>}
        <div className="media-filters" role="group" aria-label={t('media.filter')}>
          {['all', ...mediaTypes].map(value => (
            <Button type="button" size="sm" variant="ghost" key={value} aria-pressed={type === value} onClick={() => setType(value)}>
              {t('media.' + value)}
            </Button>
          ))}
        </div>
      </PageToolbar>
      {loading && <StatusMessage kind="info">{t('media.loading')}</StatusMessage>}
      {failed && <StatusMessage kind="error">{t('media.unavailable')}</StatusMessage>}
      {!loading && !failed && !entries?.length && <div className="media-empty" role="status">
        {Film && <Film aria-hidden="true" size={26} />}<p>{t('media.empty')}</p>
      </div>}
      {type === 'all' && !input.trim() && continuing.length > 0 && <section className="media-continue" aria-label={t('media.continue')}>
        <h2>{t('media.continue')}</h2>
        <ul className="media-continue-grid" role="list">
          {continuing.map(({ file, bookmark }) => <li key={file.id}>
            <ContinueCard {...{ file, bookmark, t, locale }} open={event => openPreview(file, event)} />
          </li>)}
        </ul>
      </section>}
      {entries?.length > 0 && <ul className="media-grid" role="list">
        {entries.map(file => <li key={file.id}>
          <MediaCard file={file} t={t} locale={locale} open={event => openPreview(file, event)} />
        </li>)}
      </ul>}
      {truncated && <StatusMessage kind="info">{t('media.truncated')}</StatusMessage>}
      {selected && <PreviewDialog file={selected} principal={principal} locale={locale} t={t} close={closePreview} />}
    </section>
  }

  return function PersonalMediaPage() {
    const { principal } = useSession()
    return principal?.kind === 'user' ? <MediaPage key={principal.id} principal={principal} /> : null
  }
}
