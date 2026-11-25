import './downloads.css'
import { takeDownloadDraft } from './handoff.js'

export const downloadsMessages = {
  'zh-CN': {
    'module.title': '下载', 'new': '新建下载', url: 'HTTP / HTTPS 地址', name: '文件名', destination: '保存到', search: '搜索下载任务',
    checksum: 'SHA-256 校验值（可选）', checksumHint: '可填写发布方提供的 64 位十六进制校验值。', checksumVerified: 'SHA-256 已验证',
    home: '主目录', submit: '开始下载', close: '关闭', cancel: '取消任务', download: '下载文件',
    source: '允许的来源', maxSize: '单个文件上限 {size}', unavailable: '暂时无法读取下载信息。',
    restricted: '当前账号没有查看下载任务的权限。', disabled: '管理员尚未配置下载来源。',
    empty: '还没有下载任务', emptyFiltered: '没有符合条件的任务', loading: '正在读取下载任务…',
    pendingLabel: '下载任务', jobs: '下载任务', refresh: '刷新', status: '任务状态',
    'filter.all': '全部', 'filter.active': '进行中', 'filter.finished': '已结束',
    'status.queued': '排队中', 'status.running': '下载中', 'status.cancelling': '正在取消',
    'status.cancelled': '已取消', 'status.succeeded': '已完成', 'status.failed': '失败', 'status.interrupted': '已中断',
    'phase.connecting': '正在连接', 'phase.downloading': '正在接收文件', 'phase.saving': '正在保存',
    'phase.verifying_checksum': '正在验证 SHA-256', 'phase.checksum_mismatch': 'SHA-256 校验不匹配，文件未保存。',
    'phase.conflict': '目标文件已存在。', 'phase.quota_exceeded': '存储空间不足。', 'phase.busy': '并发下载已达上限。',
    'phase.source_unavailable': '来源不可达，或未直接返回符合大小限制的文件。',
    'error.forbidden': '此来源未经允许，或当前账号无权下载。',
    'error.invalid_input': '检查 HTTP / HTTPS 地址和文件名后重试。',
    'error.checksumFormat': '请输入 64 位十六进制 SHA-256 校验值。',
    'error.task_unavailable': '暂时无法加入新任务，请稍后重试。',
    'error.generic': '操作失败，请重试。',
  },
  en: {
    'module.title': 'Downloads', 'new': 'New download', url: 'HTTP / HTTPS URL', name: 'File name', destination: 'Save to', search: 'Search downloads',
    checksum: 'SHA-256 checksum (optional)', checksumHint: 'Enter the 64-digit hexadecimal checksum provided by the publisher.', checksumVerified: 'SHA-256 verified',
    home: 'Home', submit: 'Start download', close: 'Close', cancel: 'Cancel task', download: 'Download file',
    source: 'Allowed sources', maxSize: 'File limit {size}', unavailable: 'Download information is unavailable.',
    restricted: 'This account cannot view download tasks.', disabled: 'An administrator has yet to configure a download source.',
    empty: 'No downloads yet', emptyFiltered: 'No matching tasks', loading: 'Loading downloads…',
    pendingLabel: 'Download task', jobs: 'Download tasks', refresh: 'Refresh', status: 'Task status',
    'filter.all': 'All', 'filter.active': 'Active', 'filter.finished': 'Finished',
    'status.queued': 'Queued', 'status.running': 'Downloading', 'status.cancelling': 'Cancelling',
    'status.cancelled': 'Cancelled', 'status.succeeded': 'Complete', 'status.failed': 'Failed', 'status.interrupted': 'Interrupted',
    'phase.connecting': 'Connecting', 'phase.downloading': 'Receiving file', 'phase.saving': 'Saving',
    'phase.verifying_checksum': 'Verifying SHA-256', 'phase.checksum_mismatch': 'The SHA-256 checksum did not match. The file was not saved.',
    'phase.conflict': 'The destination file already exists.', 'phase.quota_exceeded': 'There is not enough storage quota.',
    'phase.busy': 'The simultaneous download limit was reached.',
    'phase.source_unavailable': 'The source is unreachable or did not return a file within the size limit.',
    'error.forbidden': 'This source or account is not authorized to download.',
    'error.invalid_input': 'Check the HTTP / HTTPS URL and file name, then try again.',
    'error.checksumFormat': 'Enter a 64-digit hexadecimal SHA-256 checksum.',
    'error.task_unavailable': 'Could not queue a new task. Try again shortly.',
    'error.generic': 'The operation failed. Try again.',
  },
}

const activeStatuses = new Set(['queued', 'running', 'cancelling'])
const cancellable = new Set(['queued', 'running'])
const errorPhases = new Set(['conflict', 'quota_exceeded', 'busy', 'source_unavailable', 'checksum_mismatch'])
const phases = new Set(['connecting', 'downloading', 'verifying_checksum', 'saving', ...errorPhases])
const knownErrors = new Set(['forbidden', 'invalid_input', 'task_unavailable'])
const knownStatuses = new Set([...activeStatuses, 'cancelled', 'succeeded', 'failed', 'interrupted'])
const ids = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const sha256 = /^[0-9a-f]{64}$/i
const emptyDraft = Object.freeze({ url: '', name: '', parentId: '', checksum: '' })

function permission(principal, capability) {
  const permissions = new Set(principal?.permissions)
  return permissions.has(capability) || permissions.has(`${capability}:user:${principal?.id}`)
}

function suggestedName(value) {
  try {
    const name = decodeURIComponent(new URL(value).pathname.split('/').filter(Boolean).at(-1) ?? '')
    return /^[^/\\\p{Cc}\p{Cs}]+$/u.test(name) && name !== '.' && name !== '..' && name.length <= 255 ? name : ''
  } catch {
    return ''
  }
}

function formatBytes(value, locale) {
  if (!Number.isFinite(value) || value < 0) return undefined
  const units = ['B', 'KiB', 'MiB', 'GiB']
  const scale = value === 0 ? 0 : Math.min(units.length - 1, Math.floor(Math.log2(value) / 10))
  return `${(value / 1024 ** scale).toLocaleString(locale, { maximumFractionDigits: 1 })} ${units[scale]}`
}

export function createDownloadsPage({ React, ui, icons = {}, useSession, requestPlugin, invokeAction, useTranslation, useRevalidatedResource }) {
  const { useCallback, useEffect, useId, useRef, useState } = React
  const { Button, Dialog, DialogPanel, Notification, Select = 'select', StatusMessage, TaskProgress } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const { Download, Plus, Link2, File, FolderOpen, Search, X } = icons
  const ChecksumIcon = icons.Hash ?? File

  function OwnedDownloads({ principal, t, locale }) {
    const [draft, edit] = useState(emptyDraft)
    const [dialogOpen, setDialogOpen] = useState(false)
    const [filter, setFilter] = useState('all')
    const [query, setQuery] = useState('')
    const [error, setError] = useState(null)
    const [operation, setOperation] = useState(null)
    const [pendingLabels, setPendingLabels] = useState({})
    const formId = useId()
    const controller = useRef(null)
    const opener = useRef(null)
    const adopted = useRef(false)
    const scope = `user/${encodeURIComponent(principal.id)}`
    const canReadTasks = permission(principal, 'tasks:access') && permission(principal, 'tasks:read')
    const canStart = permission(principal, 'tasks:start') && permission(principal, 'storage:write')
    const canCancel = permission(principal, 'tasks:cancel')
    const canReadFiles = permission(principal, 'storage:read')

    const getSettings = useCallback(signal => invokeAction('downloads.settings', {}, { signal }), [])
    const getJobs = useCallback(signal => requestPlugin('tasks', `${scope}/items`, { signal }), [scope])
    const getFolders = useCallback(signal => requestPlugin('storage', `${scope}/entries`, { signal }), [scope])
    const settings = useRevalidatedResource(getSettings)
    const jobs = useRevalidatedResource(canReadTasks ? getJobs : null, 1_500, { keepLastValue: true })
    const folders = useRevalidatedResource(dialogOpen && canReadFiles ? getFolders : null)
    useEffect(() => () => controller.current?.abort(), [])

    const origins = settings.state.value?.allowedOrigins ?? []
    useEffect(() => {
      if (adopted.current || settings.state.phase !== 'ready') return
      adopted.current = true
      const incoming = takeDownloadDraft()
      if (!incoming) return
      if (!canStart || origins.length > 0 && !origins.includes(new URL(incoming).origin)) {
        setError('forbidden')
        return
      }
      edit({ ...emptyDraft, url: incoming, name: suggestedName(incoming) })
      setDialogOpen(true)
    }, [canStart, settings.state.phase, origins])
    const maxSize = formatBytes(settings.state.value?.maxBytes, locale)
    const search = query.trim().normalize('NFKC').toLocaleLowerCase(locale)
    const rows = (Array.isArray(jobs.state.value) ? jobs.state.value : []).filter(task =>
      task.type === 'downloads.fetch' && knownStatuses.has(task.status) &&
      (filter === 'all' || (filter === 'active') === activeStatuses.has(task.status)) &&
      (!search || (task.result?.name ?? task.label ?? pendingLabels[task.id] ?? t('pendingLabel'))
        .normalize('NFKC').toLocaleLowerCase(locale).includes(search)))
    const showEmpty = !rows.length && (!canReadTasks || jobs.state.phase !== 'loading')
    const destinations = (Array.isArray(folders.state.value) ? folders.state.value : [])
      .filter(entry => entry?.kind === 'directory' && ids.test(entry.id) && typeof entry.name === 'string')

    function changeDialog(open) {
      if (operation === 'start') return
      setDialogOpen(open)
      setError(null)
      if (open) edit(emptyDraft)
    }

    async function mutate(key, callback) {
      if (controller.current) return
      const current = new AbortController()
      controller.current = current
      setOperation(key)
      setError(null)
      try {
        await callback(current.signal)
      } catch (cause) {
        if (!current.signal.aborted) setError(knownErrors.has(cause?.code) ? cause.code : 'generic')
      } finally {
        if (!current.signal.aborted) {
          controller.current = null
          setOperation(null)
        }
      }
    }

    function start(event) {
      event.preventDefault()
      if (!canStart) return
      const expectedSha256 = draft.checksum.trim()
      if (expectedSha256 && !sha256.test(expectedSha256)) {
        setError('checksumFormat')
        return
      }
      void mutate('start', async signal => {
        const { taskId } = await invokeAction('downloads.start', {
          url: draft.url.trim(), name: draft.name.trim(), ...(draft.parentId && { parentId: draft.parentId }),
          ...(expectedSha256 && { expectedSha256 }),
        }, { signal })
        if (signal.aborted) return
        setPendingLabels(labels => Object.fromEntries([...Object.entries(labels).slice(-49), [taskId, draft.name.trim()]]))
        if (filter === 'finished') setFilter('all')
        setDialogOpen(false)
        jobs.refresh()
      })
    }

    function cancel(id) {
      void mutate(id, async signal => {
        await requestPlugin('tasks', `${scope}/items/${id}/cancel`, { method: 'POST', input: {}, signal })
        jobs.refresh()
      })
    }

    return <section className="download-workspace" aria-label={t('jobs')}>
      <PageToolbar className="download-toolbar">
        {canReadTasks && (ui.ToolbarSearch ? <ui.ToolbarSearch label={t('search')} value={query} onChange={setQuery} /> : <label className="download-search">
          {Search && <Search size={17} aria-hidden="true" />}
          <span className="sr-only">{t('search')}</span>
          <input type="search" value={query} placeholder={t('search')} onChange={event => setQuery(event.currentTarget.value)} />
        </label>)}
        {canReadTasks && <label className="download-filter">
          <span className="sr-only">{t('status')}</span>
          <Select value={filter} onChange={event => setFilter(event.currentTarget.value)}>
            {['all', 'active', 'finished'].map(value => <option key={value} value={value}>{t(`filter.${value}`)}</option>)}
          </Select>
        </label>}
        <div className="download-toolbar-actions">
          {canStart && <Button ref={opener} type="button" size={Plus ? 'icon' : 'default'} aria-label={t('new')} title={t('new')}
            disabled={settings.state.phase !== 'ready'} onClick={() => changeDialog(true)}>
            {Plus ? <Plus aria-hidden="true" /> : t('new')}
          </Button>}
        </div>
      </PageToolbar>

      {!showEmpty && settings.state.phase === 'unavailable' && (Notification
        ? <Notification kind="error">{t('unavailable')}</Notification> : <StatusMessage kind="error">{t('unavailable')}</StatusMessage>)}
      {canReadTasks && jobs.state.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
      {canReadTasks && !showEmpty && jobs.state.phase === 'unavailable' && (Notification
        ? <Notification kind="error">{t('unavailable')}</Notification> : <StatusMessage kind="error">{t('unavailable')}</StatusMessage>)}
      {error && !dialogOpen && (Notification
        ? <Notification kind="error">{t(`error.${error}`)}</Notification> : <StatusMessage kind="error">{t(`error.${error}`)}</StatusMessage>)}
      {showEmpty && <div className="download-empty">
        {Download && <Download aria-hidden="true" size={26} strokeWidth={1.6} />}
        <p>{t(!canReadTasks ? 'restricted' : jobs.state.phase === 'unavailable' ? 'unavailable' : filter === 'all' && !search ? 'empty' : 'emptyFiltered')}</p>
        {settings.state.phase === 'unavailable' && jobs.state.phase !== 'unavailable' &&
          <p className="download-empty-hint">{t('unavailable')}</p>}
      </div>}
      {rows.length > 0 && <ul className="download-jobs" role="list">
        {rows.map(task => {
          const result = task.status === 'succeeded' && task.result
          const displayName = result?.name || task.label || pendingLabels[task.id] || t('pendingLabel')
          const active = activeStatuses.has(task.status)
          const progress = task.progress
          const phase = phases.has(progress?.phase) ? t(`phase.${progress.phase}`) : undefined
          const total = formatBytes(progress?.total, locale)
          const completed = formatBytes(progress?.completed, locale)
          const date = new Date(task.createdAt)
          return <li key={task.id} className="download-job">
            <div className="download-job-heading">
              {File && <File size={19} aria-hidden="true" />}
              <div className="download-job-title"><strong>{displayName}</strong>
                <small>{!Number.isNaN(date.getTime()) && <time dateTime={task.createdAt}>
                  {date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}
                </time>}{result && formatBytes(result.size, locale) && <span>{formatBytes(result.size, locale)}</span>}
                {result?.sha256 && <span>{t('checksumVerified')}</span>}</small>
              </div>
              <span className="download-task-state" data-status={task.status}>{t(`status.${task.status}`)}</span>
              {result && canReadFiles && ids.test(result.fileId) && <Button asChild variant="ghost" size="icon">
                <a aria-label={t('download')} title={t('download')} href={`/v1/plugins/storage/${scope}/entries/${result.fileId}/content`}>
                  {Download ? <Download aria-hidden="true" /> : t('download')}
                </a>
              </Button>}
              {canCancel && cancellable.has(task.status) && ids.test(task.id) && <Button type="button" variant="ghost" size="icon"
                aria-label={t('cancel')} title={t('cancel')} disabled={Boolean(operation)} onClick={() => void cancel(task.id)}>
                {X ? <X aria-hidden="true" /> : t('cancel')}
              </Button>}
            </div>
            {active && <TaskProgress label={phase ?? t(`status.${task.status}`)} completed={progress?.completed} total={progress?.total}
              detail={total && completed ? `${completed} / ${total}` : undefined} />}
            {task.status === 'failed' && phase && errorPhases.has(progress.phase) &&
              <StatusMessage kind="error">{phase}</StatusMessage>}
          </li>
        })}
      </ul>}

      {dialogOpen && <Dialog open={dialogOpen} onOpenChange={changeDialog}>
        <DialogPanel title={t('new')} icon={Download && <Download />} closeLabel={t('close')}
          closeDisabled={operation === 'start'} side="right" mobile="fullscreen"
          onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus() }}
          footer={<Button type="submit" form={formId} disabled={Boolean(operation)}>{t('submit')}</Button>}>
          <form id={formId} className="cordiss-ui-stack" onSubmit={start}>
            <fieldset className="cordiss-ui-fieldset cordiss-ui-stack" disabled={operation === 'start'}>
              <label className="cordiss-ui-field"><span className="cordiss-ui-field-heading">{Link2 && <Link2 size={16} aria-hidden="true" />}{t('url')}</span>
                <input type="url" required maxLength={4096} autoFocus value={draft.url} autoComplete="off" inputMode="url"
                  onChange={event => edit({ ...draft, url: event.currentTarget.value })}
                  onBlur={() => { if (!draft.name) edit({ ...draft, name: suggestedName(draft.url.trim()) }) }} />
              </label>
              <label className="cordiss-ui-field"><span className="cordiss-ui-field-heading">{File && <File size={16} aria-hidden="true" />}{t('name')}</span>
                <input required maxLength={255} value={draft.name} onChange={event => edit({ ...draft, name: event.currentTarget.value })} />
              </label>
              <label className="cordiss-ui-field"><span className="cordiss-ui-field-heading">{FolderOpen && <FolderOpen size={16} aria-hidden="true" />}{t('destination')}</span>
                <Select data-select-icon="folder" value={draft.parentId} onChange={event => edit({ ...draft, parentId: event.currentTarget.value })}>
                  <option value="">{t('home')}</option>
                  {destinations.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </Select>
              </label>
              <label className="cordiss-ui-field"><span id={formId + '-checksum-title'} className="cordiss-ui-field-heading">{ChecksumIcon && <ChecksumIcon size={16} aria-hidden="true" />}{t('checksum')}</span>
                <input value={draft.checksum} maxLength={128} autoComplete="off" spellCheck={false}
                  aria-invalid={error === 'checksumFormat' || undefined} aria-labelledby={formId + '-checksum-title'} aria-describedby={formId + '-checksum-hint'}
                  onChange={event => {
                    edit({ ...draft, checksum: event.currentTarget.value })
                    if (error === 'checksumFormat') setError(null)
                  }} />
                <small id={formId + '-checksum-hint'}>{t('checksumHint')}</small>
              </label>
            </fieldset>
            <dl className="download-sources">
              {origins.length > 0 && <div><dt>{t('source')}</dt><dd>{origins.join(' · ')}</dd></div>}
              {maxSize && <div><dd>{t('maxSize', { size: maxSize })}</dd></div>}
            </dl>
            {error && <StatusMessage kind="error">{t(`error.${error}`)}</StatusMessage>}
          </form>
        </DialogPanel>
      </Dialog>}
    </section>
  }

  return function DownloadsPage() {
    const { principal } = useSession()
    const translation = useTranslation()
    const t = typeof translation === 'function' ? translation : translation.t
    return principal?.kind === 'user' ? <OwnedDownloads key={principal.id} principal={principal} t={t} locale={translation.locale} /> : null
  }
}
