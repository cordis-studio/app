import React, { useCallback, useState } from 'react'
import { ArrowUpRight, Box, Database, Download, HardDrive, Layers, Play, Plus, RotateCw, Square, Trash2 } from 'lucide-react'
import { requestPlugin } from '../platform-client.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import ManagementPage from './ManagementPage.jsx'
import DockerContainerPanel from './DockerContainerPanel.jsx'
import DockerImagePanel from './DockerImagePanel.jsx'
import DockerInfrastructure from './DockerInfrastructure.jsx'
import { deviceResources, DockerEngineOverview, DockerRecentActions } from './DockerOverview.jsx'
import './device-page.css'

const connectionsBySection = { device: 'nas', docker: 'docker' }
const dockerIcons = { pull: Download, create: Plus, start: Play, stop: Square, restart: RotateCw, remove: Trash2 }
const stoppedStates = new Set(['created', 'exited', 'dead'])

function dockerSection(section, view, t) {
  if (view === 'overview') {
    const containers = section.tables.find(table => table.id === 'containers')
    return { ...section, hideHeading: true, forms: [], tables: [{
      ...containers,
      icon: Box,
      cards: true,
      label: t('overview.recentContainers'),
      link: { href: deviceResources.containers, label: t('overview.allContainers'), icon: ArrowUpRight },
      inspectable: true,
      rows: (payload, images) => containers.rows(payload, images)
        .sort((first, second) => (second.createdAt ?? 0) - (first.createdAt ?? 0)).slice(0, 4),
    }] }
  }
  const table = section.tables.find(entry => entry.id === view)
  const isContainers = view === 'containers'
  const filter = isContainers ? {
    searchLabel: t('filter.searchContainers'),
    statusLabel: t('filter.status'),
    emptyLabel: t('filter.none'),
    options: [
      ['all', t('filter.all')], ['running', t('state.running')],
      ['stopped', t('state.exited')], ['paused', t('state.paused')],
    ],
    matches(row, query, status) {
      const matchingState = status === 'stopped' ? stoppedStates.has(row.engineState) : status === row.engineState
      return (status === 'all' || matchingState) && `${row.name} ${row.image}`.toLocaleLowerCase().includes(query)
    },
  } : {
    searchLabel: t('filter.searchImages'),
    emptyLabel: t('filter.none'),
    matches: (row, query) => row.reference.toLocaleLowerCase().includes(query),
  }
  return {
    ...section, summary: undefined,
    tables: [{ ...table, icon: isContainers ? Box : Layers, cards: true, filter, inspectable: true, inspectColumn: isContainers ? 'name' : 'reference' }],
    forms: section.forms.filter(form => form.resource === view),
  }
}

async function readConnections(signal) {
  const connections = await requestPlugin('device', 'connections', { signal })
  if (typeof connections?.nas !== 'boolean' || typeof connections?.docker !== 'boolean') {
    throw new TypeError('Invalid device connection configuration response')
  }
  return connections
}

function SetupNotice({ title, detail, action, error }) {
  return (
    <section className="device-setup" role={error ? 'alert' : undefined}>
      <div className="device-setup-content">
        <span className="device-setup-icon"><HardDrive size={22} strokeWidth={1.75} aria-hidden="true" /></span>
        <h2>{title}</h2>
        <p>{detail}</p>
        {action}
      </div>
    </section>
  )
}

export default function DevicePage({ sections, view = 'overview', t, ui, labels, locale, taskOwner, ...management }) {
  const [inspection, setInspection] = useState(null)
  const closeInspection = useCallback(() => setInspection(null), [])
  const { state, refresh } = useRevalidatedResource(readConnections, undefined, {
    keepLastValue: true, timeoutCode: 'read_timeout',
  })
  const { Button, StatusMessage } = ui
  if (state.phase === 'loading') return <StatusMessage kind="info">{labels.loading}</StatusMessage>
  const connections = state.value
  const connectionError = state.phase === 'unavailable' &&
    t(state.code === 'read_timeout' ? 'connection.configTimeout' : 'connection.configUnavailable')
  const retry = onClick => <Button type="button" variant="outline" onClick={onClick}>{t('connection.retry')}</Button>
  if (!connections) return <SetupNotice error title={connectionError} detail={t('connection.retryDetail')} action={retry(refresh)} />

  const resourceOnly = view !== 'overview'
  const configured = sections.filter(section => connections[connectionsBySection[section.id]] &&
    (!resourceOnly || section.id === 'docker'))
  if (!configured.length) return connectionError
    ? <SetupNotice error title={connectionError} detail={t('connection.retryDetail')} action={retry(refresh)} />
    : <SetupNotice title={t(resourceOnly ? 'connection.dockerUnconfigured' : 'connection.unconfigured')}
        detail={t(resourceOnly ? 'connection.connectDocker' : 'connection.configureHost')} />
  const infrastructure = view === 'volumes' || view === 'networks'
  const visibleSections = infrastructure ? [] :
    configured.map(section => section.id === 'docker' ? dockerSection(section, view, t) :
      { ...section, tables: (section.tables ?? []).map(table => ({ ...table, icon: Database, cards: true })) })
  const deviceLabels = {
    ...labels,
    errors: {
      ...labels.errors,
      engine_unavailable: t('connection.engineUnavailable'),
    },
  }
  return (
    <div className="device-page" data-resource-only={resourceOnly || undefined}>
      {connectionError && <StatusMessage kind="error">{connectionError}</StatusMessage>}
      {infrastructure ? <DockerInfrastructure view={view} request={management.request} {...{ t, locale, ui }} labels={deviceLabels}
        onInspectContainer={(row, source) => setInspection({ row, source, type: 'containers' })} />
        : <ManagementPage {...management} sections={visibleSections} ui={ui} labels={deviceLabels}
        actionIcons={dockerIcons} deferResourcesUntilReady resourceOnly={resourceOnly}
        onInspect={(row, source, type) => setInspection({ row, source, type })}
        renderOverlay={({ mutation, status }) => inspection?.type === 'images' && <DockerImagePanel
          key={inspection.row.id} {...inspection} {...{ t, locale, ui, mutation, status }}
          labels={deviceLabels} canManage={management.canManage} request={management.request}
          onInspectContainer={row => setInspection({
            row: { ...row, image: inspection.row.reference }, source: inspection.source, type: 'containers',
          })}
          onClose={closeInspection} />}
        renderSectionSummary={(section, value, entryFor) => section.id === 'docker' ?
          <DockerEngineOverview engine={value.engine} containers={entryFor('containers').value?.containers} {...{ t, locale }} /> : null}
        renderUnavailable={(section, detail, reload) => <SetupNotice error title={section.label} detail={detail} action={retry(reload)} />} />}
      {!resourceOnly && taskOwner && visibleSections.some(section => section.id === 'docker') &&
        <DockerRecentActions {...{ taskOwner, t, locale, ui, labels }} />}
      {inspection?.type === 'containers' && <DockerContainerPanel key={inspection.row.id} {...inspection}
        {...{ t, locale, ui }} labels={deviceLabels} canManage={management.canManage} request={management.request}
        onClose={closeInspection} />}
    </div>
  )
}
