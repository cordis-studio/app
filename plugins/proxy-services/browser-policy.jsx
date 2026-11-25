import { useProxyMutation } from './browser-tools.jsx'
import { Download, Plus, Remove, Rules, Upload } from './icons.jsx'

const kinds = ['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'IP-CIDR6', 'GEOIP']
const targets = ['proxy', 'direct', 'reject']
const pageSize = 25
const maxRules = 1024

export function createPolicyEditor(React, ui, { useBreadcrumbs, useNavigation }) {
  const { useId, useState } = React
  const { Button, FieldHelp, PageFormActions, RadioButtons, Select, StatusMessage, Switch } = ui
  const useFormGuard = ui.usePageFormGuard ?? (() => ({ attempt: action => action(), dialog: null }))

  return function PolicyEditor({ resource, service, t, onClose, refresh }) {
    const current = resource.value
    const [initial, setInitial] = useState(() => ({ revision: current.revision,
      rules: (current.profile.rules ?? []).map(rule => ({ ...rule })), fallback: current.profile.fallback ?? 'proxy' }))
    const [draft, setDraft] = useState(initial)
    const [saved, setSaved] = useState(false)
    const [page, setPage] = useState(0)
    const formId = useId()
    const navigation = useNavigation()
    const mutation = useProxyMutation(React, error => {
      resource.refresh(); refresh()
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' :
        error.code === 'invalid_input' || error.status === 400 ? 'invalidInput' : 'writeFailed')
    })
    const conflict = current.revision > initial.revision
    const dirty = JSON.stringify(draft.rules) !== JSON.stringify(initial.rules) || draft.fallback !== initial.fallback
    const valid = draft.rules.length <= maxRules && draft.rules.every(rule => kinds.includes(rule.kind) && targets.includes(rule.target) &&
      typeof rule.value === 'string' && rule.value.trim() && rule.value.length <= 253)
    const pageCount = Math.max(1, Math.ceil(draft.rules.length / pageSize))
    const currentPage = Math.min(page, pageCount - 1)
    const guard = useFormGuard({ dirty, pending: mutation.pending, onSave: save })
    const close = () => guard.attempt(onClose)
    useBreadcrumbs([{ label: t('editRoutingRules'), icon: Rules }], {
      back: { label: t('backRules'), onActivate: close }, root: { onActivate: close },
    })
    function update(index, patch) {
      setDraft(previous => ({ ...previous, rules: previous.rules.map((rule, at) => at === index ? { ...rule, ...patch } : rule) }))
      setSaved(false); mutation.clearError()
    }
    function move(index, delta) {
      setDraft(previous => {
        const rules = [...previous.rules], destination = index + delta
        if (destination < 0 || destination >= rules.length) return previous
        ;[rules[index], rules[destination]] = [rules[destination], rules[index]]
        return { ...previous, rules }
      })
      setSaved(false); mutation.clearError()
    }
    async function save() {
      if (!dirty || !valid || conflict || resource.problem || mutation.pending) return false
      const rules = draft.rules.map(rule => ({ ...rule, value: rule.value.trim() }))
      return mutation.run('managed-profile-save', { service, expectedRevision: initial.revision,
        profile: { ...current.profile, groups: current.profile.groups ?? [], rules, fallback: draft.fallback } }, outcome => {
        const next = { revision: outcome.revision, rules, fallback: draft.fallback }
        setInitial(next); setDraft(next); setSaved(true); resource.refresh(); refresh()
      })
    }
    return <div className="proxy-policy-editor">
      {PageFormActions && <PageFormActions formId={formId} dirty={dirty} pending={mutation.pending}
        saveDisabled={!dirty || !valid || conflict || Boolean(resource.problem)} onCancel={close}
        onReset={() => { setDraft(initial); setSaved(false); mutation.clearError() }} />}
      {guard.dialog}
      <form id={formId} className="proxy-services-form proxy-policy-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <div className="proxy-policy-heading"><strong>{t('routingRules')}</strong>{FieldHelp && <FieldHelp description={t('routingRulesHelp')} />}</div>
        {pageCount > 1 && <div className="proxy-policy-pagination"><Button type="button" variant="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t('rulePreviousPage')}</Button>
          <span>{t('rulePage', { current: currentPage + 1, total: pageCount })}</span>
          <Button type="button" variant="ghost" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>{t('ruleNextPage')}</Button></div>}
        {draft.rules.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((rule, offset) => {
          const index = currentPage * pageSize + offset
          return <div className="proxy-policy-row" key={index}>
          <div className="proxy-policy-row-heading"><strong>{t('ruleNumber', { number: index + 1 })}</strong>
            <div className="proxy-policy-row-actions">
              <Button type="button" variant="ghost" size="icon" aria-label={t('moveRuleUp')} title={t('moveRuleUp')} disabled={mutation.pending || index === 0} onClick={() => move(index, -1)}><Upload size={17} /></Button>
              <Button type="button" variant="ghost" size="icon" aria-label={t('moveRuleDown')} title={t('moveRuleDown')} disabled={mutation.pending || index === draft.rules.length - 1} onClick={() => move(index, 1)}><Download size={17} /></Button>
              <Button type="button" variant="ghost" size="icon" aria-label={t('removeRule')} title={t('removeRule')} disabled={mutation.pending}
                onClick={() => { setDraft(previous => ({ ...previous, rules: previous.rules.filter((_, at) => at !== index) })); setSaved(false) }}><Remove size={17} /></Button>
            </div>
          </div>
          <div className="proxy-policy-fields">
            <label><span>{t('ruleMatchType')}</span><Select value={rule.kind} icon={Rules} disabled={mutation.pending}
              onValueChange={kind => update(index, { kind, noResolve: undefined })}>{kinds.map(kind => <option key={kind} value={kind}>{t('ruleKind' + kind)}</option>)}</Select></label>
            <label><span>{t('ruleMatchValue')}</span><input required maxLength={253} spellCheck={false} value={rule.value}
              placeholder={rule.kind === 'GEOIP' ? 'CN' : rule.kind.startsWith('IP-') ? rule.kind === 'IP-CIDR' ? '192.0.2.0/24' : '2001:db8::/32' : 'example.com'}
              disabled={mutation.pending} onChange={event => update(index, { value: event.currentTarget.value })} /></label>
            <div className="proxy-policy-target"><span>{t('ruleAction')}</span><RadioButtons value={rule.target} aria-label={t('ruleAction')}
              disabled={mutation.pending} options={targets.map(target => ({ value: target, label: t('ruleAction' + target) }))}
              onValueChange={target => update(index, { target })} /></div>
            {['IP-CIDR', 'IP-CIDR6', 'GEOIP'].includes(rule.kind) && <label className="proxy-policy-no-resolve"><span>{t('ruleNoResolve')}{FieldHelp && <FieldHelp description={t('ruleNoResolveHint')} />}</span>
              <Switch checked={Boolean(rule.noResolve)} disabled={mutation.pending} onCheckedChange={value => update(index, { noResolve: value || undefined })} aria-label={t('ruleNoResolve')} /></label>}
          </div>
        </div>})}
        <Button type="button" variant="outline" className="proxy-policy-add" disabled={mutation.pending || draft.rules.length >= maxRules}
          onClick={() => { setPage(Math.floor(draft.rules.length / pageSize)); setDraft(previous => ({ ...previous, rules: [...previous.rules, { kind: 'DOMAIN-SUFFIX', value: '', target: 'proxy' }] })); setSaved(false) }}>
          <Plus size={17} />{t('addRoutingRule')}</Button>
        <div className="proxy-policy-fallback"><span>{t('fallbackAction')}{FieldHelp && <FieldHelp description={t('fallbackHelp')} />}</span>
          <RadioButtons value={draft.fallback} aria-label={t('fallbackAction')} disabled={mutation.pending}
            options={targets.map(target => ({ value: target, label: t('ruleAction' + target) }))}
            onValueChange={fallback => { setDraft(previous => ({ ...previous, fallback })); setSaved(false); mutation.clearError() }} />
        </div>
        {(mutation.error || conflict) && <StatusMessage kind="error">{conflict ? t('changed') : mutation.error}</StatusMessage>}
        {saved && <StatusMessage kind="info">{t('saved')}</StatusMessage>}
      </form>
    </div>
  }
}
