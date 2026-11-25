import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Activity, Bell, Hash, KeyRound, Mail, Save, Server, UserRound } from 'lucide-react'
import { Button, PageFormActions, Tabs, TabsContent, TabsList, TabsTrigger, usePageFormGuard } from '../shared-ui.jsx'
import { useWorkspaceRouteNavigation } from '../use-workspace-navigation.js'
import { requestSystem } from '../platform-client.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import { useTranslation } from '../i18n.js'
import { Notification } from './Notification.jsx'
import { SettingsRow } from './SettingsRow.jsx'
import './notification-settings.css'
import AlertRulesPanel from './AlertRulesPanel.jsx'

const initialSmtp = { enabled: false, host: '', port: 587, secure: false, from: '', username: '', password: '' }

function Toggle({ id, checked, onChange }) {
  return <span className="settings-toggle-control">
    <input id={id} className="settings-toggle" type="checkbox" checked={checked} onChange={onChange} />
    <span aria-hidden="true" className="settings-toggle-track" />
  </span>
}

export default function NotificationSettingsPage({ canManage, canManageAlerts }) {
  const { t } = useTranslation()
  const navigation = useWorkspaceRouteNavigation()
  const ids = useId()
  const [preferences, setPreferences] = useState(null)
  const [smtp, setSmtp] = useState(null)
  const [tab, setTab] = useState('personal')
  const [alertEditing, setAlertEditing] = useState(false)
  const [saving, setSaving] = useState('')
  const [notice, setNotice] = useState(null)
  const personalDirty = useRef(false)
  const smtpDirty = useRef(false)
  const personalInitial = useRef(null)
  const smtpInitial = useRef(null)
  const personalGeneration = useRef(0)
  const systemGeneration = useRef(0)
  const readPersonal = useCallback(async signal => {
    const generation = personalGeneration.current
    return { generation, value: await requestSystem('inbox/preferences', { signal }) }
  }, [])
  const readSystem = useCallback(async signal => {
    const generation = systemGeneration.current
    return { generation, value: await requestSystem('inbox/mail', { signal }) }
  }, [])
  const personal = useRevalidatedResource(readPersonal, 30_000, { keepLastValue: true })
  const system = useRevalidatedResource(canManage ? readSystem : null, 30_000, { keepLastValue: true })

  useEffect(() => {
    const snapshot = personal.state.value
    if (personal.state.phase === 'unavailable' && !snapshot) {
      personalDirty.current = false
      setPreferences(null)
      return
    }
    if (!snapshot || snapshot.generation < personalGeneration.current || personalDirty.current) return
    personalInitial.current = { ...snapshot.value }
    setPreferences(snapshot.value)
  }, [personal.state.phase, personal.state.value])
  useEffect(() => {
    const snapshot = system.state.value
    if (!canManage || system.state.phase === 'unavailable' && !snapshot) {
      smtpDirty.current = false
      setSmtp(null)
      return
    }
    if (!snapshot || snapshot.generation < systemGeneration.current) return
    const value = snapshot.value
    if (!smtpDirty.current) { smtpInitial.current = { ...initialSmtp, ...value.smtp, password: '' }; setSmtp(smtpInitial.current) }
  }, [canManage, system.state.phase, system.state.value])
  useEffect(() => { if (!canManage) setTab('personal') }, [canManage])
  useEffect(() => { if (!canManageAlerts && tab === 'alerts') setTab('personal') }, [canManageAlerts, tab])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(timer)
  }, [notice])

  const personalField = (name, value) => {
    personalDirty.current = true
    setPreferences(previous => ({ ...previous, [name]: value }))
  }
  const smtpField = (name, value) => {
    smtpDirty.current = true
    setSmtp(previous => ({ ...previous, [name]: value }))
  }
  async function savePersonal(event) {
    event?.preventDefault()
    if (!preferences || saving || !document.getElementById(`${ids}-personal`)?.reportValidity()) return false
    setSaving('personal'); setNotice(null)
    try {
      const saved = await requestSystem('inbox/preferences', { method: 'POST',
        input: { email: preferences.email, enabled: preferences.enabled } })
      personalGeneration.current += 1
      personalDirty.current = false
      personalInitial.current = { ...preferences, ...saved }
      setPreferences(personalInitial.current)
      personal.refresh()
      setNotice({ kind: 'info', text: t('pluginManager.configurationSaved') })
      return true
    } catch { setNotice({ kind: 'error', text: t('status.unavailable') }); return false } finally { setSaving('') }
  }
  async function saveSystem(event) {
    event?.preventDefault()
    if (!smtp || saving || !document.getElementById(`${ids}-smtp`)?.reportValidity()) return false
    setSaving('smtp'); setNotice(null)
    try {
      const { enabled, host, port, secure, username, from, password } = smtp
      const input = { smtp: { enabled, host, port, secure, username, from, ...(password && { password }) } }
      const saved = await requestSystem('inbox/mail', { method: 'POST', input })
      systemGeneration.current += 1
      smtpDirty.current = false
      smtpInitial.current = { ...initialSmtp, ...saved.smtp, password: '' }
      setSmtp(smtpInitial.current)
      system.refresh(); personal.refresh()
      setNotice({ kind: 'info', text: t('pluginManager.configurationSaved') })
      return true
    } catch { setNotice({ kind: 'error', text: t('status.unavailable') }); return false } finally { setSaving('') }
  }
  const dirty = tab === 'smtp' ? smtpDirty.current : tab === 'personal' && personalDirty.current
  const guard = usePageFormGuard({ dirty, pending: Boolean(saving), onSave: tab === 'smtp' ? saveSystem : savePersonal })
  function reset() {
    if (tab === 'smtp' && smtpInitial.current) { smtpDirty.current = false; setSmtp({ ...smtpInitial.current }) }
    if (tab === 'personal' && personalInitial.current) { personalDirty.current = false; setPreferences({ ...personalInitial.current }) }
    setNotice(null)
  }
  const input = (name, props) => <input className="notification-settings-input" id={`${ids}-${name}`} {...props} />
  const row = (name, icon, control) => <SettingsRow label={t(`inbox.${name}`)} icon={icon} htmlFor={`${ids}-${name}`} stackOnNarrow>
    {control}
  </SettingsRow>
  const toggle = (name, value, update) => <Toggle id={`${ids}-${name}`} checked={value}
    onChange={event => update(event.currentTarget.checked)} />
  const numeric = (name, value, min, max, update) => input(name, { type: 'number', required: true, min, max, value,
    onChange: event => update(event.currentTarget.valueAsNumber) })

  return <div className="settings-panel notification-settings">
    {notice && <Notification kind={notice.kind}>{notice.text}</Notification>}
    {(tab === 'personal' && preferences || tab === 'smtp' && smtp) && <PageFormActions formId={`${ids}-${tab}`}
      dirty={Boolean(dirty)} pending={Boolean(saving)} onReset={reset}
      onCancel={() => guard.attempt(() => navigation?.navigate('/settings'))} />}
    {guard.dialog}
    <Tabs className="notification-settings-tabs" value={tab} onValueChange={value => guard.attempt(() => setTab(value))}>
      {canManage && !alertEditing && <TabsList variant="line" aria-label={t('inbox.settings')}>
        <TabsTrigger value="personal" icon={UserRound}>{t('inbox.personal')}</TabsTrigger>
        <TabsTrigger value="smtp" icon={Mail}>{t('inbox.smtp')}</TabsTrigger>
        {canManageAlerts && <TabsTrigger value="alerts" icon={Activity}>{t('alert.rules')}</TabsTrigger>}
      </TabsList>}
      <TabsContent value="personal">
        {personal.state.phase === 'unavailable' && !preferences && <Notification kind="error">{t('status.unavailable')}</Notification>}
        {preferences && <form id={`${ids}-personal`} aria-label={t('inbox.personal')} onSubmit={savePersonal}>
      <fieldset disabled={Boolean(saving)}>
        {row('email', Mail, input('email', { type: 'email', maxLength: 254, required: preferences.enabled,
          value: preferences.email, onChange: event => personalField('email', event.currentTarget.value) }))}
        {row('emailEnabled', Bell, toggle('emailEnabled', preferences.enabled, value => personalField('enabled', value)))}
        {preferences.enabled && !preferences.mailReady && <p className="notification-settings-hint">{t('inbox.mailNotConfigured')}</p>}
      </fieldset>
        </form>}
      </TabsContent>
      {canManage && <TabsContent value="smtp">
        {system.state.phase === 'unavailable' && !smtp && <Notification kind="error">{t('status.unavailable')}</Notification>}
        {smtp && <form id={`${ids}-smtp`} aria-label={t('inbox.smtp')} onSubmit={saveSystem}>
      <fieldset disabled={Boolean(saving)}>
        {row('smtpEnabled', Mail, toggle('smtpEnabled', smtp.enabled, value => smtpField('enabled', value)))}
        {row('host', Server, input('host', { required: smtp.enabled, value: smtp.host,
          onChange: event => smtpField('host', event.currentTarget.value) }))}
        {row('port', Hash, numeric('port', smtp.port, 1, 65535, value => smtpField('port', value)))}
        {row('secure', KeyRound, toggle('secure', smtp.secure, value => smtpField('secure', value)))}
        {row('from', Mail, input('from', { type: 'email', required: smtp.enabled, value: smtp.from,
          onChange: event => smtpField('from', event.currentTarget.value) }))}
        {row('username', UserRound, input('username', { required: smtp.enabled, autoComplete: 'off', value: smtp.username,
          onChange: event => smtpField('username', event.currentTarget.value) }))}
        {row('password', KeyRound, input('password', { type: 'password', autoComplete: 'new-password',
          required: smtp.enabled && !smtp.hasPassword, value: smtp.password, placeholder: smtp.hasPassword ? t('inbox.passwordUnchanged') : '',
          onChange: event => smtpField('password', event.currentTarget.value) }))}
      </fieldset>
        </form>}
      </TabsContent>}
      {canManageAlerts && <TabsContent value="alerts"><AlertRulesPanel onEditingChange={setAlertEditing} /></TabsContent>}
    </Tabs>
  </div>
}
