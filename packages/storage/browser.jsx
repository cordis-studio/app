import { getFileIcon } from './file-icons.js'
import { createFileClipboard, createFileInteractions } from './file-interactions.js'
import { createFileCollection } from './file-collection.jsx'
import { readFileViewPreference, saveFileViewPreference } from './file-view-preference.js'
import { createFileContextMenu } from './file-context-menu.jsx'
import { checksumStream, FileChangedError, normalizeExpectedChecksum } from './file-checksum.js'
import { displayPath, PathNavigationError, pathParts, resolvePath } from './path-navigation.js'
import { trustedPreviewHref } from './preview-href.js'
import './browser.css'

const taskTypeLabels = {
  'docker.pull': '拉取镜像',
  'docker.create': '创建容器',
  'docker.start': '启动容器',
  'docker.stop': '停止容器',
  'docker.restart': '重启容器',
  'docker.remove': '删除容器',
  'docker.remove-image': '删除镜像',
  'backups.create': '创建备份',
  'backups.restore': '还原备份',
  'downloads.fetch': '下载文件',
  'external-storage.import': '保存 WebDAV 文件',
  'external-storage.backup': '定时备份',
}

const defaults = {
  loading: '正在读取',
  unavailable: '暂不可用',
  root: '根目录',
  home: 'Home',
  mkdir: '新建文件夹',
  upload: '上传文件',
  download: '下载',
  move: '移动',
  moveTo: '移动到', moveFolderTarget: '选择文件夹',
  fileManagement: '管理',
  scheduleBackup: '定时备份',
  copy: '复制',
  cut: '剪切',
  paste: '粘贴',
  selectAll: '全选',
  selectFiles: '选择文件',
  clearSelection: '取消选择',
  selectedFiles: '已选 {count} 项',
  batchTrash: '批量移到回收站',
  batchTrashDetail: '将选中的 {count} 项移到回收站。',
  batchTrashConflict: '所选条目有重叠或正在使用，未移入任何条目。',
  batchTrashChanged: '所选条目已发生变化，请重新确认。',
  showHiddenFiles: '展示隐藏文件',
  pinFolder: '收藏置顶',
  unpinFolder: '取消置顶',
  fileDetails: '文件信息',
  zoomIn: '放大', zoomOut: '缩小',
  imageUnavailable: '此图片暂无法预览。',
  imageDownloadAvailable: '此图片暂无法预览，可下载原图后查看。',
  resetImage: '重置', downloadOriginal: '下载原图', viewOriginal: '查看原图', viewDetails: '查看详情',
  previousImage: '上一张', nextImage: '下一张', imageGallery: '图片画廊', quickPreview: '快速预览',
  checksum: 'SHA-256',
  checksumStart: '计算 SHA-256',
  checksumCancel: '取消计算',
  checksumProgress: '正在计算 SHA-256',
  checksumExpected: '预期 SHA-256',
  checksumMatched: '摘要一致',
  checksumMismatch: '摘要不一致',
  checksumInvalid: '请输入 64 位十六进制 SHA-256。',
  checksumChanged: '文件已变化，请关闭后重新打开文件信息。',
  checksumUnavailable: '无法读取文件，请检查访问权限并重试。',
  checksumCancelled: '已取消计算。',
  checksumCopy: '复制 SHA-256',
  checksumCopied: '已复制摘要。',
  checksumCopyFailed: '无法复制，请手动复制摘要。',
  folderType: '文件夹',
  fileType: '文件',
  transferConflict: '目标中已有同名条目，或目标文件夹无效。',
  transferLimit: '所选条目超出批量操作上限。',
  transferUnavailable: '无法完成文件操作。',
  transferPartial: '部分条目已处理，其余条目未能处理。',
  transferQuota: '剩余存储空间不足。',
  transferOutcomeUncertain: '复制结果尚未确认，请刷新目标目录核对后再操作。',
  transferPublishedCleanupUnconfirmed: '文件已复制，但临时文件清理状态未确认。',
  transferCleanupUnconfirmed: '复制未完成，临时文件清理状态未确认。',
  rename: '重命名',
  delete: '删除',
  confirmDelete: '确认删除',
  moveToTrash: '移到回收站',
  confirmMoveToTrash: '确认移到回收站',
  permanentDelete: '彻底删除',
  permanentDeleteDetail: '删除后无法恢复。',
  name: '名称',
  target: '目标文件夹',
  size: '大小',
  usage: '账户存储用量',
  updatedAt: '更新时间',
  type: '类型',
  status: '状态',
  progress: '进度',
  actions: '操作',
  more: '更多',
  open: '打开',
  folderActions: '文件夹操作',
  currentFolder: '当前文件夹',
  sort: '排序',
  iconSize: '图标大小',
  iconSmall: '小',
  iconMedium: '中',
  iconLarge: '大',
  sortDirection: '排序方向',
  ascending: '升序',
  descending: '降序',
  details: '详情',
  cancelTask: '取消任务',
  confirmCancelTask: '确认取消任务',
  save: '保存',
  cancel: '取消',
  close: '关闭',
  emptyFiles: '暂无文件',
  emptyFolders: '没有子文件夹',
  emptyTasks: '暂无任务',
  searchFiles: '搜索文件',
  searchTasks: '搜索任务',
  clearSearch: '清除搜索',
  clearThumbnailCache: '清除缩略图缓存',
  thumbnailCacheCleared: '缩略图缓存已清除。',
  cachedDirectory: '正在显示上次读取的内容。',
  cachedRetry: '无法更新，显示上次内容。点击重试。',
  breadcrumb: '路径',
  pathActions: '路径操作',
  editPath: '编辑路径',
  copyPath: '复制路径',
  pathEmpty: '请输入路径。',
  pathInvalid: '路径无效或过长。',
  pathOutside: '路径不能超出当前位置的根目录。',
  pathMissing: '该文件夹不存在或对你不可见。',
  pathAmbiguous: '有多个同名文件夹，请从列表选择。',
  pathForbidden: '你没有访问该路径的权限。',
  pathUnavailable: '无法打开该路径。',
  pathCopied: '路径已复制。',
  pathCopyFailed: '无法复制路径。',
  parentFolder: '上一级',
  gridView: '图标视图',
  listView: '列表视图',
  emptyFilesHint: '将文件上传到此文件夹，或新建文件夹整理内容。',
  emptyTasksHint: '插件发起的后台任务会出现在这里，例如拉取 Docker 镜像。',
  allStates: '全部状态',
  activeTasks: '进行中',
  finishedTasks: '已结束',
  staleTasks: '暂时无法刷新任务，正在显示上次读取的状态。',
  retryTasks: '重新读取任务',
  downloadBackup: '下载备份',
  downloadResult: '下载文件',
  failedTasks: '失败或中断',
  refreshTasks: '刷新任务',
  taskCreatedAt: '开始排队',
  copyTaskLink: '复制任务链接',
  taskLinkCopied: '已复制任务链接。',
  taskLinkCopyFailed: '无法复制，请从地址栏复制链接。',
  taskMissing: '找不到此任务，或当前账号无法访问。',
  taskInterrupted: '任务在服务重启时中断。',
  taskFailed: '任务未能完成。',
  taskUncertain: '无法确认操作结果，请先查看当前资源状态。',
  taskInsufficientSpace: '磁盘空间不足，请清理空间后重试。',
  taskTimedOut: '操作超时，请检查相关服务后重试。',
  taskConfigurationInvalid: '相关服务配置有误，请检查后重试。',
  taskLimitsUnavailable: '当前环境无法提供操作所需的资源限制。',
  taskDependencyUnavailable: '相关服务暂不可用，请检查后重试。',
  openRestoredFolder: '打开还原文件夹',
  openBackupResults: '查看备份与还原',
  taskPhaseConnecting: '正在连接来源',
  taskPhaseVerifyingChecksum: '正在校验下载摘要',
  taskPhaseChecksumMismatch: '下载内容与预期的 SHA-256 不一致。',
  taskPhaseDownloading: '正在下载',
  taskPhaseImporting: '正在读取 WebDAV 文件',
  taskPhaseSaving: '正在保存文件',
  taskPhaseCollecting: '正在收集文件',
  taskPhaseUploading: '正在上传备份',
  taskPhaseArchiving: '正在创建归档',
  taskPhaseChecking: '正在校验归档',
  taskPhaseRestoring: '正在还原',
  taskPhaseSourceUnavailable: '来源无法连接。',
  taskPhaseConflict: '目标位置存在同名条目。',
  taskPhaseQuotaExceeded: '账户存储空间不足。',
  ...taskTypeLabels,
  noMatches: '没有匹配结果',
  queued: '排队中',
  running: '运行中',
  cancelling: '正在取消',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}
const emptyTrail = []
const taskInterval = 2_000
const fileSortKey = 'cordiss.storage.file-sort'
const fileIconSizeKey = 'cordiss.storage.file-icon-size'
const iconSizes = new Set(['small', 'medium', 'large'])
const compactQuery = '(max-width: 45rem)'
const sortFields = new Set(['name', 'size', 'updatedAt'])
const defaultSort = { by: 'name', direction: 'ascending' }
const folderMenuId = 'folder-actions'
const nativeFileDrag = 'Files'
const activeStatuses = new Set(['queued', 'running', 'cancelling'])
const taskFileId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const tasksPath = '#/app/plugins/tasks'
const failedStatuses = new Set(['failed', 'interrupted'])
const byteTasks = new Set(['downloads.fetch', 'external-storage.import'])
const taskPhases = {
  connecting: 'taskPhaseConnecting', downloading: 'taskPhaseDownloading', importing: 'taskPhaseImporting',
  saving: 'taskPhaseSaving', collecting: 'taskPhaseCollecting', uploading: 'taskPhaseUploading', archiving: 'taskPhaseArchiving',
  checking: 'taskPhaseChecking', restoring: 'taskPhaseRestoring',
  verifying_checksum: 'taskPhaseVerifyingChecksum',
}
const taskFailures = {
  source_unavailable: 'taskPhaseSourceUnavailable', source_failed: 'taskPhaseSourceUnavailable',
  conflict: 'taskPhaseConflict', quota_exceeded: 'taskPhaseQuotaExceeded',
  checksum_mismatch: 'taskPhaseChecksumMismatch',
}

function taskHash(id) {
  return id ? `${tasksPath}/${id}` : tasksPath
}

function currentTaskId() {
  const hash = globalThis.location?.hash
  if (!hash?.startsWith(tasksPath + '/')) return null
  const id = hash.slice(tasksPath.length + 1).toLowerCase()
  return taskFileId.test(id) ? id : null
}

function observeTaskHash(listener) {
  window.addEventListener('hashchange', listener)
  window.addEventListener('popstate', listener)
  return () => {
    window.removeEventListener('hashchange', listener)
    window.removeEventListener('popstate', listener)
  }
}


function initialFileIconSize() {
  try {
    const size = localStorage.getItem(fileIconSizeKey)
    if (iconSizes.has(size)) return size
  } catch { /* The default size works without local storage. */ }
  return 'medium'
}

function initialFileSort() {
  try {
    const value = JSON.parse(localStorage.getItem(fileSortKey))
    if (sortFields.has(value?.by) && ['ascending', 'descending'].includes(value.direction)) return value
  } catch { /* Sorting is available without local storage. */ }
  return defaultSort
}

function fileOrder(first, second, by, direction) {
  const byKind = Number(second.kind === 'directory') - Number(first.kind === 'directory')
  if (byKind) return byKind
  const byName = first.name.localeCompare(second.name, document.documentElement.lang || undefined, { numeric: true })
  let order = 0
  if (by === 'size' && first.kind !== 'directory' || by === 'updatedAt') {
    const firstValue = by === 'size' ? first.size : Date.parse(first.updatedAt)
    const secondValue = by === 'size' ? second.size : Date.parse(second.updatedAt)
    const firstKnown = Number.isFinite(firstValue), secondKnown = Number.isFinite(secondValue)
    if (firstKnown !== secondKnown) return firstKnown ? -1 : 1
    if (firstKnown) order = firstValue - secondValue
  }
  return (order || byName) * (direction === 'ascending' ? 1 : -1)
}

function permission(principal, capability, ownerId = principal.id) {
  const scope = `${capability}:user:${ownerId}`
  const { permissions } = principal
  if (Array.isArray(permissions)) return permissions.includes(scope) || ownerId === principal.id && permissions.includes(capability)
  return permissions instanceof Set && (permissions.has(scope) || ownerId === principal.id && permissions.has(capability))
}

function useLabels(useTranslation, overrides) {
  const translate = useTranslation?.()
  if (!translate) return { ...defaults, ...overrides }
  return Object.fromEntries(Object.entries({ ...defaults, ...overrides }).map(([key, fallback]) =>
    [key, typeof fallback === 'string' ? translate(key, fallback) ?? fallback : fallback]))
}

function useMutation(React) {
  const { useEffect, useRef, useState } = React
  const current = useRef(null)
  const [state, setState] = useState(null)
  useEffect(() => () => {
    current.current?.abort()
    current.current = null
  }, [])

  async function run(key, operation) {
    if (current.current) return false
    const controller = new AbortController()
    current.current = controller
    setState({ key, busy: true })
    try {
      await operation(controller.signal)
      if (current.current !== controller) return false
      setState(null)
      return true
    } catch (error) {
      if (current.current === controller) setState({ key, error: error?.code ?? 'unavailable' })
      return false
    } finally {
      if (current.current === controller) current.current = null
    }
  }
  return {
    run,
    clear: () => { if (!current.current) setState(null) },
    busy: Boolean(state?.busy),
    error: state?.error ? state : null,
  }
}

function messageFor(labels, code) {
  return Object.hasOwn(labels.errors ?? {}, code) ? labels.errors[code] : labels.unavailable
}

function asList(value) {
  if (!Array.isArray(value)) throw new TypeError('Invalid resource list')
  return value
}

function dateText(value) {
  if (value == null) return '—'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString(document.documentElement.lang || undefined) : '—'
}

function byteText(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toLocaleString(document.documentElement.lang || undefined, { maximumFractionDigits: 1 })} ${units[unit]}`
}

function progressText(progress) {
  if (!Number.isFinite(progress?.completed)) return '—'
  return Number.isFinite(progress.total) ? `${progress.completed} / ${progress.total}` : String(progress.completed)
}

function StorageSearch({ React, Button, icons, label, clearLabel, query, onChange, onEnter }) {
  const { useRef } = React
  const field = useRef(null)
  const { Search, Trash2 } = icons
  return (
    <div className="storage-search">
      {Search && <Search className="storage-search-icon" aria-hidden="true" />}
      <input ref={field} aria-label={label} placeholder={label} type="search" value={query}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) onEnter?.()
        }} />
      {query && <Button type="button" variant="ghost" size="icon" aria-label={clearLabel} title={clearLabel}
        onClick={() => { onChange(''); field.current?.focus() }}>{Trash2 ? <Trash2 aria-hidden="true" /> : '⌫'}</Button>}
    </div>
  )
}

function EmptyState({ React, Icon, title, hint }) {
  return (
    <div className="storage-empty" role="status">
      {Icon && <Icon aria-hidden="true" />}
      <p>{title}</p>
      {hint && <span>{hint}</span>}
    </div>
  )
}

function createBreadcrumbs(React, Button, { House, ChevronRight }) {
  const { useEffect, useRef } = React
  return function Breadcrumbs({ labels, trail, onChange, disabled, currentRef, hostLocation, rootLabel, rootDisplayLabel, rootTitle, rootAriaLabel, rootAriaDescribedBy, rootIcon: RootIcon }) {
    const path = useRef(null)
    useEffect(() => {
      const element = path.current
      const revealLocation = () => { element.scrollLeft = element.scrollWidth }
      revealLocation()
      const observer = new ResizeObserver(revealLocation)
      observer.observe(element)
      return () => observer.disconnect()
    }, [trail])
    const items = [{ name: rootLabel ?? (hostLocation ? labels.root : labels.home) }, ...trail]
    return <nav ref={path} className="storage-breadcrumbs" aria-label={labels.breadcrumb}>
      <ol>
        {items.map(({ id, name }, index) => {
          const isHome = index === 0 && !hostLocation
          const Icon = index === 0 ? RootIcon ?? (isHome ? House : null) : null
          const segment = <>{Icon && <Icon className="storage-home-icon" aria-hidden="true" />}
            <span>{index === 0 ? rootDisplayLabel ?? (hostLocation && !rootLabel ? '/' : name) : name}</span>
          </>
          return <li key={id ?? 'root'}>
            {index > 0 && (ChevronRight ? <ChevronRight aria-hidden="true" /> : <span aria-hidden="true">/</span>)}
            {index === items.length - 1
              ? <span className="storage-breadcrumb-item" ref={currentRef}
                  tabIndex={currentRef ? -1 : undefined} aria-current="location" title={index === 0 ? rootTitle ?? name : name}
                  aria-label={index === 0 ? rootAriaLabel : undefined} aria-describedby={index === 0 ? rootAriaDescribedBy : undefined}>{segment}</span>
              : <Button className="storage-breadcrumb-item" type="button" size="sm" variant="ghost"
                  disabled={disabled} title={index === 0 ? rootTitle ?? name : name} aria-label={index === 0 ? rootAriaLabel ?? name : undefined}
                  aria-describedby={index === 0 ? rootAriaDescribedBy : undefined}
                  onClick={() => onChange(trail.slice(0, index))}>{segment}</Button>}
          </li>
        })}
      </ol>
    </nav>
  }
}

export function createFilePathBar({ React, ui, icons = {}, useTranslation }) {
  const { useEffect, useId, useRef, useState } = React
  const { Button, ToolbarButton } = ui
  const { ArrowLeft, Copy, Pencil } = icons
  const { FileContextMenu, useFileContextMenu } = createFileContextMenu(React, ui)
  const LegacyBreadcrumbs = createBreadcrumbs(React, Button, icons)
  const SharedBreadcrumbs = ui.Breadcrumbs

  return function FilePathBar({ labels: overrides, trail, list, onChange, disabled, compact, currentRef,
    hostLocation, rootLabel, rootDisplayLabel, rootTitle, rootAriaLabel, rootAriaDescribedBy, rootIcon, onMenuOpen, menuItems, escapeNames = false }) {
    const labels = useLabels(useTranslation, overrides)
    const [menu, setMenu] = useState(null)
    const [value, setValue] = useState(null)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState(null)
    const [notice, setNotice] = useState(null)
    const target = useRef(null)
    const input = useRef(null)
    const lookup = useRef(null)
    const errorId = useId()
    const editing = value !== null
    const events = useFileContextMenu({
      disabled: editing || disabled,
      resolveTarget: node => target.current?.contains(node) ? { id: 'path', source: target.current } : null,
      onOpen: active => { onMenuOpen?.(); setMenu(active) },
    })

    useEffect(() => () => lookup.current?.abort(), [])
    useEffect(() => {
      if (!disabled || !lookup.current) return
      lookup.current.abort()
      lookup.current = null
      setPending(false)
    }, [disabled])
    useEffect(() => {
      if (editing) { input.current?.focus(); input.current?.select() }
    }, [editing])
    useEffect(() => {
      if (!notice) return
      const timer = setTimeout(() => setNotice(null), 4000)
      return () => clearTimeout(timer)
    }, [notice])

    function edit() {
      if (disabled || editing) return
      setMenu(null)
      setError(null)
      setNotice(null)
      setValue(displayPath(trail, { escapeNames }))
    }

    function reset() {
      lookup.current?.abort()
      lookup.current = null
      setPending(false)
      setValue(null)
      setMenu(null)
      setError(null)
      setNotice(null)
    }

    function change(next) {
      reset()
      onChange(next)
    }

    async function navigate(event) {
      event.preventDefault()
      if (lookup.current || disabled) return
      let parts
      try { parts = pathParts(value, trail, { escapeNames }) } catch (failure) { setError(failure.code); return }
      const controller = new AbortController()
      lookup.current = controller
      setPending(true)
      setError(null)
      try {
        const next = await resolvePath(parts, list, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]), trail)
        if (lookup.current === controller) change(next)
      } catch (failure) {
        if (lookup.current !== controller || controller.signal.aborted) return
        setError(failure instanceof PathNavigationError ? failure.code :
          [401, 403].includes(failure?.status) ? 'pathForbidden' : failure?.status === 404 ? 'pathMissing' : 'pathUnavailable')
      } finally {
        if (lookup.current === controller) {
          lookup.current = null
          setPending(false)
        }
      }
    }

    async function copy() {
      try {
        await navigator.clipboard.writeText(displayPath(trail, { escapeNames }))
        setNotice('pathCopied')
      } catch {
        setNotice('pathCopyFailed')
      }
    }

    const parentButtonProps = { className: 'storage-path-parent', disabled: disabled || trail.length === 0,
      onClick: () => change(trail.slice(0, -1)) }
    return <div className="storage-location">
      {ArrowLeft && ToolbarButton ? <ToolbarButton label={labels.parentFolder} icon={ArrowLeft} {...parentButtonProps} /> :
        <Button type="button" size="icon" variant="ghost" aria-label={labels.parentFolder} title={labels.parentFolder} {...parentButtonProps}>
          {ArrowLeft ? <ArrowLeft aria-hidden="true" /> : '←'}
        </Button>}
      <div ref={target} className="storage-path-target" role="group" aria-label={labels.breadcrumb} tabIndex={editing ? -1 : 0}
        aria-keyshortcuts={editing ? undefined : 'F2 Shift+F10'} {...events}
        onDoubleClick={event => { if (!event.target.closest('button')) edit() }}
        onKeyDown={event => {
          if (!editing && !disabled && (event.key === 'F2' || event.key === 'Enter' && event.target === event.currentTarget)) {
            event.preventDefault(); edit(); return
          }
          events.onKeyDown(event)
        }}>
        {editing ? <form className="storage-path-editor" onSubmit={navigate} aria-busy={pending || undefined}>
          <input ref={input} aria-label={labels.editPath} aria-invalid={Boolean(error) || undefined}
            aria-describedby={error ? errorId : undefined} readOnly={pending} value={value} enterKeyHint="go"
            autoComplete="off" autoCapitalize="off" spellCheck={false}
            onChange={event => { setValue(event.currentTarget.value); setError(null) }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation(); reset()
                requestAnimationFrame(() => target.current?.focus())
              }
            }} />
        </form> : SharedBreadcrumbs ? <SharedBreadcrumbs label={labels.breadcrumb} className="storage-breadcrumbs"
          itemClassName="storage-breadcrumb-item" currentTag="span" currentLabel="location" currentRef={currentRef}
          items={[{ name: rootLabel ?? (hostLocation ? labels.root : labels.home) }, ...trail].map(({ id, name }, index) => ({
            id: id ?? 'root', label: index === 0 ? rootDisplayLabel ?? (hostLocation && !rootLabel ? '/' : name) : name,
            ...(index === 0 && { title: rootTitle, ariaLabel: rootAriaLabel, ariaDescribedBy: rootAriaDescribedBy }),
            ...(index === 0 && (rootIcon || !hostLocation && icons.House) ?
              { icon: rootIcon ?? icons.House, iconClassName: 'storage-home-icon' } : {}),
            disabled, onActivate: () => change(trail.slice(0, index)),
          }))} /> : <LegacyBreadcrumbs {...{ labels, trail, disabled, currentRef, hostLocation, rootLabel, rootDisplayLabel, rootTitle, rootAriaLabel, rootAriaDescribedBy, rootIcon }} onChange={change} />}
        {error && <span id={errorId} className="storage-path-feedback" role="alert">{labels[error]}</span>}
        {notice && <span className="storage-path-feedback" role="status">{labels[notice]}</span>}
      </div>
      <FileContextMenu label={labels.pathActions} active={disabled ? null : menu} compact={compact}
        onOpenChange={open => { if (!open) setMenu(null) }}>
        {rememberFocus => <>
          <Button type="button" variant="ghost" onClick={edit}>{Pencil && <Pencil aria-hidden="true" />}{labels.editPath}</Button>
          <Button type="button" variant="ghost" onClick={() => { rememberFocus(); setMenu(null); void copy() }}>
            {Copy && <Copy aria-hidden="true" />}{labels.copyPath}
          </Button>
          {menuItems?.(() => { rememberFocus(); setMenu(null) })}
        </>}
      </FileContextMenu>
    </div>
  }
}

export function createFilePage({ React, ui, icons = {}, useSession, requestPlugin, labels: overrides, useTranslation, useRevalidatedResource, MediaPreview, canPreviewImage = () => false }) {
  const { useCallback, useEffect, useId, useMemo, useRef, useState } = React
  // Only adapters created by this host-owned FilePage receive the narrowly
  // scoped, read-only gallery presentation for users without file access.
  const scopedGalleryAdapters = new WeakSet()
  const {
    Button, ConfirmAction, Dialog, DialogContent, DialogPanel, DialogTitle, DialogTrigger,
    ResourceTable, SchemaForm, StoragePicker, Popover, PopoverContent, PopoverTrigger, PageProgress,
  } = ui
  const { ArrowDown, ArrowDownUp, ArrowLeft, ArrowRight, ArrowUp, ChevronRight, ClipboardPaste, Clock3, Cloud, CloudOff, Copy, Download, Ellipsis, Eye, EyeOff, File,
    FileText, Folder, FolderInput, FolderOpen, FolderPlus, HardDrive, Info, LayoutGrid, List, ListChecks, ListX,
    Pencil, Pin, PinOff, RefreshCw, RotateCcw, Scaling, Scissors, Search, Trash2, Upload, X, ZoomIn, ZoomOut } = icons
  const useFileInteractions = createFileInteractions(React)
  const FileCollection = createFileCollection(React, ResourceTable)
  const { FileContextMenu, useFileContextMenu } = createFileContextMenu(React, ui)
  const Breadcrumbs = createBreadcrumbs(React, Button, icons)
  const FilePathBar = createFilePathBar({ React, ui, icons })
  const Feedback = ui.Feedback ?? ui.StatusMessage
  const useNavigation = ui.useWorkspaceNavigation ?? (() => null)

  function IconButton({ label, icon: Icon, toolbar = false, ...props }) {
    if (toolbar && Icon && ui.ToolbarButton) return <ui.ToolbarButton label={label} icon={Icon} {...props} />
    return <Button type="button" size={Icon ? 'icon' : 'sm'} variant="ghost" title={label} aria-label={label} {...props}>
      {Icon ? <Icon aria-hidden="true" /> : label}
    </Button>
  }

  function MenuCommand({ icon: Icon, children, ...props }) {
    return <Button type="button" variant="ghost" {...props}>
      {Icon && <Icon aria-hidden="true" />}{children}
    </Button>
  }

  function MenuHeading({ icon: Icon, children }) {
    return <span className="storage-menu-heading" aria-hidden="true">
      {Icon && <Icon />}{children}
    </span>
  }

  function SearchAction({ labels, query, onChange }) {
    const [open, setOpen] = useState(false)
    if (ui.ToolbarSearch) return <ui.ToolbarSearch label={labels.searchFiles} value={query} onChange={onChange} />
    return <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton toolbar label={labels.searchFiles} icon={Search} className="storage-search-trigger"
          data-filter-active={Boolean(query.trim()) || undefined} />
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} className="storage-search-popover" aria-label={labels.searchFiles}
        onOpenAutoFocus={event => {
          event.preventDefault()
          event.target.querySelector('input')?.focus()
        }}>
        <StorageSearch {...{ React, Button, icons, query, onChange }} label={labels.searchFiles}
          clearLabel={labels.clearSearch} onEnter={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  }

  function RemoteThumbnail({ file, adapter, cache, principal, Icon, tone, onStale, cachedDirectory, sourceSignal }) {
    const element = useRef(null)
    const [visible, setVisible] = useState(false)
    const [image, setImage] = useState(null)
    const identity = JSON.stringify([file.id, file.cacheId, file.cacheVersion, cache?.namespace])
    useEffect(() => {
      if (!element.current) return
      if (typeof IntersectionObserver !== 'function') { setVisible(true); return }
      const observer = new IntersectionObserver(entries => setVisible(Boolean(entries[0]?.isIntersecting)), { rootMargin: '150px' })
      observer.observe(element.current)
      return () => observer.disconnect()
    }, [])
    useEffect(() => {
      setImage(null)
      if (!visible || !adapter?.thumbnail || file.capabilities?.thumbnail !== true) return
      const controller = new AbortController(); let currentUrl
      const abortSource = () => controller.abort()
      if (sourceSignal?.aborted) controller.abort()
      else sourceSignal?.addEventListener('abort', abortSource, { once: true })
      function show(blob) {
        if (controller.signal.aborted) return
        const next = blob ? URL.createObjectURL(blob) : null
        if (currentUrl) URL.revokeObjectURL(currentUrl)
        currentUrl = next
        setImage(next ? { url: next, identity, principal } : null)
      }
      adapter.thumbnail(file, cache, controller.signal, show).then(blob => { if (blob) show(blob) }).catch(error => {
        if (!controller.signal.aborted) { show(null); if ([401, 403, 404, 409].includes(error?.status)) onStale?.(error) }
      })
      return () => { sourceSignal?.removeEventListener('abort', abortSource); controller.abort(); if (currentUrl) URL.revokeObjectURL(currentUrl) }
    }, [visible, identity, principal, adapter?.thumbnail, cache?.key, cachedDirectory, sourceSignal])
    return <span ref={element} className="storage-file-thumbnail-box" aria-hidden="true">
      {image?.identity === identity && image.principal === principal ? <img className="storage-file-thumbnail" src={image.url} alt=""
        onError={() => setImage(null)} /> : Icon && <Icon data-file-tone={tone} />}
    </span>
  }

  function RemoteImagePreview({ file, adapter, labels, principal, onStale, sourceSignal, imageProps, onPreviewError, allowGallery = false }) {
    const [image, setImage] = useState(null)
    const [failed, setFailed] = useState(false)
    useEffect(() => {
      const controller = new AbortController(); let url
      const abortSource = () => { controller.abort(); setImage(null) }
      if (sourceSignal?.aborted) controller.abort()
      else sourceSignal?.addEventListener('abort', abortSource, { once: true })
      setImage(null); setFailed(false)
      const failure = error => {
        if (!controller.signal.aborted) {
          setFailed(true)
          onPreviewError?.()
          if ([401, 403, 404, 409].includes(error?.status)) onStale?.(error)
        }
      }
      try {
        const href = adapter.previewHref?.(file)
        if (href != null) {
          const safe = trustedPreviewHref(href, window.location.origin, { allowGallery })
          if (!controller.signal.aborted) setImage({ url: safe, principal })
        } else if (typeof adapter.preview === 'function') {
          adapter.preview(file, controller.signal).then(blob => {
            if (controller.signal.aborted) return
            url = URL.createObjectURL(blob)
            setImage({ url, principal })
          }).catch(failure)
        } else failure(new Error('preview_unavailable'))
      } catch (error) { failure(error) }
      return () => { sourceSignal?.removeEventListener('abort', abortSource); controller.abort(); if (url) URL.revokeObjectURL(url) }
    }, [file.id, file.updatedAt, file.cacheVersion, principal, adapter.preview, adapter.previewHref, sourceSignal, allowGallery])
    if (failed) return <Feedback kind="error">{labels.unavailable}</Feedback>
    if (!image || image.principal !== principal) return <Feedback kind="info">{labels.loading}</Feedback>
    return <MediaPreview file={file} imageSrc={image.url} imageProps={imageProps} onError={() => { setFailed(true); onPreviewError?.() }} />
  }

  function LocalGalleryThumbnail({ file, Icon }) {
    const element = useRef(null)
    const [visible, setVisible] = useState(false)
    useEffect(() => {
      if (!element.current) return
      if (typeof IntersectionObserver !== 'function') { setVisible(true); return }
      const observer = new IntersectionObserver(entries => setVisible(Boolean(entries[0]?.isIntersecting)), { rootMargin: '80px' })
      observer.observe(element.current)
      return () => observer.disconnect()
    }, [])
    return <span ref={element} className="storage-file-thumbnail-box" aria-hidden="true">
      {visible ? <MediaPreview file={file} imageProps={{ loading: 'lazy', 'aria-hidden': true }} /> : Icon && <Icon aria-hidden="true" />}
    </span>
  }

  function ImageViewer({ file, files, labels, principal, remoteAdapter, available, canDownload, sourceSignal, onStale,
    onClose, onSelect, onDownload, onDetails, returnFocus, focusFallback, quick, cache, cachedDirectory, canLocalThumbnail, busy,
    allowGallery = false, renderGalleryThumbnail, previewNotice }) {
    const [viewport, setViewport] = useState(null)
    const gallery = useRef(null)
    const focusGallery = useRef(false)
    const [bounds, setBounds] = useState({ width: 0, height: 0 })
    const [imageState, setImageState] = useState({ id: file.id, available, natural: null, zoom: 1, failed: !available })
    const current = imageState.id === file.id && imageState.available === available ? imageState :
      { id: file.id, available, natural: null, zoom: 1, failed: !available }
    const { natural, zoom, failed } = current
    useEffect(() => {
      setImageState(previous => previous.id === file.id && previous.available === available ? previous :
        { id: file.id, available, natural: null, zoom: 1, failed: !available })
    }, [file.id, available])
    useEffect(() => {
      if (quick) return
      const selected = gallery.current?.querySelector('[aria-pressed="true"]')
      selected?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      if (focusGallery.current) selected?.focus()
      focusGallery.current = false
    }, [file.id, quick])
    const update = change => setImageState(previous => {
      const state = previous.id === file.id && previous.available === available ? previous :
        { id: file.id, available, natural: null, zoom: 1, failed: !available }
      return { ...state, ...change(state) }
    })
    useEffect(() => {
      const node = viewport
      if (!node) return
      const measure = () => setBounds(previous => {
        const next = { width: node.clientWidth, height: node.clientHeight }
        return next.width === previous.width && next.height === previous.height ? previous : next
      })
      measure()
      const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
      observer?.observe(node)
      window.addEventListener('resize', measure)
      return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
    }, [viewport])
    const fit = natural && bounds.width && bounds.height
      ? Math.min(bounds.width / natural.width, bounds.height / natural.height) : null
    const imageProps = {
      onLoad: event => {
        const { naturalWidth: width, naturalHeight: height } = event.currentTarget
        if (width > 0 && height > 0) update(() => ({ natural: { width, height }, failed: false }))
        else update(() => ({ failed: true }))
      },
      style: fit ? { width: `${Math.max(1, natural.width * fit * zoom)}px`, height: 'auto', maxWidth: 'none', maxHeight: 'none' } : undefined,
    }
    const maximumZoom = fit ? Math.max(8, 1 / fit) : 8
    const changeZoom = direction => update(state => ({ zoom: Math.max(0.25, Math.min(maximumZoom, Number((state.zoom * direction).toFixed(4)))) }))
    const selectedIndex = files.findIndex(item => item.id === file.id)
    const galleryStart = Math.max(0, Math.min(Math.max(0, selectedIndex - 15), Math.max(0, files.length - 31)))
    const galleryItems = files.slice(galleryStart, galleryStart + 31)
    const selectIndex = index => { if (index >= 0 && index < files.length) onSelect(files[index]) }
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="storage-image-viewer" data-quick={quick || undefined} aria-describedby={undefined}
        onCloseAutoFocus={event => {
          const target = returnFocus.current?.isConnected ? returnFocus.current : focusFallback.current
          if (target?.isConnected) { event.preventDefault(); target.focus() }
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); return }
          if (quick && (event.key === ' ' || event.key === 'Spacebar') && !event.repeat && !event.isComposing &&
              !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest?.('input, textarea, select, [contenteditable="true"]')) {
            event.preventDefault(); event.stopPropagation(); onClose(); return
          }
          if (quick || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
          if (event.key === 'ArrowLeft') { event.preventDefault(); focusGallery.current = Boolean(event.target.closest('.storage-image-gallery-list')); selectIndex(selectedIndex - 1); return }
          if (event.key === 'ArrowRight') { event.preventDefault(); focusGallery.current = Boolean(event.target.closest('.storage-image-gallery-list')); selectIndex(selectedIndex + 1); return }
          if (!natural) return
          if (event.key === '+' || event.key === '=') { event.preventDefault(); changeZoom(1.25) }
          else if (event.key === '-') { event.preventDefault(); changeZoom(0.8) }
          else if (event.key === '0') { event.preventDefault(); update(() => ({ zoom: 1 })) }
        }}>
        {quick ? <header className="storage-image-quick-header"><DialogTitle className="sr-only">{labels.quickPreview} · {file.name}</DialogTitle>
          <IconButton toolbar label={labels.close} icon={X} onClick={onClose} /></header> :
          <header className="storage-image-viewer-header">
            <DialogTitle className="storage-image-viewer-title" title={file.name}>{file.name}</DialogTitle>
            <div className="storage-image-viewer-actions">
              <IconButton toolbar label={labels.zoomOut} icon={ZoomOut} disabled={!natural || zoom <= 0.25} onClick={() => changeZoom(0.8)} />
              <IconButton toolbar label={labels.zoomIn} icon={ZoomIn} disabled={!natural || zoom >= maximumZoom} onClick={() => changeZoom(1.25)} />
              <IconButton toolbar label={labels.resetImage} icon={RotateCcw} disabled={!natural || zoom === 1} onClick={() => update(() => ({ zoom: 1 }))} />
              <IconButton toolbar label={labels.viewOriginal} icon={Scaling} disabled={!natural || !fit || !available} onClick={() => update(() => ({ zoom: 1 / fit }))} />
              <IconButton toolbar label={labels.downloadOriginal} icon={Download} disabled={!canDownload || busy} onClick={() => void onDownload(file)} />
              <IconButton toolbar label={labels.viewDetails} icon={Info} onClick={() => onDetails(file)} />
              <IconButton toolbar label={labels.close} icon={X} onClick={onClose} />
            </div>
          </header>}
        {previewNotice && <div className="storage-image-preview-notice" role="status">{previewNotice}</div>}
        <div className="storage-image-viewer-viewport" ref={setViewport} aria-busy={!failed && !natural || undefined}>
        {failed ? <Feedback kind="info">{canDownload ? labels.imageDownloadAvailable : labels.imageUnavailable}</Feedback> : available && remoteAdapter ?
          <RemoteImagePreview key={file.id} {...{ file, labels, principal, sourceSignal, onStale, imageProps, allowGallery }} adapter={remoteAdapter} onPreviewError={() => update(() => ({ failed: true }))} /> :
            available && MediaPreview ? <MediaPreview key={file.id} file={file} imageProps={imageProps} onError={() => update(() => ({ failed: true }))} /> : null}
        </div>
        {!quick && <div className="storage-image-gallery" role="group" aria-label={labels.imageGallery}>
          <IconButton toolbar label={labels.previousImage} icon={ArrowLeft} disabled={selectedIndex <= 0} onClick={() => selectIndex(selectedIndex - 1)} />
          <div className="storage-image-gallery-list" ref={gallery}>
            {galleryItems.map(item => {
              const { icon, tone } = getFileIcon(item.name, item.kind), Icon = icons[icon] ?? File
              return <button key={item.id} type="button" className="storage-image-gallery-item" aria-label={item.name}
                aria-pressed={item.id === file.id} tabIndex={item.id === file.id ? 0 : -1} title={item.name} onClick={() => onSelect(item)}>
                {renderGalleryThumbnail ? renderGalleryThumbnail(item) : remoteAdapter && item.capabilities?.thumbnail ? <RemoteThumbnail file={item} {...{ principal, cache, sourceSignal, onStale, cachedDirectory, Icon, tone }} adapter={remoteAdapter} /> :
                  canLocalThumbnail(item) ? <LocalGalleryThumbnail file={item} Icon={Icon} /> :
                    Icon && <Icon aria-hidden="true" />}
              </button>
            })}
          </div>
          <IconButton toolbar label={labels.nextImage} icon={ArrowRight} disabled={selectedIndex < 0 || selectedIndex >= files.length - 1} onClick={() => selectIndex(selectedIndex + 1)} />
        </div>}
      </DialogContent>
    </Dialog>
  }

  function MenuRadioGroup({ label, choices, selected, choose }) {
    const group = useId()
    return <div role="radiogroup" aria-label={label} className="storage-menu-radio-group">
      {choices.map(([id, name, Icon]) => <label key={id}>
        <input type="radio" name={group} value={id} checked={selected === id} onChange={() => choose(id)} />
        {Icon && <Icon aria-hidden="true" />}
        {name}
      </label>)}
    </div>
  }

  function FolderActions({
    labels, canCreateDirectory, canUpload, mutation, ready, layout, iconSize, setIconSize, sort, setSort,
    active, onOpenChange, trigger, close, create, upload, compact, focusEditor, interactions, hasFiles,
    showHiddenFiles, setShowHiddenFiles, chooseMany, sortChoices, allowHidden = true, clearThumbnailCache,
  }) {
    const source = useRef(null)
    const triggerButton = <IconButton toolbar ref={trigger} label={labels.folderActions} icon={Ellipsis} disabled={!ready || mutation.busy} />
    const menu = restoreFocus => <>
      {(interactions.canPaste || hasFiles) && <div className="storage-menu-group">
        {interactions.canPaste && <MenuCommand icon={ClipboardPaste} onClick={() => {
          restoreFocus()
          close()
          void interactions.paste()
        }}>{labels.paste}</MenuCommand>}
        {chooseMany && <MenuCommand icon={ListChecks} onClick={() => {
          restoreFocus()
          close()
          chooseMany()
        }}>{labels.selectFiles}</MenuCommand>}
        {hasFiles && <MenuCommand icon={ListChecks} onClick={() => {
          restoreFocus()
          close()
          interactions.selectAll()
        }}>{labels.selectAll}</MenuCommand>}
        {interactions.selected.size > 0 && <MenuCommand icon={ListX} onClick={() => {
          restoreFocus()
          close()
          interactions.clearSelection()
        }}>{labels.clearSelection}</MenuCommand>}
      </div>}
      {(canCreateDirectory || canUpload) && <div className="storage-menu-group">
        {canCreateDirectory && <MenuCommand icon={FolderPlus} disabled={mutation.busy} onClick={() => { close(); create(active?.source) }}>
          {labels.mkdir}
        </MenuCommand>}
        {canUpload && <MenuCommand icon={Upload} disabled={mutation.busy} onClick={() => { restoreFocus(); close(); upload() }}>
          {labels.upload}
        </MenuCommand>}
      </div>}
      {allowHidden && <div className="storage-menu-group">
        <MenuCommand icon={showHiddenFiles ? EyeOff : Eye} aria-pressed={showHiddenFiles} onClick={() => {
          setShowHiddenFiles(!showHiddenFiles)
          restoreFocus()
          close()
        }}>{labels.showHiddenFiles}</MenuCommand>
      </div>}
      {clearThumbnailCache && <div className="storage-menu-group"><MenuCommand icon={RefreshCw} onClick={() => {
        restoreFocus(); close(); void clearThumbnailCache()
      }}>{labels.clearThumbnailCache}</MenuCommand></div>}
      {layout === 'grid' && <div className="storage-menu-group storage-icon-size-group">
        <MenuHeading icon={Scaling}>{labels.iconSize}</MenuHeading>
        <MenuRadioGroup label={labels.iconSize}
          choices={[['small', labels.iconSmall], ['medium', labels.iconMedium], ['large', labels.iconLarge]]}
          selected={iconSize} choose={setIconSize} />
      </div>}
      <div className="storage-menu-group">
        <MenuHeading icon={ArrowDownUp}>{labels.sort}</MenuHeading>
        <MenuRadioGroup label={labels.sort} choices={sortChoices ?? [
          ['name', labels.name, FileText], ['size', labels.size, HardDrive], ['updatedAt', labels.updatedAt, Clock3],
        ]}
          selected={sort.by} choose={by => setSort({ ...sort, by })} />
        <MenuRadioGroup label={labels.sortDirection} choices={[
          ['ascending', labels.ascending, ArrowUp], ['descending', labels.descending, ArrowDown],
        ]} selected={sort.direction} choose={direction => setSort({ ...sort, direction })} />
      </div>
    </>
    if (compact && Dialog && DialogContent && DialogTitle && DialogTrigger) {
      return <Dialog open={Boolean(active)} onOpenChange={open => {
        if (!open) source.current = active?.source
        onOpenChange(open)
      }}>
        <DialogTrigger asChild>{triggerButton}</DialogTrigger>
        <DialogContent side="bottom" className="storage-folder-sheet" aria-describedby={undefined}
          onCloseAutoFocus={event => {
            const target = focusEditor() ?? source.current ?? trigger.current
            source.current = null
            if (target?.isConnected) {
              event.preventDefault()
              target.focus()
            }
          }}>
          <DialogTitle>{labels.folderActions}</DialogTitle>
          <div>{menu(() => { source.current = active?.source })}</div>
        </DialogContent>
      </Dialog>
    }
    return <FileContextMenu label={labels.folderActions} {...{ active, onOpenChange }} trigger={triggerButton}>{menu}</FileContextMenu>
  }

  function FolderEditor({ scope, locationId, editor, labels, save, pending, error, onClose, editorRef, showHiddenFiles }) {
    const formId = useId()
    const [value, setValue] = useState({ name: editor.file?.name ?? '' })
    const [targetTrail, setTargetTrail] = useState(emptyTrail)
    const target = targetTrail.at(-1)?.id
    const title = editor.mode === 'create' ? labels.mkdir : editor.mode === 'move' ? labels.move : labels.rename
    const fetchDirectories = useCallback(async signal => {
      const parent = target ? { parentId: target } : undefined
      const entries = locationId
        ? await requestPlugin('host-files', 'entries', { parameters: { location: locationId, ...parent }, signal })
        : await requestPlugin('storage', `${scope}/entries`, { parameters: parent, signal })
      return asList(entries).filter(entry => entry.kind === 'directory' && entry.id !== editor.file?.id &&
        (showHiddenFiles || !entry.name.startsWith('.')))
    }, [locationId, scope, target, editor.file?.id, showHiddenFiles])
    const { state: directories } = useRevalidatedResource(editor.mode === 'move' ? fetchDirectories : null)
    const targetKnown = editor.mode !== 'move' || directories.phase === 'ready'
    useEffect(() => {
      editorRef.current?.querySelector('input')?.focus()
    }, [editorRef])

    const fields = (
      <section className="cordiss-ui-stack" aria-label={title} ref={editorRef}>
        {editor.mode === 'move' && (
          <div className="cordiss-ui-stack">
            <Breadcrumbs {...{ labels }} trail={targetTrail} onChange={setTargetTrail} disabled={pending} hostLocation={Boolean(locationId)} />
            {directories.phase === 'ready'
              ? <StoragePicker
                  label={labels.target}
                  items={directories.value.map(entry => ({ ...entry, disabled: pending }))}
                  onSelect={id => {
                    const folder = directories.value.find(entry => id === entry.id)
                    if (folder) setTargetTrail([...targetTrail, folder])
                  }}
                  emptyLabel={labels.emptyFolders}
                />
              : <Feedback kind={directories.phase === 'loading' ? 'info' : 'error'}>
                  {directories.phase === 'loading' ? labels.loading : messageFor(labels, directories.code)}
                </Feedback>}
          </div>
        )}
        {targetKnown ? <SchemaForm
          id={formId} hideDefaultActions={Boolean(DialogPanel)}
          schema={{ type: 'object', properties: { name: { type: 'string', title: labels.name, minLength: 1, maxLength: 255 } }, required: ['name'] }}
          value={value} onChange={setValue} onSubmit={input => save(input.name, target ?? null)}
          submitLabel={labels.save} cancelLabel={labels.cancel} onCancel={onClose}
          pending={pending} error={error}
        /> : !DialogPanel && <div><Button type="button" variant="outline" disabled={pending} onClick={onClose}>{labels.cancel}</Button></div>}
      </section>
    )
    if (!DialogPanel) return <div className="storage-editor"><h2>{title}</h2>{fields}</div>
    const Icon = editor.mode === 'create' ? FolderPlus : Folder
    return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogPanel title={title} icon={Icon && <Icon aria-hidden="true" />} closeLabel={labels.close}
        mobile={editor.mode === 'move' ? 'fullscreen' : 'dialog'} closeDisabled={pending}
        footer={<>
          <Button type="button" variant="outline" onClick={onClose} disabled={pending}>{labels.cancel}</Button>
          {targetKnown && <Button type="submit" form={formId} disabled={pending}>{labels.save}</Button>}
        </>}>
        {fields}
      </DialogPanel>
    </Dialog>
  }

  function BatchTrashAction({ labels, mutation, count, onConfirm, iconOnly = false }) {
    if (count > 100) return <small>{labels.transferLimit}</small>
    const error = mutation.error?.key === 'trash-selection' ? ({
      conflict: labels.batchTrashConflict, not_found: labels.batchTrashChanged,
    })[mutation.error.error] ?? messageFor(labels, mutation.error.error) : undefined
    return <ConfirmAction label={labels.batchTrash}
      triggerIcon={Trash2 && <Trash2 aria-hidden="true" />} triggerIconOnly={iconOnly} triggerVariant="ghost"
      confirmLabel={labels.confirmMoveToTrash} cancelLabel={labels.cancel}
      detail={labels.batchTrashDetail.replace('{count}', String(count))} pending={mutation.busy} {...{ error, onConfirm }} />
  }

  function PermanentDeleteAction({ files, labels, scope, mutation, onChanged, closeMenu, returnFocus, focusFallback }) {
    const [open, setOpen] = useState(false)
    const [phase, setPhase] = useState('idle')
    const [targets, setTargets] = useState([])
    const [error, setError] = useState(null)
    const active = useRef(null)
    const snapshot = useRef(null)
    const committing = useRef(false)

    function cancelSnapshot(token) {
      if (!token) return
      void requestPlugin('storage', `${scope}/permanent-delete/cancel`, {
        method: 'POST', input: { snapshot: token },
      }).catch(() => {})
    }
    useEffect(() => () => {
      active.current?.abort()
      if (!committing.current) cancelSnapshot(snapshot.current)
      snapshot.current = null
    }, [scope])

    async function prepare(selected) {
      const controller = new AbortController()
      active.current = controller
      setPhase('preparing')
      setError(null)
      try {
        const result = await requestPlugin('storage', `${scope}/permanent-delete/prepare`, {
          method: 'POST', input: { ids: selected.map(item => item.id) }, signal: controller.signal,
        })
        if (controller.signal.aborted) { cancelSnapshot(result?.snapshot); return }
        const valid = typeof result?.snapshot === 'string' && /^[\w-]{43}$/.test(result.snapshot) &&
          Array.isArray(result.entries) && result.entries.length === selected.length && result.entries.every((entry, index) => {
            const previous = selected[index]
            return entry.id === previous.id && entry.name === previous.name && entry.kind === previous.kind &&
              entry.parentId === previous.parentId && entry.size === previous.size && entry.updatedAt === previous.updatedAt
          })
        if (!valid) {
          cancelSnapshot(result?.snapshot)
          setError(labels.batchTrashChanged)
          setPhase('failed')
          return
        }
        snapshot.current = result.snapshot
        setPhase('ready')
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(['conflict', 'not_found'].includes(failure?.code) ? labels.batchTrashChanged : messageFor(labels, failure?.code))
          setPhase('failed')
        }
      } finally {
        if (active.current === controller) active.current = null
      }
    }

    function changeOpen(next) {
      if (next) {
        const selected = files.map(file => ({ ...file }))
        mutation.clear()
        setTargets(selected)
        setOpen(true)
        void prepare(selected)
      } else if (!committing.current) {
        active.current?.abort()
        active.current = null
        cancelSnapshot(snapshot.current)
        snapshot.current = null
        setOpen(false)
      }
    }

    async function commit() {
      if (phase !== 'ready' || !snapshot.current || committing.current) return
      committing.current = true
      setPhase('committing')
      const token = snapshot.current
      const success = await mutation.run('permanent-delete', async signal => {
        const result = await requestPlugin('storage', `${scope}/permanent-delete/commit`, {
          method: 'POST', input: { snapshot: token }, signal,
        })
        if (result?.deleted !== targets.length) throw Object.assign(new Error('Uncertain delete result'), { code: 'unavailable' })
      })
      committing.current = false
      if (success) {
        snapshot.current = null
        setOpen(false)
        onChanged(true)
      } else {
        setPhase('failed')
        onChanged(false)
      }
    }

    if (files.length > 100) return <small>{labels.transferLimit}</small>
    const problem = error ?? (mutation.error?.key === 'permanent-delete' ?
      ['conflict', 'not_found'].includes(mutation.error.error) ? labels.batchTrashChanged :
        ['forbidden', 'unauthenticated'].includes(mutation.error.error) ? labels.unavailable : labels.taskUncertain : null)
    const title = targets.length === 1 ? targets[0].name : labels.selectedFiles.replace('{count}', String(targets.length))
    return <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><MenuCommand icon={Trash2} disabled={mutation.busy}>{labels.permanentDelete}</MenuCommand></DialogTrigger>
      <DialogPanel title={labels.permanentDelete} icon={Trash2 && <Trash2 aria-hidden="true" />}
        description={`${title} · ${labels.permanentDeleteDetail}`} closeLabel={labels.close} closeDisabled={phase === 'committing'}
        onEscapeKeyDown={event => {
          if (event.isComposing || event.keyCode === 229) event.preventDefault()
        }}
        onKeyDownCapture={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || committing.current) return
          event.preventDefault()
          event.stopPropagation()
          changeOpen(false)
        }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          closeMenu()
          requestAnimationFrame(() => {
            const target = returnFocus?.isConnected ? returnFocus : focusFallback
            if (target?.isConnected) target.focus()
          })
        }}
        footer={<><Button type="button" variant="outline" disabled={phase === 'committing'} onClick={() => changeOpen(false)}>{labels.cancel}</Button>
          <Button type="button" variant="destructive" disabled={phase !== 'ready' || mutation.busy} onClick={() => void commit()}>{labels.permanentDelete}</Button></>}>
        {phase === 'preparing' && <Feedback kind="info">{labels.loading}</Feedback>}
        {problem && <Feedback kind="error">{problem}</Feedback>}
      </DialogPanel>
    </Dialog>
  }

  function FileActions({ file, labels, capabilities, mutation, chooseEditor, download, remove, active, setOpen, onOpenFolder, onOpenImage,
    showInfo, interactions, togglePin, pinned, compact, hostLocation, trashSelection, menuItems, scheduleBackup, saveToFiles, permanentDelete, sourceSignal }) {
    const label = `${labels.more} · ${file.name}`
    function edit(mode) {
      setOpen(false)
      chooseEditor({ mode, file }, active.source)
    }

    return <FileContextMenu {...{ label, active, compact }} onOpenChange={setOpen}>
      {restoreFocus => <>
        {file.kind === 'directory' ? (
          <MenuCommand icon={FolderOpen} onClick={onOpenFolder} disabled={mutation.busy}>
            {labels.open}
          </MenuCommand>
        ) : <>
          {onOpenImage && <MenuCommand icon={Eye} disabled={mutation.busy} onClick={() => {
            const opener = active?.source
            setOpen(false); requestAnimationFrame(() => { if (!sourceSignal?.aborted) onOpenImage(file, opener) })
          }}>{labels.open}</MenuCommand>}
          {capabilities.download && <MenuCommand icon={Download} disabled={mutation.busy} onClick={() => {
            restoreFocus()
            setOpen(false)
            void download(file)
          }}>{labels.download}</MenuCommand>}
        </>}
        {file.kind === 'file' && capabilities.download && saveToFiles && <MenuCommand icon={saveToFiles.icon} onClick={() => {
          const opener = active?.source
          setOpen(false)
          requestAnimationFrame(() => saveToFiles.run(file, opener))
        }}>{saveToFiles.label}</MenuCommand>}
        {interactions.canCopySelection(file) && <MenuCommand icon={Copy} onClick={() => {
          interactions.copy(file)
          restoreFocus()
          setOpen(false)
        }}>{labels.copy}</MenuCommand>}
        {interactions.canCutSelection(file) && <MenuCommand icon={Scissors} onClick={() => {
          interactions.cut(file)
          restoreFocus()
          setOpen(false)
        }}>{labels.cut}</MenuCommand>}
        {togglePin && <MenuCommand icon={pinned ? PinOff : Pin} onClick={() => {
          togglePin()
          restoreFocus()
          setOpen(false)
        }}>{pinned ? labels.unpinFolder : labels.pinFolder}</MenuCommand>}
        {(capabilities.move || menuItems(() => {}, 'move')?.length > 0) && <Popover>
          <PopoverTrigger asChild><MenuCommand icon={FolderInput} disabled={mutation.busy} className="storage-submenu-trigger">
            {labels.moveTo}{ChevronRight && <ChevronRight aria-hidden="true" />}</MenuCommand></PopoverTrigger>
          <PopoverContent side="right" align="start" collisionPadding={8} className="storage-item-submenu" aria-label={labels.moveTo}>
            {capabilities.move && <MenuCommand icon={FolderInput} onClick={() => edit('move')} disabled={mutation.busy}>{labels.moveFolderTarget}</MenuCommand>}
            {menuItems(() => { restoreFocus(); setOpen(false) }, 'move')}
          </PopoverContent>
        </Popover>}
        {capabilities.rename && <MenuCommand icon={Pencil} onClick={() => edit('rename')} disabled={mutation.busy}>{labels.rename}</MenuCommand>}
        {scheduleBackup && <MenuCommand icon={Cloud ?? Clock3} onClick={() => { restoreFocus(); setOpen(false); scheduleBackup(file) }}
          disabled={mutation.busy}>{labels.scheduleBackup}</MenuCommand>}
        {(DialogPanel || trashSelection || capabilities.delete) && <Popover>
          <PopoverTrigger asChild><MenuCommand icon={Info} className="storage-submenu-trigger">
            {labels.fileManagement}{ChevronRight && <ChevronRight aria-hidden="true" />}</MenuCommand></PopoverTrigger>
          <PopoverContent side="right" align="start" collisionPadding={8} className="storage-item-submenu" aria-label={labels.fileManagement}>
            {DialogPanel && <MenuCommand icon={Info} onClick={() => { restoreFocus(); setOpen(false); showInfo(file) }}>{labels.fileDetails}</MenuCommand>}
            {trashSelection ? <BatchTrashAction {...{ labels, mutation }} count={interactions.selected.size} onConfirm={trashSelection} /> :
              capabilities.delete && <ConfirmAction label={hostLocation ? labels.delete : labels.moveToTrash}
              confirmLabel={hostLocation ? labels.confirmDelete : labels.confirmMoveToTrash} cancelLabel={labels.cancel}
              pending={mutation.busy} detail={file.name} onConfirm={() => remove(file)}
              triggerIcon={Trash2 && <Trash2 aria-hidden="true" />}
              triggerVariant="ghost" confirmVariant={hostLocation ? 'destructive' : 'default'}
              error={mutation.error?.key === `delete:${file.id}` ? messageFor(labels, mutation.error.error) : undefined} />}
            {permanentDelete && <PermanentDeleteAction {...permanentDelete} {...{ labels, mutation }} />}
          </PopoverContent>
        </Popover>}
        {menuItems(() => { restoreFocus(); setOpen(false) }, 'other')}
      </>}
    </FileContextMenu>
  }

  function FileChecksum({ file, labels, scope, locationId, parentId }) {
    const active = useRef(null)
    const progressId = useId()
    const [result, setResult] = useState({ phase: 'idle' })
    const [expected, setExpected] = useState('')
    const [copied, setCopied] = useState(null)
    useEffect(() => () => {
      const controller = active.current
      active.current = null
      controller?.abort()
    }, [])

    async function verifyCurrent(signal) {
      const rows = locationId
        ? asList((await requestPlugin('host-files', 'listing', {
          parameters: { location: locationId, parentId }, signal,
        })).entries)
        : asList(await requestPlugin('storage', `${scope}/entries`, {
          parameters: parentId ? { parentId } : undefined, signal,
        }))
      const current = rows.find(entry => entry.id === file.id)
      if (!current || current.kind !== 'file' || current.name !== file.name ||
          current.size !== file.size || current.updatedAt !== file.updatedAt) throw new FileChangedError()
      if (locationId && current.capabilities?.download !== true) throw new Error('unavailable')
    }

    async function calculate() {
      if (active.current) return
      const controller = new AbortController()
      active.current = controller
      setCopied(null)
      setResult({ phase: 'running', received: 0, total: Number.isSafeInteger(file.size) ? file.size : undefined })
      try {
        await verifyCurrent(controller.signal)
        const response = locationId
          ? await requestPlugin('host-files', 'download', {
            parameters: { location: locationId, id: file.id }, raw: true, signal: controller.signal,
          })
          : await requestPlugin('storage', `${scope}/entries/${file.id}/content`, { raw: true, signal: controller.signal })
        const lengthHeader = response.headers.get('content-length')
        const length = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : undefined
        const knownLength = Number.isSafeInteger(length) && length >= 0 ? length : undefined
        const expectedLength = Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : undefined
        if (expectedLength !== undefined && knownLength !== undefined && expectedLength !== knownLength) {
          await response.body?.cancel()
          throw new FileChangedError()
        }
        const total = expectedLength ?? knownLength
        let lastUpdate = 0
        const digest = await checksumStream(response.body, { signal: controller.signal, expectedBytes: total, onProgress(received) {
          const now = Date.now()
          if (now - lastUpdate < 80 && received !== total) return
          lastUpdate = now
          if (active.current === controller) setResult({ phase: 'running', received, total })
        } })
        await verifyCurrent(controller.signal)
        if (active.current === controller) setResult({ phase: 'done', digest })
      } catch (error) {
        if (active.current === controller) setResult({ phase: 'error', changed: error instanceof FileChangedError || error?.status === 404 })
      } finally {
        if (active.current === controller) active.current = null
      }
    }

    function cancel() {
      const controller = active.current
      if (!controller) return
      active.current = null
      controller.abort()
      setResult({ phase: 'cancelled' })
    }

    async function copy() {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('unavailable')
        await navigator.clipboard.writeText(result.digest)
        setCopied(true)
      } catch {
        setCopied(false)
      }
    }

    const running = result.phase === 'running'
    const expectedValue = expected.trim() ? normalizeExpectedChecksum(expected) : null
    return <section className="storage-checksum" aria-label={labels.checksum}>
      <div className="storage-checksum-heading">
        <strong>{labels.checksum}</strong>
        {running
          ? <Button type="button" size="sm" variant="outline" onClick={cancel}>{labels.checksumCancel}</Button>
          : <Button type="button" size="sm" variant="outline" onClick={() => void calculate()}>{labels.checksumStart}</Button>}
      </div>
      {running && <div className="storage-checksum-progress">
        <label htmlFor={progressId}>{labels.checksumProgress}</label>
        <progress id={progressId} className="cordiss-ui-progress" max={result.total > 0 ? result.total : undefined}
          value={result.total > 0 ? Math.min(result.received, result.total) : undefined} />
        <small>{Number.isFinite(result.total) ? `${byteText(result.received)} / ${byteText(result.total)}` : byteText(result.received)}</small>
      </div>}
      {result.phase === 'cancelled' && <Feedback kind="info">{labels.checksumCancelled}</Feedback>}
      {result.phase === 'error' && <Feedback kind="error">{result.changed ? labels.checksumChanged : labels.checksumUnavailable}</Feedback>}
      {result.phase === 'done' && <>
        <div className="storage-checksum-digest">
          <code>{result.digest}</code>
          <IconButton label={labels.checksumCopy} icon={Copy} onClick={() => void copy()} />
        </div>
        {copied !== null && <Feedback kind={copied ? 'info' : 'error'}>{copied ? labels.checksumCopied : labels.checksumCopyFailed}</Feedback>}
        <label className="cordiss-ui-field">{labels.checksumExpected}
          <input type="text" value={expected} autoComplete="off" spellCheck="false" onChange={event => setExpected(event.target.value)} />
        </label>
        {expected.trim() && <Feedback kind={expectedValue === result.digest ? 'info' : 'error'}>
          {!expectedValue ? labels.checksumInvalid : expectedValue === result.digest ? labels.checksumMatched : labels.checksumMismatch}
        </Feedback>}
      </>}
    </section>
  }

  // Special roots project their own entries and actions while using the same
  // file collection, toolbar, selection and context-menu primitives.
  function SpecialFileBrowser({ principal, labels, special, renderToolbar, compact, clipboard, showHiddenFiles, setShowHiddenFiles }) {
    const navigation = useNavigation()
    const params = new URLSearchParams(navigation?.search ?? '')
    const [layout, setLayout] = useState(() => ['grid', 'list'].includes(params.get('view')) ? params.get('view') : readFileViewPreference())
    const [sort, setSort] = useState(() => {
      const by = params.get('sort'), direction = params.get('order')
      const fallback = special.kind === 'gallery' ? initialFileSort() : { by: 'updatedAt', direction: 'descending' }
      return { by: sortFields.has(by) ? by : fallback.by,
        direction: ['ascending', 'descending'].includes(direction) ? direction : fallback.direction }
    })
    const [iconSize, setIconSize] = useState(() => iconSizes.has(params.get('size')) ? params.get('size') : initialFileIconSize())
    const [search, setSearch] = useState('')
    const [openMenu, setOpenMenu] = useState(null)
    const [selectionMode, setSelectionMode] = useState(false)
    const [imageView, setImageView] = useState(null), [fileInfo, setFileInfo] = useState(null)
    const [standaloneCompact, setStandaloneCompact] = useState(() => globalThis.matchMedia?.(compactQuery).matches ?? false)
    const canvas = useRef(null), folderActions = useRef(null), previewReturn = useRef(null)
    const previewHref = useRef(special.previewHref); previewHref.current = special.previewHref
    const galleryAdapter = useMemo(() => ({ previewHref: file => previewHref.current?.(file) }), [])
    const folderKey = JSON.stringify([special.kind, principal.id, special.folderKey ?? null])
    const emptyList = useCallback(async () => [], [])

    function updateFilters(values) {
      if (!navigation) return
      const url = new URL(window.location.href)
      for (const [key, value] of Object.entries(values)) {
        if (value == null) url.searchParams.delete(key)
        else url.searchParams.set(key, value)
      }
      navigation.replace(url.pathname + url.search + url.hash)
    }
    useEffect(() => {
      if (!navigation) return
      const current = new URLSearchParams(navigation.search)
      const view = current.get('view'), by = current.get('sort'), direction = current.get('order'), size = current.get('size')
      if (['grid', 'list'].includes(view)) setLayout(view)
      if (sortFields.has(by) && ['ascending', 'descending'].includes(direction)) setSort({ by, direction })
      if (iconSizes.has(size)) setIconSize(size)
      setShowHiddenFiles(current.get('hidden') === '1')
    }, [navigation?.pathname, navigation?.search, setShowHiddenFiles])
    useEffect(() => {
      if (!navigation) return
      const current = new URLSearchParams(navigation.search), missing = {}
      if (!['grid', 'list'].includes(current.get('view'))) missing.view = layout
      if (!sortFields.has(current.get('sort'))) missing.sort = sort.by
      if (!['ascending', 'descending'].includes(current.get('order'))) missing.order = sort.direction
      if (!iconSizes.has(current.get('size'))) missing.size = iconSize
      if (Object.keys(missing).length) updateFilters(missing)
    }, [navigation?.pathname, navigation?.search])
    useEffect(() => {
      if (compact !== undefined || !globalThis.matchMedia) return
      const media = matchMedia(compactQuery), update = () => setStandaloneCompact(media.matches)
      media.addEventListener('change', update); update()
      return () => media.removeEventListener('change', update)
    }, [compact])
    useEffect(() => {
      if (special.phase !== 'ready' || special.hasItemActions === false) setOpenMenu(null)
    }, [special.phase, special.hasItemActions])
    useEffect(() => { setImageView(null); setFileInfo(null); special.onPreviewStateChange?.(null) }, [folderKey])

    function changeLayout(view) {
      setOpenMenu(null); setLayout(view); saveFileViewPreference(view); updateFilters({ view })
    }
    function changeIconSize(next) {
      setIconSize(next)
      try { localStorage.setItem(fileIconSizeKey, next) } catch { /* Keep the current view. */ }
      updateFilters({ size: next })
    }
    function changeSort(next) {
      setSort(next)
      try { localStorage.setItem(fileSortKey, JSON.stringify(next)) } catch { /* Keep the current view. */ }
      updateFilters({ sort: next.by, order: next.direction })
    }
    function changeHiddenFiles(next) {
      setShowHiddenFiles(next); updateFilters({ hidden: next ? '1' : null })
    }
    const query = search.trim().toLocaleLowerCase()
    const rows = (special.phase === 'ready' ? special.entries ?? [] : []).filter(entry =>
      (special.kind === 'trash' || showHiddenFiles || !entry.hidden) && entry.name.toLocaleLowerCase().includes(query))
      .sort((a, b) => {
        if (special.kind === 'gallery') return fileOrder(a, b, sort.by, sort.direction)
        const first = sort.by === 'updatedAt' ? Date.parse(a.updatedAt) : sort.by === 'size' ? a.size : null
        const second = sort.by === 'updatedAt' ? Date.parse(b.updatedAt) : sort.by === 'size' ? b.size : null
        if (sort.by !== 'name') {
          const firstKnown = Number.isFinite(first), secondKnown = Number.isFinite(second)
          if (firstKnown !== secondKnown) return firstKnown ? -1 : 1
          if (firstKnown && first !== second) return (first - second) * (sort.direction === 'ascending' ? 1 : -1)
        }
        return a.name.localeCompare(b.name, document.documentElement.lang || undefined, { numeric: true }) *
          (sort.direction === 'ascending' ? 1 : -1)
      })
    const isCompact = compact ?? standaloneCompact
    function setMenu(id, open, source) {
      setOpenMenu(current => open ? { id, source } : current?.id === id ? null : current)
    }
    function menuTarget(target) {
      if (!canvas.current?.contains(target)) return null
      const item = target.closest('tr, .storage-file-tile')
      const entry = item?.querySelector('[data-storage-entry]')
      if (!entry && item?.querySelector('.storage-file-name')) return null
      return { id: entry?.dataset.storageEntry ?? folderMenuId, source: entry ?? canvas.current }
    }
    const contextEvents = useFileContextMenu({
      disabled: special.phase !== 'ready' || special.busy,
      resolveTarget: menuTarget,
      onOpen: setOpenMenu,
    })
    function closeImage() { setImageView(null); special.onPreviewStateChange?.(null) }
    function openItem(file, mode = 'gallery') {
      if (special.kind === 'gallery' && file.kind === 'file' && typeof special.previewHref === 'function') {
        previewReturn.current = canvas.current?.ownerDocument.activeElement
        setImageView({ file, mode }); special.onPreviewStateChange?.(file)
      } else if (mode !== 'quick') special.onOpen?.(file)
    }
    const interactions = useFileInteractions({
      rows, folderKey, clipboard, scope: `user/${encodeURIComponent(principal.id)}`, compact: isCompact, selectionMode,
      busy: special.busy || special.phase !== 'ready', canCopy: () => false, canMove: () => false,
      onOpen: file => openItem(file), onPreview: file => openItem(file, 'quick'), openOnTouch: special.openOnTouch,
    })
    function fileName(file) {
      const { icon, tone } = getFileIcon(file.name, file.kind)
      const Icon = icons[icon] ?? (file.kind === 'directory' ? Folder : File)
      const { 'aria-selected': selected, ...entryProps } = interactions.entryProps(file)
      return <Button {...entryProps} type="button" className="storage-file-name" variant="ghost"
        data-gallery-virtual={file.galleryVirtual || undefined} aria-pressed={selected} aria-label={file.name}
        aria-description={special.describeEntry?.(file) ?? file.origin} title={special.describeEntry?.(file) ?? file.origin ?? file.name}
        data-storage-entry={special.hasItemActions === false ? undefined : file.id}
        aria-keyshortcuts={special.hasItemActions === false ? undefined : 'Shift+F10'} disabled={special.busy}>
        {special.renderIcon?.(file, layout) ?? (Icon && <Icon data-file-tone={tone} aria-hidden="true" />)}
        {special.renderBadge?.(file, layout)}<span>{file.name}</span>
      </Button>
    }
    const menuFile = openMenu && rows.find(file => file.id === openMenu.id)
    const selected = rows.filter(file => interactions.selected.has(file.id))
    const columns = [
      { id: 'name', header: labels.name, render: fileName },
      ...(special.kind === 'gallery' ? [] : [{ id: 'origin', header: labels.breadcrumb, render: file => file.origin }]),
      { id: 'size', header: labels.size, render: file => file.kind === 'directory' ? '—' : byteText(file.size) },
      { id: 'updatedAt', header: special.timeLabel, render: file =>
        <time dateTime={file.updatedAt ?? undefined}>{dateText(file.updatedAt)}</time> },
    ]
    const mutation = { busy: special.busy }
    const toolbar = <div className="storage-toolbar">
      <FilePathBar {...{ labels }} trail={special.trail ?? emptyTrail} list={special.list ?? emptyList} onChange={special.onTrailChange ?? (() => {})} compact={isCompact}
        hostLocation rootLabel={special.rootLabel} onMenuOpen={() => setOpenMenu(null)} />
      <div className="storage-tool-group">
        <div className="storage-views">
          <IconButton toolbar label={labels.gridView} icon={LayoutGrid} aria-pressed={layout === 'grid'} onClick={() => changeLayout('grid')} />
          <IconButton toolbar label={labels.listView} icon={List} aria-pressed={layout === 'list'} onClick={() => changeLayout('list')} />
        </div>
        <FolderActions {...{ labels, mutation, layout, iconSize, sort, interactions, showHiddenFiles }} canCreateDirectory={false} canUpload={false}
          setShowHiddenFiles={changeHiddenFiles} allowHidden={special.kind !== 'trash'} chooseMany={rows.length ? () => setSelectionMode(true) : undefined}
          ready={special.phase === 'ready'} hasFiles={rows.length > 0} compact={isCompact} focusEditor={() => null}
          active={openMenu?.id === folderMenuId ? openMenu : null}
          onOpenChange={open => setMenu(folderMenuId, open, folderActions.current)}
          setIconSize={changeIconSize} setSort={changeSort} trigger={folderActions}
          sortChoices={[[ 'name', labels.name, FileText ], [ 'size', labels.size, HardDrive ], [ 'updatedAt', special.timeLabel, Clock3 ]]}
          close={() => setMenu(folderMenuId, false)} create={() => {}} upload={() => {}} />
        {special.toolbarActions?.map(({ id, label, icon, disabled, onClick, buttonRef }) =>
          <IconButton key={id} toolbar {...{ label, icon, disabled, onClick }} ref={buttonRef} />)}
        {special.toolbarStatus && <span className="media-cache-status" role="status" title={special.toolbarStatus.detail}
          aria-label={special.toolbarStatus.detail}>{special.toolbarStatus.label}</span>}
        <SearchAction labels={{ ...labels, searchFiles: special.searchLabel ?? labels.searchFiles }} query={search} onChange={setSearch} />
      </div>
    </div>
    return <div className="cordiss-ui-stack storage-files">
      {renderToolbar ? renderToolbar(toolbar) : toolbar}
      <section {...interactions.canvasProps} {...contextEvents} ref={canvas} className="storage-canvas" aria-label={special.rootLabel}
        onKeyDown={event => {
          if (contextEvents.onKeyDown(event)) return
          if (selectionMode && !event.defaultPrevented && event.key === 'Escape') {
            event.preventDefault(); interactions.clearSelection(); setSelectionMode(false); return
          }
          interactions.canvasProps.onKeyDown(event)
        }}>
        {special.phase !== 'ready' && <Feedback kind={special.phase === 'loading' ? 'info' : 'error'}>
          {special.phase === 'loading' ? labels.loading : special.errorLabel ?? labels.unavailable}
        </Feedback>}
        {special.phase === 'ready' && !special.pending && rows.length === 0 && <EmptyState {...{ React }} Icon={special.kind === 'trash' ? Trash2 : special.kind === 'gallery' ? FolderOpen : Clock3}
          title={query ? special.noMatches ?? labels.noMatches : special.emptyTitle} hint={!query ? special.emptyHint : null} />}
        <FileCollection {...{ rows, columns, layout, iconSize }} gridLabel={labels.gridView} renderEntry={fileName} />
        {menuFile && <FileContextMenu label={`${labels.more} · ${menuFile.name}`} active={openMenu} compact={isCompact}
          onOpenChange={open => setMenu(menuFile.id, open, openMenu.source)}>
          {restoreFocus => <>
            {special.onOpen && <MenuCommand icon={FolderOpen} onClick={() => {
              restoreFocus(); setOpenMenu(null); openItem(menuFile)
            }}>{labels.open}</MenuCommand>}
            {special.onDownload && menuFile.kind === 'file' && <MenuCommand icon={Download} onClick={() => {
              restoreFocus(); setOpenMenu(null); void special.onDownload(menuFile)
            }}>{labels.download}</MenuCommand>}
            {special.renderItemActions?.(menuFile, () => { restoreFocus(); setOpenMenu(null) }, openMenu.source)}
          </>}
        </FileContextMenu>}
      </section>
      {imageView && <ImageViewer key={folderKey} file={imageView.file} files={rows.filter(item => item.kind === 'file')}
        labels={{ ...labels, imageUnavailable: special.previewUnavailableLabel ?? labels.imageUnavailable }} principal={principal}
        remoteAdapter={galleryAdapter} available={special.canPreview?.(imageView.file) === true}
        canDownload={special.canDownload?.(imageView.file) === true} onDownload={file => special.onDownload?.(file)}
        quick={imageView.mode === 'quick'} busy={false} allowGallery renderGalleryThumbnail={special.renderThumbnail}
        previewNotice={special.previewNotice?.(imageView.file)}
        canLocalThumbnail={() => false} returnFocus={previewReturn} focusFallback={canvas}
        onClose={closeImage} onSelect={file => { setImageView({ file, mode: 'gallery' }); special.onPreviewStateChange?.(file) }}
        onDetails={file => { closeImage(); setFileInfo(file) }} />}
      {fileInfo && DialogPanel && <Dialog open onOpenChange={open => { if (!open) setFileInfo(null) }}>
        <DialogPanel title={labels.fileDetails} icon={File && <File aria-hidden="true" />} closeLabel={labels.close}>
          <dl className="storage-file-details"><dt>{labels.name}</dt><dd>{fileInfo.name}</dd>
            <dt>{labels.type}</dt><dd>{labels.fileType}</dd><dt>{labels.size}</dt><dd>{byteText(fileInfo.size)}</dd>
            <dt>{labels.updatedAt}</dt><dd>{dateText(fileInfo.updatedAt)}</dd></dl>
        </DialogPanel>
      </Dialog>}
      {(selectionMode || selected.length > 1) && <div className="storage-file-selection" role="group" aria-label={labels.selectFiles}>
        <span role="status">{labels.selectedFiles.replace('{count}', String(selected.length))}</span>
        {special.renderSelectionActions?.(selected, () => { interactions.clearSelection(); setSelectionMode(false) })}
        <IconButton label={labels.clearSelection} icon={ListX} disabled={special.busy} onClick={() => {
          interactions.clearSelection(); setSelectionMode(false); canvas.current?.focus()
        }} />
      </div>}
    </div>
  }

  function FileBrowser({ principal, labels, location, ownerId = principal.id, initialTrail, renderToolbar, onReturnHome, onFolderNavigate, onHomeChanged, compact, clipboard,
    onVisitFolder, onVisitFile, initialPreviewId, showHiddenFiles, setShowHiddenFiles, pinnedIds, onTogglePinned, fileDropBridge,
    fileMenuContributions, onScheduleBackup, remoteAdapter, saveToFiles, toolbarAction, toolbarActions,
    virtualFolderParentId, virtualFolders, onOpenVirtualFolder, showGalleryThumbnails }) {
    const scope = `user/${encodeURIComponent(ownerId)}`
    const navigation = useNavigation()
    const initialParams = new URLSearchParams(navigation?.search ?? '')
    const locationId = location?.id
    const canWrite = !locationId && permission(principal, 'storage:write', ownerId)
    const canDelete = !locationId && ownerId === principal.id && permission(principal, 'storage:delete', ownerId)
    const canReadQuota = !locationId && permission(principal, 'storage:quota', ownerId)
    const [trail, setTrail] = useState(initialTrail ?? emptyTrail)
    const [search, setSearch] = useState('')
    const [editor, setEditor] = useState(null)
    const [fileInfo, setFileInfo] = useState(null)
    const [imageView, setImageView] = useState(null)
    const [imageNotice, setImageNotice] = useState(false)
    const [externalTarget, setExternalTarget] = useState(null)
    const [openMenu, setOpenMenu] = useState(null)
    const [action, setAction] = useState(null)
    const actionSequence = useRef(0)
    const [layout, setLayout] = useState(() => ['grid', 'list'].includes(initialParams.get('view')) ? initialParams.get('view') : readFileViewPreference())
    const [sort, setSort] = useState(() => {
      const fallback = initialFileSort(), by = initialParams.get('sort'), direction = initialParams.get('order')
      return { by: sortFields.has(by) ? by : fallback.by, direction: ['ascending', 'descending'].includes(direction) ? direction : fallback.direction }
    })
    const [iconSize, setIconSize] = useState(() => iconSizes.has(initialParams.get('size')) ? initialParams.get('size') : initialFileIconSize())
    const [standaloneCompact, setStandaloneCompact] = useState(() => globalThis.matchMedia?.(compactQuery).matches ?? false)
    const picker = useRef(null)
    const editorRef = useRef(null)
    const folderActions = useRef(null)
    const canvas = useRef(null)
    const currentFolder = useRef(null)
    const previewReturn = useRef(null)
    const openedInitialPreview = useRef(null)
    const focusFolder = useRef(false)
    const restoreEditor = useRef(null)
    const sourceLease = useRef(new AbortController())
    const imageEpoch = useRef(0)
    const [cacheAttempt, setCacheAttempt] = useState(0)
    const parentId = trail.at(-1)?.id
    const pagingKey = JSON.stringify([locationId ?? null, parentId ?? null])
    const [pageState, setPageState] = useState({ key: null, cursor: 0, history: [] })
    const currentPage = remoteAdapter?.paged && pageState.key === pagingKey ? pageState.cursor : 0
    const pageHistory = pageState.key === pagingKey ? pageState.history : []
    function updateFilters(values) {
      if (!navigation) return
      const url = new URL(window.location.href)
      for (const [key, value] of Object.entries(values)) {
        if (value == null) url.searchParams.delete(key)
        else url.searchParams.set(key, value)
      }
      navigation.replace(url.pathname + url.search + url.hash)
    }
    useEffect(() => {
      if (!navigation) return
      const params = new URLSearchParams(navigation.search)
      const view = params.get('view'), by = params.get('sort'), direction = params.get('order'), size = params.get('size')
      if (['grid', 'list'].includes(view)) setLayout(view)
      if (sortFields.has(by) && ['ascending', 'descending'].includes(direction)) setSort({ by, direction })
      if (iconSizes.has(size)) setIconSize(size)
      setShowHiddenFiles(params.get('hidden') === '1')
    }, [navigation?.pathname, navigation?.search, setShowHiddenFiles])
    useEffect(() => {
      if (!navigation) return
      const params = new URLSearchParams(navigation.search), missing = {}
      if (!['grid', 'list'].includes(params.get('view'))) missing.view = layout
      if (!sortFields.has(params.get('sort'))) missing.sort = sort.by
      if (!['ascending', 'descending'].includes(params.get('order'))) missing.order = sort.direction
      if (!iconSizes.has(params.get('size'))) missing.size = iconSize
      if (Object.keys(missing).length) updateFilters(missing)
    }, [navigation?.pathname, navigation?.search])
    const listFolder = useCallback(async (folder, signal, cursor) => {
      if (remoteAdapter) return remoteAdapter.list(folder, signal, cursor)
      if (locationId) {
        const listing = await requestPlugin('host-files', 'listing', { parameters: { location: locationId, parentId: folder }, signal })
        return { ...listing, entries: asList(listing.entries) }
      }
      return { entries: asList(await requestPlugin('storage', `${scope}/entries`, { parameters: { parentId: folder }, signal })) }
    }, [locationId, scope, remoteAdapter?.list])
    const listPath = useCallback(async (folder, signal, name) => {
      let cursor = 0
      for (;;) {
        const page = await listFolder(folder, signal, remoteAdapter?.paged ? cursor : undefined)
        if (!remoteAdapter?.paged || name === undefined) return page.entries
        const matches = page.entries.filter(item => item.kind === 'directory' && item.name === name)
        if (matches.length || page.nextCursor === undefined) return matches
        if (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= cursor) throw new Error('invalid_directory_cursor')
        cursor = page.nextCursor
      }
    }, [listFolder, remoteAdapter?.paged])
    const localPreviewHref = useCallback(file => '/v1/plugins/host-files/preview?' + new URLSearchParams({
      id: file.id, ...(locationId && { location: locationId }),
    }), [locationId])
    const fetchFiles = useCallback(async signal => {
      const listSignal = remoteAdapter ? AbortSignal.any([signal, sourceLease.current.signal]) : signal
      const files = listFolder(parentId, listSignal, remoteAdapter?.paged ? currentPage : undefined)
      const quota = canReadQuota
        ? requestPlugin('storage', `${scope}/quota`, { signal }).catch(() => null)
        : null
      const [{ entries: rows, capabilities, truncated, thumbnailCache, nextCursor }, capacity] = await Promise.all([files, quota])
      return { rows, capabilities, capacity, truncated, thumbnailCache, nextCursor, pageCursor: currentPage }
    }, [scope, listFolder, parentId, canReadQuota, cacheAttempt, Boolean(remoteAdapter), remoteAdapter?.paged, currentPage])
    const { state, refresh, isFetching } = useRevalidatedResource(fetchFiles, undefined, {
      keepLastValue: true, allowOffline: Boolean(remoteAdapter), cancelOnHidden: Boolean(remoteAdapter), trackFetching: Boolean(remoteAdapter),
      ...(remoteAdapter && { timeoutMs: 15_000, timeoutCode: 'upstream_unavailable', offlineCode: 'upstream_unavailable' }) })
    useEffect(() => {
      if (!remoteAdapter) return
      const recheck = () => {
        imageEpoch.current++
        sourceLease.current.abort()
        sourceLease.current = new AbortController()
        setFileInfo(null)
        setImageView(null)
        setCacheAttempt(value => value + 1)
      }
      const sourceChanged = event => { if (event?.type !== 'cordiss:remote-cache-invalid') recheck() }
      const unsubscribe = remoteAdapter.onSourceChange?.(sourceChanged)
      window.addEventListener('offline', recheck)
      window.addEventListener('online', recheck)
      return () => {
        unsubscribe?.()
        window.removeEventListener('offline', recheck)
        window.removeEventListener('online', recheck)
      }
    }, [remoteAdapter?.list, remoteAdapter?.onSourceChange])
    const mutation = useMutation(React)
    const [selectionFolder, setSelectionFolder] = useState(null)
    const [cacheNotice, setCacheNotice] = useState(null)
    const folderKey = JSON.stringify([locationId ?? null, parentId ?? null])
    const [cachedFolder, setCachedFolder] = useState(null)
    const [offlineConfirmed, setOfflineConfirmed] = useState(null)
    const [deniedNamespace, setDeniedNamespace] = useState(null)
    useEffect(() => {
      setCachedFolder(null); setOfflineConfirmed(null)
      if (!remoteAdapter?.cachedList) return
      const controller = new AbortController()
      remoteAdapter.cachedList(parentId, controller.signal).then(value => {
        if (!controller.signal.aborted && value) {
          const { entries: rows, ...rest } = value
          setCachedFolder({ key: folderKey, principal, attempt: cacheAttempt, value: { ...rest, rows } })
        }
      }).catch(() => {})
      return () => controller.abort()
    }, [remoteAdapter?.cachedList, folderKey, principal, cacheAttempt])
    useEffect(() => {
      setOfflineConfirmed(null)
      if (state.phase !== 'unavailable' || state.code !== 'upstream_unavailable' || !cachedFolder ||
          cachedFolder.key !== folderKey || cachedFolder.principal !== principal || cachedFolder.attempt !== cacheAttempt || !remoteAdapter?.confirmLocal) return
      const controller = new AbortController()
      remoteAdapter.confirmLocal(cachedFolder.value.thumbnailCache, controller.signal).then(valid => {
        if (valid && !controller.signal.aborted) setOfflineConfirmed(cachedFolder)
      }).catch(() => {})
      return () => controller.abort()
    }, [state.phase, state.code, cachedFolder, folderKey, principal, cacheAttempt, remoteAdapter?.confirmLocal])
    useEffect(() => {
      if (!cachedFolder?.value.expiresAt) return
      const delay = Math.max(0, cachedFolder.value.expiresAt - Date.now())
      const timer = setTimeout(() => setCachedFolder(null), Math.min(delay, 2_147_483_647))
      return () => clearTimeout(timer)
    }, [cachedFolder])
    const fallback = cachedFolder?.key === folderKey && cachedFolder.principal === principal && cachedFolder.attempt === cacheAttempt ? cachedFolder.value : null
    const canUseFallback = state.phase === 'loading' || state.phase === 'unavailable' &&
      state.code === 'upstream_unavailable' && offlineConfirmed === cachedFolder
    const rawListing = remoteAdapter ? state.phase === 'ready' ?
      (deniedNamespace && state.value?.thumbnailCache?.namespace === deniedNamespace ? null : state.value) :
      canUseFallback && fallback?.thumbnailCache?.namespace !== deniedNamespace ? fallback : null : state.value ?? null
    const listing = remoteAdapter?.paged && rawListing?.pageCursor !== currentPage ? null : rawListing
    const cachedView = Boolean(remoteAdapter && state.phase !== 'ready' && listing)
    const filesReady = state.phase === 'ready' && Boolean(listing) || cachedView
    const cachedUnavailable = cachedView && state.phase === 'unavailable' && !isFetching
    const rejectRemoteSnapshot = useCallback(() => {
      imageEpoch.current++
      if (listing?.thumbnailCache?.namespace) {
        setDeniedNamespace(listing.thumbnailCache.namespace)
        remoteAdapter?.invalidateThumbnailCache?.(listing.thumbnailCache.namespace)
      }
      setFileInfo(null)
      setImageView(null)
      refresh()
    }, [listing?.thumbnailCache?.namespace, remoteAdapter?.invalidateThumbnailCache, refresh])
    useEffect(() => {
      const invalidate = event => {
        if (event.detail?.namespace !== listing?.thumbnailCache?.namespace) return
        imageEpoch.current++
        setDeniedNamespace(event.detail.namespace)
        setFileInfo(null)
        setImageView(null)
        refresh()
      }
      window.addEventListener('cordiss:remote-cache-invalid', invalidate)
      return () => window.removeEventListener('cordiss:remote-cache-invalid', invalidate)
    }, [listing?.thumbnailCache?.namespace, refresh])
    useEffect(() => {
      if (!cacheNotice) return
      const timer = setTimeout(() => setCacheNotice(null), 4000)
      return () => clearTimeout(timer)
    }, [cacheNotice])
    useEffect(() => {
      if (!imageNotice) return
      const timer = setTimeout(() => setImageNotice(false), 5000)
      return () => clearTimeout(timer)
    }, [imageNotice])
    async function clearRemoteCache() {
      if (!listing?.thumbnailCache || !remoteAdapter?.clearThumbnailCache) return
      try { await remoteAdapter.clearThumbnailCache(listing.thumbnailCache); setCacheNotice({ ok: true }) }
      catch { setCacheNotice({ ok: false }) }
    }
    const canCreateDirectory = locationId ? listing?.capabilities?.createDirectory === true : canWrite
    const canUpload = locationId ? listing?.capabilities?.upload === true : canWrite
    const selectionMode = selectionFolder === folderKey
    useEffect(() => { setSelectionFolder(null) }, [folderKey])
    const entryContributions = remoteAdapter ? emptyTrail : fileMenuContributions?.entry ?? emptyTrail
    const pathContributions = fileMenuContributions?.path ?? emptyTrail
    const activeContribution = action && state.phase === 'ready' && action.folderKey === folderKey &&
      (action.target !== 'entry' || listing?.rows.some(file => file.id === action.entryId)) &&
      (action.target === 'entry' ? entryContributions : pathContributions)
        .find(item => item.id === action.id && item.component === action.component)
    const mountedAction = useRef(null)
    React.useLayoutEffect(() => {
      mountedAction.current = activeContribution ? action : null
      return () => { mountedAction.current = null }
    }, [action, activeContribution])
    useEffect(() => { if (action && !activeContribution) setAction(null) }, [action, activeContribution])

    useEffect(() => {
      if (listing && trail.length) onVisitFolder?.(trail)
    }, [folderKey, Boolean(listing), onVisitFolder])

    function itemCapabilities(file) {
      if (file.gallerySource) return {}
      if (remoteAdapter && cachedView) return { ...file.capabilities, download: false, preview: false }
      if (locationId) return file.capabilities ?? {}
      return { download: true, move: canWrite, rename: canWrite, delete: canDelete }
    }

    function hasItemActions(file) {
      if (file.gallerySource) return false
      const capabilities = itemCapabilities(file)
      return Boolean(DialogPanel) || entryContributions.length > 0 || file.kind === 'directory' || capabilities.download || capabilities.move || capabilities.rename || capabilities.delete
    }

    function actionItems(contributions, target, file, close, group) {
      if (state.phase !== 'ready') return null
      return contributions.filter(item => !group || (group === 'move' ? item.menuGroup === 'move' : item.menuGroup !== 'move')).map(({ id, label, icon, component }) =>
        <MenuCommand key={id} icon={icon ?? Ellipsis} disabled={mutation.busy} onClick={() => {
          close()
          const entry = file ? Object.freeze({ id: file.id, name: file.name, kind: file.kind, size: file.size,
            updatedAt: file.updatedAt, capabilities: Object.freeze({ ...itemCapabilities(file) }) }) : null
          const context = { target, entry, locationId: locationId ?? null, parentId: parentId ?? null,
            ...(remoteAdapter && { locationKind: remoteAdapter.type }),
            path: remoteAdapter ? '/' + (file?.id ?? parentId ?? '') : displayPath(file ? [...trail, file] : trail), principalId: principal.id }
          setAction({ id, component, target, folderKey, entryId: entry?.id, context: Object.freeze(context), key: ++actionSequence.current })
        }}>{label}</MenuCommand>)
    }

    function closeAction(current, complete = false) {
      if (mountedAction.current !== current) return
      mountedAction.current = null
      setAction(null)
      if (complete) {
        refresh()
        if (!locationId) onHomeChanged?.()
      }
    }

    function canCopy(file) {
      if (file.gallerySource) return false
      if (remoteAdapter) return false
      return !locationId || (file.kind === 'file' && itemCapabilities(file).download === true &&
        Number.isSafeInteger(file.size) && file.size >= 0)
    }

    function acceptsTransfer(operation, target) {
      if (remoteAdapter || target?.gallerySource) return false
      if (operation.scope !== scope || !listing) return false
      const [sourceLocation, sourceParent] = JSON.parse(operation.folderKey)
      const targetId = target?.id ?? parentId ?? null
      if (operation.mode === 'move') {
        if (sourceLocation !== (locationId ?? null) || sourceParent === targetId) return false
        if (!locationId) return canWrite
        return (Boolean(target) || listing.capabilities?.moveInto === true) &&
          operation.entries.every(file => file.capabilities?.move === true)
      }
      if (!locationId && !sourceLocation) return canWrite
      return canUpload && operation.entries.every(file =>
        file.kind === 'file' && Number.isSafeInteger(file.size) && file.size >= 0 &&
        (!sourceLocation || file.capabilities?.download === true)
      )
    }

    function transfer(operation, target, destinationLocation = locationId ?? null) {
      const [sourceLocation] = JSON.parse(operation.folderKey)
      const targetId = target ? target.id : parentId ?? null
      return mutation.run('transfer', async signal => {
        if (!destinationLocation && !sourceLocation) {
          await requestPlugin('storage', `${scope}/transfer`, {
            method: 'POST', input: { ids: operation.entries.map(file => file.id), parentId: targetId, mode: operation.mode }, signal,
          })
          refresh()
          onHomeChanged?.()
          return
        }

        let completed = 0
        try {
          if (destinationLocation) {
            const destination = await requestPlugin('host-files', 'listing', {
              parameters: { location: destinationLocation, parentId: targetId ?? undefined }, signal,
            })
            const capability = operation.mode === 'move' ? 'moveInto' : 'upload'
            if (destination.capabilities?.[capability] !== true) throw Object.assign(new Error(), { code: 'forbidden' })
          }
          for (const file of operation.entries) {
            if (operation.mode === 'move') {
              await requestPlugin('host-files', 'move', {
                method: 'PATCH', parameters: { location: destinationLocation, id: file.id }, input: { parentId: targetId, name: file.name }, signal,
              })
            } else {
              await copyAcrossLocations(file, sourceLocation, destinationLocation, targetId, signal)
            }
            completed += 1
          }
        } catch (error) {
          if (['outcome_uncertain', 'published_cleanup_unconfirmed', 'cleanup_unconfirmed'].includes(error?.code)) throw error
          if (!completed) throw error
          if (operation.mode === 'move' && clipboard.getSnapshot() === operation) {
            clipboard.write({ ...operation, entries: operation.entries.slice(completed) })
          }
          throw Object.assign(new Error(), { code: 'transfer_partial' })
        } finally {
          if (completed) {
            refresh()
            if (!destinationLocation) onHomeChanged?.()
          }
        }
      })
    }

    async function copyAcrossLocations(file, sourceLocation, destinationLocation, targetId, signal) {
      await requestPlugin('host-files', 'copy', {
        method: 'POST', input: { source: { location: sourceLocation, id: file.id },
          destination: { location: destinationLocation, parentId: targetId, name: file.name }, size: file.size }, signal,
      })
    }

    function editorAllowed(current) {
      if (!current) return false
      if (current.mode === 'create') return canCreateDirectory
      const file = listing?.rows.find(row => row.id === current.file.id)
      return file && itemCapabilities(file)[current.mode] === true
    }

    useEffect(() => {
      if (compact !== undefined || !globalThis.matchMedia) return
      const media = matchMedia(compactQuery)
      const update = () => setStandaloneCompact(media.matches)
      media.addEventListener('change', update)
      update()
      return () => media.removeEventListener('change', update)
    }, [compact])

    useEffect(() => {
      if (!editor && restoreEditor.current) {
        const target = restoreEditor.current
        restoreEditor.current = null
        if (target.isConnected) target.focus()
        else currentFolder.current?.focus()
      }
    }, [editor])

    useEffect(() => {
      if (focusFolder.current) {
        focusFolder.current = false
        canvas.current?.focus()
      }
    }, [trail])

    function chooseEditor(value, trigger) {
      mutation.clear()
      if (value && trigger) restoreEditor.current = trigger
      setEditor(value)
    }

    function changeFolder(path) {
      setAction(null)
      setFileInfo(null)
      focusFolder.current = true
      chooseEditor(null)
      setSearch('')
      setOpenMenu(null)
      setTrail(path)
      if (onFolderNavigate) onFolderNavigate(path)
      else if (!path.length) onReturnHome?.()
    }

    function changeLayout(view) {
      setOpenMenu(null)
      setLayout(view)
      saveFileViewPreference(view)
      updateFilters({ view })
    }

    function changeIconSize(next) {
      setIconSize(next)
      try { localStorage.setItem(fileIconSizeKey, next) } catch { /* The current size still works. */ }
      updateFilters({ size: next })
    }

    function changeSort(next) {
      setSort(next)
      try { localStorage.setItem(fileSortKey, JSON.stringify(next)) } catch { /* The current sort still works. */ }
      updateFilters({ sort: next.by, order: next.direction })
    }

    function changeHiddenFiles(next) {
      setShowHiddenFiles(next)
      updateFilters({ hidden: next ? '1' : null })
    }

    function setMenu(id, open, source) {
      setOpenMenu(current => open ? { id, source } : current?.id === id ? null : current)
    }

    function menuTarget(target) {
      if (!canvas.current?.contains(target)) return null
      const item = target.closest('tr, .storage-file-tile')
      const entry = item?.querySelector('[data-storage-entry]')
      if (!entry && item?.querySelector('.storage-file-name')) return null
      return { id: entry?.dataset.storageEntry ?? folderMenuId, source: entry ?? canvas.current }
    }

    async function save(name, target) {
      const current = editor
      if (!editorAllowed(current)) return
      const saved = await mutation.run('editor', async signal => {
        if (current.mode === 'create') {
          const input = { parentId: parentId ?? null, name }
          if (locationId) {
            await requestPlugin('host-files', 'mkdir', { method: 'POST', parameters: { location: locationId }, input, signal })
          } else {
            await requestPlugin('storage', `${scope}/entries`, { method: 'POST', input, signal })
          }
        } else {
          const input = current.mode === 'move' ? { parentId: target, name } : { name }
          if (locationId) {
            await requestPlugin('host-files', 'move', {
              method: 'PATCH', parameters: { location: locationId, id: current.file.id }, input, signal,
            })
          } else {
            await requestPlugin('storage', `${scope}/entries/${current.file.id}`, { method: 'PATCH', input, signal })
          }
        }
        refresh()
        if (!locationId) onHomeChanged?.()
      })
      if (saved) setEditor(null)
    }

    function upload(files) {
      if (!canUpload || !files.length) return
      if (fileDropBridge?.current.upload) {
        return fileDropBridge.current.upload.start(files, currentUploadTarget(), canvas.current)
      }
      return mutation.run('upload', async signal => {
        for (const file of files) {
          await requestPlugin(locationId ? 'host-files' : 'storage', locationId ? 'upload' : `${scope}/files`, {
            method: 'POST', parameters: { name: file.name, parentId, location: locationId },
            body: file, headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Size': String(file.size) }, signal,
          })
        }
        refresh()
      })
    }

    function download(file) {
      if (remoteAdapter) {
        if (!itemCapabilities(file).download) return false
        const link = document.createElement('a')
        link.href = remoteAdapter.downloadHref(file)
        link.setAttribute('download', '')
        document.body.append(link)
        link.click()
        link.remove()
        return true
      }
      if (locationId) {
        if (!itemCapabilities(file).download) return false
        const query = new URLSearchParams({ location: locationId, id: file.id })
        const link = document.createElement('a')
        link.href = '/v1/plugins/host-files/download?' + query
        link.setAttribute('download', '')
        link.referrerPolicy = 'no-referrer'
        document.body.append(link)
        link.click()
        link.remove()
        onVisitFile?.(trail, file)
        return true
      }
      const started = downloadOriginal(file)
      if (started) onVisitFile?.(trail, file)
      return started
    }

    function downloadOriginal(file) {
      if (locationId || remoteAdapter) return download(file)
      if (!itemCapabilities(file).download) return false
      const link = document.createElement('a')
      link.href = `/v1/plugins/storage/${scope}/entries/${encodeURIComponent(file.id)}/content`
      link.setAttribute('download', file.name)
      link.referrerPolicy = 'no-referrer'
      document.body.append(link)
      link.click()
      link.remove()
      return true
    }

    function remove(file) {
      if (!itemCapabilities(file).delete) return false
      return mutation.run(`delete:${file.id}`, async signal => {
        if (locationId) {
          await requestPlugin('host-files', 'entries', { method: 'DELETE', parameters: { location: locationId, id: file.id }, signal })
        } else {
          await requestPlugin('storage', `${scope}/trash`, { method: 'POST', input: { id: file.id }, signal })
        }
        refresh()
        if (!locationId) onHomeChanged?.()
      })
    }

    const capacity = listing?.capacity
    const query = search.trim().toLocaleLowerCase()
    const extraFolders = !locationId && !remoteAdapter && ownerId === principal.id && parentId && parentId === virtualFolderParentId &&
      typeof onOpenVirtualFolder === 'function' && Array.isArray(virtualFolders) ? virtualFolders.map(source => ({
        id: 'gallery-source:' + source.id, name: source.label, kind: 'directory', gallerySource: source.id,
      })) : []
    const rows = listing ? [...listing.rows, ...extraFolders]
      .filter(file => (showHiddenFiles || !file.name.startsWith('.')) && file.name.toLocaleLowerCase().includes(query))
      .sort((first, second) => fileOrder(first, second, sort.by, sort.direction)) : []

    useEffect(() => {
      if (!imageView || !remoteAdapter || state.phase !== 'ready' || !listing) return
      const current = listing.rows.find(item => item.id === imageView.file.id)
      if (!current || current.kind !== 'file' || current.capabilities?.preview !== imageView.file.capabilities?.preview ||
          current.cacheVersion !== imageView.file.cacheVersion) setImageView(null)
    }, [imageView, remoteAdapter, state.phase, listing])

    function showInfo(file, opener) {
      if (!DialogPanel) return
      previewReturn.current = opener ?? canvas.current?.ownerDocument.activeElement
      setFileInfo(file)
      if (file.kind === 'file') onVisitFile?.(trail, file)
    }

    function isImage(file) {
      return file.kind === 'file' && (file.capabilities?.preview === true || getFileIcon(file.name, file.kind).tone === 'image')
    }

    function imageAvailable(file) {
      return Boolean(MediaPreview && (remoteAdapter ? itemCapabilities(file).preview === true && (remoteAdapter.previewHref || remoteAdapter.preview) : locationId ?
        itemCapabilities(file).download === true && canPreviewImage(file) && Number.isSafeInteger(file.size) &&
          file.size > 0 : ownerId === principal.id && canPreviewImage(file)))
    }

    function showImage(file, opener, mode = 'gallery') {
      if (!Dialog || !DialogContent || !DialogTitle) return showInfo(file)
      setImageNotice(false)
      previewReturn.current = opener ?? canvas.current?.ownerDocument.activeElement
      setImageView({ file, mode })
      onVisitFile?.(trail, file)
    }

    function openFile(file, mode = 'gallery') { if (isImage(file)) showImage(file, undefined, mode); else showInfo(file) }

    useEffect(() => {
      if (!initialPreviewId || openedInitialPreview.current === initialPreviewId || !listing) return
      const file = listing.rows.find(entry => entry.id === initialPreviewId && entry.kind === 'file')
      if (!file) return
      openedInitialPreview.current = initialPreviewId
      openFile(file)
    }, [initialPreviewId, listing])

    const isCompact = compact ?? standaloneCompact
    const contextEvents = useFileContextMenu({
      disabled: !filesReady || mutation.busy,
      resolveTarget: menuTarget,
      onOpen: setOpenMenu,
    })
    const interactions = useFileInteractions({
      rows, folderKey, clipboard, scope, compact: isCompact, canCopy,
      selectionMode,
      handlePasteEvent: Boolean(fileDropBridge),
      busy: mutation.busy || !filesReady || Boolean(editor || fileInfo || imageView),
      canMove: file => itemCapabilities(file).move === true,
      canTrash: file => canDelete && itemCapabilities(file).delete === true,
      onOpen: file => {
        if (file.gallerySource) onOpenVirtualFolder?.(file.gallerySource)
        else if (file.kind === 'directory') changeFolder([...trail, file])
        else openFile(file)
      },
      onPreview: DialogPanel ? file => openFile(file, 'quick') : undefined,
      openOnTouch: isImage,
      accepts: acceptsTransfer,
      onPaste: transfer,
    })
    const selectedCount = interactions.selected.size
    const canTrashSelected = selectedCount > 0 && rows.filter(item => interactions.selected.has(item.id))
      .every(item => itemCapabilities(item).delete === true)
    const countLabel = (label, count) => label.replace('{count}', String(count))

    function trashSelection() {
      if (!canDelete || mutation.busy || !canTrashSelected || selectedCount > 100) return false
      const ids = [...interactions.selected]
      return mutation.run('trash-selection', async signal => {
        await requestPlugin('storage', `${scope}/trash`, { method: 'POST', input: { ids }, signal })
        interactions.clearSelection()
        setSelectionFolder(null)
        setOpenMenu(null)
        refresh()
        onHomeChanged?.()
        requestAnimationFrame(() => canvas.current?.focus())
      })
    }

    function currentUploadTarget(folder) {
      return {
        kind: 'folder',
        locationId: locationId ?? null,
        parentId: folder?.id ?? parentId ?? null,
        name: folder?.name ?? trail.at(-1)?.name ?? location?.label ?? labels.home,
      }
    }

    function nativeDropTarget(event) {
      const id = event.target.closest('[data-file-entry]')?.dataset.fileEntry
      const folder = rows.find(entry => entry.id === id && entry.kind === 'directory')
      if (folder?.gallerySource) return null
      return currentUploadTarget(folder)
    }

    function dragOperationFor(target) {
      const current = interactions.readDrag()
      if (!current || current.scope !== scope || current.folderKey !== folderKey || mutation.busy || state.phase !== 'ready') return
      const [sourceLocation, sourceParent] = JSON.parse(current.folderKey)
      if (target?.kind === 'trash') {
        if (!canDelete || sourceLocation !== null || !['move', 'trash'].includes(current.mode) ||
            !current.entries.length || current.entries.length > 100 || !current.entries.every(file => itemCapabilities(file).delete === true)) return
        return current
      }
      if (target?.kind !== 'folder' || !['copy', 'move'].includes(current.mode)) return
      const different = target.locationId !== sourceLocation
      const mode = different ? 'copy' : current.mode
      if (!target.locationId && !permission(principal, 'storage:write')) return
      if (mode === 'move' && (sourceParent === target.parentId || current.entries.some(file => file.id === target.parentId))) return
      if (mode === 'copy' && (target.locationId || sourceLocation) && !current.entries.every(file =>
        file.kind === 'file' && Number.isSafeInteger(file.size) && file.size >= 0 &&
        (!sourceLocation || file.capabilities?.download === true))) return
      return mode === current.mode ? current : { ...current, mode }
    }

    function trashDrop(operation) {
      return mutation.run('trash-drop', async signal => {
        await requestPlugin('storage', `${scope}/trash`, { method: 'POST', input: { ids: operation.entries.map(file => file.id) }, signal })
        interactions.clearSelection()
        setSelectionFolder(null)
        setOpenMenu(null)
        refresh()
        onHomeChanged?.()
      })
    }

    useEffect(() => {
      if (!fileDropBridge) return
      const handler = {
        refresh,
        canDrop(_event, target) {
          const operation = dragOperationFor(target)
          return operation && (target.kind === 'trash' ? 'move' : operation.mode)
        },
        drop(_event, target) {
          const operation = dragOperationFor(target)
          if (operation && target.kind === 'trash') void trashDrop(operation)
          else if (operation) void transfer(operation, { id: target.parentId }, target.locationId)
        },
      }
      fileDropBridge.current.page = handler
      function pasteFromSystem(event) {
        const origin = event.target
        if (event.defaultPrevented || origin?.closest?.('input, textarea, select, [contenteditable], [role="dialog"]') ||
            document.querySelector('[data-slot="dialog-content"][data-state="open"]')) return
        const files = Array.from(event.clipboardData?.files ?? [])
        if (files.length && canUpload) {
          event.preventDefault()
          void upload(files)
        } else if (!files.length && interactions.canPaste) {
          event.preventDefault()
          void interactions.paste()
        }
      }
      document.addEventListener('paste', pasteFromSystem)
      return () => {
        document.removeEventListener('paste', pasteFromSystem)
        if (fileDropBridge.current.page === handler) fileDropBridge.current.page = null
      }
    })

    function fileName(file) {
      const isFolder = file.kind === 'directory'
      const { icon, tone } = getFileIcon(file.name, file.kind)
      const Icon = file.gallerySource ? icons.FolderLinked ?? Folder : icons[icon] ?? (isFolder ? Folder : File)
      const contents = <>{layout === 'grid' && remoteAdapter && file.capabilities?.thumbnail ?
        <RemoteThumbnail {...{ file, principal, Icon, tone }} adapter={remoteAdapter} cache={listing?.thumbnailCache} onStale={rejectRemoteSnapshot}
          cachedDirectory={cachedView} sourceSignal={sourceLease.current.signal} /> :
        layout === 'grid' && showGalleryThumbnails && !locationId && isImage(file) && canPreviewImage(file) ?
          <LocalGalleryThumbnail file={file} Icon={Icon} /> :
          Icon && <Icon data-file-tone={tone} aria-hidden="true" />}<span title={file.name}>{file.name}</span></>
      const { 'aria-selected': selected, ...entryProps } = interactions.entryProps(file)
      const cut = interactions.clipboardEntry?.mode === 'move' && interactions.clipboardEntry.folderKey === folderKey &&
        interactions.clipboardEntry.entries.some(entry => entry.id === file.id)
      return <Button {...entryProps} type="button" className="storage-file-name" variant="ghost"
        data-file-cut={cut ? 'true' : undefined} aria-pressed={selected} aria-label={file.name} title={file.name}
        data-storage-entry={hasItemActions(file) ? file.id : undefined}
        aria-keyshortcuts={hasItemActions(file) ? 'Shift+F10' : undefined} disabled={mutation.busy}>
        {contents}
      </Button>
    }

    const menuFile = openMenu && rows.find(file => file.id === openMenu.id && hasItemActions(file))

    function itemActions(file) {
      const openingEpoch = imageEpoch.current
      const mixedSelection = selectedCount > 1 && interactions.selected.has(file.id) && !canTrashSelected
      const permanentFiles = canDelete && (!interactions.selected.has(file.id) || selectedCount <= 1 || canTrashSelected) ? selectedCount > 1 && interactions.selected.has(file.id)
        ? rows.filter(item => interactions.selected.has(item.id)) : [file] : null
      return <FileActions key={file.id} capabilities={mixedSelection ? { ...itemCapabilities(file), delete: false } : itemCapabilities(file)} compact={isCompact}
        {...{ file, labels, mutation, chooseEditor, download, remove, interactions, showInfo }}
        sourceSignal={remoteAdapter ? sourceLease.current.signal : undefined}
        onOpenImage={isImage(file) ? (item, opener) => { if (imageEpoch.current === openingEpoch) showImage(item, opener) } : undefined}
        saveToFiles={remoteAdapter ? saveToFiles : undefined}
        permanentDelete={permanentFiles ? { files: permanentFiles, scope,
          closeMenu: () => setOpenMenu(null), returnFocus: openMenu?.source, focusFallback: canvas.current, onChanged(success) {
          if (success) { interactions.clearSelection(); setSelectionFolder(null); setOpenMenu(null) }
          refresh()
          onHomeChanged?.()
        } } : undefined}
        hostLocation={Boolean(locationId)}
        trashSelection={canDelete && canTrashSelected && selectedCount > 1 && interactions.selected.has(file.id) ? trashSelection : undefined}
        pinned={pinnedIds?.has(file.id)}
        menuItems={(close, group) => actionItems(entryContributions, 'entry', file, close, group)}
        scheduleBackup={!locationId && ownerId === principal.id && file.kind === 'directory' ? onScheduleBackup : undefined}
        togglePin={!locationId && file.kind === 'directory' && onTogglePinned ? () => onTogglePinned(trail, file) : undefined}
        active={openMenu} setOpen={open => setMenu(file.id, open, openMenu.source)}
        onOpenFolder={() => changeFolder([...trail, file])} />
    }

    const columns = [
      { id: 'name', header: labels.name, render: fileName },
      { id: 'size', header: labels.size, render: file => file.kind === 'directory' ? '—' : byteText(file.size) },
      { id: 'updatedAt', header: labels.updatedAt, render: file => dateText(file.updatedAt) },
    ]

    const toolbar = (
      <div className="storage-toolbar">
        <FilePathBar key={folderKey} {...{ labels, trail }} list={listPath} onChange={changeFolder} disabled={mutation.busy}
          compact={isCompact} hostLocation={Boolean(locationId)} rootLabel={remoteAdapter ? location?.label : undefined} rootIcon={remoteAdapter?.rootIcon}
          rootDisplayLabel={remoteAdapter?.rootPresentation?.displayLabel} rootTitle={remoteAdapter?.rootPresentation?.tooltip}
          rootAriaLabel={remoteAdapter?.rootPresentation?.tooltip} rootAriaDescribedBy={remoteAdapter?.rootPresentation?.ariaDescribedBy}
          escapeNames={remoteAdapter?.type === 'google-drive'} currentRef={currentFolder} onMenuOpen={() => setOpenMenu(null)}
          menuItems={close => actionItems(pathContributions, 'path', null, close)} />
        <div className="storage-tool-group">
          {cachedUnavailable && <IconButton toolbar label={labels.cachedRetry} icon={CloudOff ?? RefreshCw} onClick={refresh} />}
          <div className="storage-views">
            <IconButton toolbar label={labels.gridView} icon={LayoutGrid} aria-pressed={layout === 'grid'} onClick={() => changeLayout('grid')} />
            <IconButton toolbar label={labels.listView} icon={List} aria-pressed={layout === 'list'} onClick={() => changeLayout('list')} />
          </div>
          {toolbarAction?.icon && <IconButton toolbar label={toolbarAction.label} icon={toolbarAction.icon} onClick={toolbarAction.run} />}
          {toolbarActions?.map(action => action?.id && action.icon && <IconButton key={action.id} toolbar label={action.label}
            icon={action.icon} onClick={action.run} />)}
          <FolderActions {...{ labels, canCreateDirectory, canUpload, mutation, layout, iconSize, sort, interactions, showHiddenFiles }} setShowHiddenFiles={changeHiddenFiles}
            clearThumbnailCache={remoteAdapter?.clearThumbnailCache && listing?.thumbnailCache ? clearRemoteCache : undefined}
            chooseMany={rows.length > 0 ? () => setSelectionFolder(folderKey) : undefined}
            ready={filesReady} hasFiles={rows.length > 0}
            compact={isCompact} focusEditor={() => editorRef.current?.querySelector('input')}
            active={openMenu?.id === folderMenuId ? openMenu : null}
            onOpenChange={open => setMenu(folderMenuId, open, folderActions.current)}
            setIconSize={changeIconSize} setSort={changeSort} trigger={folderActions}
            close={() => setMenu(folderMenuId, false)}
            create={source => chooseEditor({ mode: 'create' }, source)} upload={() => picker.current?.click()} />
          <SearchAction labels={labels} query={search} onChange={setSearch} />
        </div>
      </div>
    )

    return (
      <div className="cordiss-ui-stack storage-files">
        {remoteAdapter && isFetching && PageProgress && <PageProgress label={labels.loading} />}
        {cachedUnavailable && <span className="sr-only" role="status">{labels.cachedRetry}</span>}
        {renderToolbar ? renderToolbar(toolbar) : toolbar}
        {activeContribution && <activeContribution.component key={action.key} context={action.context}
          onClose={() => closeAction(action)} onComplete={() => closeAction(action, true)} />}
        {canUpload && <input ref={picker} type="file" multiple hidden aria-label={labels.upload}
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            void upload(files)
          }} />}
        {editorAllowed(editor) && <FolderEditor
          key={`${editor.mode}:${editor.file?.id ?? parentId ?? 'root'}`}
          scope={scope} locationId={locationId} editor={editor} labels={labels} save={save} pending={mutation.busy} editorRef={editorRef} showHiddenFiles={showHiddenFiles}
          error={mutation.error?.key === 'editor' ? messageFor(labels, mutation.error.error) : undefined}
          onClose={() => chooseEditor(null)}
        />}
        {imageView && <ImageViewer key={folderKey} file={imageView.file} files={(listing?.rows ?? []).filter(item =>
          (showHiddenFiles || !item.name.startsWith('.')) && isImage(item)).sort((first, second) => fileOrder(first, second, sort.by, sort.direction))}
          {...{ labels, principal }} remoteAdapter={remoteAdapter ?? { previewHref: localPreviewHref }}
          available={imageAvailable(imageView.file)} canDownload={itemCapabilities(imageView.file).download === true}
          sourceSignal={sourceLease.current.signal} onStale={error => { setImageNotice(true); rejectRemoteSnapshot(error) }} quick={imageView.mode === 'quick'}
          cache={listing?.thumbnailCache} cachedDirectory={cachedView} busy={mutation.busy}
          canLocalThumbnail={item => !locationId && ownerId === principal.id && canPreviewImage(item) &&
            Number.isSafeInteger(item.size) && item.size <= 2 * 1024 * 1024}
          onSelect={file => {
            const entry = Array.from(canvas.current?.querySelectorAll('[data-file-entry]') ?? []).find(node => node.dataset.fileEntry === String(file.id))
            if (entry) previewReturn.current = entry
            setImageView({ file, mode: 'gallery' }); onVisitFile?.(trail, file)
          }} onDownload={downloadOriginal} onDetails={file => {
            const opener = previewReturn.current
            const signal = remoteAdapter ? sourceLease.current.signal : null
            const epoch = imageEpoch.current
            setImageView(null); requestAnimationFrame(() => { if (!signal?.aborted && imageEpoch.current === epoch) showInfo(file, opener) })
          }} returnFocus={previewReturn} focusFallback={canvas} onClose={() => setImageView(null)} />}
        {fileInfo && DialogPanel && <Dialog open onOpenChange={open => { if (!open) setFileInfo(null) }}>
          <DialogPanel title={labels.fileDetails} icon={File && <File aria-hidden="true" />} closeLabel={labels.close}
            onCloseAutoFocus={event => {
              if (previewReturn.current?.isConnected) {
                event.preventDefault()
                previewReturn.current.focus()
              }
            }}>
            {!locationId && ownerId === principal.id && MediaPreview && <MediaPreview file={fileInfo} />}
            {remoteAdapter && itemCapabilities(fileInfo).preview && MediaPreview &&
              <RemoteImagePreview file={fileInfo} adapter={remoteAdapter} onStale={rejectRemoteSnapshot} sourceSignal={sourceLease.current.signal} {...{ labels, principal }} />}
            <dl className="storage-file-details">
              <dt>{labels.name}</dt><dd>{fileInfo.name}</dd>
              <dt>{labels.type}</dt><dd>{fileInfo.kind === 'directory' ? labels.folderType : labels.fileType}</dd>
              {fileInfo.kind !== 'directory' && <><dt>{labels.size}</dt><dd>{byteText(fileInfo.size)}</dd></>}
              <dt>{labels.updatedAt}</dt><dd>{dateText(fileInfo.updatedAt)}</dd>
            </dl>
            {!remoteAdapter && fileInfo.kind === 'file' && itemCapabilities(fileInfo).download === true && <FileChecksum
              key={`${folderKey}:${fileInfo.id}`} file={fileInfo} {...{ labels, scope, locationId, parentId }} />}
          </DialogPanel>
        </Dialog>}
        <section {...interactions.canvasProps} {...contextEvents} ref={canvas} className="storage-canvas" aria-label={labels.currentFolder}
          data-external-drop={externalTarget ? 'true' : undefined}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes(nativeFileDrag)) return
            event.preventDefault()
            const target = nativeDropTarget(event)
            if (!target) { event.dataTransfer.dropEffect = 'none'; setExternalTarget(null); return }
            const canDrop = (canUpload || target.parentId !== (parentId ?? null)) &&
              fileDropBridge?.current.upload?.canDrop(event, target)
            event.dataTransfer.dropEffect = canDrop || 'none'
            setExternalTarget(canDrop ? target.parentId ?? 'root' : null)
          }}
          onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setExternalTarget(null) }}
          onDrop={event => {
            if (!event.dataTransfer.types.includes(nativeFileDrag)) return
            event.preventDefault()
            setExternalTarget(null)
            const target = nativeDropTarget(event)
            if (!target) return
            if (canUpload || target.parentId !== (parentId ?? null)) void fileDropBridge?.current.upload?.drop(event, target)
          }}
          onKeyDown={event => {
            if (contextEvents.onKeyDown(event)) return
            if (selectionMode && !event.defaultPrevented && event.key === 'Escape' && event.currentTarget.contains(event.target)) {
              event.preventDefault()
              interactions.clearSelection()
              setSelectionFolder(null)
              return
            }
            interactions.canvasProps.onKeyDown(event)
          }}>
          {imageNotice && <Feedback kind="error">{labels.imageUnavailable}</Feedback>}
          {!filesReady && <Feedback kind={state.phase === 'loading' || state.phase === 'ready' ? 'info' : 'error'}>
            {state.phase === 'loading' || state.phase === 'ready' ? labels.loading : remoteAdapter?.errorLabels?.[state.code] ?? messageFor(labels, state.code)}
          </Feedback>}
          {filesReady && listing?.truncated && remoteAdapter?.truncatedLabel &&
            <Feedback kind="info">{remoteAdapter.truncatedLabel}</Feedback>}
          {filesReady && remoteAdapter?.paged && (pageHistory.length > 0 || listing?.nextCursor !== undefined) &&
            <nav aria-label={remoteAdapter.pageLabels.navigation} className="storage-page-navigation">
              <span>{remoteAdapter.pageLabels.scope}</span>
              <Button type="button" variant="outline" disabled={!pageHistory.length || isFetching} onClick={() => {
                setPageState({ key: pagingKey, cursor: pageHistory.at(-1), history: pageHistory.slice(0, -1) })
              }}>{remoteAdapter.pageLabels.previous}</Button>
              <Button type="button" variant="outline" disabled={listing?.nextCursor === undefined || isFetching} onClick={() => {
                setPageState({ key: pagingKey, cursor: listing.nextCursor, history: [...pageHistory, currentPage] })
              }}>{remoteAdapter.pageLabels.next}</Button>
            </nav>}
          {cacheNotice && <Feedback kind={cacheNotice.ok ? 'info' : 'error'}>
            {cacheNotice.ok ? labels.thumbnailCacheCleared : labels.unavailable}</Feedback>}
          {filesReady && rows.length === 0 && <EmptyState {...{ React }} Icon={FolderOpen}
            title={query ? labels.noMatches : labels.emptyFiles} hint={!query && canCreateDirectory && canUpload ? labels.emptyFilesHint : null} />}
          <FileCollection {...{ rows, columns, layout, iconSize }} gridLabel={labels.gridView} renderEntry={fileName} />
          {menuFile && itemActions(menuFile)}
        </section>
        {(selectionMode || selectedCount > 1) && <div className="storage-file-selection" role="group"
          aria-label={labels.selectFiles}>
          <span role="status">{countLabel(labels.selectedFiles, selectedCount)}</span>
          {canDelete && canTrashSelected && <BatchTrashAction {...{ labels, mutation }} count={selectedCount} onConfirm={trashSelection} iconOnly />}
          <IconButton label={labels.clearSelection} icon={ListX} disabled={mutation.busy} onClick={() => {
            interactions.clearSelection()
            setSelectionFolder(null)
            canvas.current?.focus()
          }} />
        </div>}
        {capacity && <div className="storage-capacity">
          <strong>{labels.usage}</strong>
          {capacity.limitBytes === null ? byteText(capacity.usedBytes) : (
            <>
              <progress className="cordiss-ui-progress" aria-label={labels.usage}
                max={Math.max(1, capacity.limitBytes)} value={Math.min(capacity.usedBytes, capacity.limitBytes)} />
              <small>{byteText(capacity.usedBytes)} / {byteText(capacity.limitBytes)}</small>
            </>
          )}
        </div>}
        {mutation.error && !mutation.error.key.startsWith('delete:') && !['editor', 'trash-selection'].includes(mutation.error.key) &&
          <Feedback kind="error">{mutation.error.key === 'permanent-delete' ?
            ['conflict', 'not_found'].includes(mutation.error.error) ? labels.batchTrashChanged :
              ['forbidden', 'unauthenticated'].includes(mutation.error.error) ? labels.unavailable : labels.taskUncertain
            : mutation.error.key === 'trash-drop' ? ({
            conflict: labels.batchTrashConflict, not_found: labels.batchTrashChanged,
          })[mutation.error.error] ?? labels.transferUnavailable : mutation.error.key === 'transfer' ? ({
            conflict: labels.transferConflict, quota_exceeded: labels.transferQuota,
            transfer_limit_exceeded: labels.transferLimit, transfer_partial: labels.transferPartial,
            insufficient_space: labels.transferQuota, outcome_uncertain: labels.transferOutcomeUncertain,
            published_cleanup_unconfirmed: labels.transferPublishedCleanupUnconfirmed,
            cleanup_unconfirmed: labels.transferCleanupUnconfirmed,
          })[mutation.error.error] ?? labels.transferUnavailable : messageFor(labels, mutation.error.error)}</Feedback>}
      </div>
    )
  }

  function FilePage({ location, ownerId, initialTrail, renderToolbar, onReturnHome, onFolderNavigate, onHomeChanged, compact, clipboard,
    onVisitFolder, onVisitFile, initialPreviewId, showHiddenFiles, setShowHiddenFiles, pinnedIds, onTogglePinned, fileDropBridge,
    fileMenuContributions, onScheduleBackup, remoteAdapter, saveToFiles, specialAdapter, toolbarAction, toolbarActions,
    virtualFolderParentId, virtualFolders, onOpenVirtualFolder, showGalleryThumbnails }) {
    const [pageClipboard] = useState(createFileClipboard)
    const [pageShowHidden, setPageShowHidden] = useState(false)
    const labels = useLabels(useTranslation, overrides)
    const { principal, checked } = useSession()
    const scopedGallery = specialAdapter && scopedGalleryAdapters.has(specialAdapter)
    if (principal?.kind !== 'user' || !scopedGallery && !permission(principal, 'storage:read', location ? principal.id : ownerId ?? principal.id)) {
      return <Feedback kind="info">{checked ? labels.unavailable : labels.loading}</Feedback>
    }
    if (specialAdapter) return <SpecialFileBrowser key={JSON.stringify([principal.id, specialAdapter.kind])}
      principal={principal} labels={labels} special={specialAdapter} {...{ renderToolbar, compact }}
      showHiddenFiles={showHiddenFiles ?? pageShowHidden} setShowHiddenFiles={setShowHiddenFiles ?? setPageShowHidden}
      clipboard={pageClipboard} />
    const initialLocationKey = JSON.stringify([principal.id, ownerId ?? principal.id, location?.id, initialTrail?.map(folder => folder.id) ?? emptyTrail])
    return <FileBrowser key={initialLocationKey}
      {...{ principal, labels, location, ownerId, initialTrail, renderToolbar, onReturnHome, onFolderNavigate, onHomeChanged, compact, onVisitFolder, onVisitFile, initialPreviewId,
        pinnedIds, onTogglePinned, fileDropBridge, fileMenuContributions, onScheduleBackup, remoteAdapter, saveToFiles, toolbarAction, toolbarActions,
        virtualFolderParentId, virtualFolders, onOpenVirtualFolder, showGalleryThumbnails }}
      showHiddenFiles={showHiddenFiles ?? pageShowHidden} setShowHiddenFiles={setShowHiddenFiles ?? setPageShowHidden}
      clipboard={clipboard ?? pageClipboard} />
  }
  FilePage.createReadOnlyGalleryAdapter = value => {
    if (!value || value.kind !== 'gallery' || typeof value.onOpen !== 'function') throw new TypeError('invalid_gallery_adapter')
    const adapter = Object.freeze({ ...value, kind: 'gallery' })
    scopedGalleryAdapters.add(adapter)
    return adapter
  }
  return FilePage
}

export function createTasksPage({ React, ui, icons = {}, useSession, requestPlugin, labels: overrides, useTranslation, useRevalidatedResource }) {
  const { useCallback, useRef, useState, useSyncExternalStore } = React
  const { Button, ConfirmAction, Dialog, DialogPanel, ResourceTable, Select = 'select', TaskProgress } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const Feedback = ui.Feedback ?? ui.StatusMessage
  const { Copy, Download, FolderOpen, ListTodo } = icons

  function TaskBrowser({ principal, labels, selected, select }) {
    const scope = `user/${encodeURIComponent(principal.id)}/items`
    const canCancel = permission(principal, 'tasks:cancel')
    const [search, setSearch] = useState('')
    const [filter, setFilter] = useState('all')
    const [copyStatus, setCopyStatus] = useState(null)
    const detailOpener = useRef(null)
    const readTasks = useCallback(async signal => asList(await requestPlugin('tasks', scope, { signal })), [scope])
    const readSelected = useCallback(signal => requestPlugin('tasks', `${scope}/${selected}`, { signal }), [scope, selected])
    const { state, refresh } = useRevalidatedResource(readTasks, taskInterval, { keepLastValue: true })
    const listEntry = state.value?.find(entry => entry.id === selected)
    const detailInterval = listEntry && !activeStatuses.has(listEntry.status) ? 30_000 : taskInterval
    const details = useRevalidatedResource(selected ? readSelected : null, detailInterval, { keepLastValue: true })
    const mutation = useMutation(React)
    const task = selected && details.state.code !== 'not_found'
      ? details.state.value ?? (details.state.phase === 'loading' ? listEntry : null)
      : null
    const query = search.trim().toLocaleLowerCase()

    function statusText(status) {
      return Object.hasOwn(defaults, status) ? labels[status] : labels.unavailable
    }

    function taskName(type) {
      return Object.hasOwn(taskTypeLabels, type) ? labels[type] : type
    }

    function cancel(entry) {
      if (!canCancel) return false
      return mutation.run(entry.id, async signal => {
        await requestPlugin('tasks', `${scope}/${entry.id}/cancel`, { method: 'POST', input: {}, signal })
        refresh()
        details.refresh()
      })
    }

    function renderResult(entry) {
      if (entry?.status !== 'succeeded' || entry.namespace !== 'user:' + principal.id ||
          !permission(principal, 'storage:read')) return null
      if (entry.type === 'backups.restore' && typeof entry.result?.folderId === 'string' && taskFileId.test(entry.result.folderId)) {
        const homeFolder = entry.result.parentId === null
        return <div className="storage-task-result">
          <Button asChild size="sm" variant="outline">
            <a href={homeFolder ? '#/app/plugins/storage/home/' + entry.result.folderId : '#/app/plugins/backups'}>
              {FolderOpen && <FolderOpen aria-hidden="true" />}
              {homeFolder ? labels.openRestoredFolder : labels.openBackupResults}
            </a>
          </Button>
          {typeof entry.result.name === 'string' && <span>{entry.result.name}</span>}
        </div>
      }
      const isBackup = entry.type === 'backups.create'
      const isDownload = byteTasks.has(entry.type)
      const fileId = isBackup ? entry.result?.archiveId : isDownload ? entry.result?.fileId : null
      if (typeof fileId !== 'string' || !taskFileId.test(fileId)) return null
      const href = '/v1/plugins/storage/user/' + encodeURIComponent(principal.id) + '/entries/' + encodeURIComponent(fileId) + '/content'
      return <div className="storage-task-result">
        <Button asChild size="sm" variant="outline">
          <a href={href} download>
            {Download && <Download aria-hidden="true" />}
            {isBackup ? labels.downloadBackup : labels.downloadResult}
          </a>
        </Button>
        {Number.isSafeInteger(entry.result?.size) && entry.result.size >= 0 &&
          <span>{byteText(entry.result.size)}</span>}
      </div>
    }

    function progress(entry) {
      const { completed, total } = entry.progress ?? {}
      if (!Number.isFinite(completed)) return null
      if (byteTasks.has(entry.type)) {
        return Number.isFinite(total) ? `${byteText(completed)} / ${byteText(total)}` : byteText(completed)
      }
      return progressText(entry.progress)
    }

    function resultName(entry) {
      const { type, status, result } = entry
      return status === 'succeeded' && (byteTasks.has(type) || type === 'backups.restore') &&
        typeof result?.name === 'string' ? result.name : ''
    }

    function cancelTaskControl(entry) {
      if (!canCancel || !['queued', 'running'].includes(entry.status)) return null
      return <ConfirmAction
        label={labels.cancelTask} confirmLabel={labels.confirmCancelTask} cancelLabel={labels.cancel}
        pending={mutation.busy} detail={taskName(entry.type)} onConfirm={() => cancel(entry)}
        triggerVariant="outline" confirmVariant="destructive"
        error={mutation.error?.key === entry.id ? messageFor(labels, mutation.error.error) : undefined}
      />
    }

    function failureText(entry) {
      if (entry.error?.code === 'task_outcome_uncertain') return labels.taskUncertain
      if (entry.error?.code === 'task_insufficient_space') return labels.taskInsufficientSpace
      if (entry.error?.code === 'task_timed_out') return labels.taskTimedOut
      if (entry.error?.code === 'task_configuration_invalid') return labels.taskConfigurationInvalid
      if (entry.error?.code === 'task_limits_unavailable') return labels.taskLimitsUnavailable
      if (entry.error?.code === 'task_dependency_unavailable') return labels.taskDependencyUnavailable
      if (entry.status === 'interrupted') return labels.taskInterrupted
      return labels[taskFailures[entry.progress?.phase]] ?? labels.taskFailed
    }

    function openTask(event, entry) {
      detailOpener.current = event.currentTarget
      setCopyStatus(null)
      select(entry.id)
    }

    async function copyLink() {
      const url = new URL(window.location.href)
      url.search = ''
      url.hash = taskHash(selected)
      try {
        await navigator.clipboard.writeText(url.href)
        setCopyStatus({ id: selected, copied: true })
      } catch {
        setCopyStatus({ id: selected, copied: false })
      }
    }

    const columns = [
      {
        id: 'type', header: labels.type, render(entry) {
          const name = resultName(entry)
          return <span className="storage-task-name"><strong>{taskName(entry.type)}</strong>{name && <small>{name}</small>}</span>
        },
      },
      { id: 'status', header: labels.status, render: entry =>
        <span className="storage-task-state">
          <span className="storage-task-status" data-task-status={entry.status}>{statusText(entry.status)}</span>
          {progress(entry) && <span className="storage-task-mobile-progress">{progress(entry)}</span>}
        </span> },
      { id: 'progress', header: labels.progress, render: entry => progress(entry) ?? '—' },
      { id: 'updatedAt', header: labels.updatedAt, render: entry => dateText(entry.updatedAt) },
      {
        id: 'actions', header: labels.actions,
        render: entry => (
          <div className="cordiss-ui-actions">
            <Button type="button" variant="ghost" aria-haspopup="dialog" aria-expanded={entry.id === selected}
              onClick={event => openTask(event, entry)}>{labels.details}</Button>
            {state.phase === 'ready' && cancelTaskControl(entry)}
          </div>
        ),
      },
    ]
    const rows = (state.value ?? []).filter(entry =>
      (filter === 'all' || (filter === 'failed' ? failedStatuses.has(entry.status) :
        activeStatuses.has(entry.status) === (filter === 'active'))) &&
      [entry.id, entry.type, taskName(entry.type), statusText(entry.status), resultName(entry)]
        .some(value => value.toLocaleLowerCase().includes(query)))
    const activeRows = rows.filter(entry => activeStatuses.has(entry.status))
    const finishedRows = rows.filter(entry => !activeStatuses.has(entry.status))
    const showGroups = activeRows.length > 0 && finishedRows.length > 0
    const hasFilter = query || filter !== 'all'

    return (
      <div className="cordiss-ui-stack storage-tasks">
        <PageToolbar className="storage-toolbar storage-task-toolbar">
          {ui.ToolbarSearch ? <ui.ToolbarSearch label={labels.searchTasks} value={search} onChange={setSearch} /> :
            <StorageSearch {...{ React, Button, icons }} label={labels.searchTasks} clearLabel={labels.clearSearch} query={search} onChange={setSearch} />}
          <Select aria-label={labels.status} value={filter} onChange={event => setFilter(event.target.value)}>
            <option value="all">{labels.allStates}</option>
            <option value="active">{labels.activeTasks}</option>
            <option value="finished">{labels.finishedTasks}</option>
            <option value="failed">{labels.failedTasks}</option>
          </Select>
        </PageToolbar>
        {state.phase === 'loading' && <Feedback kind="info">{labels.loading}</Feedback>}
        {state.phase === 'unavailable' && <div className="storage-task-message">
          <Feedback kind={state.value ? 'info' : 'error'}>
            {state.value ? labels.staleTasks : messageFor(labels, state.code)}
          </Feedback>
        </div>}
        {state.phase === 'ready' && rows.length === 0 && <EmptyState {...{ React }} Icon={icons.ListTodo}
          title={hasFilter ? labels.noMatches : labels.emptyTasks} hint={!hasFilter ? labels.emptyTasksHint : null} />}
        {showGroups ? [
          [labels.activeTasks, activeRows], [labels.finishedTasks, finishedRows],
        ].map(([title, entries]) => (
          <section key={title} className="storage-task-group" aria-label={title}>
            <h2>{title}</h2>
            <ResourceTable columns={columns} rows={entries} rowKey={entry => entry.id} emptyLabel={labels.noMatches} />
          </section>
        )) : rows.length > 0 && <ResourceTable columns={columns} rows={rows} rowKey={entry => entry.id} emptyLabel={labels.noMatches} />}
        {selected && <Dialog open onOpenChange={open => { if (!open) select(null) }}>
          <DialogPanel title={labels.details} description={task && taskName(task.type)}
            icon={ListTodo && <ListTodo aria-hidden="true" />} closeLabel={labels.close} side="right" mobile="fullscreen"
            className="storage-task-drawer"
            onCloseAutoFocus={event => {
              if (!detailOpener.current?.isConnected) return
              event.preventDefault()
              detailOpener.current.focus()
            }}
            footer={<>
              {task && details.state.phase === 'ready' && cancelTaskControl(task)}
              {task && <Button type="button" variant="outline" onClick={() => void copyLink()}>
                {Copy && <Copy aria-hidden="true" />}{labels.copyTaskLink}
              </Button>}
            </>}>
            <section className="cordiss-ui-stack storage-task-drawer-body">
              {details.state.phase === 'unavailable' && <Feedback kind={task ? 'info' : 'error'}>
                {task ? labels.staleTasks : details.state.code === 'not_found' ? labels.taskMissing : messageFor(labels, details.state.code)}
              </Feedback>}
              {copyStatus?.id === selected && <Feedback kind={copyStatus.copied ? 'info' : 'error'}>
                {copyStatus.copied ? labels.taskLinkCopied : labels.taskLinkCopyFailed}
              </Feedback>}
              {task ? <>
                <dl className="storage-task-timestamps">
                  <div><dt>{labels.status}</dt><dd>
                    <span className="storage-task-status" data-task-status={task.status}>{statusText(task.status)}</span>
                  </dd></div>
                  <div><dt>{labels.taskCreatedAt}</dt><dd><time dateTime={task.createdAt}>{dateText(task.createdAt)}</time></dd></div>
                  <div><dt>{labels.updatedAt}</dt><dd><time dateTime={task.updatedAt}>{dateText(task.updatedAt)}</time></dd></div>
                </dl>
                {activeStatuses.has(task.status) && <TaskProgress
                  label={task.status === 'running' ? labels[taskPhases[task.progress?.phase]] ?? statusText(task.status) : statusText(task.status)}
                  completed={task.progress?.completed} total={task.progress?.total} detail={progress(task)} />}
                {failedStatuses.has(task.status) && <Feedback kind="error">{failureText(task)}</Feedback>}
                {renderResult(task)}
              </> : details.state.phase === 'loading' && <Feedback kind="info">{labels.loading}</Feedback>}
            </section>
          </DialogPanel>
        </Dialog>}
      </div>
    )
  }

  return function TasksPage({ taskId, onTaskChange } = {}) {
    const labels = useLabels(useTranslation, overrides)
    const { principal, checked } = useSession()
    const routeTask = useSyncExternalStore(observeTaskHash, currentTaskId, () => null)
    if (principal?.kind !== 'user' || !permission(principal, 'tasks:read')) {
      return <Feedback kind="info">{checked ? labels.unavailable : labels.loading}</Feedback>
    }
    return <TaskBrowser key={principal.id} principal={principal} labels={labels}
      selected={onTaskChange ? taskId : routeTask}
      select={onTaskChange ?? (id => { window.location.hash = taskHash(id) })} />
  }
}
