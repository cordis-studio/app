import React, { useCallback, useEffect, useRef, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { Button, ConfirmAction, Dialog, DialogPanel, StatusMessage } from '../shared-ui.jsx'
import { Notification } from './Notification.jsx'
import EmptyTrash from './EmptyTrash.jsx'
import { requestPlugin } from '../platform-client.js'
import { useTranslation } from '../i18n.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import './file-trash.css'

const uncertain = error => !Number.isInteger(error?.status) || error.status === 408 || error.status >= 500

export default function FileTrash({ principal, mayAccess, onStorageChanged, FilePage, renderToolbar, compact, showHiddenFiles, setShowHiddenFiles }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const changing = useRef(false)
  const [notice, setNotice] = useState(null)
  const [rename, setRename] = useState(null)
  const [purge, setPurge] = useState(null)
  const opener = useRef(null)
  const [rowError, setRowError] = useState(null)
  const [batchError, setBatchError] = useState(null)
  const path = `user/${encodeURIComponent(principal.id)}/trash`
  const allowed = permission => mayAccess(permission) || mayAccess(`${permission}:user:${principal.id}`)
  const canRestore = allowed('storage:write'), canPurge = allowed('storage:delete')
  const canClear = allowed('storage:access') && allowed('storage:read') && canPurge
  const read = useCallback(signal => requestPlugin('storage', path, { signal }), [path])
  const { state, refresh } = useRevalidatedResource(read, undefined, { keepLastValue: true })
  useEffect(() => {
    if (!canRestore) setRename(null)
    if (!canPurge) setPurge(null)
  }, [canRestore, canPurge])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 4_000)
    return () => clearTimeout(timer)
  }, [notice])

  async function change(item, remove, newName) {
    if (changing.current || (remove ? !canPurge : !canRestore)) return false
    changing.current = true; setBusy(true); setNotice(null); setRowError(null)
    try {
      const target = path + '/' + encodeURIComponent(item.id)
      const result = await requestPlugin('storage', remove ? target : target + '/restore', remove
        ? { method: 'DELETE' } : { method: 'POST', input: newName === undefined ? {} : { name: newName } })
      setRename(null)
      setNotice(remove ? 'purged' : result.restoredToRoot ? 'restoredRoot' : 'restored')
      refresh(); onStorageChanged?.()
      return true
    } catch (error) {
      if (!remove && error?.status === 409) setRename({ item, name: newName ?? item.name })
      else if (remove) setRowError({ id: item.id, uncertain: uncertain(error) })
      else setNotice(uncertain(error) ? 'uncertain' : 'failure')
      if (uncertain(error)) { refresh(); onStorageChanged?.() }
      return false
    } finally { changing.current = false; setBusy(false) }
  }

  async function restoreSelected(selected, clear) {
    if (!canRestore || changing.current || !selected.length || selected.length > 100) return false
    changing.current = true; setBusy(true); setNotice(null); setBatchError(null)
    try {
      const result = await requestPlugin('storage', path + '/restore', { method: 'POST', input: { ids: selected.map(item => item.id) } })
      clear()
      setNotice(result.entries.some(item => item.restoredToRoot) ? 'batchRestoredRoot' : 'batchRestored')
      refresh(); onStorageChanged?.()
      return true
    } catch (error) {
      setBatchError(error?.status === 409 ? 'batchConflict' : uncertain(error) ? 'uncertain' : 'failure')
      if (uncertain(error)) { setNotice('uncertain'); refresh(); onStorageChanged?.() }
      return false
    } finally { changing.current = false; setBusy(false) }
  }

  const entries = (state.value?.entries ?? []).map(item => ({
    id: item.id, name: item.name, kind: item.kind, size: item.size, updatedAt: item.deletedAt,
    origin: [t('files.home'), ...item.originalPath].join(' / '), original: item,
  }))
  const specialAdapter = {
    kind: 'trash', rootLabel: t('files.trash'), searchLabel: t('files.trash.search'), timeLabel: t('files.trash.deletedAt'),
    phase: state.phase, entries, busy, hasItemActions: canRestore || canPurge,
    emptyTitle: t('files.trash.empty'), emptyHint: t('files.trash.emptyHint'),
    noMatches: t('files.trash.noMatches'), errorLabel: t('files.trash.unavailable'),
    renderItemActions(item, close, source) {
      return <>
        {canRestore && <Button type="button" variant="ghost" disabled={busy} onClick={() => {
          opener.current = source
          close(); requestAnimationFrame(() => void change(item.original, false))
        }}><RotateCcw aria-hidden="true" />{t('files.trash.restore')}</Button>}
        {canPurge && <Button type="button" variant="ghost" disabled={busy} onClick={() => {
          opener.current = source; close(); requestAnimationFrame(() => { setRowError(null); setPurge(item.original) })
        }}><Trash2 aria-hidden="true" />{t('files.trash.purge')}</Button>}
      </>
    },
    renderSelectionActions(selected, clear) {
      if (!canRestore || !selected.length) return null
      return selected.length > 100 ? <small>{t('files.trash.batchLimit')}</small> :
        <ConfirmAction label={t('files.trash.batchRestore')} triggerIcon={<RotateCcw aria-hidden="true" />}
          triggerIconOnly triggerVariant="ghost" confirmLabel={t('files.trash.batchRestore')}
          detail={t('files.trash.restoreMany', { count: selected.length })} cancelLabel={t('management.cancel')}
          closeLabel={t('management.close')} pending={busy || state.phase !== 'ready'}
          error={batchError ? t('files.trash.' + batchError) : undefined} onConfirm={() => restoreSelected(selected, clear)} />
    },
  }
  return <>
    <EmptyTrash {...{ path, canClear, busy }} listing={state} refresh={refresh} onStorageChanged={onStorageChanged} onNotice={setNotice}
      beginWork={() => {
        if (changing.current) return false
        changing.current = true; setBusy(true); setNotice(null); return true
      }} endWork={() => { changing.current = false; setBusy(false) }}>
      {toolbarActions => <FilePage {...{ renderToolbar, compact, showHiddenFiles, setShowHiddenFiles }}
        specialAdapter={{ ...specialAdapter, toolbarActions }} />}
    </EmptyTrash>
    {notice && <Notification kind={['failure', 'uncertain'].includes(notice) ? 'error' : 'info'}>{t('files.trash.' + notice)}</Notification>}
    {rename && <Dialog open onOpenChange={open => { if (!open && !busy) setRename(null) }}>
      <DialogPanel title={t('files.trash.rename')} icon={<RotateCcw aria-hidden="true" />} mobile="dialog"
        description={t('files.trash.conflict')} closeLabel={t('management.close')} closeDisabled={busy}
        onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault() }}
        onKeyDown={event => {
          if (!busy && event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
              event.target.closest?.('[role="dialog"]') === event.currentTarget) {
            event.preventDefault(); event.stopPropagation(); setRename(null)
          }
        }} onCloseAutoFocus={event => {
          const element = opener.current; opener.current = null
          if (element?.isConnected) { event.preventDefault(); element.focus() }
        }}
        footer={<Button type="submit" form="file-trash-rename" disabled={busy || !canRestore || !rename.name.trim() ||
          state.phase !== 'ready' || !state.value?.entries?.some(item => item.id === rename.item.id)}>
          {t('files.trash.restore')}
        </Button>}>
        <form id="file-trash-rename" onSubmit={event => { event.preventDefault(); void change(rename.item, false, rename.name) }}>
          <label className="file-trash-field">{t('files.name')}
            <input value={rename.name} maxLength={255} required disabled={busy}
              onChange={event => setRename({ ...rename, name: event.currentTarget.value })} />
          </label>
        </form>
      </DialogPanel>
    </Dialog>}
    {purge && <Dialog open onOpenChange={open => { if (!open && !busy) setPurge(null) }}>
      <DialogPanel title={t('files.trash.purge')} icon={<Trash2 aria-hidden="true" />}
        description={t('files.trash.confirmPurge', { name: purge.name })} closeLabel={t('management.close')} closeDisabled={busy}
        onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault() }}
        onKeyDown={event => {
          if (!busy && event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
              event.target.closest?.('[role="dialog"]') === event.currentTarget) {
            event.preventDefault(); event.stopPropagation(); setPurge(null)
          }
        }} onCloseAutoFocus={event => {
          const element = opener.current; opener.current = null
          if (element?.isConnected) { event.preventDefault(); element.focus() }
        }} footer={<>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setPurge(null)}>{t('management.cancel')}</Button>
          <Button type="button" variant="destructive" disabled={busy || !canPurge || state.phase !== 'ready' ||
            !state.value?.entries?.some(item => item.id === purge.id)} onClick={async () => {
            if (await change(purge, true)) setPurge(null)
          }}>{t('files.trash.purge')}</Button>
        </>}>
        {rowError?.id === purge.id && <StatusMessage kind="error">{t(rowError.uncertain ? 'files.trash.uncertain' : 'files.trash.failure')}</StatusMessage>}
      </DialogPanel>
    </Dialog>}
  </>
}
