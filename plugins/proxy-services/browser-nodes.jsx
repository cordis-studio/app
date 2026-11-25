import { invoke, matches, useFeedback, useProxyMutation, useProxyResource } from './browser-tools.jsx'
import { Activity, ArrowSwitch, Ban, ChevronDown, Clock, Direct, Eye, EyeOff, Globe, Layers, More, Pin, Rss, Rules, Server, Settings, SortDelay, SortName, Star, Stop } from './icons.jsx'

const modeIcons = { rule: Rules, global: Globe, direct: Direct }

function matchesObservation(observation, node) {
  return Boolean(observation && node &&
    observation.delay === (node.delay ?? null) && observation.alive === (node.alive ?? null) &&
    observation.delayObservedAt === (node.delayObservedAt ?? null))
}

export function createNodePage(React, ui, { useNavigation, useDetailSelection, displayNodeName, PageToolbar, HeaderSearch, SearchField, Empty, Feedback, ResourceFeedback }) {
  const { useEffect, useLayoutEffect, useState, useRef } = React
  const { Button, Dialog, DialogPanel, Popover, PopoverContent, PopoverTrigger, StatusMessage, ToolbarButton } = ui

  function NodeRow({ node, service, t, manageable, stale, detail, href, open, group, refreshGroup,
    view, saving, onFavorite, onPin, onHidden, onBlock, measuring, onMeasure }) {
    const [menuOpen, setMenuOpen] = useState(false)
    const [confirmSwitch, setConfirmSwitch] = useState(null)
    const [notice, notify] = useFeedback(React)
    const select = useProxyMutation(React, error => {
      refreshGroup()
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' : 'selectionFailed')
    })
    const label = displayNodeName(node.name)
    const current = Boolean(group && group.current === node.name)
    const problem = !node.configuredOnly && !node.builtIn && (node.measurementFailed || node.alive === false)
    const busy = Boolean(measuring)
    const measuringNode = measuring?.scope === 'node:' + node.name
    const status = node.blocked ? t('blockedNode') : measuringNode ? t('measuringNode') : node.configuredOnly ? t('awaitingResolve') : node.builtIn || node.aggregate ? current ? t('currentChoice') : '' :
      node.measurementFailed ? t('measureFailed') : node.alive === false ? t('unreachable') :
        node.delay != null ? t('delay', { delay: node.delay }) : t('awaitingMeasurement')
    const grade = !problem && Number.isFinite(node.delay) ? node.delay < 250 ? 'low' : node.delay < 400 ? 'medium' : 'high' : undefined
    const kind = node.aggregate ? t('kindLoadBalance') : node.builtIn && node.name === 'DIRECT' ? t('directChoice') : node.builtIn && node.name === 'REJECT' ? t('rejectChoice') : node.type
    const tags = [kind, ...(node.udp === true && !node.builtIn ? ['UDP', ...(node.xudp ? ['XUDP'] : []), ...(node.uot ? ['UOT'] : [])] : []),
      ...['tfo', 'mptcp', 'smux'].filter(key => node[key]).map(key => key.toUpperCase())]
    const canMeasure = manageable && !stale && !node.configuredOnly && !node.builtIn && !node.aggregate && !node.blocked
    function runMeasure() {
      setMenuOpen(false)
      void onMeasure([node], 'node:' + node.name)
    }
    const switchable = manageable && !stale && group?.switchable && group.members.includes(node.name) && !node.configuredOnly && !node.blocked
    const switchNode = switchable && !current && <Button type="button" variant="ghost" onClick={() => { setMenuOpen(false); setConfirmSwitch({ name: group.name, current: group.current }) }}>
      <ArrowSwitch size={18} />{t('switchToNode')}</Button>
    if (detail) return <div className="proxy-services-group-detail">
      {canMeasure && <PageToolbar align="end"><Button type="button" variant="ghost" size="icon" aria-label={t('measure') + ' · ' + label} onClick={runMeasure} disabled={busy}><Clock size={20} /></Button></PageToolbar>}
      <dl className="proxy-group-properties"><div><dt><Server size={17} />{t('nodeType')}</dt><dd>{tags.join(' · ')}</dd></div>
        <div><dt><Activity size={17} />{t('nodeStatus')}</dt><dd>{status || '—'}</dd></div></dl>
      <Feedback notice={notice} />
    </div>
    const favorite = view.favorites.includes(node.name)
    const pinned = view.pinned.includes(node.name)
    const hidden = view.hidden.includes(node.name)
    const actionCount = 1 + Number(canMeasure) + (node.blocked || hidden ? 0 : 1)
    return <li className="proxy-node-card" data-problem={problem || undefined} data-current={current || undefined} data-has-actions
      style={{ '--proxy-node-action-count': actionCount }}>
      <a className="proxy-node-card-link" href={href} onClick={open} aria-label={[t('viewNode', { name: label }), status, favorite && t('favoritedNode'),
        !node.builtIn && node.sourceLabel && t('subscriptionSource') + ': ' + node.sourceLabel].filter(Boolean).join(' · ')} aria-current={current || undefined}>
        <div className="proxy-node-card-heading"><Server size={18} aria-hidden="true" /><strong title={label}>{label}</strong>{favorite && <Star className="proxy-node-favorite" size={15} aria-hidden="true" />}</div>
      </a>
      <div className="proxy-node-card-content"><span className="proxy-node-tags">{tags.map(tag => <span key={tag} className="proxy-node-tag">{tag}</span>)}
        {!node.builtIn && node.sourceLabel && <span className="proxy-node-source" title={t('subscriptionSource') + ': ' + node.sourceLabel}><Rss size={12} />{node.sourceLabel}</span>}</span>
        {canMeasure ? <button type="button" className="proxy-node-card-status proxy-node-card-delay" data-latency={grade}
          data-online={!problem && node.delay != null} disabled={busy} title={t('measure') + ' · ' + label}
          aria-label={t('measure') + ' · ' + label + ' · ' + status} onClick={runMeasure}>{status}</button> :
          <span className="proxy-node-card-status" data-latency={grade}>{status}</span>}
      </div>
      <div className="proxy-node-card-actions cordiss-card-actions">
        {canMeasure && <Button type="button" variant="ghost" size="icon" aria-label={t('measure') + ' · ' + label}
          title={t('measure')} disabled={busy} onClick={runMeasure}><Activity size={18} /></Button>}
        {!node.blocked && !hidden && <Button type="button" variant="ghost" size="icon" aria-pressed={favorite} aria-label={t(favorite ? 'unfavoriteNode' : 'favoriteNode') + ' · ' + label}
          title={t(favorite ? 'unfavoriteNode' : 'favoriteNode')} disabled={saving || !view.persistent} onClick={() => onFavorite(node.name)}><Star size={18} /></Button>}
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label={t('nodeActions') + ' · ' + label}><More size={18} /></Button></PopoverTrigger>
          <PopoverContent align="end" className="proxy-services-row-menu proxy-node-actions-menu">
            {switchNode}
            {!node.blocked && !hidden && <Button type="button" variant="ghost" aria-pressed={pinned} disabled={saving || !view.persistent}
              onClick={() => { setMenuOpen(false); onPin(node.name) }}><Pin size={17} />{t(pinned ? 'unpinNode' : 'pinNode')}</Button>}
            {!node.blocked && <Button type="button" variant="ghost" disabled={saving || !view.persistent} onClick={() => { setMenuOpen(false); onHidden(node.name) }}>
              {hidden ? <Eye size={17} /> : <EyeOff size={17} />}{t(hidden ? 'unhideNode' : 'hideNode')}</Button>}
            {manageable && node.nodeId && <Button type="button" variant="ghost" disabled={saving || stale} onClick={() => { setMenuOpen(false); onBlock(node) }}>
              <Ban size={17} />{t(node.blocked ? 'unblockNode' : 'blockNode')}</Button>}
          </PopoverContent>
        </Popover>
      </div>
      {confirmSwitch && <Dialog open onOpenChange={next => { if (!next && !select.pending) setConfirmSwitch(null) }}>
        <DialogPanel title={t('switchToNode')} description={t('confirmDetail', { group: displayNodeName(confirmSwitch.name), node: label })}
          closeLabel={t('close')} closeDisabled={select.pending} footer={<>
            <Button type="button" variant="outline" disabled={select.pending} onClick={() => setConfirmSwitch(null)}>{t('cancel')}</Button>
            <Button type="button" disabled={select.pending} onClick={async () => {
              const ok = await select.run('select', { service, group: confirmSwitch.name, node: node.name, expectedCurrent: confirmSwitch.current },
                outcome => { notify(t('switched', { group: displayNodeName(outcome.group), node: displayNodeName(outcome.current) })); refreshGroup() })
              if (ok) setConfirmSwitch(null)
            }}>{t('confirm')}</Button>
          </>}>{select.error && <StatusMessage kind="error">{select.error}</StatusMessage>}</DialogPanel>
      </Dialog>}
      <Feedback notice={notice} />
    </li>
  }

  function Workspace({ value, t, service, manageable, stale, refresh, controller, prefsResource }) {
    const [query, setQuery] = useState('')
    const [batch, setBatch] = useState(null)
    const [notice, notify] = useFeedback(React)
    const [viewOverride, setViewOverride] = useState(null)
    const [modeOpen, setModeOpen] = useState(false)
    const [sortOpen, setSortOpen] = useState(false)
    const [visibilityOpen, setVisibilityOpen] = useState(false)
    const navigation = useNavigation()
    const [fallbackSearch, setFallbackSearch] = useState(() => window.location.search)
    const batchRequest = useRef(null)
    const batchScope = useRef(null)
    const view = viewOverride && viewOverride.revision >= prefsResource.value.revision ? viewOverride : prefsResource.value
    const observations = useRef(new Map())
    const [measured, setMeasured] = useState(() => new Map())
    useLayoutEffect(() => {
      const previous = observations.current
      const current = new Map()
      for (const node of value.nodes ?? []) {
        const observation = previous.get(node.name)
        // Preserve the identity only across consecutive equal controller observations.
        current.set(node.name, matchesObservation(observation, node) ? observation : {
          delay: node.delay ?? null,
          alive: node.alive ?? null,
          delayObservedAt: node.delayObservedAt ?? null,
        })
      }
      observations.current = current
      setMeasured(entries => {
        if (!entries.size) return entries
        const kept = [...entries].filter(([name, result]) => current.get(name) === result.baseline)
        return kept.length === entries.size ? entries : new Map(kept)
      })
    }, [value.nodes])
    useEffect(() => {
      if (navigation) return
      const sync = () => setFallbackSearch(window.location.search)
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [Boolean(navigation)])
    useEffect(() => {
      const url = new URL(window.location.href)
      if (!url.searchParams.has('proxy-group')) return
      url.searchParams.delete('proxy-group')
      const target = url.pathname + url.search + url.hash
      if (navigation) navigation.replace(target)
      else { window.history.replaceState(window.history.state, '', target); setFallbackSearch(window.location.search) }
    }, [navigation?.pathname, navigation?.search])
    const mutation = useProxyMutation(React, error => {
      if (error.code === 'engine_conflict') { setViewOverride(null); prefsResource.refresh() }
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' : 'writeFailed')
    })
    const runtime = useProxyResource(React, 'runtime', { service, seconds: 20 })
    const modeMutation = useProxyMutation(React, error => {
      runtime.refresh(); controller.refresh()
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' : 'writeFailed')
    })
    const blockMutation = useProxyMutation(React, error => {
      refresh(); controller.refresh()
      return t(error.code === 'engine_conflict' ? 'changed' : error.status === 403 ? 'noAccess' : 'writeFailed')
    })
    async function saveView(changes) {
      if (!view.persistent || mutation.pending) return false
      return mutation.run('node-view-save', { service, expectedRevision: view.revision,
        pinned: changes.pinned ?? view.pinned, favorites: changes.favorites ?? view.favorites, hidden: changes.hidden ?? view.hidden,
        groups: changes.groups ?? view.groups, collapsed: changes.collapsed ?? view.collapsed,
      }, result => { setViewOverride(result); prefsResource.refresh() })
    }
    function toggleSection(id) {
      const collapsed = view.collapsed.includes(id) ? view.collapsed.filter(item => item !== id) : [...view.collapsed, id]
      void saveView({ collapsed })
    }
    function toggleList(key, name) {
      const next = view[key].includes(name) ? view[key].filter(item => item !== name) : [...view[key], name]
      void saveView({ [key]: next })
    }
    async function toggleBlock(node) {
      if (!node.nodeId || blockMutation.pending) return
      batchRequest.current?.abort()
      if (!node.blocked && view.hidden.includes(node.name) && !await saveView({ hidden: view.hidden.filter(name => name !== node.name) })) return
      await blockMutation.run('node-block', { id: node.nodeId, blocked: !node.blocked, expectedBlocked: Boolean(node.blocked) }, result => {
        refresh(); controller.refresh()
        if (!result.localReady) notify(t('blockCoreUnavailable'), 'error')
      })
    }
    const params = new URLSearchParams(navigation?.search ?? fallbackSearch)
    const sortParam = params.get('sort')
    const sort = ['delay', 'type'].includes(sortParam) ? sortParam : 'name'
    const visibilityParam = params.get('node-state')
    const visibility = ['hidden', 'blocked'].includes(visibilityParam) ? visibilityParam : 'all'
    const groups = controller.value?.groups ?? []
    const selectedGroup = groups.find(item => item.name === 'CordisS') ?? groups.find(item => item.switchable) ?? null
    function updateQuery(key, value) {
      const url = new URL(window.location.href)
      if (value == null) url.searchParams.delete(key); else url.searchParams.set(key, value)
      if (key === 'proxy-group') url.searchParams.delete('proxy-node')
      const target = url.pathname + url.search + url.hash
      if (navigation) navigation.navigate(target)
      else { window.history.pushState(window.history.state, '', target); setFallbackSearch(window.location.search) }
    }
    const nodes = (value.nodes ?? []).map(node => {
      const result = measured.get(node.name)
      if (matchesObservation(result?.baseline, node)) return {
        ...node, delay: result.delay, measurementFailed: result.delay === null,
        alive: result.delay === null ? node.alive : true,
      }
      return node.alive === false && !node.builtIn ? { ...node, delay: null } : node
    })
    const detail = useDetailSelection('proxy-node', nodes, node => node.name, node => displayNodeName(node.name), Server, t('backNodes'))
    const byName = (a, b) => displayNodeName(a.name).localeCompare(displayNodeName(b.name), undefined, { numeric: true, sensitivity: 'base' })
    const hidden = new Set(view.hidden)
    const favorites = new Set(view.favorites)
    const pinned = new Set(view.pinned)
    const candidatesForView = nodes.filter(node => !node.builtIn && (visibility === 'blocked' ? node.blocked :
      visibility === 'hidden' ? !node.blocked && hidden.has(node.name) : !node.blocked && !hidden.has(node.name)))
    const visible = candidatesForView.filter(node => matches(query, displayNodeName(node.name), node.name, node.type)).sort((a, b) => {
      if (favorites.has(a.name) !== favorites.has(b.name)) return favorites.has(a.name) ? -1 : 1
      if (sort === 'delay') return (a.delay ?? Infinity) - (b.delay ?? Infinity) || byName(a, b)
      if (sort === 'type') return a.type.localeCompare(b.type) || byName(a, b)
      return byName(a, b)
    })
    useEffect(() => () => { batchRequest.current?.abort(); batchRequest.current = null }, [service])
    useEffect(() => { if (detail.selectedId) batchRequest.current?.abort() }, [detail.selectedId])
    async function measureNodes(rows, scope) {
      if (batchRequest.current) { if (batchScope.current === scope) batchRequest.current.abort(); return }
      const candidates = [...new Set(rows.filter(node => !node.configuredOnly && !node.builtIn && !node.aggregate && !node.blocked).map(node => node.name))]
      if (!manageable || stale || !candidates.length) return
      const request = new AbortController()
      batchRequest.current = request
      batchScope.current = scope
      let done = 0, failed = 0
      setBatch({ pending: true, scope, done, total: candidates.length })
      try {
        for (let offset = 0; offset < candidates.length; offset += 8) {
          const names = candidates.slice(offset, offset + 8)
          const baselines = new Map(names.map(name => [name, observations.current.get(name)]))
          const result = await invoke('measure-batch', { service, nodes: names },
            AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]))
          if (request.signal.aborted) return
          done += result.results.length
          failed += result.results.filter(item => item.delay === null).length
          const current = observations.current
          const accepted = result.results.flatMap(({ node, delay }) => {
            const baseline = baselines.get(node)
            return baseline && current.get(node) === baseline ? [[node, { delay, baseline }]] : []
          })
          if (accepted.length) setMeasured(entries => new Map([...entries, ...accepted]))
          setBatch({ pending: true, scope, done, total: candidates.length })
          refresh()
        }
      } catch { if (!request.signal.aborted) failed += candidates.length - done }
      finally {
        if (batchRequest.current === request) {
          batchRequest.current = null
          batchScope.current = null
          setBatch(null)
          if (failed && !request.signal.aborted) notify(scope.startsWith('node:') ? t('measureFailed') : t('batchMeasurePartial', { done, failed }), 'error')
          refresh()
        }
      }
    }
    const nodeProps = { service, t, manageable, stale, group: selectedGroup, refreshGroup: controller.refresh,
      view, saving: mutation.pending || blockMutation.pending, onFavorite: name => toggleList('favorites', name),
      onPin: name => toggleList('pinned', name), onHidden: name => toggleList('hidden', name), onBlock: toggleBlock,
      measuring: batch, onMeasure: measureNodes }
    if (detail.selectedId) return <>
      {detail.selected ? <NodeRow node={detail.selected} {...nodeProps} detail /> : <Empty icon={Server}>{t('noNodes')}</Empty>}
      <Feedback notice={notice} />
    </>
    const sortIcons = { name: SortName, delay: SortDelay, type: Layers }
    const SortIcon = sortIcons[sort]
    const sections = []
    const pinnedRows = visibility === 'all' ? visible.filter(node => pinned.has(node.name)) : []
    if (pinnedRows.length) sections.push({ id: 'pinned', label: t('pinnedNodes'), rows: pinnedRows })
    const sources = new Map()
    const sourceOrder = new Map()
    for (const node of nodes) if (node.sourceId && !sourceOrder.has(node.sourceId)) sourceOrder.set(node.sourceId, sourceOrder.size)
    const aggregateRows = []
    const ungrouped = []
    for (const node of visible) {
      if (node.aggregate) { aggregateRows.push(node); continue }
      if (!node.sourceId || !node.sourceLabel) { ungrouped.push(node); continue }
      const id = 'source:' + node.sourceId
      if (!sources.has(id)) sources.set(id, { id, label: node.sourceLabel, rows: [] })
      sources.get(id).rows.push(node)
    }
    sections.push(...[...sources.values()].sort((a, b) => (sourceOrder.get(a.id.slice(7)) ?? 0) - (sourceOrder.get(b.id.slice(7)) ?? 0)))
    if (ungrouped.length) sections.push({ id: 'ungrouped', label: t('ungroupedNodes'), rows: ungrouped })
    if (aggregateRows.length) sections.push({ id: 'aggregates', label: t('aggregateNodes'), rows: aggregateRows })
    function allSectionNodes(section) {
      return candidatesForView.filter(node => section.id === 'pinned' ? pinned.has(node.name) :
        section.id === 'aggregates' ? node.aggregate : section.id === 'ungrouped' ? !node.aggregate && (!node.sourceId || !node.sourceLabel) :
          !node.aggregate && 'source:' + node.sourceId === section.id)
    }
    const iconButton = (label, Icon, props = {}) => ToolbarButton ? <ToolbarButton label={label} icon={Icon} {...props} /> :
      <Button type="button" variant="ghost" size="icon" aria-label={label} title={label} {...props}><Icon size={20} /></Button>
    const currentMode = runtime.problem ? null : runtime.value?.mode
    const ModeIcon = modeIcons[currentMode] ?? Settings
    const modeLabel = currentMode && modeIcons[currentMode] ? `${t('mode')} · ${t(currentMode)}` : t('mode')
    return <>
      {nodes.length > 0 && <PageToolbar className="proxy-services-toolbar">
        {HeaderSearch ? <HeaderSearch label={t('searchNodes')} value={query} onChange={setQuery} /> : <SearchField label={t('searchNodes')} value={query} onChange={setQuery} />}
        <Popover open={modeOpen} onOpenChange={setModeOpen}><PopoverTrigger asChild>{iconButton(modeLabel, ModeIcon)}</PopoverTrigger>
          <PopoverContent align="end" className="proxy-services-row-menu proxy-node-actions-menu" aria-label={t('mode')}>
            {Object.entries(modeIcons).map(([mode, Icon]) => <Button key={mode} type="button" variant="ghost"
              aria-pressed={runtime.value?.mode === mode} disabled={!manageable || stale || runtime.problem || !runtime.value?.mode || modeMutation.pending}
              onClick={async () => {
                if (mode === runtime.value.mode) { setModeOpen(false); return }
                const ok = await modeMutation.run('mode', { service, mode, expectedMode: runtime.value.mode }, () => { runtime.refresh(); controller.refresh() })
                if (ok) setModeOpen(false)
              }}><Icon size={17} />{t(mode)}</Button>)}
          </PopoverContent>
        </Popover>
        <Popover open={sortOpen} onOpenChange={setSortOpen}><PopoverTrigger asChild>{iconButton(t('sortNodes'), SortIcon)}</PopoverTrigger>
          <PopoverContent align="end" className="proxy-services-row-menu" aria-label={t('sortNodes')}>
            {[['name', SortName, 'sortName'], ['delay', SortDelay, 'sortDelay'], ['type', Layers, 'sortType']].map(([key, Icon, label]) =>
              <Button type="button" variant="ghost" key={key} aria-pressed={sort === key} onClick={() => { setSortOpen(false); updateQuery('sort', key === 'name' ? null : key) }}><Icon size={17} />{t(label)}</Button>)}
          </PopoverContent>
        </Popover>
        <Popover open={visibilityOpen} onOpenChange={setVisibilityOpen}><PopoverTrigger asChild>
          {iconButton(t('nodeVisibility') + ' · ' + t(visibility === 'all' ? 'allNodes' : visibility === 'hidden' ? 'hiddenNodes' : 'blockedNodes'), visibility === 'all' ? Eye : visibility === 'hidden' ? EyeOff : Ban)}
        </PopoverTrigger><PopoverContent align="end" className="proxy-services-row-menu" aria-label={t('nodeVisibility')}>
          {[['all', Eye, 'allNodes'], ['hidden', EyeOff, 'hiddenNodes'], ['blocked', Ban, 'blockedNodes']].map(([key, Icon, label]) =>
            <Button type="button" variant="ghost" key={key} aria-pressed={visibility === key} onClick={() => { setVisibilityOpen(false); updateQuery('node-state', key === 'all' ? null : key) }}><Icon size={17} />{t(label)}</Button>)}
        </PopoverContent></Popover>
        {manageable && iconButton(t(batch?.pending ? 'stopBatchMeasure' : 'batchMeasure'), batch?.pending ? Stop : Activity,
          { disabled: !batch?.pending && (stale || !visible.some(node => !node.configuredOnly && !node.builtIn && !node.aggregate && !node.blocked)), onClick: () => measureNodes(visible, batch?.scope ?? 'all') })}
      </PageToolbar>}
      {batch?.pending && (ui.PageProgress ? <ui.PageProgress label={t('batchMeasure')} value={batch.done} max={batch.total}
        valueText={t('batchMeasureProgress', { done: batch.done, total: batch.total })} /> : <StatusMessage kind="info">{t('batchMeasureProgress', { done: batch.done, total: batch.total })}</StatusMessage>)}
      {visible.length || sections.length ? <div className="proxy-node-groups" tabIndex={0}>
        {sections.map(section => <section className="proxy-node-group" key={section.id}>
          <div className="proxy-node-group-heading"><button type="button" aria-expanded={!view.collapsed.includes(section.id)}
            disabled={mutation.pending || !view.persistent} onClick={() => toggleSection(section.id)}><ChevronDown size={16} />{section.label}</button>
            {manageable && <Button type="button" variant="ghost" size="icon" className="proxy-node-group-measure"
              aria-label={batch?.scope === section.id ? t('stopBatchMeasure') : t('measureGroup', { group: section.label })}
              title={batch?.scope === section.id ? t('stopBatchMeasure') : t('measureGroup', { group: section.label })}
              disabled={stale || Boolean(batch && batch.scope !== section.id) || !allSectionNodes(section).some(node => !node.configuredOnly && !node.aggregate && !node.blocked)}
              onClick={() => measureNodes(allSectionNodes(section), section.id)}>{batch?.scope === section.id ? <Stop size={18} /> : <Activity size={18} />}</Button>}
          </div>
          {!view.collapsed.includes(section.id) && <ul className="proxy-node-cards">{section.rows.map(node => <NodeRow key={node.name} node={node} {...nodeProps}
            href={detail.href(node.name)} open={event => detail.open(event, node.name)} />)}</ul>}
        </section>)}
      </div> : <Empty icon={Server}>{t(query.trim() ? 'noMatches' : visibility === 'hidden' ? 'noHiddenNodes' : visibility === 'blocked' ? 'noBlockedNodes' : nodes.length ? 'noMatches' : 'noNodes')}</Empty>}
      <Feedback notice={modeMutation.error || mutation.error || blockMutation.error ? { kind: 'error', text: modeMutation.error ?? mutation.error ?? blockMutation.error } : notice} />
    </>
  }

  return function NodeList(props) {
    const prefs = useProxyResource(React, 'node-view', { service: props.service, seconds: 0 })
    return <><ResourceFeedback resource={prefs} t={props.t} />{prefs.value && <Workspace key={prefs.value.subjectId + ':' + props.service}
      {...props} prefsResource={prefs} />}</>
  }
}
