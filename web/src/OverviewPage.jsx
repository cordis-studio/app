import React, { useCallback, useId, useState } from 'react'
import {
  Activity, Archive, ArrowDown, ArrowUp, ArrowUpRight, Box, Clock3, Cpu, Download, Globe, HardDrive, ListTodo, MemoryStick, Monitor, Timer,
} from 'lucide-react'
import { useTranslation } from './i18n.js'
import { requestPlugin, requestSystem } from './platform-client.js'
import { useRevalidatedResource } from './use-revalidated-resource.js'
import { DashboardLayout } from './components/DashboardLayout.jsx'
import './overview-page.css'

const refreshInterval = 4_000
const historyWindow = 120_000
const historyGap = 3_500
const activeTaskStates = new Set(['queued', 'running', 'cancelling'])
const unitSymbols = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
const operatingSystems = { darwin: 'macOS', linux: 'Linux', win32: 'Windows', freebsd: 'FreeBSD' }
const linkLabels = { connected: 'linkUp', 'no-default-route': 'noDefaultRoute', down: 'linkDown' }

class DashboardPanelBoundary extends React.Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidUpdate(previous) {
    if (previous.component !== this.props.component && this.state.failed) this.setState({ failed: false })
  }
  render() {
    if (this.state.failed) return <p role="status">{this.props.unavailable}</p>
    const Component = this.props.component
    return <Component viewport={this.props.viewport} />
  }
}

async function requestMetrics(signal) {
  const started = performance.now()
  const snapshot = await requestPlugin('host-metrics', 'snapshot', { signal })
  return { ...snapshot, responseMs: performance.now() - started }
}

function byteSize(value, formatNumber) {
  const order = value >= 1 ? Math.min(Math.floor(Math.log2(value) / 10), unitSymbols.length - 1) : 0
  return `${formatNumber(value / 1024 ** order, { maximumFractionDigits: order ? 1 : 0 })} ${unitSymbols[order]}`
}

function uptimeLabel(value, formatNumber) {
  const day = Math.floor(value / 86_400)
  const hour = Math.floor(value / 3_600) % 24
  const minute = Math.floor(value / 60) % 60
  const format = (amount, unit) => formatNumber(amount, { style: 'unit', unit, unitDisplay: 'short' })
  if (day) return `${format(day, 'day')} ${format(hour, 'hour')}`
  if (hour) return `${format(hour, 'hour')} ${format(minute, 'minute')}`
  if (minute) return format(minute, 'minute')
  return format(value, 'second')
}

function percent(usage, formatNumber) {
  return formatNumber(usage, { style: 'percent', maximumFractionDigits: 1 })
}

function CpuHistory({ cpu, sampledAt, empty, notice, viewport }) {
  const { t, formatNumber, formatDateTime } = useTranslation()
  const fillId = useId()
  const [selectedAt, selectAt] = useState(null)
  const [hoveredAt, hoverAt] = useState(null)
  const start = sampledAt - historyWindow
  const history = (cpu?.history ?? []).filter(point => point.at >= start && point.at <= sampledAt)
  const peak = Math.max(0, ...history.map(point => point.usage))
  const top = peak > 0.5 ? 1 : peak > 0.25 ? 0.5 : peak > 0.1 ? 0.25 : 0.1
  const x = at => 100 * (at - start) / historyWindow
  const y = usage => 100 * (1 - usage / top)
  const segments = []
  for (const [index, point] of history.entries()) {
    if (index === 0 || point.at - history[index - 1].at > historyGap) segments.push([])
    segments.at(-1).push(point)
  }
  const paths = segments.map(segment => segment.map(({ at, usage }, index) =>
    `${index === 0 ? 'M' : 'L'}${x(at)} ${y(usage)}`).join(' '))
  const points = history.filter(({ at }, index) =>
    at - (history[index - 1]?.at ?? -Infinity) > historyGap &&
    (history[index + 1]?.at ?? Infinity) - at > historyGap,
  )

  const selectedIndex = selectedAt === null ? -1 : history.findIndex(point => point.at >= selectedAt)
  const selected = history[selectedIndex]
  const hovered = history.find(point => point.at === hoveredAt)
  const inspected = hovered ?? selected
  const inspectedLabel = point => `${formatDateTime(point.at, { timeStyle: 'medium' })} · ${percent(point.usage, formatNumber)}`
  const compact = viewport.width > 0 && viewport.width < 330

  function inspectPointer(event, selectPoint) {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    if (!width || !history.length) return
    const fraction = Math.max(0, Math.min(1, (event.clientX - left) / width))
    const at = start + historyWindow * fraction
    const closest = history.reduce((nearest, point) => (
      Math.abs(point.at - at) < Math.abs(nearest.at - at) ? point : nearest
    ))
    selectPoint(closest.at)
  }

  return (
    <figure className="overview-cpu-chart">
      <figcaption>
        <span>{t('overview.cpuHistory')}</span>
        <div className="overview-meta">
          {notice && <span className="overview-data-notice" role="status">{notice}</span>}
          {inspected && <span className="overview-chart-reading" aria-hidden="true">{inspectedLabel(inspected)}</span>}
          {!compact && sampledAt !== undefined && <time dateTime={new Date(sampledAt).toISOString()}>
            {t('overview.sampledAt', { time: formatDateTime(sampledAt, { timeStyle: 'medium' }) })}
          </time>}
        </div>
      </figcaption>
      {history.length > 0 ? (
        <div className="overview-chart-layout">
          <div className="overview-chart-y-axis" aria-hidden="true">
            {[top, top / 2, 0].map(tick => <span key={tick}>{percent(tick, formatNumber)}</span>)}
          </div>
          <div className="overview-chart-plot">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={t('overview.cpuHistory')}>
              <defs>
                <linearGradient id={fillId} x2="0" y2="1" gradientUnits="objectBoundingBox">
                  <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.14} />
                  <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.015} />
                </linearGradient>
              </defs>
              {[0, 50, 100].map(tick => (
                <line key={tick} x1="0" x2="100" y1={tick} y2={tick}
                  className="overview-chart-gridline" vectorEffect="non-scaling-stroke" aria-hidden="true" />
              ))}
              {segments.map((segment, index) => segment.length > 1 && (
                <path key={segment[0].at} aria-hidden="true" fill={`url(#${fillId})`}
                  d={`${paths[index]} L${x(segment.at(-1).at)} 100 L${x(segment[0].at)} 100 Z`} />
              ))}
              <path className="overview-chart-line" d={paths.join(' ')} vectorEffect="non-scaling-stroke" />
            </svg>
            {points.map(point => (
              <span key={point.at} className="overview-chart-point" aria-hidden="true"
                style={{ left: `${x(point.at)}%`, top: `${y(point.usage)}%` }} />
            ))}
            {inspected && <>
              <span className="overview-chart-crosshair" aria-hidden="true" style={{ left: `${x(inspected.at)}%` }} />
              <span className="overview-chart-point overview-chart-point-active" aria-hidden="true"
                style={{ left: `${x(inspected.at)}%`, top: `${y(inspected.usage)}%` }} />
            </>}
            {history.length > 1 && <input type="range" className="overview-chart-control"
              aria-label={t('overview.inspectCpu')} aria-valuetext={inspectedLabel(selected ?? history.at(-1))}
              min={0} max={history.length - 1} value={selectedIndex < 0 ? history.length - 1 : selectedIndex}
              onChange={event => { hoverAt(null); selectAt(history[Number(event.currentTarget.value)].at) }}
              onFocus={() => selectAt(selected?.at ?? history.at(-1).at)}
              onBlur={() => selectAt(null)}
              onPointerMove={event => { if (event.pointerType === 'mouse') inspectPointer(event, hoverAt) }}
              onPointerLeave={() => hoverAt(null)}
              onPointerDown={event => {
                event.preventDefault()
                event.currentTarget.focus()
                inspectPointer(event, selectAt)
              }} />}
          </div>
          <div className="overview-chart-x-axis" aria-hidden="true">
            {(compact ? [start, sampledAt] : [start, start + historyWindow / 2, sampledAt]).map(at => (
              <time key={at} dateTime={new Date(at).toISOString()}>
                {formatDateTime(at, { timeStyle: compact ? 'short' : 'medium' })}
              </time>
            ))}
          </div>
        </div>
      ) : <p className="overview-chart-empty">{empty}</p>}
    </figure>
  )
}

function Capacity({ icon: Icon, label, measure, detail, unavailable, usedCapacity, formatNumber, viewport }) {
  const ratio = measure && measure.usedBytes / measure.totalBytes
  const percentage = measure && percent(ratio, formatNumber)
  const valueText = measure && usedCapacity(byteSize(measure.usedBytes, formatNumber), byteSize(measure.totalBytes, formatNumber))
  const compact = viewport.width < 300 || viewport.height < 120
  const narrow = viewport.width > 0 && viewport.width < 180
  return <section className="overview-capacity-card" data-compact={compact || undefined} data-narrow={narrow || undefined}
    aria-label={label} title={valueText || unavailable}>
    <div className="overview-capacity-ring" {...(measure ? { role: 'meter', 'aria-label': label, 'aria-valuemin': 0,
      'aria-valuemax': 100, 'aria-valuenow': Math.round(ratio * 100), 'aria-valuetext': valueText } : {})}>
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <circle className="overview-cpu-ring-track" cx="50" cy="50" r="43" />
        {measure && <circle className="overview-cpu-ring-value" cx="50" cy="50" r="43" pathLength="100"
          strokeDasharray={`${ratio * 100} 100`} transform="rotate(-90 50 50)" />}
      </svg>
      <Icon size={25} strokeWidth={1.75} aria-hidden="true" />
    </div>
    <div className="overview-capacity-reading"><h2>{label}</h2><strong>{percentage ?? '—'}</strong>
      {(!compact || !measure) && <p>{measure ? <>{valueText}{detail && <><br />{detail}</>}</> : unavailable}</p>}</div>
  </section>
}

function CpuCard({ cpu, sampledAt, metricFallback, notice, viewport }) {
  const { t, formatNumber } = useTranslation()
  const usage = Number.isFinite(cpu?.usage) && cpu.usage >= 0 && cpu.usage <= 1 ? cpu.usage : null
  const value = usage === null ? null : percent(usage, formatNumber)
  const fallback = cpu ? t('overview.sampling') : metricFallback
  const wideGridCard = viewport.grid.w / viewport.grid.columns >= 0.45
  if (viewport.grid.h >= 3 && (viewport.width >= 360 || viewport.width >= 200 && wideGridCard)) {
    return <CpuHistory {...{ cpu, sampledAt, notice, viewport }} empty={fallback} />
  }
  return <section className="overview-cpu-card" aria-label={t('overview.cpu')}
    data-narrow={viewport.width > 0 && viewport.width < 210 || undefined}>
    <div className="overview-cpu-summary">
      <div className="overview-cpu-ring" {...(usage === null ? {} : { role: 'meter', 'aria-label': t('overview.cpu'),
        'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(usage * 100), 'aria-valuetext': value })}>
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle className="overview-cpu-ring-track" cx="50" cy="50" r="43" />
          {usage !== null && <circle className="overview-cpu-ring-value" cx="50" cy="50" r="43" pathLength="100"
            strokeDasharray={`${usage * 100} 100`} transform="rotate(-90 50 50)" />}
        </svg>
        <Cpu size={27} strokeWidth={1.75} aria-hidden="true" />
      </div>
      <div className="overview-cpu-reading">
        <h2>{t('overview.cpu')}</h2>
        <strong>{value ?? '—'}</strong>
        <span>{usage === null ? fallback : t('overview.cores', { count: formatNumber(cpu.cores) })}</span>
        {notice && <span className="overview-data-notice" role="status">{notice}</span>}
      </div>
    </div>
  </section>
}

function Detail({ icon: Icon, label, value, context }) {
  return (
    <div className="overview-detail">
      <dt><Icon size={17} strokeWidth={1.75} aria-hidden="true" />{label}</dt>
      <dd className="overview-detail-value">
        <span>{value}</span>
        {context && <small>{context}</small>}
      </dd>
    </div>
  )
}

function NetworkDetails({ network, responseMs, unavailable, viewport }) {
  const { t, formatNumber } = useTranslation()
  const compact = viewport.height < 190 || viewport.width > 0 && viewport.width < 150
  const rateFallback = network?.trafficStatus === 'sampling' ? t('overview.sampling') : unavailable
  const rate = measured => measured == null ? rateFallback : `${byteSize(measured, formatNumber)}/s`
  const linkLabel = linkLabels[network?.status]
  const latency = responseMs == null ? unavailable : formatNumber(responseMs, {
    style: 'unit', unit: 'millisecond', unitDisplay: 'short', maximumFractionDigits: 1,
  })
  return (
    <section className="overview-detail-section" aria-label={t('overview.network')}
      data-narrow={viewport.width > 0 && viewport.width < 320 || undefined}
      data-stacked={viewport.width > 0 && viewport.width < 160 || undefined}>
      <dl className="overview-detail-list">
        <Detail icon={Globe} label={t('overview.networkInterface')}
          value={linkLabel ? <span className="overview-network-link" data-state={network.status}>
            {t(`overview.${linkLabel}`)}
          </span> : unavailable} context={[network?.interface, network?.address].filter(Boolean).join(' · ')} />
        <Detail icon={ArrowDown} label={t('overview.downloadRate')} value={rate(network?.rxBytesPerSecond)} />
        {!compact && <Detail icon={ArrowUp} label={t('overview.uploadRate')} value={rate(network?.txBytesPerSecond)} />}
        {!compact && <Detail icon={Timer} label={t('overview.responseTime')} value={latency} context={t('overview.responseContext')} />}
      </dl>
    </section>
  )
}

function SystemDetails({ system, uptime, unavailable, viewport }) {
  const { t, formatNumber, formatDateTime } = useTranslation()
  const compact = viewport.height < 190 || viewport.width > 0 && viewport.width < 150
  const os = system && [
    operatingSystems[system.platform] ?? system.platform,
    system.osVersion,
    system.architecture,
  ].filter(Boolean).join(' · ')
  const booted = system?.bootedAt
  return (
    <section className="overview-detail-section" aria-label={t('overview.system')}
      data-narrow={viewport.width > 0 && viewport.width < 320 || undefined}
      data-stacked={viewport.width > 0 && viewport.width < 210 || undefined}>
      <dl className="overview-detail-list">
        <Detail icon={Monitor} label={t('overview.operatingSystem')} value={os || unavailable} />
        {!compact && <Detail icon={Clock3} label={t('overview.bootTime')} value={booted != null
          ? <time dateTime={new Date(booted).toISOString()}>
            {formatDateTime(booted, { dateStyle: 'medium', timeStyle: 'short' })}
          </time>
          : unavailable} />}
        <Detail icon={Timer} label={t('overview.uptime')} value={uptime == null ? unavailable : uptimeLabel(uptime, formatNumber)} />
        {!compact && <Detail icon={Timer} label={t('overview.appUptime')} value={system?.processUptimeSeconds == null
          ? unavailable : uptimeLabel(system.processUptimeSeconds, formatNumber)} />}
      </dl>
    </section>
  )
}

function OverviewTasks({ owner, onNavigate }) {
  const { t, formatNumber, formatDateTime } = useTranslation()
  const read = useCallback(signal => requestPlugin('tasks', `user/${encodeURIComponent(owner)}/items`, { signal }), [owner])
  const { state } = useRevalidatedResource(read, 5_000, { keepLastValue: true })
  const all = Array.isArray(state.value) ? state.value : []
  const active = all.filter(task => activeTaskStates.has(task.status))
  const rows = [...all].sort((a, b) => Number(activeTaskStates.has(b.status)) - Number(activeTaskStates.has(a.status)) ||
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 4)
  const kinds = {
    'backups.create': [Archive, 'overview.backupTask'],
    'backups.restore': [Archive, 'overview.restoreTask'],
    'downloads.fetch': [Download, 'overview.downloadTask'],
    'external-storage.import': [Download, 'overview.webDavTask'],
  }
  return <section className="overview-work" aria-labelledby="overview-work-title">
    <header>
      <div><h2 id="overview-work-title"><ListTodo aria-hidden="true" size={18} />{t('overview.work')}</h2>
        <small>{t('overview.activeTasks', { count: formatNumber(active.length) })}</small></div>
      <a href="/app/plugins/tasks" onClick={onNavigate}>{t('overview.openTasks')}<ArrowUpRight size={16} aria-hidden="true" /></a>
    </header>
    {!rows.length ? <p role="status">{t(state.phase === 'loading' ? 'status.loading' : state.phase === 'unavailable' ? 'status.unavailable' : 'management.empty')}</p> : <ul>
      {rows.map(task => {
        const [Icon, title] = kinds[task.type] ?? (task.type.startsWith('docker.') ? [Box, 'overview.dockerTask'] : [ListTodo, null])
        return <li key={task.id}><Icon size={16} aria-hidden="true" />
          <a className="overview-task-link" href={'/app/plugins/tasks/' + encodeURIComponent(task.id)} onClick={onNavigate}>
            {title ? t(title) : task.type}
          </a>
          <span data-status={task.status}>{t('overview.taskStatus.' + task.status)}</span>
          <time dateTime={task.updatedAt}>{formatDateTime(new Date(task.updatedAt), { timeStyle: 'short' })}</time>
        </li>
      })}
    </ul>}
  </section>
}

function PlatformHealth({ enabled }) {
  const { t } = useTranslation()
  const read = useCallback(signal => requestSystem('health', { signal }), [])
  const { state } = useRevalidatedResource(enabled ? read : null, 15_000, { keepLastValue: true })
  const rows = state.value?.services ?? []
  return <section className="overview-work overview-health" aria-label={t('health.title')}>
    <header><h2><Activity size={18} aria-hidden="true" />{t('health.title')}</h2></header>
    {!rows.length ? <p role="status">{t(state.phase === 'loading' ? 'status.loading' : state.phase === 'unavailable' ? 'status.unavailable' : 'management.empty')}</p> : <ul>{rows.map(service => <li key={service.id}>
      <Activity size={16} aria-hidden="true" /><span>{service.label}</span>
      <span data-status={service.status}>{t(`health.${service.status}`)}</span>
      <span>{service.latencyMs == null ? '—' : `${service.latencyMs} ms`}</span>
    </li>)}</ul>}
    {state.phase === 'unavailable' && <small role="status">{t('overview.stale')}</small>}
  </section>
}

export default function OverviewPage({ taskOwner, onNavigate, canMonitorServices, owner, editing = false, onEditingChange, panels = [], toolbarTarget, canManage = false }) {
  const { t, formatNumber } = useTranslation()
  const { state } = useRevalidatedResource(requestMetrics, refreshInterval, { keepLastValue: true })
  const metrics = state.value
  const { cpu, memory, storage, network, system, uptimeSeconds, sampledAt, responseMs } = metrics ?? {}
  const partial = metrics && (!cpu || !memory || !storage || uptimeSeconds == null || !network || !system)
  const metricFallback = state.phase === 'loading' ? t('status.loading') : t('status.unavailable')
  const notice = state.phase === 'unavailable'
    ? t(metrics ? 'overview.stale' : 'status.unavailable')
    : partial ? t('overview.partial') : undefined
  const formatCapacity = value => byteSize(value, formatNumber)
  const usedCapacity = (used, total) => t('overview.usedCapacity', { used, total })
  const memoryDetail = memory && (memory.includesCache ? t('overview.memoryCache')
    : t('overview.availableCapacity', { amount: formatCapacity(memory.availableBytes) }))

  const widgets = [
    { id: 'resources', label: t('overview.cpu'), icon: Cpu, category: 'resources', preview: 'gauge', hasHeading: true, defaultSize: { w: 4, h: 2 }, render: viewport =>
      <CpuCard {...{ cpu, sampledAt, metricFallback, notice, viewport }} /> },
    { id: 'memory', label: t('overview.memory'), icon: MemoryStick, category: 'resources', preview: 'gauge', hasHeading: true, defaultSize: { w: 4, h: 2 }, render: viewport =>
      <Capacity icon={MemoryStick} label={t('overview.memory')} measure={memory}
        detail={memoryDetail} unavailable={metricFallback} {...{ usedCapacity, formatNumber, viewport }} /> },
    { id: 'storage', label: t('overview.storage'), icon: HardDrive, category: 'resources', preview: 'gauge', hasHeading: true, defaultSize: { w: 4, h: 2 }, render: viewport =>
      <Capacity icon={HardDrive} label={t('overview.storage')} measure={storage}
        detail={storage && t('overview.availableCapacity', { amount: formatCapacity(storage.availableBytes) })}
        unavailable={metricFallback} {...{ usedCapacity, formatNumber, viewport }} /> },
    { id: 'network', label: t('overview.network'), icon: Globe, category: 'resources', preview: 'list', hasHeading: true, defaultSize: { w: 3, h: 4 }, render: viewport =>
      <NetworkDetails network={network} responseMs={responseMs} unavailable={metricFallback} viewport={viewport} /> },
    { id: 'system', label: t('overview.system'), icon: Monitor, category: 'resources', preview: 'list', hasHeading: true, defaultSize: { w: 3, h: 4 }, render: viewport =>
      <SystemDetails system={system} uptime={uptimeSeconds} unavailable={metricFallback} viewport={viewport} /> },
    ...(canMonitorServices ? [{ id: 'health', label: t('health.title'), icon: Activity, category: 'services', preview: 'list', hasHeading: true, defaultSize: { w: 6, h: 3 }, content: <PlatformHealth enabled /> }] : []),
    ...(taskOwner ? [{ id: 'tasks', label: t('overview.work'), icon: ListTodo, category: 'services', preview: 'list', hasHeading: true, defaultSize: { w: 6, h: 3 }, content: <OverviewTasks owner={taskOwner} onNavigate={onNavigate} /> }] : []),
    ...panels.map(panel => ({ id: `plugin:${panel.id}`, label: panel.label, icon: panel.icon ?? Box, category: 'extensions', preview: 'stats', hasHeading: panel.hasHeading === true, defaultSize: panel.defaultSize ?? { w: 6, h: 4 },
      render: viewport => <DashboardPanelBoundary component={panel.component} viewport={viewport} unavailable={t('status.unavailable')} /> })),
  ]
  return <div className="overview-content"><DashboardLayout {...{ owner, widgets, editing, onEditingChange, toolbarTarget, canManage }} /></div>
}
