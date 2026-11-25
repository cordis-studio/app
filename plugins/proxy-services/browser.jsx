import './style.css'
import { createManagedProxyPanels } from './browser-managed.jsx'
import { createRuntimePage } from './browser-runtime.jsx'
import { createNodePage } from './browser-nodes.jsx'
import { createPolicyEditor } from './browser-policy.jsx'
import { invoke, useProxyResource, useProxyMutation, useFeedback, matches, formatDate } from './browser-tools.jsx'
import { createProxyView } from './browser-view.jsx'
import { ProxyIcon, Layers, Server, Activity, Rules, Logs, Settings, ChevronDown, ArrowSwitch, Stop, Pause, Play, Filter, Remove, Clock, Save, Rotate, SortName, SortDelay, Download, Upload, Pencil } from './icons.jsx'

export { ProxyIcon } from './icons.jsx'
export { proxyServicesMessages } from './browser-messages.js'

const modes = ['rule', 'global', 'direct']
const knownLogLevels = { debug: 'logDebug', info: 'logInfo', warning: 'logWarning', error: 'logError', silent: 'logSilent' }
const runtimeFields = ['mixedPort', 'httpPort', 'socksPort', 'allowLan', 'ipv6', 'tun', 'logLevel']

function bytes(value, locale) {
  if (!Number.isFinite(value) || value < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const unit = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024))))
  return (value / 1024 ** unit).toLocaleString(locale, { maximumFractionDigits: 1 }) + ' ' + units[unit]
}

function runtimeValue(key, value, t) {
  if (value == null) return '—'
  if (key === 'logLevel') return t(knownLogLevels[value] ?? 'unknown')
  if (typeof value === 'boolean') return t(value ? 'enabled' : 'disabled')
  if (value === 0) return t('off')
  return value
}

function connectionTarget(conn, t) {
  const host = conn.destination
  if (!host) return t('unknown')
  if (!conn.port) return host
  return (host.includes(':') ? '[' + host + ']' : host) + ':' + conn.port
}

// Managed runtime names carry a stable internal suffix that users do not need to read.
function displayNodeName(name) {
  return typeof name === 'string' ? name.replace(/ \[(?:n-[a-f0-9]{32}|pg-[a-f0-9]{24}|a-[a-f0-9]{24})\]$/, '') : name
}

export function createProxyServicesPage({ React, ui, useTranslation, SelectionContext }) {
  const { useState, useId, useEffect, useRef, useContext } = React
  const { Button, ConfirmAction, Select, StatusMessage } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const HeaderSearch = ui.ToolbarSearch
  const useNavigation = ui.useWorkspaceNavigation ?? (() => null)
  const useBreadcrumbs = ui.useWorkspaceBreadcrumbs ?? (() => false)
  const Selection = SelectionContext ?? React.createContext(null)
  const { Empty, SearchField, Feedback, ResourceFeedback } = createProxyView(ui)
  const { Chains, LocalSettings } = createManagedProxyPanels(React, ui)
  const RuntimePage = createRuntimePage(React, ui, { ResourceFeedback, LocalSettings })
  const PolicyEditor = createPolicyEditor(React, ui, { useBreadcrumbs, useNavigation })

  function useDetailSelection(key, items, getId, getLabel, Icon, backLabel) {
    const navigation = useNavigation()
    const [fallbackSearch, setFallbackSearch] = useState(() => window.location.search)
    useEffect(() => {
      if (navigation) return
      const sync = () => setFallbackSearch(window.location.search)
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [Boolean(navigation)])
    const selectedId = new URLSearchParams(navigation?.search ?? fallbackSearch).get(key)
    const selected = items.find(item => String(getId(item)) === selectedId)
    function href(id) {
      const url = new URL(window.location.href)
      if (id == null) url.searchParams.delete(key)
      else url.searchParams.set(key, String(id))
      return url.pathname + url.search + url.hash
    }
    function open(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault()
      const target = href(id)
      if (navigation) navigation.navigate(target)
      else { window.history.pushState(window.history.state, '', target); setFallbackSearch(window.location.search) }
    }
    useBreadcrumbs(selectedId ? [{ label: selected ? getLabel(selected) : selectedId, icon: Icon }] : [], {
      back: selectedId ? { label: backLabel, href: href(null), onActivate: event => open(event, null) } : undefined,
    })
    return { selectedId, selected, href, open }
  }

  function ProxyGroupDetail({ group, service, t, onUpdate, readFailed, action }) {
    const [requested, setRequested] = useState(null)
    const [notice, notify] = useFeedback(React)
    const mutation = useProxyMutation(React, error => {
      onUpdate()
      return t(error.code === 'engine_conflict' ? 'changed' : 'selectionFailed')
    })
    const fieldId = useId()
    const changed = requested && requested.expectedCurrent !== group.current
    const node = !changed && group.members.includes(requested?.node) ? requested.node :
      group.members.includes(group.current) ? group.current : ''
    const canSwitch = group.switchable && !readFailed && node && node !== group.current

    return <div className="proxy-services-group-detail">
      {action && <PageToolbar align="end">{action}</PageToolbar>}
      <dl className="proxy-group-properties"><div><dt><Layers size={17} aria-hidden="true" />{t('groups')}</dt>
        <dd>{t('kind' + group.type)}</dd></div><div><dt><Server size={17} aria-hidden="true" />{t('current')}</dt>
        <dd>{displayNodeName(group.current) ?? t('missing')}</dd></div></dl>
        <div className="proxy-services-group-body">
          {group.switchable && <div className="proxy-services-controls">
            <label htmlFor={fieldId} className="sr-only">{t('select')} {group.name}</label>
            <Select id={fieldId} icon={Server} value={node} disabled={readFailed || mutation.pending}
              onValueChange={value => { setRequested({ node: value, expectedCurrent: group.current }); mutation.clearError() }}>
              {!node && <option value="" disabled>{t('select')}</option>}
              {group.members.map(member => <option key={member} value={member}>{member}</option>)}
            </Select>
            {canSwitch ? <ConfirmAction label={t('switch')} confirmLabel={t('confirm')} cancelLabel={t('cancel')} closeLabel={t('close')}
              triggerIcon={<ArrowSwitch size={16} />} detail={t('confirmDetail', { group: group.name, node })}
              error={mutation.error} pending={mutation.pending} triggerVariant="outline"
              onConfirm={() => canSwitch && mutation.run('select', { service, group: group.name, node, expectedCurrent: group.current },
                outcome => {
                  setRequested(null)
                  notify(t('switched', { group: outcome.group, node: outcome.current }))
                  onUpdate()
                })} /> : <Button type="button" variant="outline" disabled><ArrowSwitch size={16} />{t('switch')}</Button>}
          </div>}
          {changed && <StatusMessage kind="info">{t('changed')}</StatusMessage>}
          <ul className="proxy-services-members">
            {group.members.map(member => <li key={member} data-current={group.current === member}>{displayNodeName(member)}</li>)}
          </ul>
        </div>
      <Feedback notice={notice} />
    </div>
  }

  function GroupList({ status, service, t, addControl, groupActions }) {
    const [query, setQuery] = useState('')
    const navigation = useNavigation()
    const [fallbackSearch, setFallbackSearch] = useState(() => window.location.search)
    useEffect(() => {
      if (navigation) return
      const sync = () => setFallbackSearch(window.location.search)
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [Boolean(navigation)])
    const groups = status.value?.groups ?? []
    const selectedId = new URLSearchParams(navigation?.search ?? fallbackSearch).get('proxy-group')
    const selected = groups.find(group => group.name === selectedId)
    const displayName = selectedId?.replace(/ \[pg-[a-f0-9]{24}\]$/, '')
    function groupUrl(id) {
      const url = new URL(window.location.href)
      if (id) url.searchParams.set('proxy-group', id)
      else url.searchParams.delete('proxy-group')
      return url.pathname + url.search + url.hash
    }
    function openGroup(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault()
      const href = groupUrl(id)
      if (navigation) navigation.navigate(href)
      else { window.history.pushState(window.history.state, '', href); setFallbackSearch(window.location.search) }
    }
    useBreadcrumbs(selectedId ? [{ label: displayName, icon: Layers }] : [], {
      back: selectedId ? { label: t('backGroups'), href: groupUrl(null), onActivate: event => openGroup(event, null) } : undefined,
    })
    const visible = groups.filter(group => matches(query, group.name, group.current, ...group.members))
    if (!status.value) return null
    if (selectedId) return selected ? <ProxyGroupDetail group={selected} service={service} t={t}
      action={groupActions?.(selected, { header: true })} onUpdate={status.refresh} readFailed={Boolean(status.problem)} />
      : <Empty icon={Layers}>{t('noGroups')}</Empty>
    return <>
      {(groups.length > 0 || addControl) && <PageToolbar className="proxy-services-toolbar">
        {HeaderSearch ? <HeaderSearch label={t('searchGroups')} value={query} onChange={setQuery} /> :
          <SearchField label={t('searchGroups')} value={query} onChange={setQuery} />}
        {addControl}
      </PageToolbar>}
      {status.value.truncated && <StatusMessage kind="info">{t('limited')}</StatusMessage>}
      {visible.length ? <ul className="proxy-services-list proxy-services-group-cards">
        {visible.map(group => <li className="proxy-services-item proxy-services-group-card" key={group.name}
          data-has-actions={Boolean(groupActions?.(group)) || undefined}>
          <a className="proxy-group-card-link" href={groupUrl(group.name)} onClick={event => openGroup(event, group.name)}
            aria-label={t('viewGroup', { name: displayNodeName(group.name) })}>
            <span className="proxy-services-group-heading"><Layers size={18} aria-hidden="true" /><strong>{displayNodeName(group.name)}</strong></span>
            <span className="proxy-services-group-type">{t('kind' + group.type)} · {t('current')} {displayNodeName(group.current) ?? t('missing')}</span>
          </a>{groupActions?.(group)}
        </li>)}
      </ul> : <Empty icon={Layers}>{t(groups.length ? 'noMatches' : 'noGroups')}</Empty>}
    </>
  }

  function ConnectionRow({ conn, manageable, service, t, locale, refresh, rates, detail, href, open }) {
    const [notice, notify] = useFeedback(React)
    const mutation = useProxyMutation(React, error => {
      if (error.status === 404 || error.status === 409) refresh()
      return t(error.status === 403 ? 'noAccess' : 'writeFailed')
    })
    const disconnect = manageable && <ConfirmAction label={t('disconnect')} confirmLabel={t('disconnect')} cancelLabel={t('cancel')} closeLabel={t('close')}
      triggerIcon={<Stop size={17} />} triggerIconOnly triggerVariant="ghost" confirmVariant="destructive"
      detail={t('disconnectDetail')} error={mutation.error} pending={mutation.pending}
      onConfirm={() => mutation.run('disconnect', { service, id: conn.id }, () => { notify(t('disconnected')); refresh() })} />
    if (detail) return <div className="proxy-services-group-detail">
      {disconnect && <PageToolbar align="end">{disconnect}</PageToolbar>}
      <dl className="proxy-group-properties">
        <div><dt><Activity size={17} aria-hidden="true" />{t('connectionNetwork')}</dt><dd>{conn.network?.toUpperCase() ?? '—'}</dd></div>
        <div><dt><Rules size={17} aria-hidden="true" />{t('connectionRule')}</dt><dd>{conn.rule ?? '—'}</dd></div>
        <div><dt><Layers size={17} aria-hidden="true" />{t('connectionChain')}</dt><dd>{conn.chains?.join(' · ') || '—'}</dd></div>
        <div><dt>{t('download')}</dt><dd>{bytes(conn.download, locale)}</dd></div>
        <div><dt>{t('upload')}</dt><dd>{bytes(conn.upload, locale)}</dd></div>
      </dl><Feedback notice={notice} />
    </div>
    return <li className="proxy-services-row proxy-services-item">
      <a className="proxy-row-link" href={href} onClick={open} aria-label={t('viewConnection', { name: connectionTarget(conn, t) })}>
      <Activity size={18} />
      <div className="proxy-services-row-primary">
        <strong>{connectionTarget(conn, t)}</strong>
        <small>{[conn.network?.toUpperCase(), conn.rule, ...conn.chains].filter(Boolean).join(' · ')}</small>
      </div>
      <div className="proxy-services-row-meta">
        <span>{t('download')} {bytes(conn.download, locale)}</span>
        <span>{t('upload')} {bytes(conn.upload, locale)}</span>
        <span>{t('downloadRate')} {rates ? bytes(rates.download, locale) + '/s' : '—'}</span>
        <span>{t('uploadRate')} {rates ? bytes(rates.upload, locale) + '/s' : '—'}</span>
      </div></a>
      {disconnect}
      <Feedback notice={notice} />
    </li>
  }

  function ConnectionList({ value, service, t, locale, refresh, stale, seconds }) {
    const [query, setQuery] = useState('')
    const [rates, setRates] = useState()
    const previous = useRef()
    const [notice, notify] = useFeedback(React)
    const mutation = useProxyMutation(React, error => t(error.status === 403 ? 'noAccess' : 'writeFailed'))
    useEffect(() => {
      const time = Date.now()
      const prior = previous.current
      if (prior && time > prior.time) {
        const elapsed = (time - prior.time) / 1000
        const speed = (current, before) => Math.max(0, Math.round((current - before) / elapsed))
        const priorConnections = new Map(prior.value.connections.map(conn => [conn.id, conn]))
        const connections = Object.fromEntries(value.connections.flatMap(conn => {
          const old = priorConnections.get(conn.id)
          return old ? [[conn.id, { download: speed(conn.download, old.download), upload: speed(conn.upload, old.upload) }]] : []
        }))
        setRates({ download: speed(value.downloadTotal, prior.value.downloadTotal), upload: speed(value.uploadTotal, prior.value.uploadTotal), connections })
      }
      previous.current = { time, value }
      const timer = setTimeout(() => setRates({ download: 0, upload: 0, connections: {} }), (seconds + 2) * 1000)
      return () => clearTimeout(timer)
    }, [value, seconds])
    const connections = value.connections ?? []
    const detail = useDetailSelection('proxy-connection', connections, conn => conn.id, conn => connectionTarget(conn, t), Activity, t('backConnections'))
    const visible = connections.filter(conn => matches(query, conn.destination, conn.network, conn.rule, ...conn.chains))
    if (detail.selectedId) return detail.selected ? <ConnectionRow conn={detail.selected} service={service} t={t} locale={locale}
      manageable={value.manageable && !stale} refresh={refresh} rates={rates?.connections[detail.selected.id]} detail /> :
      <Empty icon={Activity}>{t('noConnections')}</Empty>
    return <>
      <div className="proxy-services-toolbar">
        <div className="proxy-services-transfer">
          <span>{t('download')} <strong>{bytes(value.downloadTotal, locale)}</strong></span>
          <span>{t('upload')} <strong>{bytes(value.uploadTotal, locale)}</strong></span>
          <span>{t('downloadRate')} <strong>{rates ? bytes(rates.download, locale) + '/s' : '—'}</strong></span>
          <span>{t('uploadRate')} <strong>{rates ? bytes(rates.upload, locale) + '/s' : '—'}</strong></span>
        </div>
      </div>
      {connections.length > 0 && <PageToolbar className="proxy-services-toolbar">
        {HeaderSearch ? <HeaderSearch label={t('searchConnections')} value={query} onChange={setQuery} /> :
          <SearchField label={t('searchConnections')} value={query} onChange={setQuery} />}
        {value.manageable && !stale && <ConfirmAction label={t('disconnectAll')} confirmLabel={t('disconnectAll')}
          cancelLabel={t('cancel')} closeLabel={t('close')} triggerIcon={<Stop size={17} />} triggerIconOnly
          triggerVariant="ghost" confirmVariant="destructive" detail={t('disconnectAllDetail')}
          error={mutation.error} pending={mutation.pending} onConfirm={() => mutation.run('disconnect-all', { service }, () => {
            notify(t('disconnected')); refresh()
          })} />}
      </PageToolbar>}
      {visible.length ? <ul className="proxy-services-list">
        {visible.map(conn => <ConnectionRow key={conn.id} conn={conn} service={service} manageable={value.manageable && !stale}
          t={t} locale={locale} refresh={refresh} rates={rates?.connections[conn.id]}
          href={detail.href(conn.id)} open={event => detail.open(event, conn.id)} />)}
      </ul> : <Empty icon={Activity}>{t(connections.length ? 'noMatches' : 'noConnections')}</Empty>}
      <Feedback notice={notice} />
    </>
  }

  function RuleList({ value, t, service, owned, seconds, refresh }) {
    const [query, setQuery] = useState('')
    const [localEditing, setLocalEditing] = useState(false)
    const navigation = useNavigation()
    const policyResource = useProxyResource(React, 'managed-profile', { service, seconds, enabled: Boolean(owned) })
    const editing = navigation ? new URLSearchParams(navigation.search).get('proxy-policy-editor') === '1' : localEditing
    function setEditing(next) {
      if (!navigation) { setLocalEditing(next); return }
      const url = new URL(window.location.href)
      if (next) { url.searchParams.set('proxy-policy-editor', '1'); url.searchParams.delete('proxy-rule') }
      else url.searchParams.delete('proxy-policy-editor')
      navigation.navigate(url.pathname + url.search + url.hash)
    }
    const rules = value.rules ?? []
    const detail = useDetailSelection('proxy-rule', rules, rule => rule.index, rule => rule.payload || rule.type, Rules, t('backRules'))
    const visible = rules.filter(rule => matches(query, rule.type, rule.payload, rule.proxy))
    if (editing && owned) return policyResource.value ? <PolicyEditor resource={policyResource} service={service} t={t}
      onClose={() => setEditing(false)} refresh={refresh} /> : <ResourceFeedback resource={policyResource} t={t} />
    if (detail.selectedId) return detail.selected ? <div className="proxy-services-group-detail">
      <dl className="proxy-group-properties">
        <div><dt><Rules size={17} aria-hidden="true" />{t('ruleType')}</dt><dd>{detail.selected.type}</dd></div>
        <div><dt><Filter size={17} aria-hidden="true" />{t('rulePayload')}</dt><dd>{detail.selected.payload || '—'}</dd></div>
        <div><dt><Layers size={17} aria-hidden="true" />{t('ruleTarget')}</dt><dd>{detail.selected.disabled ? t('disabled') : detail.selected.proxy ?? '—'}</dd></div>
      </dl>
    </div> : <Empty icon={Rules}>{t('noRules')}</Empty>
    return <>
      {(rules.length > 0 || owned) && <PageToolbar className="proxy-services-toolbar">
        {HeaderSearch ? <HeaderSearch label={t('searchRules')} value={query} onChange={setQuery} /> :
          <SearchField label={t('searchRules')} value={query} onChange={setQuery} />}
        {owned && (ui.ToolbarButton ? <ui.ToolbarButton label={t('editRoutingRules')} icon={Pencil}
          disabled={!policyResource.value || Boolean(policyResource.problem)} onClick={() => setEditing(true)} /> :
          <Button type="button" variant="ghost" size="icon" aria-label={t('editRoutingRules')}
            disabled={!policyResource.value || Boolean(policyResource.problem)} onClick={() => setEditing(true)}><Pencil size={20} /></Button>)}
      </PageToolbar>}
      {visible.length ? <ol className="proxy-node-cards" tabIndex={0}>
        {visible.map(rule => <li key={rule.index} className="proxy-node-card">
          <a className="proxy-node-card-link" href={detail.href(rule.index)} onClick={event => detail.open(event, rule.index)}
            aria-label={t('viewRule', { name: rule.payload || rule.type })}>
            <div className="proxy-node-card-heading"><Rules size={19} /><strong>{rule.payload || rule.type}</strong></div>
            <div className="proxy-node-card-content"><span>{rule.payload ? rule.type : ''}</span>
              <span>{rule.disabled ? t('disabled') : rule.proxy ?? '—'}</span></div>
          </a>
        </li>)}
      </ol> : <Empty icon={Rules}>{t(rules.length ? 'noMatches' : 'noRules')}</Empty>}
    </>
  }

  function LogList({ value, t, locale }) {
    const [query, setQuery] = useState('')
    const navigation = useNavigation()
    const [localLevel, setLocalLevel] = useState('all')
    const levelParam = new URLSearchParams(navigation?.search ?? '').get('level')
    const level = navigation ? ['debug', 'info', 'warning', 'error'].includes(levelParam) ? levelParam : 'all' : localLevel
    const [paused, setPaused] = useState(false)
    const [snapshot, setSnapshot] = useState([])
    const [clearedAt, clearBefore] = useState(0)
    const events = (paused ? snapshot : value.events ?? []).filter(event => Date.parse(event.time) > clearedAt)
    const visible = events.filter(event => (level === 'all' || event.level === level) &&
      matches(query, event.message, t('logKind' + event.kind), t(knownLogLevels[event.level] ?? 'unknown')))
    function setLevel(next) {
      if (!navigation) { setLocalLevel(next); return }
      const url = new URL(window.location.href)
      if (next === 'all') url.searchParams.delete('level')
      else url.searchParams.set('level', next)
      navigation.replace(url.pathname + url.search + url.hash)
    }
    const levelFilter = <Select icon={Filter} aria-label={t('logLevel')} value={level} onValueChange={setLevel}>
      <option value="all">{t('allLevels')}</option>
      {['debug', 'info', 'warning', 'error'].map(key => <option key={key} value={key}>{t(knownLogLevels[key])}</option>)}
    </Select>
    return <>
      <PageToolbar className="proxy-services-toolbar">
        {HeaderSearch ? <HeaderSearch label={t('searchLogs')} value={query} onChange={setQuery}
          filters={HeaderSearch.supportsFilters ? levelFilter : undefined} filterActive={level !== 'all'} /> :
          <SearchField label={t('searchLogs')} value={query} onChange={setQuery} />}
        {!HeaderSearch?.supportsFilters && levelFilter}
        <Button type="button" size="icon" variant="ghost" aria-label={t(paused ? 'resume' : 'pause')} title={t(paused ? 'resume' : 'pause')}
          onClick={() => { if (!paused) setSnapshot(value.events ?? []); setPaused(!paused) }}>
          {paused ? <Play size={17} /> : <Pause size={17} />}
        </Button>
        <Button type="button" size="icon" variant="ghost" aria-label={t('clearLogs')} title={t('clearLogs')}
          onClick={() => { clearBefore(Math.max(clearedAt, ...events.map(event => Date.parse(event.time) || 0))); if (paused) setSnapshot([]) }}><Remove size={17} /></Button>
      </PageToolbar>
      {visible.length ?
      <ul className="proxy-services-list">
        {visible.map((event, index) => <li key={event.time + ':' + index} className="proxy-services-row proxy-services-item">
          <Logs size={17} />
          <div className="proxy-services-row-primary"><strong>{event.message ?? t('logKind' + event.kind)}</strong>
            <small>{t(knownLogLevels[event.level] ?? 'unknown')}</small>
          </div>
          <time className="proxy-services-row-meta" dateTime={event.time}>{formatDate(event.time, locale, true)}</time>
        </li>)}
      </ul>
      : <Empty icon={Logs}>{t(events.length ? 'noMatches' : 'noLogs')}</Empty>}
    </>
  }

  const NodeList = createNodePage(React, ui, { useNavigation, useDetailSelection, displayNodeName, PageToolbar, HeaderSearch, SearchField, Empty, Feedback, ResourceFeedback })
  const panels = { nodes: NodeList, connections: ConnectionList, rules: RuleList, logs: LogList, runtime: RuntimePage }
  function ControllerTab({ tab, service, seconds, t, locale, choices, select, controller, controls }) {
    const cadence = tab === 'logs' ? 4 : tab === 'connections' ? 2 : seconds
    const resource = useProxyResource(React, tab, { service: service.id, seconds: cadence })
    const Panel = panels[tab]
    return <>
      <ResourceFeedback resource={resource} t={t} />
      {resource.value?.truncated && <StatusMessage kind="info">{t('limited')}</StatusMessage>}
      {resource.value && <Panel value={resource.value} service={tab === 'runtime' ? service : service.id} choices={choices} select={select} controller={controller} controls={controls} manageable={service.manageable} owned={Boolean(service.owned && service.manageable)} t={t} locale={locale}
        seconds={cadence} refresh={resource.refresh} stale={Boolean(resource.problem)} lockedSettings={service.lockedSettings} />}
    </>
  }

  function Overview({ service, controller, seconds, t, locale }) {
    const enabled = Boolean(service && controller.value && !controller.problem)
    const nodes = useProxyResource(React, 'nodes', { service: service?.id, seconds, enabled })
    const connections = useProxyResource(React, 'connections', { service: service?.id, seconds: 2, enabled })
    const runtime = useProxyResource(React, 'runtime', { service: service?.id, seconds, enabled })
    const [rates, setRates] = useState(null)
    const priorTransfer = useRef(null)
    useEffect(() => {
      if (!connections.value || connections.problem || !enabled) { priorTransfer.current = null; setRates(null); return }
      const time = Date.now(), current = connections.value, prior = priorTransfer.current
      if (prior && time > prior.time) {
        const elapsed = (time - prior.time) / 1000
        setRates(current.downloadTotal < prior.value.downloadTotal || current.uploadTotal < prior.value.uploadTotal ? null : {
          download: Math.round((current.downloadTotal - prior.value.downloadTotal) / elapsed),
          upload: Math.round((current.uploadTotal - prior.value.uploadTotal) / elapsed),
        })
      }
      priorTransfer.current = { time, value: current }
      const timer = setTimeout(() => setRates({ download: 0, upload: 0 }), 4_000)
      return () => clearTimeout(timer)
    }, [connections.value, connections.problem, enabled])
    const groups = controller.value?.groups ?? []
    const current = groups.find(group => group.name === 'CordisS')?.current ?? groups.find(group => group.current)?.current
    const count = (value, truncated) => Number.isFinite(value) ? value.toLocaleString(locale) + (truncated ? '+' : '') : '—'
    const metrics = [
      { key: 'serviceState', icon: ProxyIcon, value: controller.problem ? t('unreachable') : controller.value ? t('online') : '—' },
      { key: 'serviceVersion', icon: Server, value: controller.value?.version ? `${controller.value.implementation === 'mihomo' ? 'Mihomo' : 'Clash'} · ${controller.value.version}` : '—' },
      { key: 'current', icon: Layers, value: current ?? '—', path: 'nodes' },
      { key: 'nodes', icon: Server, value: count(nodes.value?.nodes?.length, nodes.value?.truncated), path: 'nodes' },
      { key: 'activeConnections', icon: Activity, value: count(connections.value?.connections?.length, connections.value?.truncated), path: 'connections' },
      { key: 'mode', icon: Settings, value: runtime.value?.mode ? t(runtime.value.mode) : '—', path: 'runtime' },
      { key: 'downloadRate', icon: Download, value: rates ? bytes(rates.download, locale) + '/s' : '—', path: 'connections' },
      { key: 'uploadRate', icon: Upload, value: rates ? bytes(rates.upload, locale) + '/s' : '—', path: 'connections' },
      { key: 'download', icon: Download, value: connections.value ? bytes(connections.value.downloadTotal, locale) : '—', path: 'connections' },
      { key: 'upload', icon: Upload, value: connections.value ? bytes(connections.value.uploadTotal, locale) : '—', path: 'connections' },
    ]
    return <dl className="proxy-overview">{metrics.map(({ key, icon: Icon, value, path }) => {
      return <div className="proxy-overview-item" key={key}><dt><Icon size={18} />
        {path ? <a href={'#/app/plugins/proxy-services/' + path}>{t(key)}</a> : t(key)}</dt><dd>{value}</dd></div>
    })}</dl>
  }

  function GlobalActions() {
    const { t } = useTranslation()
    const navigation = useNavigation()
    const selection = useContext(Selection)
    const sources = useProxyResource(React, 'services')
    const choices = sources.value?.services ?? []
    const service = choices.find(choice => choice.id === selection?.selected) ?? choices[0]
    const [notice, notify] = useFeedback(React)
    const mutation = useProxyMutation(React, error => t(error.status === 403 ? 'noAccess' : 'writeFailed'))
    const onOverview = navigation ? navigation.pathname === '/app/plugins/proxy-services/overview'
      : window.location.hash === '#/app/plugins/proxy-services/overview'
    if (!onOverview || !service?.owned || !service.manageable) return null
    return <><PageToolbar align="end" className="proxy-header-actions">
      <ConfirmAction label={t('restartService')} confirmLabel={t('restartService')} cancelLabel={t('cancel')} closeLabel={t('close')}
        triggerIcon={<Rotate size={18} />} triggerIconOnly triggerVariant="ghost" detail={t('restartDetail')}
        error={mutation.error} pending={mutation.pending} onConfirm={() => mutation.run('managed-restart', { service: service.id }, () => {
          window.dispatchEvent(new Event('cordiss:proxy-services-refresh')); notify(t('restarted'))
        })} />
    </PageToolbar><Feedback notice={notice} /></>
  }

  function ProxyServicesPage({ view = 'overview' }) {
    const { t, locale } = useTranslation()
    const shared = useContext(Selection)
    const [localSelected, setLocalSelected] = useState()
    const selected = shared?.selected ?? localSelected
    const select = shared?.select ?? setLocalSelected
    const sources = useProxyResource(React, 'services')
    const choices = sources.value?.services ?? []
    const service = choices.find(choice => choice.id === selected) ?? choices[0]
    const seconds = sources.value?.refreshSeconds ?? 20
    const controller = useProxyResource(React, 'status', { service: service?.id, seconds, enabled: Boolean(service) })

    return <section className="proxy-services-page">
      <ResourceFeedback resource={sources} t={t} loading="loading" />
      {sources.value && !choices.length && <Empty icon={ProxyIcon} detail={sources.value.canConfigure ? t('setup') : undefined}
        action={sources.value.canConfigure && <Button asChild size="sm" variant="outline">
          <a href="#settings/plugins/proxy-services"><Settings size={16} />{t('configure')}</a>
        </Button>}>{t('noServices')}</Empty>}
      {service && <>
        <ResourceFeedback resource={controller} t={t} loading="loading" />
        <div className="proxy-services-view" key={service.id + ':' + view}>
          {view === 'overview' ? <Overview service={service} controller={controller} seconds={seconds} t={t} locale={locale} />
            : view === 'groups' ? service.owned
              ? <Chains service={service.id} t={t} seconds={seconds} refresh={controller.refresh}>
                  {({ addControl, groupActions }) => <GroupList status={controller} service={service.id} t={t}
                    addControl={addControl} groupActions={groupActions} />}
                </Chains>
              : <GroupList status={controller} service={service.id} t={t} />
              : view === 'nodes' && service.owned && service.manageable ? <Chains service={service.id} t={t} seconds={seconds} refresh={controller.refresh} inlineList>
                  {controls => <ControllerTab tab={view} service={service} choices={choices} select={select} controller={controller} controls={controls} seconds={seconds} t={t} locale={locale} />}
                </Chains> : panels[view] ? <ControllerTab tab={view} service={service} choices={choices} select={select} controller={controller} seconds={seconds} t={t} locale={locale} /> : null}
        </div>
      </>}
    </section>
  }
  ProxyServicesPage.GlobalActions = GlobalActions
  return ProxyServicesPage
}
