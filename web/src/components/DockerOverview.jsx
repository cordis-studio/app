import React, { useCallback } from 'react'
import { ArrowUpRight, Box, Layers, ListTodo } from 'lucide-react'
import { requestPlugin } from '../platform-client.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'

export const deviceResources = {
  containers: '#/app/plugins/device/containers',
  images: '#/app/plugins/device/images',
}

const stoppedStates = new Set(['created', 'exited', 'dead'])

function MetricLink({ href, Icon, label, value, detail }) {
  return <a className="docker-overview-metric" href={href}>
    <span className="docker-overview-metric-heading"><Icon aria-hidden="true" />{label}</span>
    <ArrowUpRight className="docker-overview-metric-arrow" aria-hidden="true" />
    <strong>{value}</strong>
    {detail && <small>{detail}</small>}
  </a>
}

export function DockerEngineOverview({ engine, containers, t, locale }) {
  const format = value => Number.isFinite(value) ? value.toLocaleString(locale) : '—'
  const stopped = containers?.filter(container => stoppedStates.has(container.state)).length
  const breakdown = [
    t('state.running') + ' ' + format(engine.runningContainers),
    stopped !== undefined && t('overview.stopped') + ' ' + format(stopped),
  ].filter(Boolean).join(' · ')
  return <div className="docker-overview-metrics">
    <MetricLink href={deviceResources.containers} Icon={Box} label={t('section.containers')}
      value={format(engine.containers)} detail={breakdown} />
    <MetricLink href={deviceResources.images} Icon={Layers} label={t('section.images')} value={format(engine.images)} />
  </div>
}

const dockerTasks = new Set(['docker.pull', 'docker.create', 'docker.start', 'docker.stop', 'docker.restart', 'docker.remove', 'docker.remove-image'])
export function DockerRecentActions({ taskOwner, t, locale, ui, labels }) {
  const read = useCallback(signal => requestPlugin('tasks', `user/${encodeURIComponent(taskOwner)}/items`, { signal }), [taskOwner])
  const { state } = useRevalidatedResource(read, 5_000, { keepLastValue: true })
  const { Button, StatusMessage } = ui
  const tasks = Array.isArray(state.value) ? state.value.filter(task => dockerTasks.has(task.type))
    .sort((first, second) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt)).slice(0, 4) : []
  return <section className="docker-recent-actions" aria-label={t('overview.recentActions')}>
    <div className="management-resource-heading">
      <h2><ListTodo aria-hidden="true" />{t('overview.recentActions')}</h2>
      <Button asChild size="sm" variant="ghost"><a href="#/app/plugins/tasks"><ArrowUpRight aria-hidden="true" />{t('overview.tasks')}</a></Button>
    </div>
    {state.phase !== 'ready'
      ? <StatusMessage kind={state.phase === 'loading' ? 'info' : 'error'}>
          {state.phase === 'loading' ? labels.loading : labels.unavailable}
        </StatusMessage>
      : tasks.length
        ? <ul>{tasks.map(task => (
            <li key={task.id}>
              <span>{t(task.type.replace('docker.', 'task.'))}</span>
              <span className="management-state">{labels.taskStatuses[task.status] ?? labels.unavailable}</span>
              <time dateTime={task.updatedAt}>{new Date(task.updatedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}</time>
            </li>
          ))}</ul>
        : <StatusMessage kind="info">{labels.empty}</StatusMessage>}
  </section>
}
