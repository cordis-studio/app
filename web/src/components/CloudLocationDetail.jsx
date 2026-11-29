import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, Cloud, Info, Link2, RefreshCw, Settings2, UserRound } from 'lucide-react'
import { onSourceChange, onSourceRefresh } from '../../../plugins/external-storage/source-change.js'
import { sidebarLocationPresentation } from '../../../plugins/external-storage/location-labels.js'
import { invokeAction, requestPlugin } from '../platform-client.js'
import { useTranslation } from '../i18n.js'
import { PageToolbar } from '../shared-ui.jsx'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import { SettingsRow } from './SettingsRow.jsx'
import { useWorkspaceBreadcrumbs } from './WorkspaceBreadcrumbs.jsx'
import './cloud-location-detail.css'

export function CloudLocationDetail({ source, canConfigure, onConfigure, onSyncTasks, onClose }) {
  const { t } = useTranslation()
  const readWebDav = useCallback(signal => invokeAction('external-storage.source-details', { id: source.id }, { signal }), [source.id])
  const { state, refresh: refreshWebDav } = useRevalidatedResource(canConfigure && source.type === 'webdav' ? readWebDav : null)
  const webdav = state.phase === 'ready' ? state.value : null
  const [checkingAbout, setCheckingAbout] = useState(false), [sourceEpoch, setSourceEpoch] = useState(0)
  const aboutSequence = useRef(0), initialAbout = useRef(true), currentEpoch = useRef(0), activeAbout = useRef(null)
  const readAbout = useCallback(async signal => {
    const epoch = currentEpoch.current, startedAt = performance.now(), startedWall = Date.now()
    const controller = new AbortController()
    activeAbout.current = controller
    setCheckingAbout(true)
    try {
      const value = await requestPlugin('external-storage', 'quota', {
        parameters: { source: source.id, ...(initialAbout.current && { refresh: '1' }) },
        signal: AbortSignal.any([signal, controller.signal]),
      })
      if (!signal.aborted && !controller.signal.aborted && epoch === currentEpoch.current) initialAbout.current = false
      return { value, sequence: ++aboutSequence.current, epoch, startedAt, startedWall }
    } finally { if (activeAbout.current === controller) activeAbout.current = null }
  }, [source.id])
  const { state: about, refresh: refreshAbout } = useRevalidatedResource(source.type === 'google-drive' ? readAbout : null)
  const invalidateAbout = useCallback(() => {
    initialAbout.current = true
    setSourceEpoch(++currentEpoch.current)
    activeAbout.current?.abort()
    refreshAbout()
  }, [refreshAbout])
  useEffect(() => onSourceChange(invalidateAbout), [invalidateAbout])
  useEffect(() => onSourceRefresh(source.id, () => { refreshWebDav(); invalidateAbout() }), [source.id, refreshWebDav, invalidateAbout])
  useEffect(() => {
    if (about.phase === 'ready' || about.phase === 'unavailable') setCheckingAbout(false)
  }, [about.phase, about.value?.sequence])
  useEffect(() => {
    if (about.phase !== 'ready' || about.value?.epoch !== sourceEpoch || about.value?.value?.refreshing !== true) return
    const timer = setInterval(refreshAbout, 1000)
    return () => clearInterval(timer)
  }, [about.phase, about.value?.epoch, about.value?.value?.refreshing, sourceEpoch, refreshAbout])
  const record = about.phase === 'ready' && about.value?.epoch === sourceEpoch ? about.value : null
  const validForMs = Number.isFinite(record?.value?.validForMs) && record.value.validForMs > 0 ? record.value.validForMs : 0
  const remaining = () => record && validForMs ? Math.min(validForMs - (performance.now() - record.startedAt),
    validForMs - (Date.now() - record.startedWall)) : 0
  useEffect(() => {
    if (!record || !validForMs) return
    let timer, done = false
    function expire() {
      if (done) return
      const left = remaining()
      if (left > 0) { clearTimeout(timer); timer = setTimeout(expire, Math.min(left, 2147483647)); return }
      done = true
      invalidateAbout()
    }
    timer = setTimeout(expire, Math.min(Math.max(0, remaining()), 2147483647))
    window.addEventListener('focus', expire)
    document.addEventListener('visibilitychange', expire)
    return () => { clearTimeout(timer); window.removeEventListener('focus', expire); document.removeEventListener('visibilitychange', expire) }
  }, [record?.sequence, validForMs, invalidateAbout])
  const aboutValue = record && remaining() > 0 ? record.value : null
  const accountParts = [...new Set([aboutValue?.account?.displayName, aboutValue?.account?.emailAddress]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()))]
  const verified = source.type === 'google-drive' && !checkingAbout && aboutValue?.cached === false && aboutValue?.refreshing === false && aboutValue?.stale === false
  const provider = { 'google-drive': 'Google Drive', webdav: 'WebDAV', sftp: 'SFTP', onedrive: 'OneDrive' }[source.type]
  useWorkspaceBreadcrumbs([{ label: t('location.detail'), icon: Info }], {
    back: { label: sidebarLocationPresentation(source).tooltip, onActivate: onClose }, root: { onActivate: onClose },
  })
  const actions = [
    ...(canConfigure ? [{ id: 'location-configure', type: 'action', label: t('pluginManager.configuration'),
      icon: Settings2, onClick: onConfigure }] : []),
    ...(onSyncTasks ? [{ id: 'location-tasks', type: 'action', label: t('cloudSync.title'), icon: RefreshCw, onClick: onSyncTasks }] : []),
  ]
  return <div className="cloud-location-detail">
    {actions.length > 0 && <PageToolbar align="end" items={actions} />}
    <div className="cloud-location-detail-scroll" tabIndex={0}>
      {provider && <SettingsRow icon={Cloud} label={t('location.type')}><span>{provider}</span></SettingsRow>}
      {accountParts.length > 0 && <SettingsRow icon={UserRound} label={t('location.account')}>
        <span className="cloud-location-account"><span>{accountParts.join(' · ')}</span>
          {(checkingAbout || aboutValue?.cached === true) && <span className="cloud-location-account-cached" role="status">{t('location.cached')}</span>}
        </span>
      </SettingsRow>}
      <SettingsRow icon={Activity} label={t('location.connectionStatus')}><span>
        {source.configured && <>{t('location.configured')} · </>}{t(verified ? 'webdav.testSuccess' : 'location.unverified')}
      </span></SettingsRow>
      {webdav?.url && <SettingsRow icon={Link2} label={t('webdav.url')}><span>{webdav.url}</span></SettingsRow>}
      {webdav?.username && <SettingsRow icon={UserRound} label={t('webdav.username')}><span>{webdav.username}</span></SettingsRow>}
    </div>
  </div>
}
