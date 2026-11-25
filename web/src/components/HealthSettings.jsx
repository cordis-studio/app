import React, { useEffect, useId, useState } from 'react'
import { Activity, Clock3, Hash, Link, Server, Settings2 } from 'lucide-react'
import { SettingsRow } from './SettingsRow.jsx'
import { Button, Dialog, DialogPanel, StatusMessage, ToolbarButton } from '../shared-ui.jsx'
import { requestSystem } from '../platform-client.js'
import { useTranslation } from '../i18n.js'

export default function HealthSettings() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [record, setRecord] = useState(null)
  const [draft, setDraft] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const form = useId()
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setRecord(null); setDraft(null); setError(false)
    requestSystem('health/config', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) { setRecord(value); setDraft(value.value) }
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [open])

  async function save(event) {
    event.preventDefault()
    if (!record || !draft || pending) return
    setPending(true); setError(false)
    try {
      await requestSystem('health/config', { method: 'POST', input: { value: draft, revision: record.revision } })
      setOpen(false)
    } catch { setError(true) } finally { setPending(false) }
  }
  const field = (name, value) => setDraft(previous => ({ ...previous, [name]: value }))
  return <>
    <SettingsRow label={t('health.title')} icon={Activity}>
      <ToolbarButton label={t('health.configure')} icon={Settings2} onClick={() => setOpen(true)} />
    </SettingsRow>
    <Dialog open={open} onOpenChange={value => { if (!pending) setOpen(value) }}>
      {open && <DialogPanel title={t('health.configure')} icon={<Activity />} closeLabel={t('management.close')}
        closeDisabled={pending} mobile="fullscreen" footer={draft && <Button type="submit" form={form} disabled={pending}>{t('health.save')}</Button>}>
        {error && <StatusMessage kind="error">{t('status.unavailable')}</StatusMessage>}
        {draft && <form id={form} className="health-settings-form" onSubmit={save}>
          <label className="health-settings-switch"><span><Activity aria-hidden="true" />{t('health.enabled')}</span><input type="checkbox" checked={draft.localEnabled}
            onChange={event => field('localEnabled', event.currentTarget.checked)} /></label>
          <label><span><Server aria-hidden="true" />{t('health.name')}</span><input required maxLength={60}
            value={draft.localLabel} onChange={event => field('localLabel', event.currentTarget.value)} /></label>
          <label><span><Hash aria-hidden="true" />{t('health.port')}</span><input required type="number" min="1" max="65535"
            value={draft.localPort} onChange={event => field('localPort', event.currentTarget.valueAsNumber)} /></label>
          <label><span><Link aria-hidden="true" />{t('health.path')}</span><input required maxLength={160}
            value={draft.localPath} onChange={event => field('localPath', event.currentTarget.value)} /></label>
          <label><span><Clock3 aria-hidden="true" />{t('health.interval')}</span><input required type="number" min="15" max="300"
            value={draft.intervalSeconds} onChange={event => field('intervalSeconds', event.currentTarget.valueAsNumber)} /></label>
        </form>}
      </DialogPanel>}
    </Dialog>
  </>
}
