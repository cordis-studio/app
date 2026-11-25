import { invoke, useProxyResource, useProxyMutation, useFeedback, formatDate, matches } from './browser-tools.jsx'
import { createProxyView } from './browser-view.jsx'
import { Rss, Layers, Server, Users, User, ChevronDown, Search, Link, More, Plus, Pencil, Rotate, Remove, Stop, Save, Name, Clock, Copy, Logs, Settings } from './icons.jsx'

const limit = 1024 * 1024
const uploadChunk = 32 * 1024
const maxAssignedNodes = 120
const sourceKinds = { url: 'remoteType', inline: 'inlineType', local: 'localType' }
const errors = {
  invalid_input: 'invalidInput', source_invalid: 'sourceInvalid', source_unavailable: 'sourceUnavailable',
  engine_conflict: 'changed', external_source_conflict: 'changed', engine_unavailable: 'gatewayUnavailable',
  node_group_in_use: 'nodeGroupInUse',
  aggregate_in_use: 'aggregateInUse',
  external_source_unavailable: 'sourceUnavailable', external_source_not_found: 'sourceUnavailable',
}

function sourceSubtitle(source, t, locale) {
  const fields = [t(sourceKinds[source.kind]), t('countNodes', { count: source.nodeCount })]
  if (source.kind === 'url') {
    fields.push(source.intervalMinutes ? t('autoMinutes', { minutes: source.intervalMinutes }) : t('autoOff'))
  }
  if (source.skipped > 0) fields.push(t('skippedNodes', { count: source.skipped }))
  if (source.insecureSkipped > 0) fields.push(t('insecureSkipped', { count: source.insecureSkipped }))
  if (source.updatedAt != null) fields.push(t('refreshedAt', { time: formatDate(source.updatedAt, locale) }))
  return fields.join(' · ')
}

function eligibleNodes(nodes) {
  return nodes.filter(node => node.assignable)
}

function eligibleAccount(subject) {
  return subject?.kind === 'user' && !subject.disabled
}

function accountText(subject, t) {
  if (!subject || subject.kind !== 'user') return t('accountUnavailable')
  if (subject.disabled) return `${subject.username} · ${t('disabled')}`
  return subject.username
}

function restoreFocus(element) {
  return event => {
    if (!element?.isConnected) return
    event.preventDefault()
    element.focus()
  }
}

export function createProxySubscriptionPages({ React, ui, useTranslation }) {
  const { useEffect, useId, useRef, useState } = React
  const { Button, Dialog, DialogPanel, Popover, PopoverContent, PopoverTrigger, Select, StatusMessage } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const PageFormActions = ui.PageFormActions
  const FieldHelp = ui.FieldHelp
  const useNavigation = ui.useWorkspaceNavigation ?? (() => null)
  const useBreadcrumbs = ui.useWorkspaceBreadcrumbs ?? (() => false)
  const useFormGuard = ui.usePageFormGuard ?? (() => ({ attempt: action => action(), dialog: null }))
  const { Empty, SearchField, Feedback, ResourceFeedback, IconButton } = createProxyView(ui)
  const HeaderSearch = ui.ToolbarSearch ?? SearchField

  function useWrite(t, refresh) {
    return useProxyMutation(React, error => {
      refresh?.()
      return t(error.status === 403 ? 'noAccess' : errors[error.code] ?? 'writeFailed')
    })
  }

  function RowMenu({ label, actions, children, disabled, card = false, primaryAction }) {
    const [open, setOpen] = useState(false)
    const press = useRef()
    const suppress = useRef(false)
    const trigger = useRef()
    function clearPress() { clearTimeout(press.current?.timer); press.current = undefined }
    useEffect(() => clearPress, [])

    return <li className={card ? 'proxy-source-card proxy-services-menu-row' : 'proxy-services-row proxy-services-item proxy-services-menu-row'}
      data-has-primary={Boolean(primaryAction) || undefined}
      onContextMenu={event => { if (!disabled) { event.preventDefault(); clearPress(); setOpen(true) } }}
      onKeyDown={event => {
        if (!disabled && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) { event.preventDefault(); setOpen(true) }
      }}
      onPointerDown={event => {
        if (disabled || event.pointerType !== 'touch' || event.target.closest('button')) return
        clearPress()
        suppress.current = false
        const start = { x: event.clientX, y: event.clientY }
        start.timer = setTimeout(() => { suppress.current = true; setOpen(true); press.current = undefined }, 550)
        press.current = start
      }}
      onPointerMove={event => {
        if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) clearPress()
      }}
      onPointerUp={clearPress} onPointerCancel={clearPress}
      onClickCapture={event => {
        if (suppress.current) { event.preventDefault(); event.stopPropagation(); suppress.current = false }
      }}>
      {children}
      {primaryAction && <IconButton className="proxy-source-update cordiss-card-action" icon={primaryAction.icon} label={primaryAction.label}
        disabled={disabled} onClick={event => primaryAction.run(event.currentTarget)} />}
      <Popover open={open && !disabled} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <IconButton buttonRef={trigger} className={'proxy-services-row-more' + (card ? ' cordiss-card-action' : '')} icon={More} label={label} disabled={disabled} />
        </PopoverTrigger>
        <PopoverContent className="proxy-services-row-menu" align="end">
          {actions.map(({ label, icon: Icon, run, disabled }) => <Button key={label} type="button" variant="ghost" disabled={disabled}
            onClick={() => { setOpen(false); run(trigger.current) }}>
            <Icon size={17} />{label}
          </Button>)}
        </PopoverContent>
      </Popover>
    </li>
  }

  function SourceEditor({ source, focus, onClose, onList, onSaved, t }) {
    const navigation = useNavigation()
    const [draft, setDraft] = useState(() => ({
      label: source?.label ?? '', kind: source?.kind ?? 'url', url: '', content: '', intervalMinutes: source?.intervalMinutes ?? 60,
      allowInsecureTls: source?.allowInsecureTls ?? false,
    }))
    const [contentError, setContentError] = useState()
    const [filePending, setFilePending] = useState(false)
    const [cacheName, setCacheName] = useState('')
    const formId = useId()
    const form = useRef(null)
    const initial = useRef({ ...draft })
    const readSequence = useRef(0)
    const mutation = useWrite(t)
    const dirty = JSON.stringify(draft) !== JSON.stringify(initial.current)
    const guard = useFormGuard({ dirty, pending: mutation.pending || filePending, onSave: saveChanges })
    const close = () => guard.attempt(onClose)
    const fromDetail = Boolean(source && new URLSearchParams(navigation?.search ?? '').get('proxy-source-detail'))
    useBreadcrumbs(fromDetail ? [{ label: source.label, onActivate: () => guard.attempt(onClose) },
      { label: t('editSource') }] : [{ label: t(source ? 'editSource' : 'addSource') }], {
      back: { label: t('upstreams'), onActivate: close },
      root: { onActivate: () => guard.attempt(onList ?? onClose) },
    })
    useEffect(() => () => { readSequence.current++ }, [])
    function update(key, value) {
      if (key === 'content' || key === 'kind') { readSequence.current++; setFilePending(false) }
      if (key === 'kind') setCacheName('')
      setDraft(previous => ({ ...previous, ...(key === 'kind' && { content: '' }), [key]: value }))
      setContentError(undefined)
      mutation.clearError()
    }
    async function onFile(event) {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (!file) return
      const version = ++readSequence.current
      setFilePending(true)
      setContentError(undefined)
      try {
        if (file.size > limit) throw new Error()
        const contents = await file.text()
        if (readSequence.current === version) { update('content', contents); setCacheName(file.name) }
      } catch {
        if (readSequence.current === version) setContentError(t('invalidFile'))
      } finally {
        if (readSequence.current === version) setFilePending(false)
      }
    }
    async function saveChanges() {
      if (mutation.pending || filePending || !form.current?.reportValidity()) return false
      const { label, kind, url, content, intervalMinutes, allowInsecureTls } = draft
      const interval = Number(intervalMinutes)
      if (kind === 'url' && interval !== 0 && (!Number.isInteger(interval) || interval < 5 || interval > 1440)) {
        setContentError(t('invalidInput')); return false
      }
      if (kind === 'url' && url.trim()) {
        try { if (new URL(url.trim()).protocol !== 'https:') throw new Error() }
        catch { setContentError(t('invalidInput')); return false }
      }
      const id = source?.id
      let name = label.trim()
      if (!name && kind === 'url' && url.trim()) {
        try { name = new URL(url.trim()).hostname } catch { setContentError(t('invalidInput')); return false }
      }
      if (!name) name = source?.label ?? t('inlineType')
      const input = {
        ...(id && { id }), label: name, kind, allowInsecureTls,
        ...(kind === 'url' && { intervalMinutes: interval, ...(url.trim() && { url: url.trim() }) }),
        ...(content.trim() && { content }),
      }
      const encoder = new TextEncoder()
      const bytes = encoder.encode(content)
      if (bytes.length > limit) {
        setContentError(t('invalidFile')); return false
      }
      if (!id && ((kind === 'url' && !input.url) || (kind === 'inline' && !input.content))) {
        setContentError(t('invalidInput')); return false
      }
      if (input.content && (bytes.length > 48 * 1024 || encoder.encode(JSON.stringify({ input })).length > 63 * 1024)) {
        const { content: _content, ...metadata } = input
        return mutation.run(async signal => {
          let upload
          try {
            ;({ upload } = await invoke('source-upload-start', metadata, signal))
            for (let offset = 0, part = 0; offset < bytes.length; offset += uploadChunk, part++) {
              const data = btoa(String.fromCharCode(...bytes.subarray(offset, offset + uploadChunk)))
              await invoke('source-upload-part', { upload, part, data }, signal)
            }
            return await invoke('source-upload-finish', { upload }, signal)
          } catch (error) {
            if (upload) void invoke('source-upload-cancel', { upload }, AbortSignal.timeout(3000)).catch(() => {})
            throw error
          }
        }, {}, onSaved)
      } else return mutation.run('source-save', input, onSaved)
    }
    return <div className="proxy-source-editor">
      {PageFormActions ? <PageFormActions formId={formId} onCancel={close} dirty={dirty} pending={mutation.pending || filePending}
        onReset={() => { readSequence.current++; setDraft({ ...initial.current }); setFilePending(false); setCacheName(''); setContentError(undefined); mutation.clearError() }} />
        : <div className="proxy-services-toolbar"><Button type="button" onClick={close}>{t('cancel')}</Button>
          <Button type="submit" form={formId} disabled={mutation.pending || filePending}>{t('save')}</Button></div>}
      {guard.dialog}
        <form ref={form} id={formId} className="proxy-services-form" onSubmit={event => { event.preventDefault(); void saveChanges() }}>
          <fieldset disabled={mutation.pending}>
            {!source && draft.kind === 'url' && <label><span><Link size={17} />{t('sourceURL')}</span>
              <input autoFocus type="password" required autoComplete="new-password" inputMode="url" spellCheck={false}
                placeholder="https://" maxLength={2048} value={draft.url} onChange={event => update('url', event.currentTarget.value)} />
            </label>}
            <details className="proxy-services-advanced" open={source ? true : undefined}>
            <summary>{t('advanced')}</summary>
            <label><span><Name size={17} />{source ? t('name') : t('optionalName')}{!source && FieldHelp && <FieldHelp description={t('autoNameHint')} />}</span>
              <input maxLength={100} autoComplete="off" value={draft.label} onChange={event => update('label', event.currentTarget.value)} />
              {!source && !FieldHelp && <small>{t('autoNameHint')}</small>}
            </label>
            {!source && <label><span><Rss size={17} />{t('sourceType')}</span>
              <Select icon={Rss} value={draft.kind} onValueChange={value => update('kind', value)}>
                <option value="url">{t('remoteType')}</option><option value="inline">{t('inlineType')}</option>
              </Select>
            </label>}
            {draft.kind === 'url' && <>
              {source && <label><span><Link size={17} />{t('sourceURL')}</span>
                <input type="password" autoComplete="new-password" inputMode="url" spellCheck={false}
                  placeholder={t('keepValue')} maxLength={2048} value={draft.url}
                  onChange={event => update('url', event.currentTarget.value)} />
              </label>}
              <label><span><Clock size={17} />{t('refreshInterval')}{FieldHelp && <FieldHelp description={t('refreshHint')} />}</span>
                <input type="number" min="0" max="1440" required inputMode="numeric" value={draft.intervalMinutes}
                  onChange={event => update('intervalMinutes', event.currentTarget.value)} />
                {!FieldHelp && <small>{t('refreshHint')}</small>}
              </label>
              <label><span><Rss size={17} />{t('cacheFile')}{FieldHelp && <FieldHelp description={t('cacheHint')} />}</span>
                <input type="file" accept=".yaml,.yml,.json,text/yaml,application/yaml,application/json" onChange={onFile} />
                {!FieldHelp && <small>{t('cacheHint')}</small>}
                {cacheName && <small>{cacheName}</small>}
              </label>
            </>}
            {draft.kind === 'inline' && <>
              {source && <small>{t('inlineUpdateHint')}</small>}
              <label><span><Logs size={17} />{t('config')}{FieldHelp && <FieldHelp description={t('configHint')} />}</span>
                <textarea value={draft.content} onChange={event => update('content', event.currentTarget.value)}
                  rows="8" required={!source || draft.allowInsecureTls && !source.allowInsecureTls} maxLength={limit} spellCheck={false} autoCapitalize="off" autoComplete="off"
                  placeholder={source ? t('keepValue') : undefined} />
                {!FieldHelp && <small>{t('configHint')}</small>}
              </label>
              <label><span><Rss size={17} />{t('chooseFile')}</span>
                <input type="file" accept=".yaml,.yml,.json,text/yaml,application/yaml,application/json" onChange={onFile} />
              </label>
            </>}
            <label className="proxy-services-insecure-option">
              <span><Settings size={17} />{t('allowInsecureTls')}{FieldHelp && <FieldHelp description={t('insecureHint')} />}</span>
              <input type="checkbox" checked={draft.allowInsecureTls} onChange={event => update('allowInsecureTls', event.currentTarget.checked)} />
              {!FieldHelp && <small>{t('insecureHint')}</small>}
            </label>
            </details>
          </fieldset>
          {(contentError || mutation.error) && <StatusMessage kind="error">{contentError ?? mutation.error}</StatusMessage>}
        </form>
    </div>
  }

  function Operation({ task, t, onClose, onDone }) {
    const mutation = useWrite(t)
    const Icon = task.icon
    return <Dialog open onOpenChange={open => { if (!open && !mutation.pending) onClose() }}>
      <DialogPanel title={t(task.title)} onCloseAutoFocus={restoreFocus(task.focus)} icon={<Icon />} description={t(task.detail)} closeLabel={t('close')}
        closeDisabled={mutation.pending} footer={<>
          <Button type="button" variant="outline" disabled={mutation.pending} onClick={onClose}>{t('cancel')}</Button>
          <Button type="button" variant={task.destructive ? 'destructive' : 'default'} disabled={mutation.pending}
            onClick={() => mutation.run(task.action, { id: task.id }, () => onDone(task.success))}><Icon size={17} />{t(task.confirm)}</Button>
        </>}>
        {mutation.error && <StatusMessage kind="error">{mutation.error}</StatusMessage>}
      </DialogPanel>
    </Dialog>
  }

  function Aggregate({ sources, nodes, t }) {
    const [query, setQuery] = useState('')
    const sourceLabels = new Map(sources.map(source => [source.id, source.label]))
    const results = nodes.filter(node => matches(query, node.label, node.type, sourceLabels.get(node.sourceId)))
    return <>
      {nodes.length > 0 && <PageToolbar className="proxy-services-toolbar"><HeaderSearch label={t('searchNodes')} value={query} onChange={setQuery} /></PageToolbar>}
      {results.length ? <ul className="proxy-node-cards" tabIndex={0}>
        {results.map(node => <li key={node.id} className="proxy-node-card">
          <div className="proxy-node-card-heading"><Server size={19} /><strong>{node.label}</strong></div>
          <div className="proxy-node-card-content"><span>{sourceLabels.get(node.sourceId)}{!node.assignable && ' · ' + t('previewOnly')}{node.insecureTls && ' · ' + t('insecureTls')}</span>
            <span>{node.type}</span></div>
        </li>)}
      </ul> : <Empty icon={Layers}>{t(nodes.length ? 'noMatches' : 'noAggregate')}</Empty>}
    </>
  }

  function Aggregates() {
    const { t } = useTranslation()
    const navigation = useNavigation()
    const resource = useProxyResource(React, 'aggregates')
    const sources = useProxyResource(React, 'sources')
    const [localEditor, setLocalEditor] = useState()
    const [localDetail, setLocalDetail] = useState()
    const [query, setQuery] = useState('')
    const [task, setTask] = useState()
    const [notice, notify] = useFeedback(React)
    const groups = resource.value?.aggregates ?? []
    const params = new URLSearchParams(navigation?.search ?? '')
    const mode = params.get('aggregate-editor')
    const selected = groups.find(group => group.id === params.get('aggregate-id'))
    const editor = navigation ? mode === 'new' ? {} : mode === 'edit' ? { group: selected, missing: !selected } : undefined : localEditor
    const detailId = navigation ? params.get('aggregate-detail') : localDetail
    const detail = groups.find(group => group.id === detailId)
    function openEditor(value) {
      if (!navigation) { setLocalEditor(value); return }
      const url = new URL(window.location.href)
      if (value) {
        url.searchParams.set('aggregate-editor', value.group ? 'edit' : 'new')
        if (value.group) url.searchParams.set('aggregate-id', value.group.id); else url.searchParams.delete('aggregate-id')
      } else { url.searchParams.delete('aggregate-editor'); url.searchParams.delete('aggregate-id') }
      navigation.navigate(url.pathname + url.search + url.hash)
    }
    function detailUrl(id) {
      const url = new URL(window.location.href)
      if (id) url.searchParams.set('aggregate-detail', id); else url.searchParams.delete('aggregate-detail')
      url.searchParams.delete('aggregate-editor'); url.searchParams.delete('aggregate-id')
      return url.pathname + url.search + url.hash
    }
    function openDetail(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault()
      if (navigation) navigation.navigate(detailUrl(id)); else setLocalDetail(id)
    }
    useBreadcrumbs(detailId && !editor ? [{ label: detail?.label ?? detailId, icon: Layers }] : [], {
      back: detailId && !editor ? { label: t('aggregateNodes'), href: detailUrl(null), onActivate: event => openDetail(event, null) } : undefined,
    })
    function complete(message) {
      resource.refresh(); openEditor(undefined); setTask(undefined)
      if (message === 'aggregateRemoved' && detailId) openDetail(null, null)
      notify(t(message))
    }
    const nodes = eligibleNodes(sources.value?.nodes ?? [])
    const visible = groups.filter(group => matches(query, group.label))
    if (resource.value && sources.value && editor) return <section className="proxy-services-page">
      {editor.missing ? <Empty icon={Layers}>{t('aggregateMissing')}</Empty> :
        <NodeGroupEditor key={editor.group?.id ?? 'new'} aggregate group={editor.group} sourceData={sources.value} t={t}
          onClose={() => openEditor(undefined)} onSaved={() => complete('saved')} />}
    </section>
    if (resource.value && sources.value && detailId) {
      const byId = new Map(nodes.map(node => [node.id, node]))
      const sourceLabels = new Map(sources.value.sources.map(source => [source.id, source.label]))
      return <section className="proxy-services-page">{detail ? <>
        <PageToolbar align="end"><Button type="button" variant="ghost" size="icon" aria-label={t('editAggregate')} title={t('editAggregate')}
          onClick={() => openEditor({ group: detail })}><Pencil size={19} /></Button></PageToolbar>
        <ul className="proxy-node-cards" tabIndex={0}>{detail.nodeIds.map(id => {
          const node = byId.get(id)
          return <li key={id} className="proxy-node-card"><div className="proxy-node-card-heading"><Server size={19} aria-hidden="true" />
            <strong>{node?.label ?? t('nodeUnavailable')}</strong></div><div className="proxy-node-card-content">
            <span>{node ? `${sourceLabels.get(node.sourceId) ?? ''} · ${node.type}${node.blocked ? ' · ' + t('blockedNode') : ''}` : t('nodeUnavailable')}</span></div></li>
        })}</ul>
      </> : <Empty icon={Layers}>{t('aggregateMissing')}</Empty>}</section>
    }
    return <section className="proxy-services-page">
      <ResourceFeedback resource={resource} t={t} />{resource.value && <ResourceFeedback resource={sources} t={t} />}
      <Feedback notice={notice} />
      {resource.value && <>
        <PageToolbar className="proxy-services-toolbar">
          {groups.length > 0 && <HeaderSearch label={t('searchAggregates')} value={query} onChange={setQuery} />}
          <Button type="button" size="icon" aria-label={t('addAggregate')} title={t('addAggregate')} className="proxy-services-primary-action"
            disabled={nodes.length < 2 || Boolean(resource.problem || sources.problem)} onClick={() => openEditor({})}><Plus size={17} aria-hidden="true" /></Button>
        </PageToolbar>
        {visible.length ? <ul className="proxy-services-list proxy-source-cards">
          {visible.map(group => <RowMenu key={group.id} card label={t('moreGrant', { label: group.label })} disabled={Boolean(resource.problem)} actions={[
            { label: t('edit'), icon: Pencil, run: () => openEditor({ group }) },
            { label: t('remove'), icon: Remove, run: focus => setTask({ focus, id: group.id, title: 'removeAggregate', confirm: 'remove',
              detail: 'removeAggregateDetail', action: 'aggregate-remove', success: 'aggregateRemoved', icon: Remove, destructive: true }) },
          ]}>
            <a className="proxy-source-card-link" href={detailUrl(group.id)} onClick={event => openDetail(event, group.id)}>
              <span className="proxy-services-group-heading"><Layers size={18} aria-hidden="true" /><strong>{group.label}</strong></span>
              <div className="proxy-services-row-primary"><small>{t('kindLoadBalance')} · {t('countNodes', { count: group.nodeIds.length })}</small></div>
            </a>
          </RowMenu>)}
        </ul> : <Empty icon={Layers}>{t(groups.length ? 'noMatches' : 'noAggregates')}</Empty>}
      </>}
      {task && <Operation task={task} t={t} onClose={() => setTask(undefined)} onDone={complete} />}
    </section>
  }

  function Upstreams({ view = 'upstreams' }) {
    const { t, locale } = useTranslation()
    const navigation = useNavigation()
    const resource = useProxyResource(React, 'sources')
    const [query, setQuery] = useState('')
    const [localEditor, setLocalEditor] = useState()
    const [localDetail, setLocalDetail] = useState()
    const editorFocus = useRef(null)
    const [task, setTask] = useState()
    const [detailMenu, setDetailMenu] = useState(false)
    const [notice, notify] = useFeedback(React)
    const quick = useWrite(t, resource.refresh)
    const sources = resource.value?.sources ?? []
    const nodes = resource.value?.nodes ?? []
    const parameters = new URLSearchParams(navigation?.search ?? '')
    const editorMode = parameters.get('proxy-source-editor')
    const editorId = parameters.get('proxy-source')
    const detailId = navigation ? parameters.get('proxy-source-detail') : localDetail
    const selectedSource = detailId && sources.find(item => item.id === detailId)
    const source = editorId ? sources.find(item => item.id === editorId) : null
    const editor = navigation ? editorMode === 'new' ? { focus: editorFocus.current }
      : editorMode === 'edit' && editorId ? { source, missing: !source, focus: editorFocus.current } : undefined : localEditor
    function openEditor(value) {
      if (!navigation) { setLocalEditor(value); return }
      if (value?.focus) editorFocus.current = value.focus
      const url = new URL(window.location.href)
      if (value) {
        url.searchParams.set('proxy-source-editor', value.source ? 'edit' : 'new')
        if (value.source) url.searchParams.set('proxy-source', value.source.id)
        else url.searchParams.delete('proxy-source')
      } else { url.searchParams.delete('proxy-source-editor'); url.searchParams.delete('proxy-source') }
      navigation.navigate(url.pathname + url.search)
    }
    function sourceUrl(id) {
      const url = new URL(window.location.href)
      if (id) url.searchParams.set('proxy-source-detail', id)
      else url.searchParams.delete('proxy-source-detail')
      url.searchParams.delete('proxy-source-editor'); url.searchParams.delete('proxy-source')
      return url.pathname + url.search + url.hash
    }
    function openDetail(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault()
      if (navigation) navigation.navigate(sourceUrl(id))
      else setLocalDetail(id)
    }
    const visible = sources.filter(source => matches(query, source.label))
    const disabled = Boolean(resource.problem || quick.pending || !resource.value)
    function complete(message) {
      resource.refresh()
      openEditor(undefined)
      setTask(undefined)
      if (message === 'removed' && detailId) openDetail(null, null)
      notify(t(message))
    }
    function actions(source) {
      return [
        ...(source.kind === 'local' ? [] : [{ label: t('edit'), icon: Pencil, run: focus => openEditor({ source, focus }) }]),
        ...(source.kind === 'url' ? [{ label: t('refreshSource'), icon: Rotate,
          run: () => quick.run('source-refresh', { id: source.id }, () => complete('refreshed')) }] : []),
        { label: t('removeSource'), icon: Remove, run: focus => setTask({
          focus, id: source.id, title: 'removeSource', confirm: 'remove', detail: 'removeSourceDetail',
          action: 'source-remove', success: 'removed', icon: Remove, destructive: true,
        }) },
      ]
    }
    function primaryAction(source) {
      if (source.kind === 'url') return { label: t('refreshSource') + ' · ' + source.label, icon: Rotate,
        run: () => quick.run('source-refresh', { id: source.id }, () => complete('refreshed')) }
      if (source.kind === 'inline') return { label: t('replaceSourceContent') + ' · ' + source.label, icon: Rotate,
        run: focus => openEditor({ source, focus }) }
      return null
    }
    useBreadcrumbs(detailId && !editor ? [{ label: selectedSource?.label ?? detailId, icon: Rss }] : [], {
      back: detailId && !editor ? { label: t('upstreams'), href: sourceUrl(null), onActivate: event => openDetail(event, null) } : undefined,
    })
    if (resource.value && editor) return <section className="proxy-services-page">
      {editor.missing ? <Empty icon={Rss}>{t('sourceUnavailable')}</Empty> :
        <SourceEditor source={editor.source} focus={editor.focus} onClose={() => openEditor(undefined)} onList={() => openDetail(null, null)}
          onSaved={() => complete('saved')} t={t} />}
    </section>
    if (resource.value && detailId) return <section className="proxy-services-page">
      {selectedSource ? <>
        <PageToolbar align="end"><Popover open={detailMenu} onOpenChange={setDetailMenu}><PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon" aria-label={t('moreSource', { label: selectedSource.label })} disabled={disabled}>
            <More size={17} aria-hidden="true" /></Button>
          </PopoverTrigger><PopoverContent className="proxy-services-row-menu" align="end">
            {actions(selectedSource).map(({ label, icon: Icon, run, disabled }) => <Button key={label} type="button" variant="ghost" disabled={disabled}
              onClick={event => { setDetailMenu(false); run(event.currentTarget) }}><Icon size={17} aria-hidden="true" />{label}</Button>)}
          </PopoverContent></Popover></PageToolbar>
        <dl className="proxy-group-properties"><div><dt><Rss size={17} aria-hidden="true" />{t('sourceType')}</dt>
          <dd>{t(sourceKinds[selectedSource.kind])}</dd></div><div><dt><Server size={17} aria-hidden="true" />{t('nodes')}</dt>
          <dd>{t('countNodes', { count: selectedSource.nodeCount })}</dd></div></dl>
        {selectedSource.error && <StatusMessage kind="error">{t(errors[selectedSource.error] ?? 'sourceUnavailable')}</StatusMessage>}
      </> : <Empty icon={Rss}>{t('sourceUnavailable')}</Empty>}
      {task && <Operation task={task} t={t} onClose={() => setTask(undefined)} onDone={complete} />}
      <Feedback notice={quick.error ? { kind: 'error', text: quick.error } : notice} />
    </section>
    return <section className="proxy-services-page">
      <ResourceFeedback resource={resource} t={t} />
      <Feedback notice={quick.error ? { kind: 'error', text: quick.error } : notice} />
      {resource.value && (view === 'aggregate' ? <Aggregate sources={sources} nodes={nodes} t={t} /> :
        <div className="proxy-services-view">
          <PageToolbar className="proxy-services-toolbar">
            {sources.length > 0 && <HeaderSearch label={t('searchSources')} value={query} onChange={setQuery} />}
            <Button type="button" size="icon" variant="ghost" aria-label={t('addSource')} title={t('addSource')}
              className="proxy-services-primary-action" disabled={disabled} onClick={event => openEditor({ focus: event.currentTarget })}>
              <Plus size={17} aria-hidden="true" />
            </Button>
          </PageToolbar>
          {visible.length ? <ul className="proxy-services-list proxy-source-cards">
            {visible.map(source => <RowMenu key={source.id} label={t('moreSource', { label: source.label })}
              actions={actions(source)} primaryAction={primaryAction(source)} disabled={disabled} card>
              <a className="proxy-source-card-link" href={sourceUrl(source.id)} onClick={event => openDetail(event, source.id)}>
              <span className="proxy-services-group-heading"><Rss size={18} aria-hidden="true" /><strong>{source.label}</strong></span>
              <div className="proxy-services-row-primary">
                <small>{sourceSubtitle(source, t, locale)}</small>
                {source.error && <small className="proxy-services-row-error">{t(errors[source.error] ?? 'sourceUnavailable')}</small>}
              </div></a>
            </RowMenu>)}
          </ul> : <Empty icon={Rss}>{t(sources.length ? 'noMatches' : 'noSources')}</Empty>}
        </div>)}
      {resource.value && task && <Operation task={task} t={t} onClose={() => setTask(undefined)} onDone={complete} />}
    </section>
  }

  function AccountPicker({ subjects, value, onChange, disabled, t }) {
    const [open, setOpen] = useState(false)
    const [query, setQuery] = useState('')
    const [active, setActive] = useState(0)
    const search = useRef()
    const listId = useId()
    const labelId = useId()
    const valueId = useId()
    const eligible = subjects.filter(eligibleAccount)
    const visible = eligible.filter(subject => matches(query, subject.username))
    const current = subjects.find(subject => subject.id === value)
    const index = Math.min(active, Math.max(visible.length - 1, 0))
    const optionId = index => `${listId}-option-${index}`
    function select(subject) {
      if (!subject) return
      onChange(subject.id)
      setOpen(false)
    }
    function onKeyDown(event) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (!visible.length) return
        const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length
        setActive(next)
        document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' })
      } else if (event.key === 'Enter') {
        event.preventDefault()
        select(visible[index])
      }
    }
    return <div className="proxy-services-account-field">
      <span id={labelId}><User size={17} />{t('account')}</span>
      <Popover open={open && !disabled} onOpenChange={next => { setOpen(next); if (next) { setQuery(''); setActive(0) } }}>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" className="cordiss-select-trigger proxy-services-account-trigger" disabled={disabled}
            aria-labelledby={`${labelId} ${valueId}`} onKeyDown={event => {
              if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); setQuery(''); setActive(0) }
            }}>
            <User size={17} /><span id={valueId}>{current ? accountText(current, t) : value ? t('accountUnavailable') : t('chooseAccount')}</span><ChevronDown className="cordiss-select-chevron" size={16} />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="proxy-services-account-popover" onOpenAutoFocus={event => {
          event.preventDefault(); search.current?.focus()
        }}>
          <label className="proxy-services-search">
            <Search size={17} /><span className="sr-only">{t('searchAccounts')}</span>
            <input ref={search} type="search" placeholder={t('searchAccounts')} value={query} role="combobox"
              aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
              aria-activedescendant={visible.length ? optionId(index) : undefined}
              onChange={event => { setQuery(event.currentTarget.value); setActive(0) }} onKeyDown={onKeyDown} />
          </label>
          <ul id={listId} className="proxy-services-account-options" role="listbox" aria-label={t('account')}>
            {visible.map((subject, position) => <li key={subject.id} id={optionId(position)} role="option"
              aria-selected={subject.id === value} data-active={position === index}
              onMouseMove={() => setActive(position)} onMouseDown={event => event.preventDefault()} onClick={() => select(subject)}>{subject.username}</li>)}
          </ul>
          {!visible.length && <div className="proxy-services-account-empty" role="status">{t(eligible.length ? 'noMatches' : 'noAccounts')}</div>}
        </PopoverContent>
      </Popover>
    </div>
  }

  function availableRoutes(sourceData, aggregates, t) {
    const nodes = eligibleNodes(sourceData.nodes)
    const known = new Set(nodes.map(node => node.id))
    const blocked = new Set(nodes.filter(node => node.blocked).map(node => node.id))
    return [...nodes, ...aggregates.filter(item => item.nodeIds.length >= 2 && item.nodeIds.every(id => known.has(id))).map(item => ({
      id: item.id, label: item.label, type: t('kindLoadBalance'), sourceId: '__aggregate__', assignable: true,
      blocked: item.blocked || item.nodeIds.every(id => blocked.has(id)),
    }))]
  }

  function NodeGroupEditor({ group, sourceData, aggregates = [], aggregate = false, onClose, onSaved, t }) {
    const [label, setLabel] = useState(group?.label ?? '')
    const [chosen, choose] = useState(() => new Set(group?.nodeIds ?? []))
    const [names, setNames] = useState(() => Object.fromEntries((group?.nodeNames ?? []).map(entry => [entry.id, entry.name])))
    const [query, setQuery] = useState('')
    const mutation = useWrite(t)
    const formId = useId()
    const form = useRef(null)
    const initial = useRef({ label, nodeIds: [...chosen], names: { ...names } })
    const dirty = label !== initial.current.label || JSON.stringify([...chosen].sort()) !== JSON.stringify([...initial.current.nodeIds].sort()) ||
      JSON.stringify(names) !== JSON.stringify(initial.current.names)
    const guard = useFormGuard({ dirty, pending: mutation.pending, onSave: saveChanges })
    const close = () => guard.attempt(onClose)
    useBreadcrumbs([{ label: t(aggregate ? group ? 'editAggregate' : 'addAggregate' : group ? 'editNodeGroup' : 'addNodeGroup') }], {
      back: { label: t(aggregate ? 'aggregateNodes' : 'nodeGroups'), onActivate: close } })
    const nodes = aggregate ? eligibleNodes(sourceData.nodes) : availableRoutes(sourceData, aggregates, t)
    const sourceLabels = new Map(sourceData.sources.map(source => [source.id, source.label]))
    sourceLabels.set('__aggregate__', t('aggregateNodes'))
    const nodeIds = nodes.filter(node => chosen.has(node.id)).map(node => node.id)
    const atLimit = nodeIds.length >= maxAssignedNodes
    const visible = nodes.filter(node => matches(query, node.label, node.type, sourceLabels.get(node.sourceId)))
    function toggle(id) {
      choose(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next })
    }
    function saveChanges() {
      if (!label.trim() || nodeIds.length < (aggregate ? 2 : 1) || !form.current?.reportValidity()) return false
      const nodeNames = nodeIds.flatMap(id => names[id]?.trim() ? [{ id, name: names[id].trim() }] : [])
      return mutation.run(aggregate ? 'aggregate-save' : 'node-group-save', {
        ...(group && { id: group.id }), label: label.trim(), nodeIds, ...(!aggregate && { nodeNames }),
      }, onSaved)
    }
    return <div className="proxy-source-editor">
      {PageFormActions ? <PageFormActions formId={formId} dirty={dirty} pending={mutation.pending} saveDisabled={nodeIds.length < (aggregate ? 2 : 1)}
        onCancel={close} onReset={() => { setLabel(initial.current.label); choose(new Set(initial.current.nodeIds)); setNames(initial.current.names); setQuery(''); mutation.clearError() }} /> :
        <div className="proxy-services-toolbar"><Button type="button" onClick={close}>{t('cancel')}</Button>
          <Button type="submit" form={formId} disabled={mutation.pending || nodeIds.length < (aggregate ? 2 : 1)}>{t('save')}</Button></div>}
      {guard.dialog}
      <form ref={form} id={formId} className="proxy-services-form" onSubmit={event => { event.preventDefault(); void saveChanges() }}>
        <fieldset disabled={mutation.pending}>
          <label><span><Name size={17} />{t('name')}</span><input autoFocus required maxLength={100} autoComplete="off"
            value={label} onChange={event => setLabel(event.currentTarget.value)} /></label>
        </fieldset>
        <fieldset className="proxy-services-pick-nodes" disabled={mutation.pending}>
          <legend>{t('pickNodes')}</legend>
          <SearchField label={t('searchNodes')} value={query} onChange={setQuery} />
          {atLimit && <small>{t('assignmentLimit', { count: maxAssignedNodes })}</small>}
          {visible.length ? <ul className="proxy-services-list">
            {visible.map(node => <li key={node.id} className="proxy-services-item"><label className="proxy-services-pick-row">
              <input type="checkbox" checked={chosen.has(node.id)} disabled={atLimit && !chosen.has(node.id)} onChange={() => toggle(node.id)} />
              <span><strong>{node.label}</strong><small>{sourceLabels.get(node.sourceId)} · {node.type}{node.blocked && ' · ' + t('blockedNode')}{node.insecureTls && ' · ' + t('insecureTls')}</small></span>
            </label>{!aggregate && chosen.has(node.id) && <label className="proxy-node-alias"><span>{t('downstreamNodeName')}{FieldHelp && <FieldHelp description={t('downstreamNodeNameHint')} />}</span>
              <input maxLength={160} autoComplete="off" value={names[node.id] ?? ''} placeholder={t('downstreamDefault')}
                onChange={event => { const value = event.currentTarget.value; setNames(previous => ({ ...previous, [node.id]: value })) }} /></label>}</li>)}
          </ul> : <StatusMessage kind="info">{t(nodes.length ? 'noMatches' : 'noAggregate')}</StatusMessage>}
        </fieldset>
        {mutation.error && <StatusMessage kind="error">{mutation.error}</StatusMessage>}
      </form>
    </div>
  }

  function NodeGroups() {
    const { t } = useTranslation()
    const navigation = useNavigation()
    const resource = useProxyResource(React, 'node-groups')
    const sources = useProxyResource(React, 'sources')
    const aggregateResource = useProxyResource(React, 'aggregates')
    const [localEditor, setLocalEditor] = useState()
    const [localDetail, setLocalDetail] = useState()
    const [query, setQuery] = useState('')
    const [task, setTask] = useState()
    const [notice, notify] = useFeedback(React)
    const focus = useRef(null)
    const groups = resource.value?.groups ?? []
    const params = new URLSearchParams(navigation?.search ?? '')
    const mode = params.get('node-group-editor')
    const selected = groups.find(group => group.id === params.get('node-group'))
    const detailId = navigation ? params.get('node-group-detail') : localDetail
    const detail = groups.find(group => group.id === detailId)
    const editor = navigation ? mode === 'new' ? {} : mode === 'edit' ? { group: selected, missing: !selected } : undefined : localEditor
    function openEditor(value) {
      if (!navigation) { setLocalEditor(value); return }
      if (value?.focus) focus.current = value.focus
      const url = new URL(window.location.href)
      if (value) {
        url.searchParams.set('node-group-editor', value.group ? 'edit' : 'new')
        if (value.group) url.searchParams.set('node-group', value.group.id); else url.searchParams.delete('node-group')
      } else { url.searchParams.delete('node-group-editor'); url.searchParams.delete('node-group') }
      navigation.navigate(url.pathname + url.search)
    }
    function detailUrl(id) {
      const url = new URL(window.location.href)
      if (id) url.searchParams.set('node-group-detail', id); else url.searchParams.delete('node-group-detail')
      url.searchParams.delete('node-group-editor'); url.searchParams.delete('node-group')
      return url.pathname + url.search + url.hash
    }
    function openDetail(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault()
      if (navigation) navigation.navigate(detailUrl(id)); else setLocalDetail(id)
    }
    useBreadcrumbs(detailId && !editor ? [{ label: detail?.label ?? detailId, icon: Layers }] : [], {
      back: detailId && !editor ? { label: t('nodeGroups'), href: detailUrl(null), onActivate: event => openDetail(event, null) } : undefined,
    })
    function complete(message) { resource.refresh(); openEditor(undefined); setTask(undefined); if (message === 'nodeGroupRemoved' && detailId) openDetail(null, null); notify(t(message)) }
    const aggregates = aggregateResource.value?.aggregates ?? []
    const nodes = sources.value ? availableRoutes(sources.value, aggregates, t) : []
    const visible = groups.filter(group => matches(query, group.label))
    if (resource.value && sources.value && aggregateResource.value && editor) return <section className="proxy-services-page">
      {editor.missing ? <Empty icon={Layers}>{t('nodeGroupMissing')}</Empty> :
        <NodeGroupEditor key={editor.group?.id ?? 'new'} group={editor.group} sourceData={sources.value} aggregates={aggregates} t={t}
          onClose={() => openEditor(undefined)} onSaved={() => complete('saved')} />}
    </section>
    if (resource.value && sources.value && aggregateResource.value && detailId) {
      const byId = new Map(nodes.map(node => [node.id, node]))
      const sourceLabels = new Map(sources.value.sources.map(source => [source.id, source.label]))
      sourceLabels.set('__aggregate__', t('aggregateNodes'))
      const names = new Map(detail?.nodeNames?.map(entry => [entry.id, entry.name]) ?? [])
      return <section className="proxy-services-page">
        {detail ? <>
          <PageToolbar align="end"><Button type="button" variant="ghost" size="icon" aria-label={t('editNodeGroup')} title={t('editNodeGroup')}
            onClick={event => openEditor({ group: detail, focus: event.currentTarget })}><Pencil size={19} /></Button></PageToolbar>
          <ul className="proxy-node-cards" tabIndex={0}>{detail.nodeIds.map((id, index) => {
            const node = byId.get(id)
            const original = node?.label ?? t('nodeUnavailable')
            return <li key={id} className="proxy-node-card">
              <div className="proxy-node-card-heading"><Server size={19} aria-hidden="true" /><strong title={original}>{original}</strong></div>
              <div className="proxy-node-card-content"><span>{node ? `${sourceLabels.get(node.sourceId) ?? ''} · ${node.type}${node.blocked ? ' · ' + t('blockedNode') : ''}` : t('nodeUnavailable')}</span></div>
              <div className="proxy-node-card-content"><span>{t('downstreamNodeName')}: {names.get(id) ?? `${index + 1} · ${original}`}</span></div>
            </li>
          })}</ul>
        </> : <Empty icon={Layers}>{t('nodeGroupMissing')}</Empty>}
      </section>
    }
    return <section className="proxy-services-page">
      <ResourceFeedback resource={resource} t={t} />
      {resource.value && <ResourceFeedback resource={sources} t={t} />}
      {resource.value && <ResourceFeedback resource={aggregateResource} t={t} />}
      <Feedback notice={notice} />
      {resource.value && <>
        <PageToolbar className="proxy-services-toolbar">
          {groups.length > 0 && <HeaderSearch label={t('searchNodeGroups')} value={query} onChange={setQuery} />}
          <Button type="button" size="icon" aria-label={t('addNodeGroup')} title={t('addNodeGroup')}
            className="proxy-services-primary-action" disabled={!nodes.length || Boolean(resource.problem || sources.problem)}
            onClick={event => openEditor({ focus: event.currentTarget })}><Plus size={17} aria-hidden="true" /></Button>
        </PageToolbar>
        {visible.length ? <ul className="proxy-services-list proxy-source-cards">
          {visible.map(group => <RowMenu key={group.id} card label={t('moreGrant', { label: group.label })} disabled={Boolean(resource.problem)} actions={[
            { label: t('edit'), icon: Pencil, run: focus => openEditor({ group, focus }) },
            { label: t('remove'), icon: Remove, run: focus => setTask({ focus, id: group.id, title: 'removeNodeGroup', confirm: 'remove',
              detail: 'removeNodeGroupDetail', action: 'node-group-remove', success: 'nodeGroupRemoved', icon: Remove, destructive: true }) },
          ]}>
            <a className="proxy-source-card-link" href={detailUrl(group.id)} onClick={event => openDetail(event, group.id)}>
              <span className="proxy-services-group-heading"><Layers size={18} aria-hidden="true" /><strong>{group.label}</strong></span>
              <div className="proxy-services-row-primary"><small>{t('countNodes', { count: group.nodeIds.length })}</small></div>
            </a>
          </RowMenu>)}
        </ul> : <Empty icon={Layers}>{t(groups.length ? 'noMatches' : 'noNodeGroups')}</Empty>}
      </>}
      {task && <Operation task={task} t={t} onClose={() => setTask(undefined)} onDone={complete} />}
    </section>
  }

  function ShareEditor({ grant, focus, groups, accounts, onClose, onSaved, t }) {
    const [label, setLabel] = useState(grant?.label ?? '')
    const [accountId, setAccount] = useState(grant?.accountId ?? '')
    const [groupId, setGroup] = useState(grant?.groupId ?? (grant ? '__legacy__' : ''))
    const mutation = useWrite(t, accounts.refresh)
    const formId = useId()
    const form = useRef(null)
    const initial = useRef({ label, accountId, groupId })
    const dirty = label !== initial.current.label || accountId !== initial.current.accountId || groupId !== initial.current.groupId
    const guard = useFormGuard({ dirty, pending: mutation.pending, onSave: saveChanges })
    const close = () => guard.attempt(onClose)
    useBreadcrumbs([{ label: t(grant ? 'editShare' : 'addShare') }], {
      back: { label: t('sharing'), onActivate: close },
    })
    const subjects = accounts.value?.subjects ?? []
    const selectedAccount = subjects.find(subject => subject.id === accountId)
    const accountReady = !accounts.problem && eligibleAccount(selectedAccount)
    const groupReady = groupId === '__legacy__' ? Boolean(grant?.nodeIds.length) : groups.some(group => group.id === groupId && group.nodeIds.length)
    function saveChanges() {
      if (!label.trim() || !accountReady || !groupReady || !form.current?.reportValidity()) return false
      return mutation.run('share-save', { ...(grant && { id: grant.id }), label: label.trim(), accountId: accountId.trim(),
        ...(groupId === '__legacy__' ? { nodeIds: grant.nodeIds } : { groupId }) }, onSaved)
    }
    return <div className="proxy-source-editor">
      {PageFormActions ? <PageFormActions formId={formId} dirty={dirty} pending={mutation.pending} saveDisabled={!groupReady || !accountReady}
        onCancel={close} onReset={() => { setLabel(initial.current.label); setAccount(initial.current.accountId);
          setGroup(initial.current.groupId); mutation.clearError() }} /> :
        <div className="proxy-services-toolbar"><Button type="button" onClick={close}>{t('cancel')}</Button>
          <Button type="submit" form={formId} disabled={mutation.pending || !groupReady || !accountReady}>{t('save')}</Button></div>}
      {guard.dialog}
        <form ref={form} id={formId} className="proxy-services-form" onSubmit={event => { event.preventDefault(); void saveChanges() }}>
          <fieldset disabled={mutation.pending}>
            <label><span><Name size={17} />{t('name')}</span>
              <input autoFocus required maxLength={100} autoComplete="off" value={label} onChange={event => setLabel(event.currentTarget.value)} />
            </label>
            <AccountPicker subjects={subjects} value={accountId} onChange={setAccount}
              disabled={Boolean(grant || mutation.pending || accounts.problem || !accounts.value)} t={t} />
            {accounts.problem && <StatusMessage kind="error">{t(accounts.problem === 'noAccess' ? 'accountNoAccess' : accounts.problem)}</StatusMessage>}
            {!accounts.value && !accounts.problem && <StatusMessage kind="info">{t('dataLoading')}</StatusMessage>}
            {accounts.value && !accounts.problem && accountId && !accountReady &&
              <StatusMessage kind="error">{t('accountUnavailable')}</StatusMessage>}
            <label><span><Layers size={17} />{t('nodeGroup')}{FieldHelp && <FieldHelp description={t('nodeGroupHelp')} />}</span>
              <Select value={groupId} onValueChange={setGroup} disabled={mutation.pending}>
                <option value="">{t('chooseNodeGroup')}</option>
                {grant && !grant.groupId && <option value="__legacy__">{t('legacyAssignment')}</option>}
                {groups.map(group => <option key={group.id} value={group.id} disabled={!group.nodeIds.length}>{group.label} · {t('countNodes', { count: group.nodeIds.length })}</option>)}
              </Select>
            </label>
            {!groups.length && <small>{t('createNodeGroupFirst')}</small>}
          </fieldset>
          {mutation.error && <StatusMessage kind="error">{mutation.error}</StatusMessage>}
        </form>
    </div>
  }

  function Sharing() {
    const { t } = useTranslation()
    const navigation = useNavigation()
    const sharing = useProxyResource(React, 'sharing')
    const sources = useProxyResource(React, 'sources')
    const groupResource = useProxyResource(React, 'node-groups')
    const aggregateResource = useProxyResource(React, 'aggregates')
    const accounts = useProxyResource(React, 'list-subjects', { namespace: 'identity' })
    const [query, setQuery] = useState('')
    const [localEditor, setLocalEditor] = useState()
    const editorFocus = useRef(null)
    const [task, setTask] = useState()
    const [notice, notify] = useFeedback(React)
    const grants = sharing.value?.grants ?? []
    const groups = groupResource.value?.groups ?? []
    const parameters = new URLSearchParams(navigation?.search ?? '')
    const editorMode = parameters.get('proxy-share-editor')
    const editorId = parameters.get('proxy-share')
    const selectedGrant = editorId && grants.find(grant => grant.id === editorId)
    const editor = navigation ? editorMode === 'new' ? { focus: editorFocus.current } :
      editorMode === 'edit' && editorId ? { grant: selectedGrant, missing: !selectedGrant, focus: editorFocus.current } : undefined : localEditor
    function openEditor(value) {
      if (!navigation) { setLocalEditor(value); return }
      if (value?.focus) editorFocus.current = value.focus
      const url = new URL(window.location.href)
      if (value) {
        url.searchParams.set('proxy-share-editor', value.grant ? 'edit' : 'new')
        if (value.grant) url.searchParams.set('proxy-share', value.grant.id); else url.searchParams.delete('proxy-share')
      } else { url.searchParams.delete('proxy-share-editor'); url.searchParams.delete('proxy-share') }
      navigation.navigate(url.pathname + url.search)
    }
    const nodes = sources.value ? availableRoutes(sources.value, aggregateResource.value?.aggregates ?? [], t) : []
    const eligibleIds = new Set(nodes.filter(node => !node.blocked).map(node => node.id))
    const subjects = accounts.value?.subjects ?? []
    const subjectFor = grant => subjects.find(subject => subject.id === grant.accountId)
    const recipientText = grant => accounts.problem === 'noAccess' || !grant.accountId
      ? t('accountNoAccess') : accounts.problem || !accounts.value ? t('accountUnavailable') : accountText(subjectFor(grant), t)
    const visible = grants.filter(grant => matches(query, grant.label, accounts.problem ? undefined : subjectFor(grant)?.username))
    const canEdit = Boolean(sharing.value?.ready && groupResource.value && aggregateResource.value && !sharing.problem && !sources.problem && !groupResource.problem && !aggregateResource.problem && nodes.length)
    const canCreate = canEdit && groups.some(group => group.nodeIds.length)
    function complete(message) {
      sharing.refresh()
      openEditor(undefined)
      setTask(undefined)
      notify(t(message))
    }
    function actions(grant) {
      return [
        { label: t('edit'), icon: Pencil, disabled: !canEdit, run: focus => openEditor({ grant, focus }) },
        { label: t('rotate'), icon: Rotate, run: focus => setTask({
          focus, id: grant.id, title: 'rotate', confirm: 'rotate', detail: 'rotateDetail',
          action: 'share-rotate', success: 'rotated', icon: Rotate,
        }) },
        { label: t('revoke'), icon: Stop, run: focus => setTask({
          focus, id: grant.id, title: 'revoke', confirm: 'revoke', detail: 'revokeDetail',
          action: 'share-revoke', success: 'revoked', icon: Stop, destructive: true,
        }) },
      ]
    }
    if (sharing.value && groupResource.value && editor) return <section className="proxy-services-page">
      {editor.missing ? <Empty icon={Users}>{t('accountUnavailable')}</Empty> :
        <ShareEditor key={editor.grant?.id ?? 'new'} grant={editor.grant} focus={editor.focus} groups={groups} accounts={accounts} t={t}
          onClose={() => openEditor(undefined)} onSaved={() => complete('saved')} />}
    </section>
    return <section className="proxy-services-page">
      <ResourceFeedback resource={sharing} t={t} />
      {sharing.value && <ResourceFeedback resource={sources} t={t} />}
      {sharing.value && <ResourceFeedback resource={groupResource} t={t} />}
      {sharing.value && <ResourceFeedback resource={aggregateResource} t={t} />}
      <Feedback notice={notice} />
      {sharing.value && <>
        <PageToolbar className="proxy-services-toolbar">
          {grants.length > 0 && <HeaderSearch label={t('searchShares')} value={query} onChange={setQuery} />}
          <Button type="button" size="icon" aria-label={t('addShare')} title={t('addShare')}
            className="proxy-services-primary-action" disabled={!canCreate} onClick={event => openEditor({ focus: event.currentTarget })}>
            <Plus size={17} aria-hidden="true" />
          </Button>
        </PageToolbar>
        {!sharing.value.ready && <StatusMessage kind="info">{t('gatewayUnavailable')}</StatusMessage>}
        {sharing.value.ready && sources.value && !nodes.length && <StatusMessage kind="info">{t('noAggregate')}</StatusMessage>}
        {sharing.value.ready && nodes.length > 0 && groupResource.value && !groups.some(group => group.nodeIds.length) && <StatusMessage kind="info">{t('createNodeGroupFirst')}</StatusMessage>}
        {visible.length ? <ul className="proxy-services-list">
          {visible.map(grant => <RowMenu key={grant.id} label={t('moreGrant', { label: grant.label })}
            actions={actions(grant)} disabled={Boolean(sharing.problem)}>
            <Users size={18} /><div className="proxy-services-row-primary">
              <strong>{grant.label}</strong><small>{recipientText(grant)} · {groups.find(group => group.id === grant.groupId)?.label ?? t('legacyAssignment')}</small>
            </div>
            <span className="proxy-services-row-meta">
              {t('countSummaryNodes', { active: grant.nodeIds.filter(id => eligibleIds.has(id)).length, total: grant.nodeIds.length })}
            </span>
          </RowMenu>)}
        </ul> : <Empty icon={Users}>{t(grants.length ? 'noMatches' : 'noShares')}</Empty>}
      </>}
      {sharing.value && task && <Operation task={task} t={t} onClose={() => setTask(undefined)} onDone={complete} />}
    </section>
  }

  function SubscriptionLink({ subscription, focus, onClose, t }) {
    const [result, setResult] = useState()
    const [notice, notify] = useFeedback(React)
    const field = useRef()
    useEffect(() => {
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)])
      invoke('subscription', { id: subscription.id }, signal).then(({ url }) => {
        if (!controller.signal.aborted) setResult({ url })
      }).catch(error => {
        if (!controller.signal.aborted) setResult({ error: error.status === 403 ? 'noAccess' : errors[error.code] ?? 'unavailable' })
      })
      return () => controller.abort()
    }, [subscription.id])
    async function copy() {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(result.url)
          notify(t('copied'))
          return
        }
      } catch { /* Use the selected input when browser clipboard access is denied. */ }
      const input = field.current
      if (!input) return
      input.focus()
      input.select()
      let copied = false
      try { copied = document.execCommand?.('copy') === true } catch {}
      if (copied) notify(t('copied'))
      else notify(t('copyFailed'), 'error')
    }
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPanel title={t('link')} onCloseAutoFocus={restoreFocus(focus)} icon={<Link />} closeLabel={t('close')} description={t('linkHint')}
        footer={<Button type="button" disabled={!result?.url} onClick={copy}><Copy size={17} />{t('copyLink')}</Button>}>
        {!result && <StatusMessage kind="info">{t('dataLoading')}</StatusMessage>}
        {result?.error && <StatusMessage kind="error">{t(result.error)}</StatusMessage>}
        {result?.url && <div className="proxy-services-form">
          <input ref={field} aria-label={t('link')} value={result.url} readOnly autoComplete="off" spellCheck={false} />
        </div>}
        <Feedback notice={notice} />
      </DialogPanel>
    </Dialog>
  }

  function Subscriptions() {
    const { t } = useTranslation()
    const resource = useProxyResource(React, 'subscriptions')
    const [selected, select] = useState()
    const subscriptions = resource.value?.subscriptions ?? []
    const subscription = resource.value?.ready && !resource.problem && subscriptions.find(item => item.id === selected?.id && item.ready && item.nodeCount)
    useEffect(() => {
      if (selected && !subscription) select(undefined)
    }, [selected, subscription])
    return <section className="proxy-services-page">
      <ResourceFeedback resource={resource} t={t} />
      {resource.value && <>
        {subscriptions.length > 0 && !resource.value.ready && <StatusMessage kind="info">{t('gatewayUnavailable')}</StatusMessage>}
        {subscriptions.length ? <ul className="proxy-services-list proxy-services-scroll-list">
          {subscriptions.map(item => <li key={item.id} className="proxy-services-row proxy-services-item">
            <Link size={18} /><div className="proxy-services-row-primary">
              <strong>{item.label}</strong>
              <small>{item.nodeCount ? t('countNodes', { count: item.nodeCount }) : t('noEligibleNodes')}
                {item.ready && item.nodeCount > 1 && ' · ' + t('kindLoadBalance')}
                {!item.ready && resource.value.ready && ' · ' + t('grantUnavailable')}
              </small>
            </div>
            <Button type="button" variant="outline" disabled={!resource.value.ready || !item.ready || !item.nodeCount || Boolean(resource.problem)}
              onClick={event => select({ id: item.id, focus: event.currentTarget })}><Link size={17} />{t('viewLink')}</Button>
          </li>)}
        </ul> : <Empty icon={Link}>{t('noSubscriptions')}</Empty>}
      </>}
      {subscription && <SubscriptionLink key={subscription.id} subscription={subscription} focus={selected?.focus} t={t} onClose={() => select(undefined)} />}
    </section>
  }

  return { Upstreams, Sharing, Subscriptions, NodeGroups, Aggregates }
}
