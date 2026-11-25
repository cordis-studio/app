import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Activity, Clock3, Cpu, Database, FileCode2, Gauge, Pencil, Plus, Save, Timer, Trash2 } from 'lucide-react'
import { Button, ConfirmAction, FieldHelp, PageFormActions, Select, usePageFormGuard } from '../shared-ui.jsx'
import { useTranslation } from '../i18n.js'
import { requestSystem } from '../platform-client.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import { Notification } from './Notification.jsx'
import { SettingsRow } from './SettingsRow.jsx'
import { useWorkspaceBreadcrumbs } from './WorkspaceBreadcrumbs.jsx'
import './alert-rules.css'

const kinds = ['cpu', 'memory', 'storage', 'custom']
const icons = { cpu: Cpu, memory: Activity, storage: Database, custom: FileCode2 }
const keys = ['id', 'name', 'kind', 'enabled', 'threshold', 'seconds', 'cooldownMinutes', 'script']
const presetNames = { cpu: 'CPU 使用率', memory: '内存使用率', storage: '数据卷用量' }
const payload = rule => Object.fromEntries(keys.filter(key => rule[key] !== undefined).map(key => [key, rule[key]]))
const example = body => `if (metrics.cpuPercent !== null && metrics.cpuPercent >= 90) {\n  notify({ title: "CPU", body: ${JSON.stringify(body)}, priority: "critical" })\n}`

export default function AlertRulesPanel({ onEditingChange }) {
  const { t } = useTranslation()
  const id = useId()
  const read = useCallback(signal => requestSystem('inbox/alerts', { signal }), [])
  const resource = useRevalidatedResource(read, 30_000, { keepLastValue: true })
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(null)
  const [testResult, setTestResult] = useState(null)
  const initial = useRef(null)
  const form = useRef(null)
  const rules = resource.state.value?.rules ?? []
  const dirty = Boolean(draft && JSON.stringify(payload(draft)) !== JSON.stringify(initial.current))
  const guard = usePageFormGuard({ dirty, pending: busy, onSave: persist })
  function closeEditor() { guard.attempt(() => { setDraft(null); setNotice(null) }) }
  useWorkspaceBreadcrumbs(draft ? [{ label: t('alert.rules'), onActivate: closeEditor },
    { label: t(draft.id ? 'alert.edit' : 'alert.add') }] : [], {
    back: draft ? { label: t('management.cancel'), onActivate: closeEditor } : undefined,
  })
  useEffect(() => { onEditingChange?.(Boolean(draft)); return () => onEditingChange?.(false) }, [Boolean(draft), onEditingChange])

  const change = (key, value) => { setDraft(previous => ({ ...previous, [key]: value })); setTestResult(null) }
  function add() {
    const value = { name: t('alert.cpu'), kind: 'cpu', enabled: false, threshold: 90, seconds: 60, cooldownMinutes: 60, script: '' }
    initial.current = payload(value); setDraft(value)
    setTestResult(null)
  }
  async function persist() {
    if (!draft || busy || !form.current?.reportValidity()) return false
    setBusy(true); setNotice(null)
    try {
      await requestSystem('inbox/alerts', { method: 'POST', input: payload(draft) })
      setDraft(null); setTestResult(null); resource.refresh()
      setNotice({ kind: 'info', text: t('pluginManager.configurationSaved') })
      return true
    } catch { setNotice({ kind: 'error', text: t('status.unavailable') }); return false } finally { setBusy(false) }
  }
  async function test() {
    if (!draft || busy) return
    setBusy(true); setTestResult(null)
    try {
      const result = await requestSystem('inbox/alerts/test', { method: 'POST', input: payload(draft) })
      setTestResult(result.ok ? result.matched ? 'alert.testMatched' : 'alert.testUnmatched' : 'alert.testFailed')
    } catch { setTestResult('alert.testFailed') } finally { setBusy(false) }
  }
  async function remove(rule) {
    try {
      await requestSystem('inbox/alerts/remove', { method: 'POST', input: { id: rule.id } })
      resource.refresh()
      return true
    } catch { setNotice({ kind: 'error', text: t('status.unavailable') }); return false }
  }
  const input = (name, props) => <input className="notification-settings-input" id={`${id}-${name}`} {...props} />
  const row = (label, icon, control, name) => <SettingsRow label={label} icon={icon} htmlFor={`${id}-${name}`} stackOnNarrow>{control}</SettingsRow>

  if (draft) return <div className="alert-rules-panel">
    {notice && <Notification kind={notice.kind}>{notice.text}</Notification>}
    <PageFormActions formId={`${id}-form`} dirty={dirty} pending={busy} onCancel={closeEditor}
      onReset={() => { setDraft({ ...initial.current }); setTestResult(null); setNotice(null) }} />
    {guard.dialog}
    <form id={`${id}-form`} ref={form} className="alert-rule-form" onSubmit={event => { event.preventDefault(); void persist() }}>
      <fieldset disabled={busy}>
        {row(t('alert.name'), Pencil, input('name', { required: true, maxLength: 100, value: draft.name,
          onChange: event => change('name', event.currentTarget.value) }), 'name')}
        {row(t('alert.kind'), Activity, <Select id={`${id}-kind`} icon={icons[draft.kind]} value={draft.kind} disabled={Boolean(draft.id)}
          onChange={event => {
            const kind = event.currentTarget.value
            setDraft(previous => ({ ...previous, kind, name: t(`alert.${kind}`), script: kind === 'custom' ? example(t('alert.exampleBody')) : '',
              seconds: kind === 'custom' ? 0 : 60 }))
            setTestResult(null)
          }}>{kinds.map(kind => <option key={kind} value={kind}>{t(`alert.${kind}`)}</option>)}</Select>, 'kind')}
        {row(t('alert.enabled'), Activity, <span className="settings-toggle-control"><input id={`${id}-enabled`} className="settings-toggle"
          type="checkbox" checked={draft.enabled} onChange={event => change('enabled', event.currentTarget.checked)} />
          <span aria-hidden="true" className="settings-toggle-track" /></span>, 'enabled')}
        {draft.kind !== 'custom' && row(t('inbox.threshold'), Gauge, input('threshold', { type: 'number', required: true, min: 0, max: 100,
          value: draft.threshold, onChange: event => change('threshold', event.currentTarget.valueAsNumber) }), 'threshold')}
        {row(t('inbox.seconds'), Clock3, input('seconds', { type: 'number', required: true, min: draft.kind === 'custom' ? 0 : 10, max: 3600,
          value: draft.seconds, onChange: event => change('seconds', event.currentTarget.valueAsNumber) }), 'seconds')}
        {row(t('inbox.cooldown'), Timer, input('cooldown', { type: 'number', required: true, min: 1, max: 1440,
          value: draft.cooldownMinutes, onChange: event => change('cooldownMinutes', event.currentTarget.valueAsNumber) }), 'cooldown')}
        {draft.kind === 'custom' && <SettingsRow label={t('alert.script')} icon={FileCode2} htmlFor={`${id}-script`} help={t('alert.scriptHint')} layout="stacked">
          <textarea id={`${id}-script`} className="alert-script-input" required maxLength={8192} value={draft.script}
            onChange={event => change('script', event.currentTarget.value)} spellCheck={false} />
        </SettingsRow>}
        <div className="alert-test-row"><Button type="button" variant="outline" onClick={test}><Activity size={17} />{t('alert.test')}</Button>
          <FieldHelp description={t('alert.testHint')} /></div>
        {testResult && <p role="status" className="alert-test-result">{t(testResult)}</p>}
      </fieldset>
    </form>
  </div>

  return <div className="alert-rules-panel">
    {notice && <Notification kind={notice.kind}>{notice.text}</Notification>}
    <div className="alert-rules-toolbar"><Button type="button" size="icon" aria-label={t('alert.add')} title={t('alert.add')} onClick={add}>
      <Plus size={18} aria-hidden="true" /></Button></div>
    <div className="alert-rules-scroll">
      {resource.state.phase === 'loading' && !resource.state.value && <p role="status">{t('status.loading')}</p>}
      {resource.state.phase === 'unavailable' && !resource.state.value && <Notification kind="error">{t('status.unavailable')}</Notification>}
      {resource.state.value && !rules.length && <p className="alert-rules-empty">{t('alert.empty')}</p>}
      <ul className="alert-rules-list">{rules.map(rule => {
        const Icon = icons[rule.kind] ?? Activity
        const name = rule.id === rule.kind && rule.name === presetNames[rule.kind] ? t(`alert.${rule.kind}`) : rule.name
        const edit = () => { initial.current = payload(rule); setDraft(payload(rule)); setTestResult(null); setNotice(null) }
        return <li className="alert-rule-card" key={rule.id}>
          <div className="alert-rule-heading"><Icon size={19} aria-hidden="true" />
            <button type="button" className="alert-rule-name" onClick={edit}>{name}</button>
            <div className="alert-rule-actions cordiss-card-actions">
              <Button type="button" variant="ghost" size="icon" aria-label={`${t('alert.edit')} · ${name}`}
                title={t('alert.edit')} onClick={edit}><Pencil size={17} /></Button>
              <ConfirmAction label={`${t('alert.delete')} · ${name}`} confirmLabel={t('alert.delete')}
                cancelLabel={t('management.cancel')} closeLabel={t('management.close')} detail={t('alert.deleteDetail')}
                triggerIcon={<Trash2 size={17} />} triggerIconOnly triggerVariant="ghost" confirmVariant="destructive" onConfirm={() => remove(rule)} />
            </div>
          </div>
          <div className="alert-rule-content">
            <span>{name !== t(`alert.${rule.kind}`) && <>{t(`alert.${rule.kind}`)} · </>}{t(rule.enabled ? 'alert.active' : 'alert.inactive')}</span>
            {rule.status === 'error' && <small role="status">{t('alert.runtimeError')}</small>}</div>
        </li>
      })}</ul>
    </div>
  </div>
}
