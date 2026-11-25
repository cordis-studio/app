import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Activity, Box, Cpu, FileText, HardDrive, Info, ListTree, MemoryStick, Network } from 'lucide-react'
import { useRevalidatedResource } from '../use-revalidated-resource.js'

const states = new Set(['running', 'created', 'exited', 'paused', 'restarting', 'dead', 'removing'])
const healthLabels = {
  healthy: 'detail.healthHealthy',
  unhealthy: 'detail.healthUnhealthy',
  starting: 'detail.healthStarting',
}
const statsInterval = 4_000
const statsFields = ['cpuPercent', 'memoryBytes', 'memoryLimitBytes', 'pids',
  'networkRxBytes', 'networkTxBytes', 'blockReadBytes', 'blockWriteBytes']
const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']

const isVisible = () => !document.hidden

function watchVisibility(listener) {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

function validMetric(value) {
  return Number.isFinite(value) && value >= 0
}

function formatBytes(value, number, missing) {
  if (!validMetric(value)) return missing
  const order = value < 1024 ? 0 : Math.min(Math.floor(Math.log2(value) / 10), byteUnits.length - 1)
  return `${number.format(value / 1024 ** order)} ${byteUnits[order]}`
}

function presentDate(value, locale) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

function ContainerFields({ container, row, t, locale }) {
  const formatTime = value => value ? presentDate(value, locale) : null
  const details = [
    ['field.status', t(states.has(container.state) ? `state.${container.state}` : 'state.unknown')],
    ['field.image', /^sha256:[a-f0-9]{64}$/.test(container.image) ? row.image ?? container.image : container.image],
    ['field.access', t(container.protected ? 'state.protected' : container.managed ? 'state.managed' : 'state.readOnly')],
    ['detail.health', container.health ? t(healthLabels[container.health] ?? 'state.unknown') : null],
    ['detail.createdAt', formatTime(container.createdAt)],
    ['detail.startedAt', formatTime(container.startedAt)],
    ['detail.finishedAt', formatTime(container.finishedAt)],
    ['detail.exitCode', container.exitCode],
    ['detail.restartCount', container.restartCount],
    ['detail.networkMode', container.networkMode],
    ['detail.ports', row.ports?.map(port => {
      const endpoint = `${port.containerPort}/${port.protocol}`
      return port.hostPort === null ? endpoint : `${port.hostPort} → ${endpoint}`
    }).join(' · ')],
    ['detail.id', container.id],
  ].filter(([, value]) => value != null && value !== '')
  return <dl className="docker-container-detail">
    {details.map(([key, value]) => <div key={key}><dt>{t(key)}</dt><dd>{value}</dd></div>)}
  </dl>
}

function ResourceField({ icon: Icon, title, value, detail }) {
  return <div className="docker-resource-metric">
    <dt>{Icon && <Icon aria-hidden="true" size={16} />}{title}</dt>
    <dd>{value}</dd>
    {detail && <dd className="docker-resource-limit">{detail}</dd>}
  </div>
}

function ContainerResources({ stats, t, locale, StatusMessage }) {
  if (!stats || !statsFields.some(field => validMetric(stats[field]))) {
    return <StatusMessage kind="info">{t('stats.empty')}</StatusMessage>
  }
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
  const missing = t('value.missing')
  const bytes = value => formatBytes(value, number, missing)
  const cpu = validMetric(stats.cpuPercent)
    ? new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(stats.cpuPercent / 100)
    : missing
  const timestamp = typeof stats.sampledAt === 'string' ? new Date(stats.sampledAt) : null

  return <div className="docker-resource-readings">
    <dl className="docker-resource-current">
      <ResourceField icon={Cpu} title={t('stats.cpu')} value={cpu} />
      <ResourceField icon={MemoryStick} title={t('field.memory')} value={bytes(stats.memoryBytes)}
        detail={validMetric(stats.memoryLimitBytes) ? t('stats.memoryLimit', { limit: bytes(stats.memoryLimitBytes) }) : null} />
      <ResourceField icon={ListTree} title={t('stats.pids')} value={validMetric(stats.pids) ? number.format(stats.pids) : missing} />
    </dl>
    <div className="docker-resource-totals">
      <section>
        <h3><Network aria-hidden="true" size={16} />{t('stats.network')}</h3>
        <dl>
          <ResourceField title={t('stats.received')} value={bytes(stats.networkRxBytes)} />
          <ResourceField title={t('stats.sent')} value={bytes(stats.networkTxBytes)} />
        </dl>
      </section>
      <section>
        <h3><HardDrive aria-hidden="true" size={16} />{t('stats.disk')}</h3>
        <dl>
          <ResourceField title={t('stats.read')} value={bytes(stats.blockReadBytes)} />
          <ResourceField title={t('stats.written')} value={bytes(stats.blockWriteBytes)} />
        </dl>
      </section>
    </div>
    {timestamp && !Number.isNaN(timestamp.getTime()) && <p className="docker-resource-sampled">
      {t('stats.sampledAt')}
      <time dateTime={timestamp.toISOString()}>
        {new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }).format(timestamp)}
      </time>
    </p>}
  </div>
}

export default function DockerContainerPanel({ row, source, request, canManage, locale, t, ui, labels, onClose }) {
  const { Button, Dialog, DialogPanel, Select = 'select', StatusMessage, Tabs, TabsContent, TabsList, TabsTrigger } = ui
  const [tab, setTab] = useState('details')
  const [tail, setTail] = useState(200)
  const [stoppedSample, setStoppedSample] = useState(null)
  const visible = useSyncExternalStore(watchVisibility, isVisible, () => false)
  const opener = useRef(source)
  const detail = useCallback(signal => request('container-detail', { id: row.id }, { signal }), [request, row.id])
  const logs = useCallback(signal => request('container-logs', { id: row.id, tail }, { signal }), [request, row.id, tail])
  const stats = useCallback(signal => request('container-stats', { id: row.id }, { signal }), [request, row.id])
  const detailResource = useRevalidatedResource(detail, undefined, { keepLastValue: true, timeoutCode: 'engine_timeout' })
  const detailSnapshot = detailResource.state.value
  const container = detailSnapshot?.container
  const access = container ?? row
  const canReadLogs = canManage && access.managed && !access.protected
  const canReadStats = (container?.state ?? row.engineState) === 'running' &&
    (!stoppedSample || stoppedSample.detail !== detailSnapshot)
  const active = (tab === 'logs' && canReadLogs) || (tab === 'resources' && canReadStats) ? tab : 'details'
  const logResource = useRevalidatedResource(active === 'logs' ? logs : null, 5_000, {
    keepLastValue: true, timeoutCode: 'engine_timeout',
  })
  const statsResource = useRevalidatedResource(active === 'resources' && visible ? stats : null, statsInterval, {
    keepLastValue: true, timeoutCode: 'engine_timeout',
  })
  const refreshDetail = detailResource.refresh

  useEffect(() => {
    if (active !== 'resources' || statsResource.state.code !== 'docker_container_not_running') return
    setStoppedSample({ detail: detailSnapshot })
    refreshDetail()
  }, [active, detailSnapshot, refreshDetail, statsResource.state.code])

  function resourceBody({ state, refresh }, children, staleLabel) {
    if (state.phase === 'loading') return <StatusMessage kind="info">{labels.loading}</StatusMessage>
    if (state.phase === 'unavailable') {
      if (state.value && staleLabel) return <>
        <StatusMessage kind="info">{staleLabel}</StatusMessage>
        {children(state.value)}
      </>
      return <div className="docker-container-feedback">
        <StatusMessage kind="error">{labels.errors[state.code] ?? labels.unavailable}</StatusMessage>
        <Button type="button" variant="outline" size="sm" onClick={refresh}>{t('connection.retry')}</Button>
      </div>
    }
    return children(state.value)
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogPanel title={row.name} icon={<Box aria-hidden="true" />} closeLabel={labels.close}
      description={t('detail.title')} side="right" mobile="fullscreen"
      onCloseAutoFocus={event => {
        event.preventDefault()
        if (opener.current?.isConnected) opener.current.focus()
      }}>
      <Tabs value={active} onValueChange={setTab} className="docker-container-panel">
        {(canReadLogs || canReadStats) && <TabsList variant="line" aria-label={t('detail.title')}>
          <TabsTrigger value="details" icon={Info}>{t('detail.info')}</TabsTrigger>
          {canReadStats && <TabsTrigger value="resources" icon={Activity}>{t('stats.title')}</TabsTrigger>}
          {canReadLogs && <TabsTrigger value="logs" icon={FileText}>{t('detail.logs')}</TabsTrigger>}
        </TabsList>}
        <TabsContent value="details">{resourceBody(detailResource,
          ({ container }) => <ContainerFields {...{ container, row, t, locale }} />)}</TabsContent>
        {canReadStats && <TabsContent value="resources" className="docker-container-resources">
          {resourceBody(statsResource, ({ stats }) => <ContainerResources {...{ stats, t, locale, StatusMessage }} />, t('stats.stale'))}
        </TabsContent>}
        {canReadLogs && <TabsContent value="logs" className="docker-container-logs">
          <div className="docker-log-toolbar">
            <label>{t('detail.logLines')} <Select value={tail} onChange={event => setTail(Number(event.currentTarget.value))}>
              {[100, 200, 500].map(count => <option key={count} value={count}>{count}</option>)}
            </Select></label>
          </div>
          {resourceBody(logResource, ({ text, truncated }) => <>
            {truncated && <StatusMessage kind="info">{t('detail.truncated')}</StatusMessage>}
            {text ? <pre tabIndex={0} aria-label={t('detail.logs')}>{text}</pre>
              : <StatusMessage kind="info">{t('detail.noLogs')}</StatusMessage>}
          </>)}
        </TabsContent>}
      </Tabs>
    </DialogPanel>
  </Dialog>
}
