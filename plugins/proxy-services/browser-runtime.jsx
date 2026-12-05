import { invoke, useProxyMutation, useProxyResource } from './browser-tools.jsx'
import { Activity, ArrowSwitch, Clock, Globe, Link, Logs, Port, ProxyIcon, Rotate, Rules, Server, Settings, Users } from './icons.jsx'

const fields = ['mode', 'mixedPort', 'httpPort', 'socksPort', 'allowLan', 'ipv6', 'tun', 'logLevel']
const ports = ['mixedPort', 'httpPort', 'socksPort']
const levels = ['debug', 'info', 'warning', 'error', 'silent']
const modes = ['rule', 'global', 'direct']
const icons = { mode: ArrowSwitch, mixedPort: Port, httpPort: Server, socksPort: Link, allowLan: Users, ipv6: Globe, tun: Activity, logLevel: Logs }

function snapshot(runtime, policy) {
  const values = Object.fromEntries(fields.map(field => [field,
    ports.includes(field) && runtime[field] != null ? String(runtime[field]) : runtime[field]]))
  return { values, policy: policy ? { revision: policy.revision, enabled: policy.profile.dns.enabled,
    nameservers: policy.profile.dns.nameservers.join('\n'), unifiedDelay: policy.profile.unifiedDelay } : null }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function createRuntimePage(React, ui, { ResourceFeedback, LocalSettings }) {
  const { useEffect, useId, useRef, useState } = React
  const { Button, FieldHelp, PageFormActions, Popover, PopoverContent, PopoverTrigger, RadioButtons, Select, StatusMessage, Switch } = ui
  const useFormGuard = ui.usePageFormGuard ?? (() => ({ attempt: action => action(), dialog: null }))

  function SettingIcon({ icon: Icon, label, reset, disabled, t }) {
    const [open, setOpen] = useState(false)
    return <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><Button type="button" size="icon" variant="ghost" className="proxy-setting-icon"
        aria-label={t('settingActions', { field: label })}><Icon size={20} /></Button></PopoverTrigger>
      <PopoverContent side="right" align="start" className="proxy-services-row-menu">
        <Button type="button" variant="ghost" disabled={disabled || !reset} onClick={() => { reset?.(); setOpen(false) }}>
          <Rotate size={16} />{t('resetField')}
        </Button>
      </PopoverContent>
    </Popover>
  }

  function AgentAccess({ t, seconds }) {
    const id = useId()
    const resource = useProxyResource(React, 'agent-selection', { seconds })
    const mutation = useProxyMutation(React, error => {
      resource.refresh()
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' : 'writeFailed')
    })
    const value = resource.value
    return <>
      <ResourceFeedback resource={resource} t={t} />
      {value && <ul className="proxy-services-list">
        <li className="proxy-services-row proxy-services-item">
          <Settings size={17} />
          <div className="proxy-services-row-primary">
            <label htmlFor={id}>{t('agentProxySelection')}</label>
            <small>{t('agentProxySelectionHelp')}</small>
          </div>
          <Switch id={id} aria-label={t('agentProxySelection')} checked={value.enabled}
            disabled={!value.persistent || Boolean(resource.problem) || mutation.pending}
            onCheckedChange={enabled => void mutation.run('agent-selection-set', { enabled, expected: value.enabled }, resource.refresh)} />
        </li>
      </ul>}
      {mutation.error && <StatusMessage kind="error">{mutation.error}</StatusMessage>}
    </>
  }

  function Form({ value, policy, service, choices, select, t, refresh, stale, policyResource }) {
    const formId = useId()
    const navigation = ui.useWorkspaceNavigation?.()
    const initial = snapshot(value, policy)
    const [baseline, setBaseline] = useState(initial)
    const [draft, setDraft] = useState(initial)
    const [uncertain, setUncertain] = useState(false)
    const [notice, setNotice] = useState(false)
    const awaiting = useRef(null)
    const dirty = !same(draft, baseline)
    const mutation = useProxyMutation(React, error => {
      refresh(); policyResource.refresh()
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' :
        error.code === 'invalid_input' || error.status === 400 ? 'invalidInput' : 'writeFailed')
    })
    const incoming = snapshot(value, policy)
    const incomingKey = JSON.stringify(incoming)
    const baselineKey = JSON.stringify(baseline)
    useEffect(() => {
      if (awaiting.current) {
        if (incomingKey !== awaiting.current) return
        awaiting.current = null
      }
      if (!dirty && !mutation.pending && incomingKey !== baselineKey) {
        setBaseline(incoming); setDraft(incoming); setUncertain(false)
      }
    }, [incomingKey, baselineKey, dirty, mutation.pending])
    const conflict = !awaiting.current && dirty && incomingKey !== baselineKey
    const nameservers = draft.policy?.nameservers.split(/\s+/).map(server => server.trim()).filter(Boolean) ?? []
    const validPorts = ports.every(field => draft.values[field] == null || /^\d+$/.test(draft.values[field]) &&
      Number(draft.values[field]) <= 65535 && (!service.owned || Number(draft.values[field]) === 0 || Number(draft.values[field]) >= 1024))
    const validPolicy = !draft.policy || nameservers.length <= 8 && (!draft.policy.enabled || nameservers.length > 0)
    const unavailable = stale || Boolean(policyResource.problem) || mutation.pending || uncertain
    const canSave = dirty && validPorts && validPolicy && !conflict && !unavailable && value.manageable
    const guard = useFormGuard({ dirty, pending: mutation.pending, onSave: save })
    function updateValue(field, next) { setDraft(previous => ({ ...previous, values: { ...previous.values, [field]: next } })); mutation.clearError(); setNotice(false) }
    function updatePolicy(values) { setDraft(previous => ({ ...previous, policy: { ...previous.policy, ...values } })); mutation.clearError(); setNotice(false) }
    async function save() {
      if (!canSave) return false
      const changes = fields.filter(field => !same(draft.values[field], baseline.values[field])).map(field => ({
        field, expected: ports.includes(field) ? Number(baseline.values[field]) : baseline.values[field],
        value: ports.includes(field) ? Number(draft.values[field]) : draft.values[field],
      }))
      const policyChanged = draft.policy && !same(draft.policy, baseline.policy)
      let confirmed = false
      const ok = await mutation.run(async signal => {
        await invoke('runtime-save', { service: service.id, expectedRevision: draft.policy?.revision ?? null,
          policy: policyChanged ? { enabled: draft.policy.enabled, nameservers, unifiedDelay: draft.policy.unifiedDelay } : null,
          changes }, signal)
        try {
          const [runtime, nextPolicy] = await Promise.all([
            invoke('runtime', { service: service.id }, signal),
            draft.policy ? invoke('managed-profile', { service: service.id }, signal) : Promise.resolve(null),
          ])
          return { runtime, policy: nextPolicy }
        } catch { return { uncertain: true } }
      }, null, result => {
        refresh(); policyResource.refresh()
        if (result.uncertain) { setUncertain(true); return }
        const next = snapshot(result.runtime, result.policy)
        awaiting.current = JSON.stringify(next)
        setBaseline(next); setDraft(next); setNotice(true); confirmed = true
      })
      return ok && confirmed
    }
    function rebase() { awaiting.current = null; setBaseline(incoming); setDraft(incoming); setUncertain(false); setNotice(false); mutation.clearError() }
    const disabled = unavailable || !value.manageable
    const row = (field, Icon, label, control, reset, full = false, help, info) => <div className="proxy-runtime-row" data-full={full || undefined} key={field}>
      <SettingIcon icon={Icon} label={label} reset={reset} disabled={disabled} t={t} />
      <span className="proxy-runtime-label"><label htmlFor={formId + '-' + field}>{label}</label>{info && FieldHelp && <FieldHelp description={info} />}</span>
      <div className="proxy-runtime-control">{control}</div>
      {help && <small className="proxy-runtime-help">{help}</small>}
    </div>
    const switchFor = (field, checked, onChange, locked = false) => <Switch id={formId + '-' + field} checked={Boolean(checked)}
      disabled={disabled || locked} onCheckedChange={onChange} aria-label={t(field)} />
    const defaultFor = field => value.defaults?.[field]
    const resetValue = field => defaultFor(field) == null ? null : () => updateValue(field,
      ports.includes(field) ? String(defaultFor(field)) : defaultFor(field))
    return <>
      {PageFormActions && <PageFormActions formId={formId} dirty={dirty} pending={mutation.pending} saveDisabled={!canSave}
        onCancel={rebase} onReset={() => { setDraft(baseline); setNotice(false); mutation.clearError() }} />}
      {guard.dialog}
      <form id={formId} className="proxy-services-form proxy-runtime-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <div className="proxy-runtime-grid">
          {row('source', ProxyIcon, t('source'), <Select id={formId + '-source'} value={service.id} disabled={mutation.pending}
            onValueChange={next => guard.attempt(() => select(next))}>
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </Select>, null, true)}
          {value.mode != null && row('mode', icons.mode, t(service.owned ? 'serverMode' : 'mode'), <RadioButtons id={formId + '-mode'} aria-label={t(service.owned ? 'serverMode' : 'mode')}
            value={draft.values.mode} disabled={disabled || !modes.includes(value.mode)}
            options={modes.map(mode => ({ value: mode, label: t(mode) }))} onValueChange={next => updateValue('mode', next)} />, resetValue('mode'), false, undefined, service.owned ? t('modeHelp') : undefined)}
          {service.owned && row('routingRules', Rules, t('routingRules'), <Button type="button" variant="outline" disabled={mutation.pending}
            onClick={() => guard.attempt(() => {
              const target = '/app/plugins/proxy-services/rules?proxy-policy-editor=1'
              if (navigation) navigation.navigate(target); else window.location.assign(target)
            })}>{t('editRoutingRules')}</Button>, null, false, undefined, t('routingRulesHelp'))}
          {draft.policy && row('dnsOverride', Globe, t('dnsOverride'), switchFor('dnsOverride', draft.policy.enabled,
            next => updatePolicy({ enabled: next })), () => updatePolicy({ enabled: false }))}
          {draft.policy && row('unifiedDelay', Clock, t('unifiedDelay'), switchFor('unifiedDelay', draft.policy.unifiedDelay,
            next => updatePolicy({ unifiedDelay: next })), () => updatePolicy({ unifiedDelay: false }))}
          {draft.policy?.enabled && row('dnsServers', Server, t('dnsServers'), <textarea id={formId + '-dnsServers'} rows={3}
            maxLength={808} spellCheck={false} disabled={disabled} value={draft.policy.nameservers}
            onChange={event => updatePolicy({ nameservers: event.currentTarget.value })} />, () => updatePolicy({ nameservers: '' }), true, t('dnsServersHint'))}
          {fields.filter(field => field !== 'mode' && value[field] != null && (field !== 'tun' || service.localPlatform)).map(field => {
            const locked = (service.lockedSettings ?? []).includes(field)
            let control
            if (ports.includes(field)) control = <input id={formId + '-' + field} type="number" min="0" max="65535" inputMode="numeric"
              value={draft.values[field]} disabled={disabled || locked} onChange={event => updateValue(field, event.currentTarget.value)} />
            else if (field === 'logLevel') control = <Select id={formId + '-' + field} value={draft.values[field]} disabled={disabled || locked}
              onValueChange={next => updateValue(field, next)}>{levels.map(level => <option key={level} value={level}>{t('log' + level[0].toUpperCase() + level.slice(1))}</option>)}</Select>
            else control = switchFor(field, draft.values[field], next => updateValue(field, next), locked)
            return row(field, icons[field] ?? Settings, t(field), control, locked ? null : resetValue(field), false,
              field === 'tun' && locked ? t('tunUnsupported') : undefined)
          })}
        </div>
        {!validPorts || !validPolicy ? <StatusMessage kind="error">{t('invalidInput')}</StatusMessage> : null}
        {(mutation.error || conflict || uncertain) && <StatusMessage kind="error">{uncertain ? t('saveUncertain') : conflict ? t('changed') : mutation.error}</StatusMessage>}
        {notice && <StatusMessage kind="info">{t('settingsSaved')}</StatusMessage>}
      </form>
    </>
  }

  return function RuntimePage({ value, service, choices, select, t, seconds, refresh, stale }) {
    const needPolicy = service.owned && service.manageable
    const policyResource = useProxyResource(React, 'managed-profile', { service: service.id, seconds, enabled: needPolicy })
    return <>
      {needPolicy && <ResourceFeedback resource={policyResource} t={t} />}
      {(!needPolicy || policyResource.value) && <Form value={value} policy={policyResource.value} service={service} choices={choices}
        select={select} t={t} refresh={refresh} stale={stale} policyResource={policyResource} />}
      {service.manageable && <AgentAccess t={t} seconds={seconds} />}
      {service.owned && service.manageable && service.localPlatform && <LocalSettings service={service.id} seconds={seconds} t={t} />}
    </>
  }
}
