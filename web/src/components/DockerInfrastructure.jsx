import React, { useCallback, useRef, useState } from 'react'
import { Database, Network, Search } from 'lucide-react'
import { useRevalidatedResource } from '../use-revalidated-resource.js'

const emptyRows = []
const scopes = new Set(['local', 'global', 'swarm'])

export default function DockerInfrastructure({ view, request, onInspectContainer, t, locale, ui, labels }) {
  const { Button, Dialog, DialogPanel, ResourceTable, Select = 'select', StatusMessage } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const [query, setQuery] = useState('')
  const [usage, setUsage] = useState('all')
  const [selection, setSelection] = useState(null)
  const skipRestore = useRef(false)
  const read = useCallback(signal => request(view, {}, { signal }), [request, view])
  const { state } = useRevalidatedResource(read, undefined, { keepLastValue: true, timeoutCode: 'engine_timeout' })
  const result = state.value
  const inventory = result?.[view] ?? emptyRows
  const matches = query.trim().toLocaleLowerCase(locale)
  const complete = result?.usageComplete === true
  const current = selection && inventory.find(row => row.id === selection.id)
  const rows = inventory.filter(row =>
    (usage === 'all' || (usage === 'used' ? row.containerCount > 0 : complete && row.containerCount === 0)) &&
    (!matches || [row.name, row.driver, scopeText(row.scope), ...row.containers.map(container => container.name)]
      .some(value => value?.toLocaleLowerCase(locale).includes(matches))),
  )
  const Icon = view === 'networks' ? Network : Database
  const title = t(`section.${view}`)
  const number = value => value.toLocaleString(locale)
  const missing = t('value.missing')
  const boolText = value => value === null ? missing : t(value ? 'infrastructure.yes' : 'infrastructure.no')
  const searchLabel = t(view === 'networks' ? 'infrastructure.searchNetworks' : 'infrastructure.searchVolumes')

  function scopeText(value) {
    return scopes.has(value) ? t(`infrastructure.scope.${value}`) : value ?? t('value.missing')
  }

  function countText(count) {
    if (complete) return number(count)
    return count > 0 ? t('infrastructure.atLeast', { count: number(count) }) : missing
  }

  const columns = [
    {
      id: 'name', header: t('field.name'),
      render: row => <Button type="button" variant="link" className="management-inspect"
        onClick={event => {
          skipRestore.current = false
          setSelection({ id: row.id, source: event.currentTarget })
        }}>{row.name}</Button>,
    },
    { id: 'driver', header: t('infrastructure.driver'), render: row => row.driver ?? missing },
    { id: 'scope', header: t('infrastructure.scope'), render: row => scopeText(row.scope) },
    { id: 'containers', header: t('infrastructure.consumers'), render: row => countText(row.containerCount) },
  ]

  const fields = current && [
    ['infrastructure.driver', current.driver ?? missing],
    ['infrastructure.scope', scopeText(current.scope)],
    ['detail.createdAt', current.createdAt
      ? new Date(current.createdAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : missing],
    ...(view === 'networks' ? [
      ['infrastructure.internal', boolText(current.internal)],
      ['infrastructure.ipv6', boolText(current.ipv6)],
      ['detail.id', current.id],
    ] : []),
  ]

  return <section className="management-resource docker-infrastructure" aria-label={title}>
    <PageToolbar className="management-resource-heading">
      <div className="management-resource-filters">
        {ui.ToolbarSearch ? <ui.ToolbarSearch label={searchLabel} value={query} onChange={setQuery} /> : <label className="management-search">
          <Search aria-hidden="true" />
          <span className="sr-only">{searchLabel}</span>
          <input type="search" placeholder={searchLabel} value={query} onChange={event => setQuery(event.currentTarget.value)} />
        </label>}
        <Select aria-label={t('infrastructure.usage')} value={usage} onChange={event => setUsage(event.currentTarget.value)}>
          <option value="all">{t('filter.all')}</option>
          <option value="used">{t('infrastructure.used')}</option>
          <option value="unused" disabled={!complete && usage !== 'unused'}>{t('infrastructure.unused')}</option>
        </Select>
      </div>
    </PageToolbar>
    {state.phase === 'loading' && <StatusMessage kind="info">{labels.loading}</StatusMessage>}
    {state.phase === 'unavailable' && <StatusMessage kind="error">
      {result ? t('infrastructure.stale') : labels.errors[state.code] ?? labels.unavailable}
    </StatusMessage>}
    {result && <>
      {result.partial && <StatusMessage kind="info">{t('infrastructure.partialInventory')}</StatusMessage>}
      {!complete && <StatusMessage kind="info">{t('infrastructure.partialUsage')}</StatusMessage>}
      {ui.ResourceCards ? <ui.ResourceCards rows={rows} rowKey={row => row.id} icon={Icon} title={row => row.name}
        onOpen={(row, source) => { skipRestore.current = false; setSelection({ id: row.id, source }) }}
        details={row => <span className="resource-card-fields">{columns.slice(1).map(column => <span className="resource-card-field" key={column.id}>
          <span className="resource-card-field-label">{column.header}</span><span className="resource-card-field-value">{column.render(row)}</span>
        </span>)}</span>}
        emptyLabel={t(matches || usage !== 'all' ? 'filter.none' :
          view === 'networks' ? 'infrastructure.emptyNetworks' : 'infrastructure.emptyVolumes')} /> :
        <ResourceTable rows={rows} rowKey={row => row.id} columns={columns}
          emptyLabel={t(matches || usage !== 'all' ? 'filter.none' :
            view === 'networks' ? 'infrastructure.emptyNetworks' : 'infrastructure.emptyVolumes')} />}
    </>}
    {current && <Dialog open onOpenChange={open => { if (!open) setSelection(null) }}>
      <DialogPanel title={current.name} icon={<Icon aria-hidden="true" />} closeLabel={labels.close} side="right" mobile="fullscreen"
        description={title}
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (!skipRestore.current && selection.source?.isConnected) selection.source.focus()
        }}>
        <dl className="docker-container-detail">
          {fields.map(([key, value]) => <div key={key}><dt>{t(key)}</dt><dd>{value}</dd></div>)}
        </dl>
        <section className="docker-infrastructure-consumers" aria-label={t('infrastructure.consumers')}>
          <h3>{t('infrastructure.consumers')} · {countText(current.containerCount)}</h3>
          {current.containers.length > 0 ? <ul>{current.containers.map(container => (
            <li key={container.id}>
              <Button type="button" variant="link" className="management-inspect" onClick={() => {
                skipRestore.current = true
                setSelection(null)
                onInspectContainer({ ...container, engineState: container.state }, selection.source)
              }}>{container.name}</Button>
              <span className="management-state">{t(`state.${container.state}`)}</span>
            </li>
          ))}</ul> : complete && <p>{t('infrastructure.noConsumers')}</p>}
          {!complete && <p>{t('infrastructure.partialUsage')}</p>}
          {current.containerCount > current.containers.length && <p>{t('infrastructure.sample', {
            count: number(current.containers.length),
          })}</p>}
        </section>
      </DialogPanel>
    </Dialog>}
  </section>
}
