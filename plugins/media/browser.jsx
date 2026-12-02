import { mediaFormat } from './formats.js'
import { decodePlayback, playbackSnapshot, resumeTime, savePlayback } from './playback-state.js'
import { createPhotoGallery } from './photo-gallery.jsx'
import { createPhotoCacheActionBridge, createUseOptimisticPhotoCache } from './use-optimistic-photo-cache.js'
import { createVirtualAlbumViews } from './virtual-albums.jsx'
import './media.css'

export const mediaMessages = {
  'zh-CN': {
    'module.media': '图库',
    'media.sharedGallery': '共享图库',
    'media.refresh': '刷新图库',
    'media.empty': '没有照片。',
    'media.previewFailed': '浏览器无法播放或预览此文件，可以下载后查看。',
    'media.download': '下载',
    'media.close': '关闭',
    'media.previousPage': '上一页',
    'media.nextPage': '下一页',
    'media.photoLoading': '正在读取…',
    'media.locationUnavailable': '暂时无法读取此位置。',
    'media.photoEmptyPage': '本页没有照片，可继续下一页。',
    'media.noPhotoSources': '没有可用的相册来源，正在显示个人文件。',
    'media.previewUnsupported': '此格式暂不支持预览。',
    'media.thumbnailOnly': '仅缩略图',
    'media.cacheUpdateFailed': '更新失败，显示的照片可能已过期。',
    'media.cacheUpdateShort': '更新失败',
    'media.directories': '目录',
    'media.galleryRoot': '图库',
    'media.modified': '修改时间',
    'media.ordinaryDirectory': '普通目录',
    'media.virtualDirectory': '虚拟目录',
    'media.openOrdinaryDirectory': '打开普通目录 {name}',
    'media.openVirtualDirectory': '打开虚拟目录 {name}',
    'media.directoryUp': '返回上级',
    'media.moreDirectories': '更多目录',
    'media.moreLoadFailed': '暂时无法加载更多照片。',
    'media.retry': '重试',
    'media.directoriesUnavailable': '暂时无法读取目录。',
    'media.addVirtualDirectory': '新建虚拟目录',
    'media.editVirtualDirectory': '管理虚拟目录',
    'media.backToGallery': '返回图库',
    'media.virtualName': '名称',
    'media.virtualLocation': '存储位置',
    'media.selectLocation': '选择存储位置',
    'media.editLocationHint': '如需使用其他存储位置，请新建虚拟目录。',
    'media.selectedFolder': '所选真实文件夹',
    'media.chooseFolder': '选择文件夹',
    'media.openFolder': '打开',
    'media.noChildFolders': '没有子文件夹。',
    'media.noSftpLocations': '没有可管理的 SFTP 存储位置。',
    'media.folderReadFailed': '暂时无法读取文件夹。',
    'media.accessGroups': '允许查看的用户组',
    'media.accessGroupsHint': '默认仅管理员可访问；选择用户组后，组成员可查看此目录，不会获得其他目录的访问权。',
    'media.noGroups': '暂无可选用户组。',
    'media.unavailableGroup': '不可用的用户组',
    'media.disabledGroup': '已停用',
    'media.physicalLocation': 'SFTP 位置内目录',
    'media.openInFiles': '在文件管理中打开',
    'media.virtualLoading': '正在读取…',
    'media.virtualUnavailable': '暂时无法读取虚拟目录或用户组。',
    'media.virtualSaveFailed': '保存失败，请检查目录和用户组权限。',
    'media.virtualAccessDenied': '无法管理此虚拟目录。',
    'media.noSharedDirectories': '暂无可访问的虚拟目录。',
  },
  en: {
    'module.media': 'Gallery',
    'media.sharedGallery': 'Shared gallery',
    'media.refresh': 'Refresh gallery',
    'media.empty': 'No photos found.',
    'media.previewFailed': 'Your browser could not play or preview this file. You can download it instead.',
    'media.download': 'Download',
    'media.close': 'Close',
    'media.previousPage': 'Previous page',
    'media.nextPage': 'Next page',
    'media.photoLoading': 'Loading…',
    'media.locationUnavailable': 'This location is temporarily unavailable.',
    'media.photoEmptyPage': 'No photos on this page. Continue to the next page.',
    'media.noPhotoSources': 'No photo sources are available. Showing personal files.',
    'media.previewUnsupported': 'Preview is not supported for this format yet.',
    'media.thumbnailOnly': 'Thumbnail only',
    'media.cacheUpdateFailed': 'Update failed; displayed photos may be out of date.',
    'media.cacheUpdateShort': 'Update failed',
    'media.directories': 'Folders',
    'media.galleryRoot': 'Gallery',
    'media.modified': 'Modified',
    'media.ordinaryDirectory': 'Folder',
    'media.virtualDirectory': 'Virtual folder',
    'media.openOrdinaryDirectory': 'Open folder {name}',
    'media.openVirtualDirectory': 'Open virtual folder {name}',
    'media.directoryUp': 'Back to parent',
    'media.moreDirectories': 'More folders',
    'media.moreLoadFailed': 'Could not load more photos.',
    'media.retry': 'Retry',
    'media.directoriesUnavailable': 'Could not load folders.',
    'media.addVirtualDirectory': 'Create virtual folder',
    'media.editVirtualDirectory': 'Manage virtual folder',
    'media.backToGallery': 'Back to gallery',
    'media.virtualName': 'Name',
    'media.virtualLocation': 'Storage location',
    'media.selectLocation': 'Select a storage location',
    'media.editLocationHint': 'Create a new virtual folder to use a different storage location.',
    'media.selectedFolder': 'Selected actual folder',
    'media.chooseFolder': 'Choose a folder',
    'media.openFolder': 'Open',
    'media.noChildFolders': 'No subfolders.',
    'media.noSftpLocations': 'No manageable SFTP locations are available.',
    'media.folderReadFailed': 'Could not read the folder.',
    'media.accessGroups': 'Groups allowed to view',
    'media.accessGroupsHint': 'Only administrators can access this folder by default. Selected groups can view this folder without gaining access to other folders.',
    'media.noGroups': 'No groups are available.',
    'media.unavailableGroup': 'Unavailable group',
    'media.disabledGroup': 'Disabled',
    'media.physicalLocation': 'Folder within the SFTP location',
    'media.openInFiles': 'Open in Files',
    'media.virtualLoading': 'Loading…',
    'media.virtualUnavailable': 'Could not read the virtual folder or groups.',
    'media.virtualSaveFailed': 'Could not save. Check the folder and group permissions.',
    'media.virtualAccessDenied': 'You cannot manage this virtual folder.',
    'media.noSharedDirectories': 'No virtual folders are available to you.',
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
    if (!format) return null
    const props = { src: imageSrc ?? (format.kind === 'image' ? '/v1/plugins/host-files/preview?id=' + encodeURIComponent(file.id) : mediaUrl(file.id)),
      referrerPolicy: 'no-referrer', onError }
    if (format.kind === 'image') return <img {...imageProps} className="media-image-preview" {...props} alt={file.name} />
    return <Player key={JSON.stringify([owner, file.id, file.updatedAt, file.size])} {...{ file, format, owner, onError }} />
  }
}

export function createMediaPage({ React, ui, icons = {}, useSession, requestPlugin, invokeAction, session, locationHref, sharedOnly = false,
  FilePage, useFileToolbar, useWorkspace, useFileMenuContributions,
  useTranslation, useRevalidatedResource, photoCacheBridge }) {
  const { useCallback, useEffect, useLayoutEffect, useRef, useState } = React
  const { Button, StatusMessage, PageProgress } = ui
  const useNavigation = ui.useWorkspaceNavigation ?? (() => null)
  const MediaPreview = createMediaPreview(React)
  const PhotoGallery = createPhotoGallery({ React, ui, icons, MediaPreview })
  const { GalleryRoot, GalleryExplorer, VirtualAlbumEditor } = createVirtualAlbumViews({ React, ui, icons, invokeAction, requestPlugin, useRevalidatedResource, locationHref })
  const useOptimisticPhotoCache = createUseOptimisticPhotoCache(React, photoCacheBridge ?? createPhotoCacheActionBridge(invokeAction, session))

  function MediaPage({ principal }) {
    const { t, locale } = useTranslation()
    const navigation = useNavigation()
    const renderFileToolbar = useFileToolbar?.()
    const workspace = useWorkspace?.()
    const fileMenuContributions = useFileMenuContributions?.()
    const [photoLoading, setPhotoLoading] = useState(false)
    const [directoryLoading, setDirectoryLoading] = useState(false)
    const [photoStale, setPhotoStale] = useState(false)
    const [localSource, setLocalSource] = useState(null)
    const [localEditor, setLocalEditor] = useState(null)
    const [sourceRevision, setSourceRevision] = useState(0)
    const lastLiveSource = useRef(null)
    const photoIdentity = JSON.stringify([principal.id, principal.credential?.kind, principal.permissions, principal.groupIds])
    const requestedValue = navigation ? new URLSearchParams(navigation.search).get('photo-source') : localSource
    const requestedSource = sharedOnly && requestedValue === 'personal' ? null : requestedValue
    const editorId = navigation ? new URLSearchParams(navigation.search).get('photo-virtual') : localEditor
    const sourceHint = requestedSource?.startsWith('nas:') ? requestedSource.slice(4) : null
    const optimistic = useOptimisticPhotoCache(principal, photoIdentity, !sharedOnly && Boolean(sourceHint), sourceHint)
    const readPhotoSources = useCallback(async signal => {
      let response
      try { response = await requestPlugin('media', sharedOnly ? 'shared-photo-sources' : 'photo-sources', { signal }) }
      catch (error) {
        if (error?.status === 401) error.code = 'session_invalid'
        else if (error?.status === 403) error.code = 'source_access_revoked'
        throw error
      }
      if (!response || !Array.isArray(response.sources)) throw new TypeError('Invalid photo sources')
      const ids = new Set()
      const items = response.sources.map(source => {
        if (!source || typeof source.id !== 'string' || !source.id || source.id.length > 256 || ids.has(source.id) ||
            typeof source.label !== 'string' || !source.label) throw new TypeError('Invalid photo source')
        ids.add(source.id)
        if (source.kind !== undefined && !['ordinary', 'virtual'].includes(source.kind)) throw new TypeError('Invalid photo source kind')
        return { id: source.id, label: source.label, kind: source.kind ?? 'ordinary', canManage: source.kind === 'virtual' && source.canManage === true,
          ...(typeof source.cacheNamespace === 'string' && source.cacheNamespace.length > 0 && source.cacheNamespace.length <= 256 &&
            { cacheNamespace: source.cacheNamespace }) }
      })
      return { sources: sharedOnly ? items.filter(source => source.kind === 'virtual') : items,
        canManageVirtual: !sharedOnly && response.canManageVirtual === true }
    }, [requestPlugin, sharedOnly])
    const { state: sourceState, refresh: refreshPhotoSources, isFetching: sourceFetching } =
      useRevalidatedResource(readPhotoSources, 45_000, { trackFetching: true })
    const restoreSource = useRef(optimistic.restoreSource); restoreSource.current = optimistic.restoreSource
    useEffect(() => {
      const id = optimistic.blockedSource
      if (!id || id !== sourceHint || optimistic.blockedSession) return
      const controller = new AbortController()
      let timer
      async function retry() {
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
          const latest = await readPhotoSources(signal)
          if (!controller.signal.aborted && latest.sources.some(source => source.id === id) &&
              await restoreSource.current(id, photoIdentity, controller.signal)) {
            if (!controller.signal.aborted) refreshPhotoSources()
            return
          }
        } catch { /* A failed or revoked source stays blocked. */ }
        if (!controller.signal.aborted) timer = setTimeout(retry, 15_000)
      }
      timer = setTimeout(retry, 2_000)
      return () => { controller.abort(); clearTimeout(timer) }
    }, [optimistic.blockedSource, optimistic.blockedSession, sourceHint, photoIdentity, readPhotoSources, refreshPhotoSources])
    const sources = sourceState.phase === 'ready' ? sourceState.value.sources : []
    const canManageVirtual = sourceState.phase === 'ready' && sourceState.value.canManageVirtual
    const sourceValue = requestedSource
    const localSourceFallback = sourceState.phase !== 'ready' && optimistic.value?.source &&
      'nas:' + optimistic.value.source.id === sourceValue ? optimistic.value.source : null
    const foundSource = sourceValue?.startsWith('nas:') ? sources.find(source => 'nas:' + source.id === sourceValue) ?? localSourceFallback : null
    const selectedSource = foundSource && optimistic.blockedSource !== foundSource.id ? foundSource : null
    const galleryRoot = sourceValue === null || sourceValue === 'personal'
    const personal = !sharedOnly && (sourceValue === 'personal' || galleryRoot)
    const waitingSource = !personal && sourceState.phase === 'loading'
    const sourceUnavailable = !personal && sourceState.phase === 'unavailable'
    const invalidSource = sourceValue !== null && !personal && !selectedSource && !waitingSource && !sourceUnavailable
    const cached = selectedSource && optimistic.value?.source.id === selectedSource.id ? optimistic.value : null
    useLayoutEffect(() => {
      if (sourceState.phase !== 'ready' || !selectedSource) return
      const next = { id: selectedSource.id, namespace: selectedSource.cacheNamespace ?? null }, previous = lastLiveSource.current
      lastLiveSource.current = next
      if (previous?.id === next.id && previous.namespace !== next.namespace) {
        if (cached) optimistic.invalidate('source_changed')
        setSourceRevision(value => value + 1)
      }
    }, [sourceState.phase, selectedSource?.id, selectedSource?.cacheNamespace])
    useEffect(() => {
      if (!optimistic.value) return
      const code = sourceState.code
      if (sourceState.phase === 'unavailable' && ['session_invalid', 'source_access_revoked', 'source_removed', 'source_changed'].includes(code)) {
        optimistic.invalidate(code); return
      }
      if (sourceState.phase === 'ready' && !sources.some(source => source.id === optimistic.value.source.id)) {
        optimistic.invalidate('source_removed')
      }
    }, [sourceState, optimistic.value])
    function chooseSource(event) {
      const next = event.target.value
      if (sharedOnly && next === 'personal' || next !== 'personal' && !sources.some(source => 'nas:' + source.id === next)) return
      setPhotoStale(false)
      if (!navigation) { setLocalSource(next); return }
      const url = new URL(window.location.href)
      url.searchParams.set('photo-source', next)
      navigation.replace(url.pathname + url.search + url.hash)
    }
    function changeEditor(value, sourceId, toRoot = false) {
      if (!navigation) { setLocalEditor(value); if (sourceId) setLocalSource('nas:' + sourceId); else if (toRoot) setLocalSource(null); return }
      const url = new URL(window.location.href)
      if (value) url.searchParams.set('photo-virtual', value); else url.searchParams.delete('photo-virtual')
      if (sourceId) url.searchParams.set('photo-source', 'nas:' + sourceId)
      else if (toRoot) url.searchParams.delete('photo-source')
      navigation.navigate(url.pathname + url.search + url.hash)
    }
    function backToGalleryRoot() {
      if (!navigation) { setLocalSource(null); return }
      const url = new URL(window.location.href)
      url.searchParams.delete('photo-source')
      navigation.replace(url.pathname + url.search + url.hash)
    }
    const busy = sourceState.phase === 'loading' || sourceFetching || Boolean(selectedSource && photoLoading) || directoryLoading
    const galleryActions = [
      ...(canManageVirtual && icons.Plus ? [{ id: 'virtual-add', label: t('media.addVirtualDirectory'), icon: icons.Plus,
        onClick: () => changeEditor('new') }] : []),
      ...(selectedSource?.kind === 'virtual' && selectedSource.canManage && icons.Info ?
        [{ id: 'virtual-manage', label: t('media.editVirtualDirectory'), icon: icons.Info,
          onClick: () => changeEditor(selectedSource.id) }] : []),
    ]
    if (optimistic.blockedSession) return null
    if (editorId) {
      if (sourceState.phase === 'loading') return <StatusMessage kind="info">{t('media.virtualLoading')}</StatusMessage>
      if (sourceState.phase === 'unavailable') return <StatusMessage kind="error">{t('media.virtualUnavailable')}</StatusMessage>
      const permitted = canManageVirtual && (editorId === 'new' || sources.some(source => source.id === editorId && source.canManage))
      if (!permitted) return <StatusMessage kind="error">{t('media.virtualAccessDenied')}</StatusMessage>
      return <VirtualAlbumEditor key={editorId} id={editorId} t={t} onClose={() => changeEditor(null)} onSaved={result => {
        refreshPhotoSources(); changeEditor(null, null, true)
      }} />
    }
    return <section className="media-workspace" aria-label={t('module.media')}>
      {PageProgress && busy && <PageProgress label={t('media.photoLoading')} />}
      {sourceUnavailable && !cached?.page && <div className="media-photo-error">
        <StatusMessage kind="error">{t('media.locationUnavailable')}</StatusMessage>
        <Button type="button" variant="outline" onClick={refreshPhotoSources}>{t('media.refresh')}</Button>
      </div>}
      {invalidSource && <StatusMessage kind="error">{t('media.locationUnavailable')}</StatusMessage>}
      {galleryRoot && !sharedOnly && sourceState.phase === 'unavailable' && <StatusMessage kind="error">{t('media.directoriesUnavailable')}</StatusMessage>}
      {galleryRoot && <GalleryRoot key={JSON.stringify([photoIdentity, sharedOnly])} principal={principal} sources={sources}
        sourcesReady={sourceState.phase === 'ready'} sharedOnly={sharedOnly} {...{ t, locale, FilePage }}
        renderToolbar={renderFileToolbar} compact={workspace?.compact} toolbarActions={galleryActions} personalImageHref={mediaUrl}
        {...{ workspace, fileMenuContributions }} onDirectoryLoading={setDirectoryLoading}
        onSelectSource={id => chooseSource({ target: { value: 'nas:' + id } })} />}
      {selectedSource && <GalleryExplorer key={JSON.stringify([photoIdentity, selectedSource.id, sourceRevision])}
        source={selectedSource} sharedOnly={sharedOnly} cached={cached} t={t} PhotoGallery={PhotoGallery} onDirectoryLoading={setDirectoryLoading}
        onBackToRoot={backToGalleryRoot} {...{ FilePage }} renderToolbar={renderFileToolbar} compact={workspace?.compact} toolbarActions={galleryActions}
        toolbarStatus={cached?.page && (sourceUnavailable || photoStale) ? { label: t('media.cacheUpdateShort'), detail: t('media.cacheUpdateFailed') } : null}
        common={{ onLoadingChange: setPhotoLoading, onStaleChange: setPhotoStale, onExplicitInvalid: optimistic.invalidate, requestPlugin, t, locale }} />}
    </section>
  }

  return function PersonalMediaPage() {
    const { principal } = useSession()
    return principal?.kind === 'user' ? <MediaPage key={principal.id} principal={principal} /> : null
  }
}
