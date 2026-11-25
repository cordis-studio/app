import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Cloud, Folder, Pause, Play, RefreshCw } from 'lucide-react'
import { sidebarLocationPresentation } from '../../../plugins/external-storage/location-labels.js'
import { onSourceRefresh } from '../../../plugins/external-storage/source-change.js'
import { invokeAction, requestPlugin } from '../platform-client.js'
import { useTranslation } from '../i18n.js'
import { Button, Notification, PageToolbar, ResourceCards, StatusMessage } from '../shared-ui.jsx'
import { useWorkspaceBreadcrumbs } from './WorkspaceBreadcrumbs.jsx'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import './cloud-location-tasks.css'

const choices = new Map([[1, 'cloudBackup.hourly'], [6, 'cloudBackup.sixHours'], [12, 'cloudBackup.twelveHours'],
  [24, 'cloudBackup.daily'], [168, 'cloudBackup.weekly']])
const statusLabels = { running: 'cloudBackup.running', succeeded: 'cloudBackup.succeeded', failed: 'cloudBackup.failedRun',
  paused: 'cloudBackup.paused', authorization_required: 'cloudBackup.authorizationRequired', interrupted: 'cloudBackup.interrupted' }

export function CloudLocationTasks({ source, principal, onClose }) {
  const { t, formatDateTime } = useTranslation()
  const [query, setQuery] = useState(''), [pending, setPending] = useState(null), [notice, setNotice] = useState(null)
  const working = useRef(false)
  const read = useCallback(signal => requestPlugin('external-storage', 'backup-plans', {
    parameters: { sourceId: source.id }, signal,
  }), [source.id])
  const { state, refresh } = useRevalidatedResource(read, 30000, { keepLastValue: true })
  useEffect(() => onSourceRefresh(source.id, refresh), [source.id, refresh])
  const plans = state.phase === 'ready' && Array.isArray(state.value?.plans) ? state.value.plans : []
  const matches = plans.filter(plan => plan.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const permissions = new Set(principal.permissions ?? [])
  const canStart = permissions.has('tasks:start') || permissions.has(`tasks:start:user:${principal.id}`)
  const status = plan => !plan.boundToCurrentConnection || !plan.delegateAuthorized ? t('cloudBackup.authorizationRequired') :
    t(statusLabels[plan.lastStatus] ?? (plan.enabled ? 'cloudBackup.active' : 'cloudBackup.paused'))

  useWorkspaceBreadcrumbs([{ label: t('cloudSync.title'), icon: RefreshCw }], {
    back: { label: sidebarLocationPresentation(source).tooltip, onActivate: onClose }, root: { onActivate: onClose },
  })

  async function toggle(plan) {
    if (working.current || !plan.enabled && (!plan.boundToCurrentConnection || !plan.delegateAuthorized || !canStart)) return
    working.current = true; setPending(plan.id); setNotice(null)
    try {
      await invokeAction('external-storage.set-location-backup-plan', {
        id: plan.id, sourceId: source.id, enabled: !plan.enabled, intervalHours: plan.intervalHours,
      })
      refresh()
    } catch (error) {
      const uncertain = !Number.isInteger(error?.status) || error.status === 408 || error.status >= 500
      setNotice({ kind: 'error', text: t(uncertain ? 'files.trash.uncertain' : 'cloudBackup.failed') })
      refresh()
    }
    finally { working.current = false; setPending(null) }
  }

  return <div className="cloud-location-tasks">
    <PageToolbar items={[{ id: 'cloud-sync-search', type: 'search', label: t('cloudSync.search'), value: query, onChange: setQuery }]} />
    {notice && <Notification kind={notice.kind}>{notice.text}</Notification>}
    <div className="cloud-location-tasks-scroll" tabIndex={0}>
      {state.phase !== 'ready' ? <StatusMessage kind={state.phase === 'loading' ? 'info' : 'error'}>
        {t(state.phase === 'loading' ? 'status.loading' : 'status.unavailable')}
      </StatusMessage> : matches.length ? <ResourceCards rows={matches} rowKey={plan => plan.id} icon={Folder}
        title={plan => plan.name} status={plan => ({ label: status(plan), tone: !plan.boundToCurrentConnection || !plan.delegateAuthorized || plan.lastStatus === 'failed' ||
          plan.lastStatus === 'authorization_required' ? 'warning' : plan.enabled ? 'success' : 'neutral' })}
        details={plan => <>
          <span>{t('cloudSync.type')} · {t(choices.get(plan.intervalHours) ?? 'cloudBackup.daily')} · {status(plan)}</span>
          {plan.lastFinishedAt && <span> · {formatDateTime(plan.lastFinishedAt, { dateStyle: 'short', timeStyle: 'short' })}</span>}
          {!plan.boundToCurrentConnection && <div>{t('cloudSync.connectionChanged')}</div>}
        </>}
        actions={plan => <div className="cordiss-ui-actions">
          <Button type="button" variant="ghost" size="icon" disabled={Boolean(pending) || !plan.enabled &&
            (!plan.boundToCurrentConnection || !plan.delegateAuthorized || !canStart)}
            aria-label={`${t(plan.enabled ? 'cloudBackup.pause' : 'cloudBackup.resume')} · ${plan.name}`}
            title={t(plan.enabled ? 'cloudBackup.pause' : 'cloudBackup.resume')} onClick={() => void toggle(plan)}>
            {plan.enabled ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </Button>
        </div>} actionCount={() => 1} /> : <div className="cloud-location-tasks-empty" role="status">
          <Cloud size={28} aria-hidden="true" /><strong>{t(query.trim() ? 'management.empty' : 'cloudSync.empty')}</strong>
        </div>}
    </div>
  </div>
}
