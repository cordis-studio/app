import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from '../i18n.js'
import { readRecentTarget, readRecentWorkspace, recentFileHref, userFolderPath } from '../file-workspace.js'
import { requestPlugin } from '../platform-client.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import { Notification } from './Notification.jsx'

export default function RecentFiles({ records, ownerId, navigate, onVisitFile, FilePage, renderToolbar, compact, showHiddenFiles, setShowHiddenFiles }) {
  const { t } = useTranslation()
  const key = JSON.stringify(records)
  const read = useCallback(signal => readRecentWorkspace(ownerId, JSON.parse(key), signal), [ownerId, key])
  const { state, refresh } = useRevalidatedResource(read, undefined, { keepLastValue: true, timeoutMs: 30_000 })
  const active = useRef(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(false)
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(false), 4_000)
    return () => clearTimeout(timer)
  }, [notice])

  async function access(entry, download = false) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller; setBusy(true); setNotice(false)
    try {
      const trail = await readRecentTarget(ownerId, entry.trail.map(folder => folder.id).join('/'), entry.fileId, controller.signal)
      if (controller.signal.aborted) return
      if (!trail) { refresh(); setNotice(true); return }
      if (download && entry.fileId) {
        const response = await requestPlugin('storage', `user/${encodeURIComponent(ownerId)}/entries/${encodeURIComponent(entry.fileId)}/content`,
          { raw: true, signal: controller.signal })
        const blob = await response.blob()
        controller.signal.throwIfAborted()
        const href = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = href
        link.download = entry.name
        document.body.append(link); link.click(); link.remove()
        setTimeout(() => URL.revokeObjectURL(href), 1000)
        onVisitFile?.(trail, { id: entry.id, name: entry.name, kind: 'file' })
      } else navigate(entry.fileId ? recentFileHref(entry.fileId) : userFolderPath(ownerId, trail))
    } catch {
      if (!controller.signal.aborted) setNotice(true)
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false) }
    }
  }

  const specialAdapter = {
    kind: 'recent', rootLabel: t('files.recent'), timeLabel: t('files.visitedAt'),
    phase: state.phase, entries: state.value ?? [], busy, onOpen: entry => access(entry),
    onDownload: entry => access(entry, true),
    emptyTitle: t('files.recent'), emptyHint: t('files.recentEmpty'), errorLabel: t('status.unavailable'),
  }
  return <>
    <FilePage {...{ specialAdapter, renderToolbar, compact, showHiddenFiles, setShowHiddenFiles }} />
    {notice && <Notification kind="error">{t('status.unavailable')}</Notification>}
  </>
}
