import './external-storage.css'
import { remoteDownloadHref, remoteListing, remotePreviewHref, remoteTrail } from './remote-workspace.js'
import { locationIcon } from './location-icons.jsx'
import { sidebarLocationPresentation } from './location-labels.js'
import { clearThumbnailCache, hasThumbnailCache, invalidateThumbnailNamespace, limitThumbnailWork, readDirectoryCache, readThumbnailCache, thumbnailCacheEpoch, thumbnailCacheLease,
  writeDirectoryCache, writeThumbnailCache } from './thumbnail-cache.js'
import { previewByteLimit, rasterMime, thumbnailByteLimit } from './image-types.js'
import { createRemoteCapacity } from './quota-browser.jsx'
import { onSourceChange, onSourceRefresh } from './source-change.js'

const activeStates = new Set(['queued', 'running', 'cancelling'])
const fileId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function hasPermission(principal, permission) {
  return Array.isArray(principal?.permissions) && (principal.permissions.includes(permission) ||
    principal.permissions.includes(`${permission}:user:${principal.id}`))
}
export const externalStorageMessages = {
  'zh-CN': {
    title: '外部存储', local: '本机位置', remote: '位置', configured: '已配置', readOnly: '只读',
    empty: '暂无位置', setup: '',
    loading: '正在读取', unavailable: '暂时无法读取此位置。', credentials: 'WebDAV 凭据尚未配置。', retry: '重试',
    name: '名称', size: '大小', updated: '更新时间', actions: '操作', download: '下载',
    back: '上一级', paths: '目录路径', emptyFolder: '文件夹为空',
    syncTasks: '同步任务', locationDetail: '位置详情',
    storageSpace: '存储空间', spaceUsedTotal: '已用 {used} / {total}', spaceUsedAvailable: '已用 {used} · 可用 {available}',
    spaceUnlimited: '无限容量', spaceUnknown: '容量未知', spaceUnavailable: '存储空间暂不可用',
    spaceValueUnknown: '未知', spaceCached: '正在显示上次读取的内容。',
    spaceGoogleScope: 'Google 服务总占用；组织共享存储时为组织用量。', spaceWebDavScope: 'WebDAV 报告的配额范围由服务端决定。',
    limit: '此目录仅显示前 500 项。', choose: '选择位置', open: '在文件中打开',
    save: '保存到文件', chooseDestination: '选择文件保存位置', home: '主目录', noFolders: '此位置没有子文件夹',
    close: '关闭', taskUnavailable: '暂时无法读取保存任务', startFailed: '暂时无法启动保存任务',
    cancel: '取消任务', cancelFailed: '暂时无法取消任务', viewTasks: '查看任务',
    queued: '保存已排队', running: '正在保存文件', cancelling: '正在取消',
    succeeded: '文件已保存', failed: '未能保存文件', cancelled: '保存已取消', interrupted: '保存已中断，请重试',
    connecting: '正在检查来源', importing: '正在传输文件', saving: '正在保存到个人文件',
    source_failed: '无法传输文件。请检查来源、文件是否完整和目标位置。',
    conflict: '目标位置已有同名文件', quota_exceeded: '可用存储容量不足',
    pageNavigation: '目录分页', previousPage: '上一页', nextPage: '下一页', pageScope: '搜索和排序作用于当前页。',
    sftpPolicyUnverified: '服务器限制尚未验证。', sftpPolicyExpired: '服务器核验已过期，请重新核验。',
  },
  en: {
    title: 'External storage', local: 'Local locations', remote: 'Locations', configured: 'Configured', readOnly: 'Read only',
    empty: 'No locations', setup: '',
    loading: 'Loading', unavailable: 'This location is temporarily unavailable.', credentials: 'WebDAV credentials are unavailable.', retry: 'Retry',
    name: 'Name', size: 'Size', updated: 'Updated', actions: 'Actions', download: 'Download',
    back: 'Parent folder', paths: 'Folder path', emptyFolder: 'This folder is empty',
    syncTasks: 'Sync tasks', locationDetail: 'Location details',
    storageSpace: 'Storage space', spaceUsedTotal: 'Used {used} / {total}', spaceUsedAvailable: 'Used {used} · Available {available}',
    spaceUnlimited: 'Unlimited capacity', spaceUnknown: 'Capacity unknown', spaceUnavailable: 'Storage space is temporarily unavailable',
    spaceValueUnknown: 'Unknown', spaceCached: 'Showing previously retrieved information.',
    spaceGoogleScope: 'Total usage across Google services; for pooled storage, this is organization usage.',
    spaceWebDavScope: 'The quota scope is determined by the WebDAV server.',
    limit: 'Showing the first 500 entries in this folder.', choose: 'Choose location', open: 'Open in Files',
    save: 'Save to Files', chooseDestination: 'Choose where to save the file', home: 'Home', noFolders: 'This location has no subfolders',
    close: 'Close', taskUnavailable: 'The transfer task is temporarily unavailable', startFailed: 'Could not start the transfer',
    cancel: 'Cancel task', cancelFailed: 'Could not cancel the task', viewTasks: 'View tasks',
    queued: 'Transfer queued', running: 'Saving file', cancelling: 'Cancelling',
    succeeded: 'File saved', failed: 'Could not save file', cancelled: 'Transfer cancelled', interrupted: 'Transfer interrupted. Try again.',
    connecting: 'Checking source', importing: 'Transferring file', saving: 'Saving to personal files',
    source_failed: 'Could not transfer the file. Check the source, file integrity and destination.',
    conflict: 'The destination already has a file with that name', quota_exceeded: 'Not enough storage available',
    pageNavigation: 'Directory pages', previousPage: 'Previous page', nextPage: 'Next page', pageScope: 'Search and sorting apply to the current page.',
    sftpPolicyUnverified: 'Server restrictions have not been verified.', sftpPolicyExpired: 'Server verification expired. Verify it again.',
  },
}

export function createExternalStoragePage({ React, ui, icons, useSession, useWorkspace, useFileToolbar, FilePage, invokeAction, requestPlugin, useTranslation, useRevalidatedResource, useFileMenuContributions }) {
  const { useCallback, useEffect, useMemo, useRef, useState } = React
  const { Button, Dialog, DialogPanel, StatusMessage, TaskProgress } = ui
  const { ArrowLeft, ArrowUpRight, Cloud, Download, Folder, FolderDown, HardDrive, Info, RefreshCw } = icons
  const SaveIcon = FolderDown ?? Folder
  const hosts = signal => requestPlugin('host-files', 'locations', { signal })
  const dav = signal => requestPlugin('external-storage', 'sources', { signal })
  const RemoteCapacity = createRemoteCapacity({ React, ui, useSession, requestPlugin, useTranslation })

  function ImportWorkflow({ principal, target, onClose, opener }) {
    const { t } = useTranslation()
    const namespace = 'user/' + encodeURIComponent(principal.id)
    const [destination, setDestination] = useState([])
    const [startedId, setStartedId] = useState(null)
    const [starting, setStarting] = useState(false)
    const [startFailed, setStartFailed] = useState(false)
    const [cancelling, setCancelling] = useState(false)
    const [cancelFailed, setCancelFailed] = useState(false)
    const parentId = destination.at(-1)?.id ?? null
    const readFolders = useCallback(async signal => requestPlugin('storage', namespace + '/entries', {
      parameters: parentId ? { parentId } : undefined, signal,
    }), [namespace, parentId])
    const readTasks = useCallback(async signal => {
      const items = await requestPlugin('tasks', namespace + '/items', { signal })
      return items.filter(item => item.type === 'external-storage.import').sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    }, [namespace])
    const folders = useRevalidatedResource(target ? readFolders : null)
    const tasks = useRevalidatedResource(readTasks, 1500, { keepLastValue: true })
    const items = tasks.state.value ?? []
    const started = items.find(item => item.id === startedId)
    const waiting = Boolean(startedId && !started)
    const task = items.find(item => activeStates.has(item.status)) ?? started ?? items[0]
    const active = task && activeStates.has(task.status)
    const state = waiting ? 'queued' : task?.status
    const savedId = state === 'succeeded' ? task.result?.fileId : null

    async function save() {
      if (starting || folders.state.phase !== 'ready') return
      setStarting(true)
      setStartFailed(false)
      setCancelFailed(false)
      try {
        const { taskId } = await invokeAction('external-storage.import', { source: target.source, path: target.path, parentId })
        setStartedId(taskId)
        tasks.refresh()
        setDestination([])
        onClose()
      } catch {
        setStartFailed(true)
      } finally {
        setStarting(false)
      }
    }

    async function cancel() {
      setCancelling(true)
      setCancelFailed(false)
      try {
        await requestPlugin('tasks', `${namespace}/items/${task.id}/cancel`, { method: 'POST', input: {} })
        tasks.refresh()
      } catch {
        setCancelFailed(true)
      } finally {
        setCancelling(false)
      }
    }

    return <>
      {state && <section className="external-storage-import-progress" aria-label={t('save')}>
        {waiting || active
          ? <TaskProgress label={t(state)} detail={!waiting && task.progress?.phase ? t(task.progress.phase) : undefined}
              completed={waiting ? undefined : task.progress?.completed} total={waiting ? undefined : task.progress?.total} />
          : <StatusMessage kind={state === 'failed' || state === 'interrupted' ? 'error' : 'info'}>
            {state === 'failed' && task.progress?.phase ? t(task.progress.phase) : t(state)}
          </StatusMessage>}
        {typeof savedId === 'string' && fileId.test(savedId) && <Button asChild size="sm" variant="outline">
          <a href={`/v1/plugins/storage/${namespace}/entries/${savedId}/content`} download>
            <Download aria-hidden="true" />{task.result.name ?? t('download')}
          </a>
        </Button>}
        {!waiting && active && hasPermission(principal, 'tasks:cancel') && <Button type="button" size="sm" variant="outline"
          onClick={cancel} disabled={cancelling || state === 'cancelling'}>{t('cancel')}</Button>}
        {cancelFailed && <StatusMessage kind="error">{t('cancelFailed')}</StatusMessage>}
        <Button asChild variant="ghost" size="sm"><a href="#/app/plugins/tasks">{t('viewTasks')}</a></Button>
      </section>}
      {tasks.state.phase === 'unavailable' && <div className="external-storage-notice">
        <StatusMessage kind="error">{t('taskUnavailable')}</StatusMessage>
        <Button type="button" variant="outline" size="sm" onClick={tasks.refresh}>{t('retry')}</Button>
      </div>}
      <Dialog open={Boolean(target)} onOpenChange={open => {
        if (!open && !starting) {
          setDestination([])
          setStartFailed(false)
          onClose()
        }
      }}>
        <DialogPanel title={t('save')} icon={<SaveIcon aria-hidden="true" />} closeDisabled={starting} onKeyDown={event => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && !starting) {
            event.preventDefault(); event.stopPropagation(); setDestination([]); setStartFailed(false); onClose()
          }
        }} onCloseAutoFocus={event => {
          const element = opener.current
          opener.current = null
          if (element?.isConnected) { event.preventDefault(); element.focus() }
        }}
          description={t('chooseDestination')} closeLabel={t('close')}
          footer={<Button type="button" disabled={starting || waiting || active || folders.state.phase !== 'ready'} onClick={save}>{t('save')}</Button>}>
          <p className="external-storage-filename">{target?.name}</p>
          <nav className="external-storage-path" aria-label={t('paths')}>
            <Button type="button" size="icon" variant="ghost" aria-label={t('back')} title={t('back')} disabled={!destination.length}
              onClick={() => setDestination(destination.slice(0, -1))}><ArrowLeft aria-hidden="true" /></Button>
            <strong>{[t('home'), ...destination.map(folder => folder.name)].join(' / ')}</strong>
          </nav>
          {folders.state.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
          {folders.state.phase === 'unavailable' && <div className="external-storage-notice">
            <StatusMessage kind="error">{t('unavailable')}</StatusMessage>
            <Button type="button" variant="outline" size="sm" onClick={folders.refresh}>{t('retry')}</Button>
          </div>}
          {folders.state.phase === 'ready' && (() => {
            const children = folders.state.value.filter(item => item.kind === 'directory' && !item.name.startsWith('.'))
            return children.length ? <ul className="external-storage-import-folders">
              {children.map(folder => <li key={folder.id}><Button type="button" variant="ghost"
                onClick={() => setDestination([...destination, folder])}><Folder aria-hidden="true" />{folder.name}</Button></li>)}
            </ul> : <p>{t('noFolders')}</p>
          })()}
          {startFailed && <StatusMessage kind="error">{t('startFailed')}</StatusMessage>}
        </DialogPanel>
      </Dialog>
    </>
  }

  function ExternalStorage({ principal, sourceId, initialTrail, onFolderNavigate, onSyncTasks, onLocationDetail, compact, renderToolbar,
    remoteRootIcon, remoteRootSourceId, remoteRootSourceType, remoteRootDescriptionId, showHiddenFiles, setShowHiddenFiles }) {
    const { t } = useTranslation()
    const contributions = useFileMenuContributions?.()
    const [selection, setSelection] = useState(() => sourceId ? { id: sourceId, trail: initialTrail ?? [] } : null)
    const initialTrailKey = JSON.stringify(initialTrail ?? [])
    useEffect(() => {
      if (!sourceId) return
      const next = JSON.parse(initialTrailKey)
      setSelection(previous => previous?.id === sourceId && JSON.stringify(previous.trail) === initialTrailKey ? previous : { id: sourceId, trail: next })
    }, [sourceId, initialTrailKey])
    const [target, setTarget] = useState(null)
    const targetOpener = useRef(null)
    const lastCache = useRef(null)
    const canImport = principal?.kind === 'user' && ['storage:read', 'storage:write', 'tasks:start', 'tasks:access', 'tasks:read']
      .every(permission => hasPermission(principal, permission))
    const { state: remote, refresh: refreshSources } = useRevalidatedResource(dav, undefined, { allowOffline: true })
    const { state: local } = useRevalidatedResource(sourceId ? null : hosts)
    const remoteSources = remote.value ?? []
    const locations = local.value ?? []
    const current = remoteSources.find(source => source.id === selection?.id)
    const trail = current ? selection.trail : []
    const pathTrail = useMemo(() => current ? remoteTrail(current, trail) : [], [current, selection])
    const cacheContext = useCallback(async signal => {
      const result = await requestPlugin('external-storage', 'thumbnail-cache-context', { parameters: { source: current?.id }, signal })
      lastCache.current = { source: current?.id, principal: principal?.id, cache: result.thumbnailCache }
      return result.thumbnailCache
    }, [current?.id, principal?.id])
    const listFolder = useCallback(async (folder, signal, cursor) => {
      let result
      try { result = await requestPlugin('external-storage', 'listing', { parameters: { source: current?.id, path: folder ?? '',
        ...(current?.type === 'sftp' && cursor > 0 && { cursor }) }, signal }) }
      catch (error) {
        if ([401, 403, 404, 409].includes(error?.status) && lastCache.current?.source === current?.id &&
            lastCache.current?.principal === principal?.id && lastCache.current?.cache?.namespace) {
          invalidateThumbnailNamespace(lastCache.current.cache.namespace)
        }
        throw error
      }
      const listing = remoteListing({ type: current?.type }, folder, result)
      lastCache.current = { source: current?.id, principal: principal?.id, cache: listing.thumbnailCache }
      if (listing.thumbnailCache) await writeDirectoryCache(listing.thumbnailCache, folder ?? '', listing, signal).catch(() => {})
      signal.throwIfAborted()
      return listing
    }, [current?.id, current?.type, principal?.id])
    const cachedList = useCallback(async (folder, signal) => {
      const cache = await cacheContext(signal)
      const listing = cache && await readDirectoryCache(cache, folder ?? '')
      signal.throwIfAborted()
      return listing ? { ...remoteListing({ type: current?.type }, folder, listing), thumbnailCache: cache, cached: true, expiresAt: listing.expiresAt } : null
    }, [cacheContext, current?.type])
    const confirmLocal = useCallback(async (cache, signal) => {
      const currentCache = await cacheContext(signal)
      return Boolean(cache && currentCache?.namespace === cache.namespace && currentCache?.key === cache.key)
    }, [cacheContext])
    const downloadHref = useCallback(entry => remoteDownloadHref(current?.id, entry), [current?.id])
    const thumbnail = useCallback(async (entry, cache, signal, onCached) => {
      const epoch = cache?.namespace ? thumbnailCacheEpoch(cache.namespace) : 0
      const canCache = Boolean(cache?.namespace && cache?.key && entry.cacheId && entry.cacheVersion)
      let cached = null, displayedCache = false, lease
      if (canCache) {
        try {
          lease = await thumbnailCacheLease(cache.namespace)
          if (await hasThumbnailCache(cache, entry.cacheId, entry.cacheVersion)) {
            cached = await readThumbnailCache(cache, entry.cacheId, entry.cacheVersion)
          }
        } catch { /* Cache is optional. */ }
        signal.throwIfAborted()
        if (cached && epoch === thumbnailCacheEpoch(cache.namespace)) { onCached(cached); displayedCache = true }
      }
      return limitThumbnailWork(async () => {
        signal.throwIfAborted()
        if (cached) {
          try {
            await requestPlugin('external-storage', 'thumbnail-check', { parameters: { source: current.id, path: entry.id, version: entry.cacheVersion }, signal })
            signal.throwIfAborted()
            if (!displayedCache && epoch === thumbnailCacheEpoch(cache.namespace)) { onCached(cached); displayedCache = true }
            if (lease !== undefined) await writeThumbnailCache(cache, entry.cacheId, entry.cacheVersion, cached, signal, epoch, lease).catch(() => {})
          } catch (error) {
            signal.throwIfAborted()
            if ([401, 403, 404, 409].includes(error?.status)) throw error
            if (error?.code === 'upstream_unavailable' && await confirmLocal(cache, signal)) {
              if (!displayedCache && epoch === thumbnailCacheEpoch(cache.namespace)) onCached(cached)
              return null
            }
            if (displayedCache) { onCached(null); displayedCache = false }
          }
        }
        let response
        try { response = await requestPlugin('external-storage', 'thumbnail', { raw: true,
          parameters: { source: current.id, path: entry.id, ...(canCache && { version: entry.cacheVersion }) }, signal }) }
        catch (error) {
          signal.throwIfAborted()
          if (displayedCache && error?.code === 'upstream_unavailable' && await confirmLocal(cache, signal)) return null
          throw error
        }
        const blob = await response.blob()
        signal.throwIfAborted()
        if (!rasterMime(blob.type) || blob.size <= 0 || blob.size > thumbnailByteLimit) throw new Error('invalid_image')
        if (canCache && lease !== undefined) void writeThumbnailCache(cache, entry.cacheId, entry.cacheVersion, blob, signal, epoch, lease).catch(() => {})
        signal.throwIfAborted()
        return blob
      }, signal)
    }, [current?.id, confirmLocal])
    const previewHref = useCallback(entry => current?.id && entry?.capabilities?.preview === true ?
      remotePreviewHref(current.id, entry) : undefined, [current?.id])
    const preview = useCallback(async (entry, signal) => {
      const response = await requestPlugin('external-storage', 'preview', { raw: true, parameters: { source: current.id, path: entry.id }, signal })
      const blob = await response.blob()
      signal.throwIfAborted()
      if (!rasterMime(blob.type) || blob.size <= 0 || blob.size > previewByteLimit) throw new Error('invalid_image')
      return blob
    }, [current?.id])
    const saveFile = useCallback((entry, opener) => {
      targetOpener.current = opener
      setTarget({ source: current?.id, name: entry.name, path: entry.id })
    }, [current?.id])
    const observeSource = useCallback(handler => {
      const stopChange = onSourceChange(handler), stopRefresh = onSourceRefresh(current?.id, handler)
      return () => { stopChange(); stopRefresh() }
    }, [current?.id])
    const sameRoot = current?.id === remoteRootSourceId && current?.type === remoteRootSourceType
    const adapter = useMemo(() => ({ type: current?.type ?? 'webdav', rootIcon: sameRoot && remoteRootIcon || locationIcon(current?.type),
      rootPresentation: current && { ...sidebarLocationPresentation(current), ariaDescribedBy: sameRoot ? remoteRootDescriptionId : undefined },
      list: listFolder, cachedList: current?.type === 'sftp' ? undefined : cachedList, confirmLocal, downloadHref, thumbnail, preview, previewHref,
      ...(current?.type === 'sftp' && { paged: true, pageLabels: { navigation: t('pageNavigation'), previous: t('previousPage'),
        next: t('nextPage'), scope: t('pageScope') } }),
      clearThumbnailCache: context => clearThumbnailCache(context.namespace),
      invalidateThumbnailCache: invalidateThumbnailNamespace,
      onSourceChange: observeSource,
      truncatedLabel: t('limit'), errorLabels: { credentials_unavailable: t(current?.type === 'google-drive' ? 'unavailable' : 'credentials'),
        sftp_policy_unverified: t('sftpPolicyUnverified'), sftp_policy_expired: t('sftpPolicyExpired') } }),
    [current?.type, current?.label, sameRoot, remoteRootIcon, remoteRootDescriptionId, listFolder, cachedList, confirmLocal, downloadHref, thumbnail, preview, previewHref, observeSource, t])
    const saveToFiles = useMemo(() => canImport && current?.type !== 'sftp' ? { label: t('save'), icon: SaveIcon, run: saveFile } : undefined,
      [canImport, current?.type, saveFile, t])
    useEffect(() => {
      const changed = event => { if (event?.type !== 'cordiss:remote-cache-invalid') refreshSources() }
      return onSourceChange(changed)
    }, [refreshSources])
    useEffect(() => onSourceRefresh(current?.id, refreshSources), [current?.id, refreshSources])

    function open(subfolder) {
      const segments = subfolder.map(entry => typeof entry === 'string' ? entry : entry.pathSegment ?? entry.segment ?? entry.name)
      setSelection({ id: current.id, trail: segments })
      onFolderNavigate?.(segments)
    }
    return <div className={current ? 'external-storage-workspace cordiss-ui-stack' : 'external-storage-page cordiss-ui-stack'}>
      {canImport && <ImportWorkflow principal={principal} target={target} opener={targetOpener} onClose={() => setTarget(null)} />}
      {!sourceId && locations.length > 0 && <section aria-label={t('local')}>
        <h2 className="external-storage-heading"><HardDrive size={19} aria-hidden="true" />{t('local')}</h2>
        <ul className="external-storage-source-grid">
          {locations.map(location => <li key={location.id}>
            <a className="external-storage-source" href={'#/app/plugins/storage/locations/' + encodeURIComponent(location.id)} title={t('open')}>
              <HardDrive size={20} aria-hidden="true" /><span>{location.label}</span><ArrowUpRight size={16} aria-hidden="true" />
            </a>
          </li>)}
        </ul>
      </section>}
      {!sourceId && <section aria-label={t('remote')}>
        <h2 className="external-storage-heading"><Cloud size={19} aria-hidden="true" />{t('remote')}</h2>
        {remote.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
        {remote.phase === 'unavailable' && <div className="external-storage-notice"><StatusMessage kind="error">{t('unavailable')}</StatusMessage>
          <Button variant="outline" onClick={refreshSources}>{t('retry')}</Button></div>}
        {remote.phase === 'ready' && remoteSources.length === 0 && <div className="external-storage-empty">
          <Cloud size={24} aria-hidden="true" /><strong>{t('empty')}</strong><p>{t('setup')}</p>
        </div>}
        {remoteSources.length > 0 && <ul aria-label={t('choose')} className="external-storage-source-grid">
          {remoteSources.map(source => { const LocationIcon = locationIcon(source.type); return <li key={source.id}>
            <button type="button" className="external-storage-source" aria-pressed={current?.id === source.id}
              onClick={() => setSelection({ id: source.id, trail: [] })}>
              <LocationIcon size={20} aria-hidden="true" /><span>{source.label}<small>{t('readOnly')}</small></span>
            </button>
          </li> })}
        </ul>}
      </section>}
      {sourceId && remote.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
      {sourceId && (remote.phase === 'unavailable' || remote.phase === 'ready' && !current) &&
        <StatusMessage kind="error">{t('unavailable')}</StatusMessage>}
      {current && <FilePage location={current} initialTrail={pathTrail} onFolderNavigate={open}
        {...{ compact, renderToolbar, showHiddenFiles, setShowHiddenFiles, saveToFiles }} remoteAdapter={adapter}
        toolbarAction={current.type !== 'sftp' && onSyncTasks && RefreshCw ? { label: t('syncTasks'), icon: RefreshCw, run: () => onSyncTasks(current.id) } : undefined}
        toolbarActions={onLocationDetail && Info ? [{ id: 'location-detail', label: t('locationDetail'), icon: Info,
          run: () => onLocationDetail(current.id) }] : undefined}
        fileMenuContributions={{ path: contributions?.path ?? [] }} />}
      {current && current.type !== 'sftp' && <RemoteCapacity key={JSON.stringify([principal?.id, current.id])} source={current} principalId={principal?.id} />}
    </div>
  }

  return function ExternalStoragePage() {
    const { principal } = useSession()
    const workspace = useWorkspace?.()
    const renderToolbar = useFileToolbar?.()
    return <ExternalStorage key={`${principal?.id}:${workspace?.remoteSourceId ?? ''}`} principal={principal}
      sourceId={workspace?.remoteSourceId} initialTrail={workspace?.remoteTrail}
      remoteRootIcon={workspace?.remoteRootIcon} remoteRootDescriptionId={workspace?.remoteRootDescriptionId}
      remoteRootSourceId={workspace?.remoteRootSourceId} remoteRootSourceType={workspace?.remoteRootSourceType}
      onFolderNavigate={workspace?.onRemoteFolderNavigate} onSyncTasks={workspace?.onRemoteSyncTasks} onLocationDetail={workspace?.onRemoteLocationDetail}
      compact={workspace?.compact} renderToolbar={renderToolbar}
      showHiddenFiles={workspace?.showHiddenFiles} setShowHiddenFiles={workspace?.setShowHiddenFiles} />
  }
}
