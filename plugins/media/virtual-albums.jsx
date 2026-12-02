import './virtual-albums.css'
import { mediaFormat } from './formats.js'
import { createGalleryInitialRequest } from './gallery-initial-request.js'

const allowedSource = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value)
const validPart = value => typeof value === 'string' && value !== '' && value !== '.' && value !== '..' &&
  !/[\/\\\p{Cc}\p{Cs}]/u.test(value) && new TextEncoder().encode(value).length <= 255

// The Host owns navigation; this component receives its authorized remote-folder
// URL builder rather than constructing a filesystem route inside the plugin.
export function createVirtualAlbumViews({ React, ui, icons, invokeAction, requestPlugin, useRevalidatedResource, locationHref }) {
  const { useCallback, useEffect, useId, useMemo, useRef, useState } = React
  const { Button, Select, StatusMessage, PageFormActions, StoragePicker, usePageFormGuard, useWorkspaceBreadcrumbs } = ui
  const FolderIcon = icons.FolderOpen ?? icons.Image

  function GalleryRoot({ principal, sources, sourcesReady, sharedOnly, t, locale, FilePage, renderToolbar, compact,
    toolbarActions, personalImageHref, onSelectSource, onDirectoryLoading, workspace, fileMenuContributions }) {
    const [trail, setTrail] = useState([])
    const parentId = trail.at(-1)?.id ?? null
    const readPersonal = useCallback(async signal => {
      const entries = await requestPlugin('storage', 'user/' + encodeURIComponent(principal.id) + '/entries',
        { parameters: parentId ? { parentId } : undefined, signal })
      if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.id !== 'string' || !entry.id ||
          typeof entry.name !== 'string' || !entry.name || !['directory', 'file'].includes(entry.kind))) throw new TypeError('invalid_personal_directory')
      return entries
    }, [principal.id, parentId])
    const { state, refresh, isFetching } = useRevalidatedResource(sharedOnly ? null : readPersonal, undefined, { trackFetching: true })
    useEffect(() => { onDirectoryLoading(!sharedOnly && (state.phase === 'loading' || isFetching)) }, [sharedOnly, state.phase, isFetching, onDirectoryLoading])
    useEffect(() => () => onDirectoryLoading(false), [onDirectoryLoading])
    const entries = !sharedOnly && state.phase === 'ready' ? state.value : []
    const folders = entries.filter(entry => entry.kind === 'directory')
    const personalGallery = !sharedOnly && trail.length === 0 ? folders.find(entry => entry.name === '图库') : null
    const images = entries.filter(entry => mediaFormat(entry)?.kind === 'image').map(entry => ({ ...entry,
      mediaType: 'image', playable: true, path: trail.map(item => item.name) }))
    const virtuals = trail.length === 0 ? sources : []
    const rows = [...folders, ...virtuals.map(item => ({ id: 'gallery-source:' + item.id, name: item.label,
      kind: 'directory', galleryVirtual: item.kind === 'virtual', gallerySource: item.id })), ...images]
    const list = useCallback(async (parent, signal) => {
      if (sharedOnly) return parent ? [] : sources.map(item => ({ id: 'gallery-source:' + item.id, name: item.label, kind: 'directory' }))
      const result = await requestPlugin('storage', 'user/' + encodeURIComponent(principal.id) + '/entries',
        { parameters: parent ? { parentId: parent } : undefined, signal })
      if (!Array.isArray(result)) throw new TypeError('invalid_personal_directory')
      return parent ? result : [...result, ...sources.map(item => ({ id: 'gallery-source:' + item.id, name: item.label, kind: 'directory' }))]
    }, [principal.id, sources, sharedOnly])
    const gallery = FilePage.createReadOnlyGalleryAdapter({
      kind: 'gallery', folderKey: JSON.stringify(['personal-gallery', trail.map(item => item.id)]),
      phase: !sharedOnly && state.phase === 'unavailable' ? 'unavailable' : 'ready',
      pending: !sourcesReady || !sharedOnly && state.phase === 'loading', entries: rows, busy: false,
      rootLabel: t('media.galleryRoot'), timeLabel: t('media.modified'), emptyTitle: t(sharedOnly ? 'media.noSharedDirectories' : 'media.empty'),
      emptyHint: '', errorLabel: t('media.directoriesUnavailable'), trail, list,
      onTrailChange(next) {
        const virtual = next.find(item => item.id?.startsWith('gallery-source:'))
        if (virtual) onSelectSource(virtual.id.slice('gallery-source:'.length))
        else setTrail(next)
      },
      onOpen(item) {
        if (item.gallerySource) onSelectSource(item.gallerySource)
        else if (item.kind === 'directory') setTrail(value => [...value, { id: item.id, name: item.name }])
      },
      openOnTouch: item => item.kind === 'file', toolbarActions,
      previewHref: item => personalImageHref(item.id), canPreview: item => item.kind === 'file',
      canDownload: item => item.kind === 'file',
      onDownload(item) {
        const link = document.createElement('a')
        link.href = '/v1/plugins/storage/user/' + encodeURIComponent(principal.id) + '/entries/' + encodeURIComponent(item.id) + '/content'
        link.download = item.name; link.rel = 'noreferrer'; link.click()
      },
      renderThumbnail: item => <span className="storage-file-thumbnail-box"><img src={personalImageHref(item.id)} alt="" loading="lazy" decoding="async" /></span>,
      describeEntry: item => item.galleryVirtual ? t('media.virtualDirectory') : undefined,
      renderIcon(item, layout) {
        if (item.galleryVirtual && icons.FolderLinked) return <icons.FolderLinked data-file-tone="folder" aria-hidden="true" />
        if (layout !== 'grid' || item.kind !== 'file') return undefined
        return <span className="storage-file-thumbnail-box"><img src={personalImageHref(item.id)} alt="" loading="lazy" decoding="async" /></span>
      },
    })
    if (personalGallery) return <FilePage ownerId={principal.id} initialTrail={[personalGallery]} {...{ renderToolbar, compact, fileMenuContributions }}
      onFolderNavigate={workspace?.onFolderNavigate} onReturnHome={workspace?.onReturnHome} onHomeChanged={workspace?.onHomeChanged}
      clipboard={workspace?.clipboard} onVisitFolder={workspace?.onVisitFolder} onVisitFile={workspace?.onVisitFile}
      showHiddenFiles={workspace?.showHiddenFiles} setShowHiddenFiles={workspace?.setShowHiddenFiles}
      pinnedIds={workspace?.pinnedIds} onTogglePinned={workspace?.onTogglePinned} fileDropBridge={workspace?.fileDropBridge}
      onScheduleBackup={workspace?.onGalleryScheduleBackup}
      toolbarActions={toolbarActions.map(action => ({ ...action, run: action.onClick }))}
      virtualFolderParentId={personalGallery.id} virtualFolders={sources} onOpenVirtualFolder={onSelectSource} showGalleryThumbnails />
    return <>
      <FilePage specialAdapter={gallery} {...{ renderToolbar, compact }} />
      {!sharedOnly && state.phase === 'unavailable' && <Button type="button" variant="outline" onClick={refresh}>{t('media.refresh')}</Button>}
    </>
  }

  function GalleryExplorer({ source, sharedOnly = false, t, PhotoGallery, cached, common, onBackToRoot, onDirectoryLoading,
    FilePage, renderToolbar, compact, toolbarActions, toolbarStatus }) {
    const [trail, setTrail] = useState([]), [directoryCursors, setDirectoryCursors] = useState([null]), [directoryIndex, setDirectoryIndex] = useState(0)
    const [directoryData, setDirectoryData] = useState({ key: null, entries: [], page: null }), [directoryLoop, setDirectoryLoop] = useState(false)
    const [recovering, setRecovering] = useState(false)
    const requestedDirectories = useRef(new Set())
    const recovery = useRef(null)
    const invalidateSource = useRef(common.onExplicitInvalid); invalidateSource.current = common.onExplicitInvalid
    const cursor = directoryCursors[directoryIndex]
    const directory = trail.at(-1)?.id ?? null
    const directoryKey = JSON.stringify([source.id, directory])
    const currentKey = useRef(directoryKey); currentKey.current = directoryKey
    useEffect(() => {
      setRecovering(false)
      return () => { recovery.current?.abort(); recovery.current = null }
    }, [directoryKey])
    const cacheDirectoryKey = directory ? JSON.stringify(trail.map(item => item.label)) : null
    const [cachedDirectory, setCachedDirectory] = useState(null)
    const [cachedSubdirectories, setCachedSubdirectories] = useState(null)
    useEffect(() => {
      if (typeof cached?.store?.readSubdirectories !== 'function') { setCachedSubdirectories(null); return }
      let current = true
      void cached.store.readSubdirectories(cacheDirectoryKey).then(entries => {
        if (current) setCachedSubdirectories(entries ? { key: directoryKey, entries } : null)
      }).catch(() => { if (current) setCachedSubdirectories(null) })
      return () => { current = false }
    }, [directoryKey, cacheDirectoryKey, cached?.store])
    useEffect(() => {
      if (!cacheDirectoryKey || !cached?.store) { setCachedDirectory(null); return }
      let current = true
      void cached.store.readFirstPage(cacheDirectoryKey).then(page => {
        if (current) setCachedDirectory({ key: cacheDirectoryKey, page })
      }).catch(() => { if (current) setCachedDirectory(null) })
      return () => { current = false }
    }, [cacheDirectoryKey, cached?.store])
    const initialListing = useMemo(() => createGalleryInitialRequest(signal => requestPlugin('media',
      sharedOnly ? 'shared-photo-directories' : 'photo-directories', { parameters: { source: source.id,
        ...(directory && { directory }), withPhotos: '1', photoLimit: '120' }, signal })), [requestPlugin, source.id, directory, sharedOnly])
    const recoverDirectory = useCallback(() => {
      if (!trail.length) return false
      if (recovery.current) return true
      const controller = new AbortController(), labels = trail.map(item => item.label), startKey = directoryKey
      recovery.current = controller
      setRecovering(true)
      void (async () => {
        const resolved = []
        for (const label of labels) {
          let cursor = null, found = null
          const seen = new Set()
          do {
            const parent = resolved.at(-1)?.id
            const value = await requestPlugin('media', sharedOnly ? 'shared-photo-directories' : 'photo-directories', {
              parameters: { source: source.id, ...(parent && { directory: parent }), ...(cursor && { cursor }) },
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
            })
            if (!value || !Array.isArray(value.entries) || value.entries.length > 500 ||
                !(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length > 0 && value.nextCursor.length <= 16384)) {
              throw new TypeError('invalid_photo_directories')
            }
            found = value.entries.find(entry => entry?.kind === 'directory' && entry.label === label &&
              typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 16384)
            cursor = value.nextCursor
            if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new TypeError('invalid_photo_cursor')
            if (cursor) seen.add(cursor)
          } while (!found && cursor)
          if (!found) throw new Error('photo_directory_unavailable')
          resolved.push({ id: found.id, label })
        }
        if (!controller.signal.aborted && currentKey.current === startKey) {
          requestedDirectories.current.clear(); setDirectoryLoop(false); setDirectoryCursors([null]); setDirectoryIndex(0)
          setTrail(resolved)
        }
      })().catch(() => {}).finally(() => {
        if (recovery.current === controller) { recovery.current = null; setRecovering(false) }
      })
      return true
    }, [directoryKey, source.id, sharedOnly, trail])
    const readDirectories = useCallback(async signal => {
      let result
      try {
        const initial = cursor === null ? initialListing('directories', signal) : null
        if (initial) {
          try { result = await initial }
          catch (error) { if (signal.aborted || ![400, 404, 405].includes(error?.status)) throw error }
        }
        if (!result) result = await requestPlugin('media', sharedOnly ? 'shared-photo-directories' : 'photo-directories', { parameters: { source: source.id,
          ...(directory && { directory }), ...(cursor !== null && { cursor }) }, signal })
      } catch (error) {
        if (error?.status === 401) error.code = 'session_invalid'
        else if (error?.status === 403) error.code = 'source_access_revoked'
        else if (error?.status === 404 && !directory) error.code = 'source_removed'
        else if (['conflict', 'external_source_conflict'].includes(error?.code)) error.code = 'source_changed'
        throw error
      }
      if (!result || !Array.isArray(result.entries) || result.entries.length > 500 ||
          !(result.nextCursor === null || typeof result.nextCursor === 'string' && result.nextCursor.length > 0 && result.nextCursor.length <= 16384) ||
          result.nextCursor !== null && result.nextCursor === cursor) {
        throw new TypeError('invalid_photo_directories')
      }
      const seen = new Set()
      return { entries: result.entries.map(entry => {
        if (!entry || entry.kind !== 'directory' || typeof entry.id !== 'string' || !entry.id || entry.id.length > 16384 ||
            typeof entry.label !== 'string' || !entry.label || entry.label.length > 1024 || seen.has(entry.id)) {
          throw new TypeError('invalid_photo_directory')
        }
        seen.add(entry.id)
        return { id: entry.id, label: entry.label }
      }), nextCursor: result.nextCursor }
    }, [source.id, sharedOnly, directory, cursor, initialListing])
    const { state, refresh, isFetching } = useRevalidatedResource(readDirectories, undefined,
      { keepLastValue: true, timeoutMs: 15_000, trackFetching: true })
    useEffect(() => { onDirectoryLoading(state.phase === 'loading' || isFetching) }, [state.phase, isFetching, onDirectoryLoading])
    useEffect(() => () => onDirectoryLoading(false), [onDirectoryLoading])
    useEffect(() => {
      if (state.phase === 'unavailable' && ['session_invalid', 'source_access_revoked', 'source_removed', 'source_changed'].includes(state.code)) {
        setDirectoryData({ key: null, entries: [], page: null }); setCachedSubdirectories(null); invalidateSource.current?.(state.code)
      }
    }, [state.phase, state.code])
    useEffect(() => {
      if (state.phase === 'unavailable' && state.code === 'invalid_cursor') recoverDirectory()
    }, [state.phase, state.code, recoverDirectory])
    useEffect(() => {
      if (state.phase !== 'ready') return
      setDirectoryData(previous => {
        const entries = cursor !== null && previous.key === directoryKey ? [...previous.entries] : []
        const names = new Map(entries.map((item, index) => [item.label, index]))
        for (const item of state.value.entries) {
          const position = names.get(item.label)
          if (position === undefined) { names.set(item.label, entries.length); entries.push(item) }
          else entries[position] = item
        }
        return { key: directoryKey, entries, page: state.value }
      })
    }, [state.phase, state.value, directoryKey, cursor])
    useEffect(() => {
      if (typeof cached?.store?.writeSubdirectories !== 'function' || state.phase !== 'ready' || state.value.nextCursor !== null ||
          directoryData.key !== directoryKey || directoryData.page !== state.value) return
      void cached.store.writeSubdirectories(directoryData.entries, cacheDirectoryKey).catch(() => {})
    }, [cached?.store, state.phase, state.value, directoryData, directoryKey, cacheDirectoryKey])
    const ordinary = directoryData.key === directoryKey ? directoryData.entries :
      cachedSubdirectories?.key === directoryKey ? cachedSubdirectories.entries : []
    function resetPages() { requestedDirectories.current.clear(); setDirectoryLoop(false); setDirectoryCursors([null]); setDirectoryIndex(0) }
    function retryDirectories() {
      if (state.code === 'invalid_cursor' && recoverDirectory()) return
      if (directoryLoop || ['invalid_cursor', 'scan_expired', 'scan_capacity'].includes(state.code)) {
        if (cursor === null) { resetPages(); refresh() } else resetPages()
      } else refresh()
    }
    const directoryNextCursor = state.phase === 'ready' ? state.value.nextCursor : null
    const loadMoreDirectories = useCallback(() => {
      if (typeof directoryNextCursor !== 'string' || !directoryNextCursor || isFetching || directoryLoop) return
      if (requestedDirectories.current.has(directoryNextCursor)) { setDirectoryLoop(true); return }
      requestedDirectories.current.add(directoryNextCursor)
      setDirectoryCursors(previous => [...previous.slice(0, directoryIndex + 1), directoryNextCursor])
      setDirectoryIndex(value => value + 1)
    }, [directoryNextCursor, directoryIndex, isFetching, directoryLoop])
    function enter(entry) { resetPages(); setTrail(value => [...value, entry]) }
    const sourceTrailId = 'gallery-source:' + source.id
    const galleryTrail = [{ id: sourceTrailId, name: source.label }, ...trail.map(item => ({ id: item.id, name: item.label }))]
    const listForPath = useCallback(async (parent, signal) => {
      if (!parent) return [{ id: sourceTrailId, name: source.label, kind: 'directory' }]
      const result = await requestPlugin('media', sharedOnly ? 'shared-photo-directories' : 'photo-directories', {
        parameters: { source: source.id, ...(parent !== sourceTrailId && { directory: parent }) }, signal,
      })
      if (!result || !Array.isArray(result.entries)) throw new TypeError('invalid_photo_directories')
      return result.entries.map(item => ({ id: item.id, name: item.label, kind: 'directory' }))
    }, [source.id, source.label, sourceTrailId, sharedOnly])
    function changeTrail(next) {
      resetPages()
      if (!next.length) { onBackToRoot(); return }
      if (next[0].id !== sourceTrailId) return
      setTrail(next.slice(1).map(item => ({ id: item.id, label: item.name })))
    }
    return <>
      {!recovering && (state.phase === 'unavailable' || directoryLoop) && <div className="media-directory-error">
        <StatusMessage kind="error">{t('media.directoriesUnavailable')}</StatusMessage>
        <Button type="button" variant="outline" onClick={retryDirectories}>{t('media.retry')}</Button>
      </div>}
      <PhotoGallery key={JSON.stringify([source.id, directory])} source={source} directory={directory} sharedOnly={sharedOnly}
        optimisticPage={directory ? cachedDirectory?.key === cacheDirectoryKey ? cachedDirectory.page : null : cached?.page}
        cacheDirectoryKey={cacheDirectoryKey} offlineStore={cached?.store} onInvalidCursor={recoverDirectory}
        invalidatedEntries={cached?.invalidated} checkCached={cached?.check}
        directories={ordinary} directoryLoading={state.phase === 'loading' || isFetching} initialListing={initialListing}
        directoryNextCursor={directoryNextCursor} directoryError={state.phase === 'unavailable' || directoryLoop} loadMoreDirectories={loadMoreDirectories}
        {...{ FilePage, renderToolbar, compact, toolbarActions, toolbarStatus }} galleryTrail={galleryTrail} onTrailChange={changeTrail}
        listDirectories={listForPath} onDirectoryOpen={enter} {...common} />
    </>
  }

  function VirtualAlbumEditor({ id, onClose, onSaved, t }) {
    const editing = id !== 'new', formId = useId(), [phase, setPhase] = useState('loading')
    const [sources, setSources] = useState([]), [groups, setGroups] = useState([])
    const [source, setSource] = useState(''), [label, setLabel] = useState(''), [parts, setParts] = useState([]), [groupIds, setGroupIds] = useState([])
    const [detail, setDetail] = useState(null), [initial, setInitial] = useState(null), [pending, setPending] = useState(false), [error, setError] = useState(null)
    const [folderCursor, setFolderCursor] = useState(null), [folderPages, setFolderPages] = useState([])
    const [folderState, setFolderState] = useState({ phase: 'idle', nextCursor: null })
    const navigation = ui.useWorkspaceNavigation?.()
    const signature = JSON.stringify({ source, label, parts, groupIds: [...groupIds].sort() })
    const dirty = initial !== null && signature !== initial
    const canSave = phase === 'ready' && sources.some(item => item.id === source) && label.trim().length > 0 && parts.length > 0 && parts.every(validPart)
    const sourceRef = useRef(null); sourceRef.current = source
    useEffect(() => {
      const controller = new AbortController()
      async function load() {
        setPhase('loading')
        try {
          const [available, groupResult, current] = await Promise.all([
            requestPlugin('external-storage', 'sources', { signal: controller.signal }),
            invokeAction('identity.list-groups', {}, { signal: controller.signal }),
            editing ? invokeAction('external-storage.photo-virtual-detail', { id }, { signal: controller.signal }) : Promise.resolve(null),
          ])
          if (controller.signal.aborted) return
          if (!Array.isArray(available) || !Array.isArray(groupResult?.groups) ||
              current && (!allowedSource(current.sourceId) || !Array.isArray(current.parts) || !current.parts.every(validPart) ||
                !Array.isArray(current.groupIds) || typeof current.label !== 'string' || typeof current.canonicalRoot !== 'string')) {
            throw new TypeError('invalid_virtual_album_detail')
          }
          const remote = available.filter(item => item?.type === 'sftp' && item.configured === true && allowedSource(item.id) && typeof item.label === 'string')
          const validGroups = groupResult.groups.filter(item => typeof item?.id === 'string' && typeof item.name === 'string')
          const nextSource = current?.sourceId ?? remote[0]?.id ?? ''
          const nextLabel = current?.label ?? '', nextParts = current?.parts ?? [], nextGroups = current?.groupIds ?? []
          setSources(remote); setGroups(validGroups); setDetail(current)
          setSource(nextSource); setLabel(nextLabel); setParts(nextParts); setGroupIds(nextGroups)
          setInitial(JSON.stringify({ source: nextSource, label: nextLabel, parts: nextParts, groupIds: [...nextGroups].sort() }))
          setPhase('ready')
        } catch { if (!controller.signal.aborted) setPhase('unavailable') }
      }
      void load()
      return () => controller.abort()
    }, [id, editing])
    useEffect(() => {
      if (phase !== 'ready' || !source) { setFolderState({ phase: 'idle', nextCursor: null }); return }
      const controller = new AbortController()
      if (folderCursor === null) setFolderPages([])
      setFolderState({ phase: 'loading', nextCursor: null })
      void requestPlugin('external-storage', 'listing', { parameters: { source, path: parts.join('/'),
        ...(folderCursor !== null && { cursor: folderCursor }) }, signal: controller.signal }).then(result => {
        if (controller.signal.aborted || sourceRef.current !== source) return
        if (!result || !Array.isArray(result.entries) || !(result.nextCursor === undefined || Number.isSafeInteger(result.nextCursor) && result.nextCursor >= 0)) {
          throw new TypeError('invalid_folder_listing')
        }
        const entries = result.entries.filter(entry => entry?.kind === 'directory' && !entry.link && !entry.special && validPart(entry.name))
          .map(entry => ({ id: entry.name, name: entry.name, kind: 'directory' }))
        setFolderPages(previous => folderCursor === null ? entries : [...previous, ...entries.filter(entry => !previous.some(item => item.id === entry.id))])
        setFolderState({ phase: 'ready', nextCursor: result.nextCursor ?? null })
      }).catch(() => { if (!controller.signal.aborted) setFolderState({ phase: 'unavailable', nextCursor: null }) })
      return () => controller.abort()
    }, [phase, source, JSON.stringify(parts), folderCursor])
    async function save() {
      if (!canSave || pending) return false
      setPending(true); setError(null)
      try {
        const result = await invokeAction('external-storage.photo-virtual-save', { ...(editing && { id }), source,
          label: label.trim(), parts, groupIds })
        if (!result || typeof result.id !== 'string' || typeof result.label !== 'string') throw new TypeError('invalid_virtual_album')
        setInitial(JSON.stringify({ source, label, parts, groupIds: [...groupIds].sort() }))
        onSaved(result); return true
      } catch { setError(t('media.virtualSaveFailed')); return false }
      finally { setPending(false) }
    }
    const guard = usePageFormGuard({ dirty, pending, onSave: save })
    const close = () => guard.attempt(onClose)
    const crumbs = useMemo(() => [{ label: t(editing ? 'media.editVirtualDirectory' : 'media.addVirtualDirectory') }], [t, editing])
    useWorkspaceBreadcrumbs(crumbs, { back: { label: t('media.backToGallery'), onActivate: close } })
    const selectedGroups = [...groups.filter(group => !group.disabled || groupIds.includes(group.id)), ...groupIds.filter(groupId => !groups.some(item => item.id === groupId))
      .map(groupId => ({ id: groupId, name: t('media.unavailableGroup'), disabled: true, unavailable: true }))]
    let href = null
    if (detail && allowedSource(detail.sourceId) && detail.parts.every(validPart) && typeof locationHref === 'function') {
      try { href = locationHref(detail.sourceId, detail.parts) } catch { /* Invalid host route is not offered. */ }
    }
    function reset() {
      if (initial === null) return
      const previous = JSON.parse(initial)
      setSource(previous.source); setLabel(previous.label); setParts(previous.parts); setGroupIds(previous.groupIds)
      setFolderCursor(null); setError(null)
    }
    return <section className="media-virtual-editor" aria-label={t(editing ? 'media.editVirtualDirectory' : 'media.addVirtualDirectory')}>
      <PageFormActions formId={formId} dirty={dirty} pending={pending} saveDisabled={!canSave} onCancel={close} onReset={reset} />
      {guard.dialog}
      {phase === 'loading' && <StatusMessage kind="info">{t('media.virtualLoading')}</StatusMessage>}
      {phase === 'unavailable' && <StatusMessage kind="error">{t('media.virtualUnavailable')}</StatusMessage>}
      {phase === 'ready' && <form id={formId} onSubmit={event => { event.preventDefault(); void save() }} className="media-virtual-form">
        <label><span>{t('media.virtualName')}</span><input required maxLength={100} value={label} onChange={event => setLabel(event.target.value)} /></label>
        <label><span>{t('media.virtualLocation')}</span><Select aria-label={t('media.virtualLocation')} value={source} disabled={editing} onChange={event => {
          setSource(event.target.value); setParts([]); setFolderCursor(null)
        }}><option value="" disabled>{t('media.selectLocation')}</option>{sources.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</Select></label>
        {editing && <p>{t('media.editLocationHint')}</p>}
        {!sources.length && <StatusMessage kind="error">{t('media.noSftpLocations')}</StatusMessage>}
        <div className="media-virtual-selected"><strong>{t('media.selectedFolder')}</strong><span>{parts.length ? parts.join(' / ') : t('media.chooseFolder')}</span></div>
        {parts.length > 0 && <Button type="button" variant="outline" onClick={() => { setParts(value => value.slice(0, -1)); setFolderCursor(null) }}>
          {t('media.directoryUp')}
        </Button>}
        {folderState.phase === 'loading' && <StatusMessage kind="info">{t('media.virtualLoading')}</StatusMessage>}
        {folderState.phase === 'unavailable' && <StatusMessage kind="error">{t('media.folderReadFailed')}</StatusMessage>}
        {folderState.phase === 'ready' && <StoragePicker label={t('media.chooseFolder')} items={folderPages} selectedId={undefined}
          emptyLabel={t('media.noChildFolders')} onSelect={name => { if (validPart(name)) { setParts(value => [...value, name]); setFolderCursor(null) } }} />}
        {folderState.phase === 'ready' && folderState.nextCursor !== null && <Button type="button" variant="outline"
          onClick={() => setFolderCursor(folderState.nextCursor)}>{t('media.moreDirectories')}</Button>}
        <fieldset className="media-virtual-groups"><legend>{t('media.accessGroups')}</legend>
          <p>{t('media.accessGroupsHint')}</p>{selectedGroups.map(group => <label key={group.id}>
            <input type="checkbox" checked={groupIds.includes(group.id)} disabled={group.disabled && !groupIds.includes(group.id)}
              onChange={event => setGroupIds(value => event.target.checked ? [...value, group.id] : value.filter(item => item !== group.id))} />
            <span>{group.name}{group.disabled && !group.unavailable && ' · ' + t('media.disabledGroup')}</span></label>)}
          {!selectedGroups.length && <p>{t('media.noGroups')}</p>}
        </fieldset>
        {detail && <div className="media-virtual-mapping"><strong>{t('media.physicalLocation')}</strong>
          <span>{sources.find(item => item.id === detail.sourceId)?.label}</span><span>{detail.canonicalRoot}</span>
          {href && <a href={href} onClick={navigation?.follow}>{t('media.openInFiles')}</a>}</div>}
        {error && <StatusMessage kind="error">{error}</StatusMessage>}
      </form>}
    </section>
  }

  return { GalleryRoot, GalleryExplorer, VirtualAlbumEditor }
}
