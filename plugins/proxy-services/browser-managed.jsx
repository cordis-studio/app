import { useProxyMutation, useProxyResource } from './browser-tools.jsx'
import { createProxyView } from './browser-view.jsx'
import { ChevronDown, Layers, Link, More, Name, Pencil, Plus, Remove, Save, Server, Settings } from './icons.jsx'

const chainId = () => 'c-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')
const groupId = () => 'pg-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')
const serversText = nameservers => nameservers.join('\n')
const restoreFocus = (element, fallback) => event => {
  event.preventDefault()
  requestAnimationFrame(() => {
    const target = element?.isConnected ? element : fallback?.current
    target?.focus()
  })
}

function errorMessage(error, t) {
  if (error.code === 'engine_conflict') return t('changed')
  if (error.status === 403) return t('noAccess')
  return t(error.code === 'invalid_input' || error.status === 400 ? 'invalidInput' : 'writeFailed')
}

export function createManagedProxyPanels(React, ui) {
  const { useEffect, useId, useRef, useState } = React
  const { Button, ConfirmAction, Dialog, DialogPanel, Popover, PopoverContent, PopoverTrigger, Select, StatusMessage } = ui
  const { ResourceFeedback, SearchField } = createProxyView(ui)
  const PageFormActions = ui.PageFormActions
  const useNavigation = ui.useWorkspaceNavigation ?? (() => null)
  const useBreadcrumbs = ui.useWorkspaceBreadcrumbs ?? (() => false)
  const useFormGuard = ui.usePageFormGuard ?? (() => ({ attempt: action => action(), dialog: null }))

  function useSave(resource, service, t) {
    const mutation = useProxyMutation(React, error => {
      resource.refresh()
      return errorMessage(error, t)
    })
    function save(draft, profile, onDone) {
      return mutation.run('managed-profile-save', { service, expectedRevision: draft.revision, profile }, () => {
        resource.refresh()
        onDone()
      })
    }
    return { ...mutation, save }
  }

  function Policy({ service, t, resource, refresh }) {
    const [draft, setDraft] = useState(null)
    const id = useId()
    const mutation = useSave(resource, service, t)
    const current = resource.value
    if (!current) return null
    const { profile } = current
    const initial = { revision: current.revision, enabled: profile.dns.enabled, nameservers: serversText(profile.dns.nameservers), unifiedDelay: profile.unifiedDelay }
    const fields = draft ?? initial
    const nameservers = fields.nameservers.split(/\s+/).map(value => value.trim()).filter(Boolean)
    const conflict = draft && draft.revision !== current.revision
    const unavailable = Boolean(resource.problem || mutation.pending)
    function update(values) {
      mutation.clearError()
      setDraft({ ...fields, ...values })
    }
    function submit(event) {
      event.preventDefault()
      if (!draft || conflict || unavailable || (fields.enabled && !nameservers.length)) return
      void mutation.save(draft, { ...profile, dns: { enabled: fields.enabled, nameservers }, unifiedDelay: fields.unifiedDelay }, () => {
        setDraft(null)
        refresh()
      })
    }
    return <form className="proxy-services-form proxy-services-managed-policy" onSubmit={submit}>
      <fieldset disabled={unavailable}>
        <label className="proxy-services-managed-switch" htmlFor={id + '-dns'}>
          <span><Server size={17} />{t('dnsOverride')}</span>
          <input id={id + '-dns'} type="checkbox" checked={fields.enabled} onChange={event => update({ enabled: event.currentTarget.checked })} />
        </label>
        {fields.enabled && <label htmlFor={id + '-servers'}>
          <span>{t('dnsServers')}</span>
          <textarea id={id + '-servers'} aria-describedby={id + '-servers-hint'} required rows={3} maxLength={808} spellCheck={false} autoCapitalize="off"
            value={fields.nameservers} onChange={event => update({ nameservers: event.currentTarget.value })} />
        </label>}
        {fields.enabled && <small id={id + '-servers-hint'}>{t('dnsServersHint')}</small>}
        <label className="proxy-services-managed-switch" htmlFor={id + '-delay'}>
          <span><Settings size={17} />{t('unifiedDelay')}</span>
          <input id={id + '-delay'} type="checkbox" checked={fields.unifiedDelay} onChange={event => update({ unifiedDelay: event.currentTarget.checked })} />
        </label>
      </fieldset>
      {(mutation.error || conflict) && <StatusMessage kind="error">{conflict ? t('changed') : mutation.error}</StatusMessage>}
      {draft && <div className="proxy-services-controls">
        <Button type="button" variant="outline" disabled={mutation.pending}
          onClick={() => { setDraft(null); mutation.clearError() }}>{t('cancel')}</Button>
        <Button type="submit" disabled={unavailable || conflict || nameservers.length > 8 || (fields.enabled && !nameservers.length)}>
          <Save size={17} />{t('saveSettings')}
        </Button>
      </div>}
    </form>
  }

  function LocalSetting({ feature, entry, service, t, resource }) {
    const mutation = useProxyMutation(React, error => {
      resource.refresh()
      return errorMessage(error, t)
    })
    const { available, enabled, state } = entry
    const removableLogin = feature === 'loginStartup' && enabled
    const active = !resource.problem && (removableLogin ||
      (!['conflict', 'pending', 'permissionDenied'].includes(state) && (available || enabled)))
    return <li className="proxy-services-row proxy-services-item">
      <Settings size={17} />
      <div className="proxy-services-row-primary"><strong>{t(feature)}</strong>
        {state !== 'enabled' && state !== 'disabled' && <small>{t('localState' + state)}</small>}
      </div>
      <span className="proxy-services-row-meta">{t(enabled ? 'enabled' : 'disabled')}</span>
      {active && <ConfirmAction label={t(enabled ? 'disableLocal' : 'enableLocal', { feature: t(feature) })}
        confirmLabel={t(enabled ? 'disableLocal' : 'enableLocal', { feature: t(feature) })}
        cancelLabel={t('cancel')} closeLabel={t('close')} detail={t(feature + (enabled ? 'DisableDetail' : 'EnableDetail'))}
        error={mutation.error} pending={mutation.pending} triggerVariant="outline"
        onConfirm={() => mutation.run('local-platform-set', { service, feature, enabled: !enabled, expected: enabled }, resource.refresh)} />}
    </li>
  }

  function LocalSettings({ service, t, seconds }) {
    const resource = useProxyResource(React, 'local-platform', { service, seconds })
    return <>
      <ResourceFeedback resource={resource} t={t} />
      {resource.value && <ul className="proxy-services-list">
        {['systemProxy', 'loginStartup'].map(feature => <LocalSetting key={feature} feature={feature}
          entry={resource.value[feature]} service={service} resource={resource} t={t} />)}
      </ul>}
    </>
  }

  function ManagedSettings({ service, t, seconds, refresh }) {
    const resource = useProxyResource(React, 'managed-profile', { service: service.id, seconds })
    return <>
      <ResourceFeedback resource={resource} t={t} />
      <Policy service={service.id} resource={resource} refresh={refresh} t={t} />
      {service.localPlatform && <LocalSettings service={service.id} seconds={seconds} t={t} />}
    </>
  }

  function ChainEditor({ edit, service, t, resource, onClose, onDone, fallback }) {
    const [chain, setChain] = useState(edit.chain)
    const formId = useId()
    const form = useRef(null)
    const mutation = useSave(resource, service, t)
    const available = resource.value?.nodes ?? []
    const conflict = edit.revision !== resource.value?.revision
    const valid = Boolean(chain.label.trim() && chain.nodeIds.length >= 2 && chain.nodeIds.every(Boolean))
    const stale = resource.problem || conflict
    const dirty = JSON.stringify(chain) !== JSON.stringify(edit.chain)
    const guard = useFormGuard({ dirty, pending: mutation.pending, onSave: saveChanges })
    const close = () => guard.attempt(onClose)
    useBreadcrumbs([{ label: t(edit.create ? 'addChain' : 'editChain') }], {
      back: { label: t('backGroups'), onActivate: close },
    })
    function changeHops(hops) {
      mutation.clearError()
      setChain({ ...chain, nodeIds: hops })
    }
    function move(index, position) {
      const hops = [...chain.nodeIds]
      ;[hops[index], hops[position]] = [hops[position], hops[index]]
      changeHops(hops)
    }
    function saveChanges() {
      if (!valid || stale || !form.current?.reportValidity()) return false
      const definition = { ...chain, label: chain.label.trim() }
      const chains = edit.create ? [...edit.profile.chains, definition]
        : edit.profile.chains.map(entry => entry.id === chain.id ? definition : entry)
      return mutation.save(edit, { ...edit.profile, chains }, onDone)
    }
    return <div className="proxy-source-editor">
      {PageFormActions ? <PageFormActions formId={formId} dirty={dirty} pending={mutation.pending} saveDisabled={!valid || Boolean(stale)}
        onCancel={close} onReset={() => { setChain(structuredClone(edit.chain)); mutation.clearError() }} /> :
        <div className="proxy-services-toolbar"><Button type="button" onClick={close}>{t('cancel')}</Button>
          <Button type="submit" form={formId} disabled={mutation.pending || !valid || stale}>{t('save')}</Button></div>}
      {guard.dialog}
        <form ref={form} id={formId} className="proxy-services-form" onSubmit={event => { event.preventDefault(); void saveChanges() }}>
          <fieldset disabled={mutation.pending || stale}>
            <label><span><Name size={17} />{t('name')}</span>
              <input required autoFocus autoComplete="off" maxLength={100} value={chain.label}
                onChange={event => { mutation.clearError(); setChain({ ...chain, label: event.currentTarget.value }) }} />
            </label>
            <ol className="proxy-services-chain-hops" aria-label={t('chainOrder')}>
              {chain.nodeIds.map((id, index) => <li key={index} className="proxy-services-controls">
                <Select icon={Server} aria-label={t('chainHop', { index: index + 1 })} value={id} onValueChange={next => {
                  changeHops(chain.nodeIds.map((entry, position) => position === index ? next : entry))
                }}>
                  <option value="" disabled>{t('select')}</option>
                  {id && !available.some(node => node.id === id) && <option value={id}>{t('unreachable')}</option>}
                  {available.filter(node => node.id === id || !chain.nodeIds.includes(node.id)).map(node =>
                    <option key={node.id} value={node.id}>{node.label} · {node.type}</option>)}
                </Select>
                <Button type="button" variant="ghost" size="icon" disabled={index === 0} aria-label={t('moveHopUp')}
                  onClick={() => move(index, index - 1)}><ChevronDown size={17} className="proxy-services-up-arrow" /></Button>
                <Button type="button" variant="ghost" size="icon" disabled={index === chain.nodeIds.length - 1} aria-label={t('moveHopDown')}
                  onClick={() => move(index, index + 1)}><ChevronDown size={17} /></Button>
                <Button type="button" variant="ghost" size="icon" disabled={chain.nodeIds.length <= 2} aria-label={t('removeHop')}
                  onClick={() => changeHops(chain.nodeIds.filter((_, position) => position !== index))}><Remove size={17} /></Button>
              </li>)}
            </ol>
            <Button type="button" variant="outline" disabled={chain.nodeIds.length >= 6 || chain.nodeIds.length >= available.length}
              onClick={() => changeHops([...chain.nodeIds, ''])}><Plus size={17} />{t('addHop')}</Button>
          </fieldset>
          {(mutation.error || conflict) && <StatusMessage kind="error">{conflict ? t('changed') : mutation.error}</StatusMessage>}
        </form>
    </div>
  }

  function GroupEditor({ edit, service, t, resource, onClose, onDone, fallback }) {
    const navigation = useNavigation()
    const [group, setGroup] = useState(edit.group)
    const [query, setQuery] = useState('')
    const formId = useId()
    const form = useRef(null)
    const mutation = useSave(resource, service, t)
    const known = resource.value?.nodes ?? []
    const available = [...known, ...group.nodeIds.filter(id => !known.some(node => node.id === id))
      .map(id => ({ id, label: t('unreachable'), type: '' }))]
    const visible = available.filter(node => [node.label, node.type].some(value => value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
    const conflict = edit.revision !== resource.value?.revision
    const stale = resource.problem || conflict
    const dirty = JSON.stringify(group) !== JSON.stringify(edit.group)
    const guard = useFormGuard({ dirty, pending: mutation.pending, onSave: saveChanges })
    const close = () => guard.attempt(onClose)
    const fromDetail = Boolean(!edit.create && new URLSearchParams(navigation?.search ?? '').get('proxy-group'))
    useBreadcrumbs(fromDetail ? [{ label: edit.group.label, icon: Layers, onActivate: close }, { label: t('editGroup') }] :
      [{ label: t(edit.create ? 'addGroup' : 'editGroup') }], {
      back: { label: t('backGroups'), onActivate: close },
    })
    function toggle(id) {
      mutation.clearError()
      setGroup(previous => ({ ...previous, nodeIds: previous.nodeIds.includes(id)
        ? previous.nodeIds.filter(value => value !== id) : [...previous.nodeIds, id] }))
    }
    function saveChanges() {
      if (!group.label.trim() || stale || group.nodeIds.length > 200 || !form.current?.reportValidity()) return false
      const next = { ...group, label: group.label.trim() }
      const groups = edit.create ? [...(edit.profile.groups ?? []), next]
        : (edit.profile.groups ?? []).map(item => item.id === next.id ? next : item)
      return mutation.save(edit, { ...edit.profile, groups }, onDone)
    }
    return <div className="proxy-source-editor">
      {PageFormActions ? <PageFormActions formId={formId} dirty={dirty} pending={mutation.pending} saveDisabled={Boolean(stale) || !group.label.trim()}
        onCancel={close} onReset={() => { setGroup(structuredClone(edit.group)); setQuery(''); mutation.clearError() }} /> :
        <div className="proxy-services-toolbar"><Button type="button" onClick={close}>{t('cancel')}</Button>
          <Button type="submit" form={formId} disabled={mutation.pending || stale || !group.label.trim()}>{t('save')}</Button></div>}
      {guard.dialog}
        <form ref={form} id={formId} className="proxy-services-form" onSubmit={event => { event.preventDefault(); void saveChanges() }}>
          <fieldset disabled={mutation.pending || stale}>
            <label><span><Name size={17} />{t('name')}</span>
              <input required autoFocus maxLength={100} autoComplete="off" value={group.label}
                onChange={event => setGroup({ ...group, label: event.currentTarget.value })} />
            </label>
            <div className="proxy-group-picker">
              <span><Server size={17} aria-hidden="true" />{t('groupNodes')}</span>
              <SearchField label={t('searchNodes')} value={query} onChange={setQuery} />
              {visible.length ? <ul className="proxy-group-picker-list">{visible.map(node => <li key={node.id}>
                <label><input type="checkbox" checked={group.nodeIds.includes(node.id)}
                  disabled={group.nodeIds.length >= 200 && !group.nodeIds.includes(node.id)} onChange={() => toggle(node.id)} />
                  <span>{node.label}<small>{node.type}</small></span></label>
              </li>)}</ul> : <StatusMessage kind="info">{t(available.length ? 'noMatches' : 'noEligibleNodes')}</StatusMessage>}
            </div>
          </fieldset>
          {(mutation.error || conflict) && <StatusMessage kind="error">{conflict ? t('changed') : mutation.error}</StatusMessage>}
        </form>
    </div>
  }

  function Chains({ service, t, seconds, refresh, children, inlineList = false }) {
    const navigation = useNavigation()
    const resource = useProxyResource(React, 'managed-profile', { service, seconds })
    const [edit, setEdit] = useState(null)
    const [remove, setRemove] = useState(null)
    const [opened, setOpened] = useState(null)
    const [addOpen, setAddOpen] = useState(false)
    const [groupEdit, setGroupEdit] = useState(null)
    const [groupRemove, setGroupRemove] = useState(null)
    const [openedGroup, setOpenedGroup] = useState(null)
    const add = useRef(null)
    const triggers = useRef(new Map())
    const mutation = useSave(resource, service, t)
    const current = resource.value
    const parameters = new URLSearchParams(navigation?.search ?? '')
    const routeEditor = parameters.get('proxy-editor')
    const routeEditorId = parameters.get('proxy-editor-id')
    function openEditor(kind, value) {
      if (kind === 'group') setGroupEdit(value)
      else setEdit(value)
      if (!navigation) return
      const url = new URL(window.location.href)
      if (value) {
        url.searchParams.set('proxy-editor', kind + (value.create ? '-new' : '-edit'))
        url.searchParams.set('proxy-editor-id', kind === 'group' ? value.group.id : value.chain.id)
      } else { url.searchParams.delete('proxy-editor'); url.searchParams.delete('proxy-editor-id') }
      navigation.navigate(url.pathname + url.search)
    }
    useEffect(() => {
      if (!navigation) return
      if (!routeEditor) { setEdit(null); setGroupEdit(null); return }
      if (!current || edit || groupEdit || !routeEditorId) return
      if (routeEditor === 'group-new') setGroupEdit({ ...current, create: true,
        group: { id: routeEditorId, label: '', nodeIds: [] } })
      else if (routeEditor === 'group-edit') {
        const group = (current.profile.groups ?? []).find(item => item.id === routeEditorId)
        if (group) setGroupEdit({ ...current, group })
      } else if (routeEditor === 'chain-new') setEdit({ ...current, create: true,
        chain: { id: routeEditorId, label: '', nodeIds: ['', ''] } })
      else if (routeEditor === 'chain-edit') {
        const chain = current.profile.chains.find(item => item.id === routeEditorId)
        if (chain) setEdit({ ...current, chain })
      }
    }, [navigation?.search, current?.revision])
    const canAdd = !resource.problem && current && current.nodes.length >= 2 && current.profile.chains.length < 24
    const canAddGroup = !resource.problem && current && (current.profile.groups ?? []).length < 24
    const labels = new Map(current?.nodes.map(node => [node.id, node.label]))
    function onDone(kind) { openEditor(kind, null); refresh() }
    function createProxyGroup() {
      if (!canAddGroup) return
      setAddOpen(false)
      openEditor('group', { ...current, create: true, trigger: add.current, group: { id: groupId(), label: '', nodeIds: [] } })
    }
    function createChain() {
      if (!canAdd) return
      setAddOpen(false)
      openEditor('chain', { ...current, create: true, trigger: add.current, chain: { id: chainId(), label: '', nodeIds: ['', ''] } })
    }
    function managedGroup(row) {
      const id = /\[(pg-[a-f0-9]{24})\]$/.exec(row?.name ?? '')?.[1]
      return (current?.profile.groups ?? []).find(item => item.id === id)
    }
    function editProxyGroup(row) {
      const group = managedGroup(row)
      if (group && !resource.problem) openEditor('group', { ...current, group, trigger: add.current })
    }
    function removeProxyGroup(row) {
      const group = managedGroup(row)
      if (group && !resource.problem) setGroupRemove({ ...current, group, trigger: add.current })
    }
    const addControl = <Popover open={addOpen} onOpenChange={setAddOpen}>
      <PopoverTrigger asChild><Button type="button" size="icon" className="proxy-services-add-group" ref={add}
        aria-label={t('addGroup')} title={t('addGroup')} disabled={!canAddGroup && !canAdd}><Plus size={20} aria-hidden="true" /></Button></PopoverTrigger>
      <PopoverContent align="end" className="proxy-services-row-menu">
        <Button type="button" variant="ghost" disabled={!canAddGroup} onClick={createProxyGroup}><Layers size={17} />{t('addGroup')}</Button>
        <Button type="button" variant="ghost" disabled={!canAdd} onClick={createChain}><Link size={17} />{t('addChain')}</Button>
      </PopoverContent>
    </Popover>
    function groupActions(row, { header = false } = {}) {
      const group = managedGroup(row)
      if (!group) return null
      return <Popover open={openedGroup === group.id} onOpenChange={open => setOpenedGroup(open ? group.id : null)}>
        <PopoverTrigger asChild><Button type="button" variant="ghost" size="icon" className={header ? 'proxy-group-header-action' : 'proxy-group-action cordiss-card-action'}
          aria-label={t('moreSource', { label: group.label })} disabled={Boolean(resource.problem)}><More size={17} /></Button></PopoverTrigger>
        <PopoverContent align="end" className="proxy-services-row-menu">
          <Button type="button" variant="ghost" onClick={() => { setOpenedGroup(null); editProxyGroup(row) }}>
            <Pencil size={17} />{t('editGroup')}</Button>
          <Button type="button" variant="ghost" onClick={() => { setOpenedGroup(null); removeProxyGroup(row) }}>
            <Remove size={17} />{t('removeGroup')}</Button>
        </PopoverContent>
      </Popover>
    }
    const chainList = current?.profile.chains.length > 0 && <ul className="proxy-services-list">
        {current.profile.chains.map(chain => <li key={chain.id} className="proxy-services-row proxy-services-item proxy-services-menu-row">
          <Link size={17} />
          <div className="proxy-services-row-primary"><strong>{chain.label}</strong>
            <small>{chain.nodeIds.map(id => labels.get(id) ?? t('unreachable')).join(' → ')}</small>
          </div>
          {!current.availableChains.includes(chain.id) && <span className="proxy-services-row-meta">{t('unreachable')}</span>}
          <Popover open={opened === chain.id} onOpenChange={open => setOpened(open ? chain.id : null)}>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="icon" className="proxy-services-row-more" disabled={Boolean(resource.problem)}
                ref={element => {
                  if (element) triggers.current.set(chain.id, element)
                  else triggers.current.delete(chain.id)
                }}
                aria-label={t('moreSource', { label: chain.label })}><More size={17} /></Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="proxy-services-row-menu" onCloseAutoFocus={event => {
              if (edit || remove) event.preventDefault()
            }}>
              <Button type="button" variant="ghost" onClick={() => {
                setOpened(null)
                openEditor('chain', { ...current, chain, trigger: triggers.current.get(chain.id) })
              }}><Pencil size={17} />{t('editChain')}</Button>
              <Button type="button" variant="ghost" onClick={() => {
                setOpened(null)
                mutation.clearError()
                setRemove({ ...current, chain, trigger: triggers.current.get(chain.id) })
              }}>
                <Remove size={17} />{t('removeChain')}
              </Button>
            </PopoverContent>
          </Popover>
        </li>)}
      </ul>
    return <>
      <ResourceFeedback resource={resource} t={t} />
      {!edit && !groupEdit && children?.({ addControl, groupActions, chainList: inlineList ? chainList : null,
        createProxyGroup, createChain, canAddGroup: Boolean(canAddGroup), canAddChain: Boolean(canAdd),
        canEditGroup: row => Boolean(managedGroup(row)) && !resource.problem, editProxyGroup, removeProxyGroup, addRef: add })}
      {!inlineList && !edit && !groupEdit && chainList}
      {edit && <ChainEditor edit={edit} service={service} t={t} resource={resource}
        fallback={add} onClose={() => openEditor('chain', null)} onDone={() => onDone('chain')} />}
      {groupEdit && <GroupEditor edit={groupEdit} service={service} t={t} resource={resource}
        fallback={add} onClose={() => openEditor('group', null)} onDone={() => onDone('group')} />}
      {groupRemove && <Dialog open onOpenChange={open => { if (!open && !mutation.pending) setGroupRemove(null) }}>
        <DialogPanel title={t('removeGroup')} description={t('removeGroupDetail', { label: groupRemove.group.label })} icon={<Remove />}
          onCloseAutoFocus={restoreFocus(groupRemove.trigger, add)} closeLabel={t('close')} closeDisabled={mutation.pending} footer={<>
            <Button type="button" variant="outline" disabled={mutation.pending} onClick={() => setGroupRemove(null)}>{t('cancel')}</Button>
            <Button type="button" variant="destructive" disabled={mutation.pending || Boolean(resource.problem)}
              onClick={() => mutation.save(groupRemove, { ...groupRemove.profile,
                groups: (groupRemove.profile.groups ?? []).filter(item => item.id !== groupRemove.group.id) }, () => onDone(setGroupRemove))}>{t('remove')}</Button>
          </>}>
          {mutation.error && <StatusMessage kind="error">{mutation.error}</StatusMessage>}
        </DialogPanel>
      </Dialog>}
      {remove && <Dialog open onOpenChange={open => { if (!open && !mutation.pending) setRemove(null) }}>
        <DialogPanel title={t('removeChain')} description={t('removeChainDetail', { label: remove.chain.label })} icon={<Remove />}
          onCloseAutoFocus={restoreFocus(remove.trigger, add)}
          closeLabel={t('close')} closeDisabled={mutation.pending} footer={<>
            <Button type="button" variant="outline" disabled={mutation.pending} onClick={() => setRemove(null)}>{t('cancel')}</Button>
            <Button type="button" variant="destructive" disabled={mutation.pending || Boolean(resource.problem)}
              onClick={() => mutation.save(remove, { ...remove.profile, chains: remove.profile.chains.filter(chain => chain.id !== remove.chain.id) },
                () => onDone(setRemove))}>{t('remove')}</Button>
          </>}>
          {mutation.error && <StatusMessage kind="error">{mutation.error}</StatusMessage>}
        </DialogPanel>
      </Dialog>}
    </>
  }

  return { Chains, ManagedSettings, LocalSettings }
}
