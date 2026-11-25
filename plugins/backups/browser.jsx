import { backupsMessages } from './messages.js'
import './backups.css'

export { backupsMessages }

const taskKinds = new Set(['backups.create', 'backups.restore'])
const workStates = new Set(['queued', 'running', 'cancelling'])

function bytes(value, locale) {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  const order = value > 0 ? Math.max(0, Math.min(3, Math.floor(Math.log(value) / Math.log(1024)))) : 0
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value / 1024 ** order) + ' ' + units[order]
}

function allows(principal, permission) {
  const values = principal?.permissions
  return Array.isArray(values) && (values.includes(permission) || values.includes(`${permission}:user:${principal.id}`))
}

export function createBackupsPage({ React, ui, icons, useSession, requestPlugin, invokeAction, useTranslation, useRevalidatedResource }) {
  const { useCallback, useEffect, useId, useMemo, useRef, useState } = React
  const { Button, Dialog, DialogPanel, StatusMessage, TaskProgress, ConfirmAction } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const { Archive, File, Folder, Download, Trash2, Plus, ArrowLeft, Search, RotateCcw } = icons
  const RestoreIcon = RotateCcw ?? Folder

  function ArchiveInspection({ archive, locale, t, canRestore, onRestore, onClose, opener }) {
    const [parentId, setParentId] = useState(null)
    const [query, setQuery] = useState('')
    const movingToRestore = useRef(false)
    const read = useCallback(signal => requestPlugin('backups', `archives/${archive.id}/contents`, { signal }), [archive.id, requestPlugin])
    const { state, refresh } = useRevalidatedResource(read, 300_000)
    const entries = state.value?.entries
    const byId = useMemo(() => new Map((entries ?? []).map(entry => [entry.id, entry])), [entries])
    const dateFormat = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }), [locale])
    const parent = byId.get(parentId)
    const needle = query.trim().toLocaleLowerCase(locale)

    function parts(entry) {
      const trail = []
      for (let current = entry; current; current = byId.get(current.parentId)) trail.unshift(current.name)
      return trail
    }

    const shown = (entries ?? []).filter(entry => needle
      ? parts(entry).join('/').toLocaleLowerCase(locale).includes(needle)
      : entry.parentId === (parent?.id ?? null))
      .sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name, locale))
    const invalid = ['backup_invalid_archive', 'backup_too_large'].includes(state.code)

    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPanel title={t('inspect')} description={archive.name} closeLabel={t('close')}
        icon={Archive && <Archive aria-hidden="true" />} side="right" mobile="fullscreen"
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (!movingToRestore.current && opener?.isConnected) opener.focus()
        }}
        footer={canRestore && state.phase === 'ready' && <Button type="button" onClick={() => {
          movingToRestore.current = true
          onRestore(archive)
        }}>{RestoreIcon && <RestoreIcon aria-hidden="true" />}{t('restore')}</Button>}>
        {state.phase === 'loading' && <StatusMessage kind="info">{t('checking')}</StatusMessage>}
        {state.phase === 'unavailable' && <div className="cordiss-backups-error">
          <StatusMessage kind="error">{t(invalid ? 'contentsInvalid' : 'contentsUnavailable')}</StatusMessage>
          {!invalid && <Button variant="outline" size="sm" onClick={refresh}>{t('retry')}</Button>}
        </div>}
        {state.phase === 'ready' && <div className="cordiss-backups-contents">
          <label className="cordiss-backups-search">
            {Search && <Search size={16} aria-hidden="true" />}
            <input type="search" value={query} aria-label={t('contentsSearch')} placeholder={t('contentsSearch')}
              onChange={event => setQuery(event.target.value)} />
          </label>
          {!needle && <div className="cordiss-backups-folder-path">
            {parent && <Button type="button" size="icon" variant="ghost" title={t('up')} aria-label={t('up')}
              onClick={() => setParentId(parent.parentId)}>{ArrowLeft ? <ArrowLeft aria-hidden="true" /> : t('up')}</Button>}
            <strong>{[t('contentsRoot'), ...parts(parent)].join(' / ')}</strong>
          </div>}
          {shown.length ? <ul role="list" className="cordiss-backups-contents-list">
            {shown.map(entry => {
              const EntryIcon = entry.kind === 'directory' ? Folder : File
              return <li key={entry.id}>
                {EntryIcon && <EntryIcon size={16} aria-hidden="true" />}
                <div>
                  {entry.kind === 'directory' ? <Button type="button" variant="ghost" onClick={() => {
                    setParentId(entry.id)
                    setQuery('')
                  }}>{entry.name}</Button> : <strong>{entry.name}</strong>}
                  {needle && entry.parentId !== null && <small>{parts(byId.get(entry.parentId)).join(' / ')}</small>}
                </div>
                <div className="cordiss-backups-content-meta">
                  {entry.size !== null && <span>{bytes(entry.size, locale)}</span>}
                  {entry.updatedAt && <time dateTime={entry.updatedAt}>{dateFormat.format(new Date(entry.updatedAt))}</time>}
                </div>
              </li>
            })}
          </ul> : <StatusMessage kind="info">{t(needle ? 'contentsNoMatches' : 'contentsEmpty')}</StatusMessage>}
        </div>}
      </DialogPanel>
    </Dialog>
  }

  function Backups({ principal, locale, t }) {
    const namespace = `user/${principal.id}`
    const [query, setQuery] = useState('')
    const [trail, setTrail] = useState(null)
    const [restoreArchive, setRestoreArchive] = useState(null)
    const [inspection, setInspection] = useState(null)
    const [restoreName, setRestoreName] = useState('')
    const [starting, setStarting] = useState(false)
    const [submittedTask, setSubmittedTask] = useState(null)
    const [startError, setStartError] = useState(null)
    const [cancelError, setCancelError] = useState(false)
    const [deleteError, setDeleteError] = useState(null)
    const [cancelling, setCancelling] = useState(false)
    const formId = useId()
    const canReadTasks = allows(principal, 'tasks:access') && allows(principal, 'tasks:read')
    const canStart = canReadTasks && ['storage:read', 'storage:write', 'tasks:start'].every(permission => allows(principal, permission))
    const canDelete = allows(principal, 'storage:delete')
    const readArchives = useCallback(signal => requestPlugin('backups', 'archives', { signal }), [requestPlugin])
    const archiveResource = useRevalidatedResource(readArchives, 30_000, { keepLastValue: true })
    const readTasks = useCallback(async signal => {
      const values = await requestPlugin('tasks', namespace + '/items', { signal })
      return values.filter(task => taskKinds.has(task.type)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    }, [namespace, requestPlugin])
    const taskResource = useRevalidatedResource(canReadTasks ? readTasks : null, 1500, { keepLastValue: true })
    const tasks = taskResource.state.value ?? []
    const submitted = tasks.find(item => item.id === submittedTask?.id)
    const task = tasks.find(item => workStates.has(item.status)) ?? submitted ?? tasks[0]
    const waiting = Boolean(submittedTask && !submitted)
    const working = waiting || tasks.some(item => workStates.has(item.status))
    const parentId = trail?.at(-1)?.id ?? null
    const readFolders = useCallback(signal => requestPlugin('storage', namespace + '/entries', {
      parameters: parentId ? { parentId } : undefined, signal,
    }), [namespace, parentId, requestPlugin])
    const folders = useRevalidatedResource(trail === null ? null : readFolders)

    useEffect(() => {
      if (task?.type === 'backups.create' && task.status === 'succeeded') archiveResource.refresh()
    }, [task?.id, task?.type, task?.status, archiveResource.refresh])

    function openDialog(archive = null) {
      setRestoreArchive(archive)
      setRestoreName(archive ? t('restoreFolderPrefix') + '-' + archive.name.slice(15, -7) : '')
      setStartError(null)
      setTrail([])
    }

    async function submit(event) {
      event.preventDefault()
      if (starting || folders.state.phase !== 'ready' || restoreArchive && !restoreName.trim()) return
      setStarting(true)
      setStartError(null)
      const kind = restoreArchive ? 'backups.restore' : 'backups.create'
      const input = restoreArchive ? { archiveId: restoreArchive.id, destinationId: parentId, name: restoreName } : { parentId }
      try {
        const { taskId } = await invokeAction(kind, input)
        setSubmittedTask({ id: taskId, kind })
        setTrail(null)
        taskResource.refresh()
      } catch (error) {
        setStartError(restoreArchive ? (error?.code === 'backup_conflict' ? 'restoreConflict' : 'restoreStartFailed') : 'startFailed')
      } finally {
        setStarting(false)
      }
    }

    async function cancelTask() {
      if (!task) return
      setCancelling(true)
      setCancelError(false)
      try {
        await requestPlugin('tasks', `${namespace}/items/${task.id}/cancel`, { method: 'POST', input: {} })
        taskResource.refresh()
      } catch {
        setCancelError(true)
      } finally {
        setCancelling(false)
      }
    }

    async function remove(archive) {
      setDeleteError(null)
      try {
        await requestPlugin('backups', `archives/${archive.id}`, { method: 'DELETE' })
        archiveResource.refresh()
        return true
      } catch {
        setDeleteError(archive.id)
        return false
      }
    }

    const archives = archiveResource.state.value?.archives ?? []
    const needle = query.trim().toLocaleLowerCase(locale)
    const shown = archives.filter(archive => archive.name.toLocaleLowerCase(locale).includes(needle))
    const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
    const status = waiting ? 'queued' : task?.status
    const restoreTask = (waiting ? submittedTask.kind : task?.type) === 'backups.restore'
    const statusLabel = status && t(restoreTask ? 'restoreStatus.' + status : status)
    const restored = !waiting && restoreTask && status === 'succeeded' ? task.result : null
    const restoredHref = restored?.parentId === null && /^[a-f0-9-]{36}$/.test(restored.folderId)
      ? '#/app/plugins/storage/home/' + restored.folderId : '#/app/plugins/storage'

    return <div className="cordiss-backups">
      <PageToolbar className="cordiss-backups-toolbar">
        {ui.ToolbarSearch ? <ui.ToolbarSearch label={t('search')} value={query} onChange={setQuery} /> : <label className="cordiss-backups-search">
          {Search && <Search size={16} aria-hidden="true" />}
          <input type="search" value={query} aria-label={t('search')} placeholder={t('search')} onChange={event => setQuery(event.target.value)} />
        </label>}
        {canStart && <Button size={Plus ? 'icon' : 'default'} aria-label={t('create')} title={t('create')}
          disabled={working} onClick={() => openDialog()}>
          {Plus ? <Plus aria-hidden="true" /> : t('create')}
        </Button>}
      </PageToolbar>

      {status && <section className="cordiss-backups-progress" aria-label={statusLabel}>
        {working
          ? <TaskProgress label={statusLabel} detail={!waiting && task?.progress?.phase ? t(task.progress.phase) : undefined}
              completed={waiting ? undefined : task?.progress?.completed} total={waiting ? undefined : task?.progress?.total} />
          : <StatusMessage kind={status === 'failed' || status === 'interrupted' ? 'error' : 'info'}>{statusLabel}</StatusMessage>}
        {restored && <div className="cordiss-backups-restored">
          <strong>{restored.name}</strong>
          <Button asChild variant="outline" size="sm"><a href={restoredHref}>
            {Folder && <Folder aria-hidden="true" />}{t('openFiles')}
          </a></Button>
        </div>}
        {!waiting && working && task && workStates.has(task.status) && allows(principal, 'tasks:cancel') && <Button
          variant="outline" size="sm" disabled={cancelling || task.status === 'cancelling'} onClick={cancelTask}>
          {t('cancelTask')}
        </Button>}
        {cancelError && <StatusMessage kind="error">{t('cancelFailed')}</StatusMessage>}
      </section>}
      {canReadTasks && taskResource.state.phase === 'unavailable' && <div className="cordiss-backups-error">
        <StatusMessage kind="error">{t('taskLoadFailed')}</StatusMessage>
        <Button variant="outline" size="sm" onClick={taskResource.refresh}>{t('retry')}</Button>
      </div>}

      {archiveResource.state.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
      {archiveResource.state.phase === 'unavailable' && <div className="cordiss-backups-error">
        <StatusMessage kind="error">{t('loadFailed')}</StatusMessage>
        <Button variant="outline" size="sm" onClick={archiveResource.refresh}>{t('retry')}</Button>
      </div>}
      {shown.length ? <ul role="list" className="cordiss-backups-archives">
        {shown.map(archive => <li key={archive.id}>
          {Archive && <Archive className="cordiss-backups-type" aria-hidden="true" />}
          <div className="cordiss-backups-label">
            <Button type="button" variant="ghost" title={t('inspect')} className="cordiss-backups-archive-name"
              onClick={event => setInspection({ archive, opener: event.currentTarget })}>
              <span>{archive.name}</span>
            </Button>
            <div><time dateTime={archive.updatedAt}>{dateFormat.format(new Date(archive.updatedAt))}</time>
              <span>{bytes(archive.size, locale)}</span></div>
          </div>
          <div className="cordiss-backups-actions">
            <Button asChild variant="ghost" size={Download ? 'icon' : 'sm'}>
              <a aria-label={t('download')} title={t('download')} href={`/v1/plugins/backups/archives/${archive.id}`} download>
                {Download ? <Download aria-hidden="true" /> : t('download')}
              </a>
            </Button>
            {canStart && <Button type="button" variant="ghost" size={RestoreIcon ? 'icon' : 'sm'}
              title={t('restore')} aria-label={t('restore')} disabled={working || starting} onClick={() => openDialog(archive)}>
              {RestoreIcon ? <RestoreIcon aria-hidden="true" /> : t('restore')}
            </Button>}
            {canDelete && <ConfirmAction label={t('remove')} confirmLabel={t('remove')} cancelLabel={t('cancel')}
              closeLabel={t('close')} detail={t('removePrompt')} triggerVariant="ghost" confirmVariant="destructive"
              triggerIcon={Trash2 && <Trash2 aria-hidden="true" />} triggerIconOnly onConfirm={() => remove(archive)}
              error={deleteError === archive.id ? t('deleteFailed') : undefined} />}
          </div>
        </li>)}
      </ul> : archiveResource.state.phase === 'ready' && <div className="cordiss-backups-empty">
        {Archive && <Archive size={32} aria-hidden="true" />}
        <strong>{needle ? t('noMatches') : t('empty')}</strong>
        {!needle && <p>{t(canStart ? 'emptyHint' : 'permission')}</p>}
      </div>}

      {inspection && <ArchiveInspection key={inspection.archive.id} {...inspection} locale={locale} t={t}
        canRestore={canStart && !working && !starting} onClose={() => setInspection(null)} onRestore={archive => {
          setInspection(null)
          openDialog(archive)
        }} />}
      <Dialog open={trail !== null} onOpenChange={open => { if (!open && !starting) setTrail(null) }}>
        <DialogPanel title={t(restoreArchive ? 'restore' : 'create')}
          icon={restoreArchive ? RestoreIcon && <RestoreIcon aria-hidden="true" /> : Archive && <Archive aria-hidden="true" />}
          description={t(restoreArchive ? 'chooseRestoreFolder' : 'chooseFolder')} closeLabel={t('close')} closeDisabled={starting}
          footer={<Button type="submit" form={formId} disabled={starting || folders.state.phase !== 'ready' || restoreArchive && !restoreName.trim()}>
            {t(restoreArchive ? 'restore' : 'create')}
          </Button>}>
          <form id={formId} onSubmit={submit}>
          {restoreArchive && <label className="cordiss-backups-restore-name">
            <span>{t('restoreFolderName')}</span>
            <input value={restoreName} maxLength={255} required onChange={event => setRestoreName(event.target.value)} />
          </label>}
          <div className="cordiss-backups-folder-path">
            {trail?.length > 0 && <Button type="button" size="icon" variant="ghost" title={t('up')} aria-label={t('up')}
              onClick={() => setTrail(trail.slice(0, -1))}>
              {ArrowLeft ? <ArrowLeft aria-hidden="true" /> : t('up')}
            </Button>}
            <strong>{[t('home'), ...(trail ?? []).map(folder => folder.name)].join(' / ')}</strong>
          </div>
          {folders.state.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
          {folders.state.phase === 'unavailable' && <div className="cordiss-backups-error">
            <StatusMessage kind="error">{t('loadFailed')}</StatusMessage>
            <Button type="button" variant="outline" size="sm" onClick={folders.refresh}>{t('retry')}</Button>
          </div>}
          {folders.state.phase === 'ready' && (() => {
            const items = folders.state.value.filter(entry => entry.kind === 'directory' && (parentId !== null || entry.name !== '.cordiss-backups'))
            return items.length ? <ul role="list" className="cordiss-backups-folders">
              {items.map(folder => <li key={folder.id}><Button type="button" variant="ghost" onClick={() => setTrail([...trail, folder])}>
                {Folder && <Folder aria-hidden="true" />}{folder.name}
              </Button></li>)}
            </ul> : <p className="cordiss-backups-muted">{t('noFolders')}</p>
          })()}
          {startError && <StatusMessage kind="error">{t(startError)}</StatusMessage>}
          </form>
        </DialogPanel>
      </Dialog>
    </div>
  }

  return function BackupsPage() {
    const { principal } = useSession()
    const { locale, t } = useTranslation()
    return principal?.kind === 'user' ? <Backups key={principal.id} principal={principal} locale={locale} t={t} />
      : <StatusMessage kind="error">{t('permission')}</StatusMessage>
  }
}
