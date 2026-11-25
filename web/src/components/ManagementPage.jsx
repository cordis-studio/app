import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import { Button as HostButton } from './ui/button.jsx'
import './management-page.css'

const pendingRead = { phase: 'loading' }
const emptyReads = new Map()
const terminalTasks = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])
const activeTasks = new Set(['queued', 'running', 'cancelling'])
const taskInterval = 2_000
const sourceReadTimeout = 4_500

function textFor(mapping, key) {
  return mapping && Object.hasOwn(mapping, key) ? mapping[key] : undefined
}

function errorText(labels, error) {
  return textFor(labels.errors, error?.code) ?? labels.unavailable
}

function useManagementReads(sections, request, deferResourcesUntilReady) {
  const cache = useRef(new Map())
  // Localizing a section can recreate the descriptor without changing its sources.
  const plan = JSON.stringify(sections.map(section => {
    const primary = typeof section.source === 'string' && section.source ? section.source : null
    const sources = [...new Set([
      primary,
      ...(section.tables ?? []).flatMap(table => [table.source ?? primary, table.relatedSource]),
      ...(section.forms ?? []).map(form => form.source),
    ].filter(source => typeof source === 'string' && source))].sort()
    return { primary, sources }
  }).filter(({ sources }) => sources.length > 0))
  const read = useCallback(async signal => {
    const requests = new Map()
    function load(source) {
      if (!requests.has(source)) {
        requests.set(source, (async () => {
          const controller = new AbortController()
          const abort = () => controller.abort(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
          let timedOut = false
          const timeout = setTimeout(() => {
            timedOut = true
            controller.abort()
          }, sourceReadTimeout)
          try {
            const value = await request(source, {}, { signal: controller.signal })
            signal.throwIfAborted()
            if (timedOut) return [source, { phase: 'unavailable', code: 'read_timeout', value: cache.current.get(source) }]
            cache.current.set(source, value)
            return [source, { phase: 'ready', value }]
          } catch (error) {
            if (signal.aborted) throw error
            if (error?.status === 401 || error?.status === 403) cache.current.delete(source)
            return [source, { phase: 'unavailable', code: timedOut ? 'read_timeout' : error?.code, value: cache.current.get(source) }]
          } finally {
            clearTimeout(timeout)
            signal.removeEventListener('abort', abort)
          }
        })())
      }
      return requests.get(source)
    }
    await Promise.all(JSON.parse(plan).map(async ({ primary, sources }) => {
      if (deferResourcesUntilReady && primary) {
        const [, entry] = await load(primary)
        if (entry.phase !== 'ready' && entry.value === undefined) return
      }
      await Promise.all(sources.map(load))
    }))
    return Promise.all(requests.values())
  }, [request, plan, deferResourcesUntilReady])
  const { state, refresh } = useRevalidatedResource(plan === '[]' ? null : read, undefined, {
    timeoutCode: 'read_timeout', timeoutMs: 6_000,
  })
  const entries = useMemo(() => state.phase === 'ready' ? new Map(state.value) : emptyReads, [state])
  return {
    entryFor: source => entries.get(source) ?? (state.phase === 'unavailable'
      ? { ...state, value: cache.current.get(source) }
      : pendingRead),
    refresh,
  }
}

function useManagementAction({ request, watchTask, canManage, refresh }) {
  const [operation, setOperation] = useState(null)
  const running = useRef(null)
  const taskId = operation?.taskId
  const readTask = useCallback(signal => watchTask(taskId, { signal }), [watchTask, taskId])
  const { state: task } = useRevalidatedResource(taskId ? readTask : null, taskInterval)

  useEffect(() => {
    setOperation(null)
    return () => {
      running.current?.abort()
      running.current = null
    }
  }, [request, watchTask, canManage])

  const finish = useCallback((controller, state) => {
    if (running.current !== controller) return
    running.current = null
    setOperation(state)
    refresh()
  }, [refresh])

  useEffect(() => {
    const controller = running.current
    if (!taskId || !controller || task.phase === 'loading') return
    const status = task.value?.status
    if (terminalTasks.has(status)) {
      finish(controller, { ...operation, taskId: undefined, phase: status, error: task.value.error })
    } else if (!activeTasks.has(status)) {
      finish(controller, { ...operation, taskId: undefined, phase: 'taskUnavailable' })
    }
  }, [taskId, task, operation, finish])

  async function submit(action, input, details) {
    if (!canManage || running.current) return false
    const controller = new AbortController()
    running.current = controller
    setOperation({ ...details, phase: 'submitting' })
    try {
      const result = await request(action, input, { signal: controller.signal })
      if (running.current !== controller) return false
      if (typeof result?.taskId === 'string' && result.taskId) {
        setOperation({ ...details, phase: 'queued', taskId: result.taskId })
      } else {
        finish(controller, { ...details, phase: 'succeeded' })
      }
      return true
    } catch (error) {
      finish(controller, { ...details, phase: 'requestError', error: { code: error?.code } })
      return false
    }
  }

  const current = taskId && activeTasks.has(task.value?.status)
    ? { ...operation, phase: task.value.status, progress: task.value.progress }
    : operation
  return { operation: current, submit, busy: current?.phase === 'submitting' || activeTasks.has(current?.phase) }
}

function ReadMessage({ entry, labels, StatusMessage }) {
  const loading = entry.phase === 'loading'
  const message = loading ? labels.loading : errorText(labels, entry)
  return message ? <StatusMessage kind={loading ? 'info' : 'error'}>{message}</StatusMessage> : null
}

function project(entry, read) {
  if (entry.phase !== 'ready' && entry.value === undefined) return entry
  try {
    return { ...entry, value: read(entry.value) }
  } catch {
    return { phase: 'unavailable' }
  }
}

function ResourceSection({ table, entry, related, ui, labels, canOperate, mutation, forms, actionIcons, hideHeading, pageToolbar, onInspect }) {
  const { ResourceTable, StatusMessage, ConfirmAction, Select = 'select', Button = HostButton } = ui
  const Heading = pageToolbar && ui.PageToolbar ? ui.PageToolbar : 'div'
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const filter = table.filter
  const query = search.trim().toLocaleLowerCase()
  const rows = project(entry, value => {
    const entries = table.rows(value, related)
    return filter ? entries.filter(row => filter.matches(row, query, status)) : entries
  })
  const columns = table.columns.map(({ key, label }) => ({
    id: key,
    header: label,
    render: row => {
      if (table.inspectable && key === (table.inspectColumn ?? 'name') && onInspect) {
        return <Button type="button" variant="link" className="management-inspect"
          onClick={event => onInspect(row, event.currentTarget, table.id)}>
          {row[key]}
        </Button>
      }
      if (key === 'state' && row.engineState) return <span className="management-state" data-engine-state={row.engineState}>{row.state}</span>
      return row[key]
    },
  }))
  const actions = table.rowActions && rows.phase === 'ready'
    ? new Map(rows.value.map(row => [row.id, table.rowActions(row).filter(action => canOperate(action.action))]))
    : null
  if (actions && [...actions.values()].some(rowActions => rowActions.length > 0)) {
    columns.push({
      id: 'management-actions',
      header: labels.actions,
      render: row => (
        <div className="cordiss-ui-actions">
          {actions.get(row.id).map(action => {
            const key = JSON.stringify([table.id, row.id, action.action])
            const details = { key, label: action.label, inline: Boolean(action.confirm) }
            const activate = () => mutation.submit(action.action, action.input, details)
            const Icon = actionIcons[action.action]
            const label = action.ariaLabel ?? action.label
            if (action.confirm) {
              return <ConfirmAction
                key={key}
                label={label}
                triggerIcon={Icon && <Icon aria-hidden="true" />}
                triggerIconOnly={Boolean(Icon)}
                triggerVariant="ghost"
                detail={action.confirm}
                confirmLabel={labels.confirm}
                confirmVariant={action.destructive ? 'destructive' : undefined}
                closeLabel={labels.close}
                cancelLabel={labels.cancel}
                pending={mutation.busy}
                error={inlineError(mutation.operation, key, labels)}
                onConfirm={activate}
              />
            }
            return <Button type="button" key={key} variant="ghost" size={Icon ? 'icon' : undefined}
              aria-label={label} title={label} disabled={mutation.busy} onClick={activate}>
              {Icon ? <Icon aria-hidden="true" /> : action.label}
            </Button>
          })}
        </div>
      ),
    })
  }
  const titleColumn = table.inspectColumn ?? 'name'
  const dataColumns = columns.filter(column => column.id !== titleColumn && column.id !== 'management-actions')
  const actionColumn = columns.find(column => column.id === 'management-actions')
  const stateColumn = table.id === 'containers' ? columns.find(column => column.id === 'state') : null
  const cardStatus = row => stateColumn && row.engineState && row.state ? {
    label: `${stateColumn.header}: ${row.state}`,
    tone: row.engineState === 'running' ? 'success' : row.engineState === 'dead' ? 'error' :
      ['paused', 'restarting', 'removing'].includes(row.engineState) ? 'warning' : 'neutral',
  } : null
  const emptyLabel = filter && (query || status !== 'all') ? filter.emptyLabel : labels.empty

  return (
    <section className="management-resource" data-docker={table.inspectable || undefined} aria-label={table.label}>
      {(!hideHeading || forms.length > 0 || filter) && <Heading className="management-resource-heading">
        {!hideHeading && <h3>{table.icon && <table.icon aria-hidden="true" size={17} />}{table.label}</h3>}
        {filter && <div className="management-resource-filters">
          {pageToolbar && ui.ToolbarSearch ? <ui.ToolbarSearch label={filter.searchLabel} value={search} onChange={setSearch} /> : <label className="management-search">
            <Search aria-hidden="true" />
            <span className="sr-only">{filter.searchLabel}</span>
            <input type="search" placeholder={filter.searchLabel} value={search} onChange={event => setSearch(event.currentTarget.value)} />
          </label>}
          {filter.options && <Select value={status} aria-label={filter.statusLabel} onChange={event => setStatus(event.currentTarget.value)}>
            {filter.options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>}
        </div>}
        {table.link && <Button asChild variant="ghost" size="sm"><a href={table.link.href}>
          {table.link.icon && <table.link.icon aria-hidden="true" size={16} />}{table.link.label}</a></Button>}
        {forms.map(({ form, schema, disabledLabel }) => (
          <ManagementForm key={form.action + ':' + Boolean(schema)} form={form} schema={schema} groupId={table.id}
            ui={ui} labels={labels} mutation={mutation} Icon={actionIcons[form.action]} disabledLabel={disabledLabel} />
        ))}
      </Heading>}
      {rows.phase !== 'ready' && <ReadMessage entry={rows} labels={labels} StatusMessage={StatusMessage} />}
      {rows.value && (table.cards && ui.ResourceCards ? <ui.ResourceCards rows={rows.value} rowKey={row => row.id}
        icon={table.icon} title={row => row[titleColumn]} emptyLabel={emptyLabel}
        status={cardStatus} actionsVisibility="hover"
        onOpen={table.inspectable && onInspect ? (row, source) => onInspect(row, source, table.id) : undefined}
        actionCount={row => actions?.get(row.id)?.length ?? 0}
        actions={row => actions?.get(row.id)?.length ? actionColumn.render(row) : null}
        details={row => <span className="resource-card-fields">{dataColumns.filter(column => column.id !== 'state' || !cardStatus(row)).map(column => <span className="resource-card-field" key={column.id}>
          <span className="resource-card-field-label">{column.header}</span><span className="resource-card-field-value">{column.render(row)}</span>
        </span>)}</span>} /> : <ResourceTable rows={rows.value} rowKey={row => row.id} columns={columns} emptyLabel={emptyLabel} />)}
    </section>
  )
}

function inlineError(operation, key, labels) {
  return operation?.phase === 'requestError' && operation.key === key
    ? errorText(labels, operation.error)
    : undefined
}

function ManagementForm({ form, schema, groupId, ui, mutation, labels, Icon, disabledLabel }) {
  const [value, setValue] = useState({})
  const [open, setOpen] = useState(false)
  const { Button = HostButton, Dialog, DialogTrigger, DialogPanel, SchemaForm } = ui
  const formId = useId()
  const key = JSON.stringify([groupId, form.action])
  const close = () => {
    setOpen(false)
    setValue({})
  }
  const error = inlineError(mutation.operation, key, labels)

  return (
    <div className="management-form-action">
      <Dialog open={open && Boolean(schema)} onOpenChange={next => {
        if (next) setOpen(true)
        else if (!mutation.busy) close()
      }}>
        <DialogTrigger asChild>
          <Button type="button" size={Icon ? 'icon' : 'sm'} aria-label={form.label} title={form.label} disabled={!schema || mutation.busy}>
            {Icon ? <Icon aria-hidden="true" /> : form.label}
          </Button>
        </DialogTrigger>
        {schema && <DialogPanel
          title={form.label}
          icon={Icon && <Icon aria-hidden="true" />}
          side="right"
          mobile="fullscreen"
          closeLabel={labels.close}
          closeDisabled={mutation.busy}
          className="management-form-sheet"
          footer={<>
            <Button type="button" variant="outline" onClick={close} disabled={mutation.busy}>{labels.cancel}</Button>
            <Button type="submit" form={formId} disabled={mutation.busy}>{form.label}</Button>
          </>}
        >
          <SchemaForm
            id={formId}
            hideDefaultActions
            schema={schema}
            value={value}
            onChange={setValue}
            onSubmit={async input => {
              if (await mutation.submit(form.action, input, { key, label: form.label, inline: true })) close()
            }}
            error={error}
            pending={mutation.busy}
          />
        </DialogPanel>}
      </Dialog>
      {disabledLabel && <small>{disabledLabel}</small>}
    </div>
  )
}

function MutationStatus({ mutation, taskPhases, ui, labels }) {
  const { operation, busy } = mutation
  if (!operation) return null
  const { StatusMessage, TaskProgress } = ui
  const { phase, progress, error } = operation
  const statusLabel = textFor(labels.taskStatuses, phase)
  if (busy) {
    return <TaskProgress
      label={operation.label}
      detail={textFor(taskPhases, progress?.phase) ?? statusLabel}
      completed={progress?.completed}
      total={progress?.total}
    />
  }
  if (phase === 'requestError' && operation.inline) return null
  const failed = ['requestError', 'taskUnavailable', 'failed', 'interrupted'].includes(phase)
  const feedback = textFor(labels.errors, error?.code) ?? statusLabel ??
    (phase === 'taskUnavailable' ? labels.taskUnavailable : undefined) ??
    (failed ? labels.unavailable : undefined)
  return feedback
    ? <StatusMessage kind={failed ? 'error' : phase === 'succeeded' ? 'success' : 'info'}>{feedback}</StatusMessage>
    : null
}

export default function ManagementPage({ sections, request, watchTask, canManage, taskPhases, ui, labels = {},
  actionIcons = {}, deferResourcesUntilReady = false, renderUnavailable, resourceOnly = false,
  onInspect, renderSectionSummary, renderOverlay }) {
  const { entryFor, refresh } = useManagementReads(sections, request, deferResourcesUntilReady)
  const mutation = useManagementAction({ request, watchTask, canManage, refresh })
  const { StatusMessage } = ui
  const singleSection = sections.length === 1 ? sections[0] : null
  if (renderUnavailable && singleSection) {
    const entry = entryFor(singleSection.source)
    if (entry.phase === 'unavailable' && entry.value === undefined) return renderUnavailable(singleSection, errorText(labels, entry), refresh)
  }

  const status = <MutationStatus mutation={mutation} taskPhases={taskPhases} ui={ui} labels={labels} />
  const overlay = renderOverlay?.({ mutation, status })
  return (
    <div className="management-page">
      {!overlay && status}
      {sections.map(section => {
        const read = entryFor(section.source)
        const summary = section.summary ? project(read, section.summary) : read
        const canOperate = action => canManage && summary.phase === 'ready' &&
          (section.canOperate?.(action, read.value) ?? true)
        const notice = canManage && summary.phase === 'ready' && section.operationNotice?.(read.value)
        const forms = (section.forms ?? []).filter(form => canOperate(form.action)).map(form => {
          const resource = form.source && entryFor(form.source)
          const schema = form.schema(read.value, resource ? resource.value ?? null : undefined)
          const disabledLabel = !schema && (!resource || resource.phase === 'ready') ? form.disabledLabel : undefined
          return { form, schema, disabledLabel }
        })
        return (
          <section className="management-section" data-section={section.id} data-resource-only={resourceOnly || undefined} key={section.id}>
            {!resourceOnly && !section.hideHeading && <h2>{section.label}</h2>}
            {summary.phase !== 'ready' && <ReadMessage entry={summary} labels={labels} StatusMessage={StatusMessage} />}
            {section.summary && summary.value?.length > 0 && (
              renderSectionSummary?.(section, read.value, entryFor) ?? (
                <dl className="management-summary">
                  {summary.value.map(({ label, value }) => (
                    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                  ))}
                </dl>
              )
            )}
            {notice && <p className="management-operation-notice">{notice}</p>}
            {(section.tables ?? []).map(table => {
              const source = table.source ?? section.source
              if (source === section.source && read.phase !== 'ready' && read.value === undefined) return null
              if (deferResourcesUntilReady && summary.phase !== 'ready' && summary.value === undefined) return null
              return <ResourceSection
                key={table.id}
                table={table}
                entry={entryFor(source)}
                related={table.relatedSource ? entryFor(table.relatedSource).value : undefined}
                hideHeading={resourceOnly}
                pageToolbar={resourceOnly}
                onInspect={onInspect}
                ui={ui}
                labels={labels}
                canOperate={canOperate}
                mutation={mutation}
                forms={forms.filter(({ form }) => form.resource === table.id)}
                actionIcons={actionIcons}
              />
            })}
          </section>
        )
      })}
      {overlay}
    </div>
  )
}
