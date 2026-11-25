import React, { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, File, Folder, Trash2 } from 'lucide-react'
import { Button, Dialog, DialogPanel, StatusMessage } from '../shared-ui.jsx'
import { requestPlugin } from '../platform-client.js'
import { useTranslation } from '../i18n.js'

const pageSize = 100
const uncertain = error => !Number.isInteger(error?.status) || error.status === 408 || error.status >= 500

function validPage(value, offset, expectedCount) {
  if (!value || !Number.isSafeInteger(value.count) || value.count < 0 ||
      expectedCount !== undefined && value.count !== expectedCount ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > value.count || !Array.isArray(value.entries) ||
      value.entries.length !== Math.min(pageSize, value.count - offset)) return false
  const next = offset + value.entries.length < value.count ? offset + value.entries.length : null
  if (value.nextOffset !== next) return false
  const ids = new Set()
  return value.entries.every(item => {
    if (typeof item?.id !== 'string' || !item.id || ids.has(item.id) || typeof item.name !== 'string' ||
        !['file', 'directory'].includes(item.kind) || !Array.isArray(item.originalPath) ||
        !item.originalPath.every(part => typeof part === 'string') || typeof item.deletedAt !== 'string' ||
        !Number.isFinite(Date.parse(item.deletedAt))) return false
    ids.add(item.id)
    return true
  })
}

export default function EmptyTrash({ path, canClear, listing, busy, beginWork, endWork, refresh, onStorageChanged, onNotice, children }) {
  const { t, formatDateTime } = useTranslation()
  const [plan, setPlan] = useState(null)
  const [pageError, setPageError] = useState(false)
  const [awaitingList, setAwaitingList] = useState(false)
  const mounted = useRef(false), planRef = useRef(null), pending = useRef(null), committing = useRef(false)
  const canClearRef = useRef(canClear), buttonRef = useRef(null), previousList = useRef(null)
  canClearRef.current = canClear

  function discard(snapshot) {
    if (snapshot) void requestPlugin('storage', path + '/empty/cancel', { method: 'POST', input: { snapshot } }).catch(() => {})
  }
  function setCurrent(next) { planRef.current = next; setPlan(next) }
  function close() {
    if (committing.current) return
    const previous = planRef.current
    setCurrent(null); setPageError(false)
    discard(previous?.snapshot)
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!committing.current) {
        pending.current?.abort()
        discard(planRef.current?.snapshot)
      }
      planRef.current = null
    }
  }, [path])
  useEffect(() => {
    if (canClear || committing.current) return
    pending.current?.abort()
    if (planRef.current) close()
  }, [canClear])
  useEffect(() => {
    if (listing.phase !== 'unavailable' || committing.current || !planRef.current) return
    pending.current?.abort()
    close()
    onNotice('failure')
  }, [listing.phase])
  useEffect(() => {
    if (awaitingList && (listing.phase === 'unavailable' || listing.value !== previousList.current)) setAwaitingList(false)
  }, [awaitingList, listing.phase, listing.value])

  function changed(snapshot) {
    if (planRef.current?.snapshot === snapshot) setCurrent(null)
    discard(snapshot); setPageError(false); onNotice('clearChanged'); refresh()
  }
  async function prepare() {
    if (!canClearRef.current || busy || awaitingList || listing.phase !== 'ready' || !listing.value?.entries?.length || !beginWork()) return
    const controller = new AbortController(); pending.current = controller
    try {
      const result = await requestPlugin('storage', path + '/empty/prepare', { method: 'POST', input: {}, signal: controller.signal })
      if (!mounted.current || !canClearRef.current || controller.signal.aborted) { discard(result?.snapshot); return }
      if (typeof result?.snapshot !== 'string' || !result.snapshot || !validPage(result, 0)) {
        discard(result?.snapshot); onNotice('failure'); refresh(); return
      }
      if (!result.count) { discard(result.snapshot); onNotice('empty'); refresh(); return }
      setPageError(false)
      setCurrent({ snapshot: result.snapshot, count: result.count, entries: result.entries, offset: 0, nextOffset: result.nextOffset })
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) {
        onNotice(error?.status === 409 ? 'clearChanged' : 'failure'); refresh()
      }
    } finally {
      if (pending.current === controller) pending.current = null
      if (mounted.current) endWork()
    }
  }
  async function page(offset) {
    const current = planRef.current
    if (!current || !canClearRef.current || busy || !beginWork()) return
    const controller = new AbortController(); pending.current = controller; setPageError(false)
    try {
      const result = await requestPlugin('storage', path + '/empty/page', {
        method: 'POST', input: { snapshot: current.snapshot, offset }, signal: controller.signal,
      })
      if (!mounted.current || controller.signal.aborted || planRef.current?.snapshot !== current.snapshot) return
      if (!validPage(result, offset, current.count)) { changed(current.snapshot); return }
      setCurrent({ ...current, entries: result.entries, offset, nextOffset: result.nextOffset })
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return
      if (error?.status === 409) changed(current.snapshot)
      else if ([401, 403].includes(error?.status)) { close(); onNotice('failure'); refresh() }
      else setPageError(true)
    } finally {
      if (pending.current === controller) pending.current = null
      if (mounted.current) endWork()
    }
  }
  async function commit() {
    const current = planRef.current
    if (!current || !canClearRef.current || busy || listing.phase !== 'ready' || !beginWork()) return
    committing.current = true
    // Do not cancel or retry a commit after it has been sent.
    planRef.current = null
    const controller = new AbortController(); pending.current = controller
    try {
      const result = await requestPlugin('storage', path + '/empty/commit', {
        method: 'POST', input: { snapshot: current.snapshot }, signal: controller.signal,
      })
      if (!mounted.current || controller.signal.aborted) return
      setPlan(null)
      if (!Number.isSafeInteger(result?.deleted) || result.deleted !== current.count) {
        discard(current.snapshot); onNotice('uncertain')
      } else {
        previousList.current = listing.value
        setAwaitingList(true)
        onNotice('cleared')
      }
      refresh(); onStorageChanged?.()
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return
      setPlan(null)
      if (error?.status === 409) { discard(current.snapshot); onNotice('clearChanged') }
      else if (uncertain(error)) onNotice('uncertain')
      else { discard(current.snapshot); onNotice('failure') }
      refresh(); onStorageChanged?.()
    } finally {
      committing.current = false
      if (pending.current === controller) pending.current = null
      if (mounted.current) endWork()
    }
  }

  const actions = canClear ? [{
    id: 'empty-trash', label: t('files.trash.clear'), icon: Trash2, buttonRef,
    disabled: busy || awaitingList || listing.phase !== 'ready' || !listing.value?.entries?.length, onClick: prepare,
  }] : []
  return <>
    {children(actions)}
    {plan && <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
      <DialogPanel title={t('files.trash.clear')} icon={<Trash2 aria-hidden="true" />}
        description={t('files.trash.clearConfirm', { count: plan.count })}
        closeLabel={t('management.close')} closeDisabled={busy}
        onEscapeKeyDown={event => { if (event.isComposing || event.keyCode === 229) event.preventDefault() }}
        onKeyDown={event => {
          if (!busy && event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
              event.target.closest?.('[role="dialog"]') === event.currentTarget) {
            event.preventDefault(); event.stopPropagation(); close()
          }
        }} onCloseAutoFocus={event => {
          const element = buttonRef.current
          const fallback = document.querySelector('.storage-canvas')
          if (element?.isConnected && !element.disabled) { event.preventDefault(); element.focus() }
          else if (fallback?.isConnected) { event.preventDefault(); fallback.focus() }
        }} footer={<>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>{t('management.cancel')}</Button>
          <Button type="button" variant="destructive" disabled={busy || !canClear || listing.phase !== 'ready'}
            onClick={commit}>{t('files.trash.clear')}</Button>
        </>}>
        <ul className="file-trash-clear-list" aria-label={t('files.trash')}>
          {plan.entries.map(item => {
            const Icon = item.kind === 'directory' ? Folder : File
            return <li key={item.id}><Icon aria-hidden="true" /><span><strong>{item.name}</strong>
              <small>{[t('files.home'), ...item.originalPath].join(' / ')}</small></span>
              <time dateTime={item.deletedAt}>{formatDateTime(new Date(item.deletedAt), { dateStyle: 'short', timeStyle: 'short' })}</time>
            </li>
          })}
        </ul>
        {plan.count > pageSize && <nav className="file-trash-clear-pages" aria-label={t('files.trash.clear')}>
          <Button type="button" variant="ghost" size="icon" disabled={busy || plan.offset === 0}
            aria-label={t('files.trash.previousPage')} title={t('files.trash.previousPage')} onClick={() => void page(Math.max(0, plan.offset - pageSize))}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <span>{plan.offset + 1}–{plan.offset + plan.entries.length} / {plan.count}</span>
          <Button type="button" variant="ghost" size="icon" disabled={busy || plan.nextOffset === null}
            aria-label={t('files.trash.nextPage')} title={t('files.trash.nextPage')} onClick={() => void page(plan.nextOffset)}>
            <ChevronRight aria-hidden="true" />
          </Button>
        </nav>}
        {pageError && <StatusMessage kind="error">{t('files.trash.failure')}</StatusMessage>}
      </DialogPanel>
    </Dialog>}
  </>
}
