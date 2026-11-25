import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Cloud, Clock3, Folder, Play, Pause, Trash2 } from 'lucide-react'
import { locationIcon } from '../../../plugins/external-storage/location-icons.jsx'
import { invokeAction, requestPlugin } from '../platform-client.js'
import { useTranslation } from '../i18n.js'
import { Button, ConfirmAction, FieldHelp, Notification, PageFormActions, Select, StatusMessage, usePageFormGuard } from '../shared-ui.jsx'
import { useWorkspaceBreadcrumbs } from './WorkspaceBreadcrumbs.jsx'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import './webdav-locations.css'

const choices = [[1, 'cloudBackup.hourly'], [6, 'cloudBackup.sixHours'], [12, 'cloudBackup.twelveHours'],
  [24, 'cloudBackup.daily'], [168, 'cloudBackup.weekly']]
const statusLabels = { running: 'cloudBackup.running', succeeded: 'cloudBackup.succeeded', failed: 'cloudBackup.failedRun',
  paused: 'cloudBackup.paused', authorization_required: 'cloudBackup.authorizationRequired', interrupted: 'cloudBackup.interrupted' }

export function CloudBackupEditor({ principal, folderId, parentId, parentReady, initialFolder, sources, onClose }) {
  const { t } = useTranslation()
  const [target, setTarget] = useState(sources[0]?.id ?? ''), [hours, setHours] = useState('24')
  const [pending, setPending] = useState(false), [notice, setNotice] = useState(null)
  const formId = useId(), form = useRef(null), baseline = useRef(null)
  const readPlans = useCallback(signal => requestPlugin('external-storage', 'backup-plans', { parameters: { folderId }, signal }), [folderId])
  const readFolder = useCallback(async signal => {
    const entries = await requestPlugin('storage', `user/${encodeURIComponent(principal.id)}/entries`, {
      parameters: parentId ? { parentId } : undefined, signal,
    })
    return entries.find(item => item.id === folderId && item.kind === 'directory') ?? null
  }, [principal.id, parentId, folderId])
  const plans = useRevalidatedResource(readPlans, 30000, { keepLastValue: true })
  const folders = useRevalidatedResource(parentReady ? readFolder : null, 30000, { keepLastValue: true })
  const folder = folders.state.value ?? (initialFolder?.id === folderId ? initialFolder : null)
  useEffect(() => { if (!target && sources.length) setTarget(sources[0].id) }, [target, sources])
  useEffect(() => { if (baseline.current === null && target) baseline.current = JSON.stringify({ target, hours }) }, [target, hours])
  const dirty = baseline.current !== null && baseline.current !== JSON.stringify({ target, hours })
  async function save() {
    if (pending || !folder || !target || !form.current?.reportValidity()) return false
    setPending(true); setNotice(null)
    try {
      await invokeAction('external-storage.create-backup-plan', { folderId, name: folder.name, sourceId: target, intervalHours: Number(hours) })
      baseline.current = JSON.stringify({ target, hours }); setNotice({ kind: 'info', text: t('cloudBackup.saved') }); plans.refresh(); return true
    } catch { setNotice({ kind: 'error', text: t('cloudBackup.failed') }); return false }
    finally { setPending(false) }
  }
  async function change(action, input) {
    if (pending) return false
    setPending(true); setNotice(null)
    try { await invokeAction('external-storage.' + action, input); plans.refresh(); return true }
    catch { setNotice({ kind: 'error', text: t('cloudBackup.failed') }); return false }
    finally { setPending(false) }
  }
  const guard = usePageFormGuard({ dirty, pending, onSave: save })
  const close = () => guard.attempt(onClose)
  useWorkspaceBreadcrumbs([{ label: t('cloudBackup.title'), icon: Cloud }], { back: { label: t('files.home'), onActivate: close } })
  return <div className="location-editor">
    <PageFormActions formId={formId} dirty={dirty} pending={pending} saveDisabled={!folder || !target} onCancel={close}
      onReset={() => { if (baseline.current) { const value = JSON.parse(baseline.current); setTarget(value.target); setHours(value.hours) } }} />
    {guard.dialog}{notice && <Notification kind={notice.kind}>{notice.text}</Notification>}
    <div className="location-editor-scroll" tabIndex={0}>
      <form ref={form} id={formId} className="webdav-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <fieldset disabled={pending}>
          <label><span><Folder aria-hidden="true" />{t('cloudBackup.source')}</span><input value={folder?.name ?? ''} readOnly aria-label={t('cloudBackup.source')} /></label>
          <label><span><Cloud aria-hidden="true" />{t('cloudBackup.target')}</span><Select icon={Cloud} value={target} aria-label={t('cloudBackup.target')}
            onChange={event => setTarget(event.currentTarget.value)}>
            {sources.length === 0 && <option value="">{t('cloudBackup.noLocations')}</option>}{sources.map(source =>
              <option key={source.id} value={source.id} icon={locationIcon(source.type)}>{source.label}</option>)}
          </Select></label>
          <label><span><Clock3 aria-hidden="true" />{t('cloudBackup.interval')}</span><Select icon={Clock3} value={hours} aria-label={t('cloudBackup.interval')}
            onChange={event => setHours(event.currentTarget.value)}>{choices.map(([value, label]) => <option key={value} value={String(value)}>{t(label)}</option>)}</Select></label>
          <FieldHelp description={t('cloudBackup.delegation')} />
        </fieldset>
      </form>
      {!folder && folders.state.phase === 'loading' && <StatusMessage kind="info">{t('status.loading')}</StatusMessage>}
      {!folder && folders.state.phase === 'ready' && <StatusMessage kind="error">{t('status.unavailable')}</StatusMessage>}
      {plans.state.value?.plans?.length > 0 && <ul className="cloud-backup-plans">{plans.state.value.plans.map(plan => <li key={plan.id}>
        <div><strong>{sources.find(source => source.id === plan.sourceId)?.label ?? plan.sourceId}</strong>
          <span>{t(choices.find(([hours]) => hours === plan.intervalHours)?.[1] ?? 'cloudBackup.daily')} · {t(statusLabels[plan.lastStatus] ?? (plan.enabled ? 'cloudBackup.active' : 'cloudBackup.paused'))}</span></div>
        <div className="cloud-backup-actions">
          <Select icon={Clock3} aria-label={t('cloudBackup.interval')} value={String(plan.intervalHours)} disabled={pending}
            onChange={event => void change('set-backup-plan', { id: plan.id, enabled: plan.enabled, intervalHours: Number(event.currentTarget.value) })}>
            {choices.map(([value, label]) => <option key={value} value={String(value)}>{t(label)}</option>)}</Select>
          <Button type="button" variant="ghost" size="icon" disabled={pending || !plan.enabled || plan.lastStatus === 'running'}
            aria-label={t('cloudBackup.run')} title={t('cloudBackup.run')} onClick={() => void change('run-backup-plan', { id: plan.id })}><Play size={17} /></Button>
          <Button type="button" variant="ghost" size="icon" disabled={pending} aria-label={t(plan.enabled ? 'cloudBackup.pause' : 'cloudBackup.resume')}
            title={t(plan.enabled ? 'cloudBackup.pause' : 'cloudBackup.resume')} onClick={() => void change('set-backup-plan', {
              id: plan.id, enabled: !plan.enabled, intervalHours: plan.intervalHours,
            })}>{plan.enabled ? <Pause size={17} /> : <Play size={17} />}</Button>
          <ConfirmAction label={t('cloudBackup.remove')} confirmLabel={t('cloudBackup.remove')} cancelLabel={t('management.cancel')}
            closeLabel={t('management.close')} detail={t('cloudBackup.removeDetail')} triggerIcon={<Trash2 size={17} />}
            triggerIconOnly triggerVariant="ghost" confirmVariant="destructive" pending={pending}
            onConfirm={() => change('remove-backup-plan', { id: plan.id })} />
        </div>
      </li>)}</ul>}
    </div>
  </div>
}
