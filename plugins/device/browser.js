import { deviceActionDescriptors } from './src/actions.js'
import { deviceMessages } from './src/messages.js'

const deviceHealth = new Map([
  ['ready', 'state.ready'],
  ['degraded', 'state.degraded'],
])
const poolHealth = new Map([
  ['ready', 'state.ready'],
  ['unmounted', 'state.unmounted'],
  ['unexpected_filesystem', 'state.unexpectedFilesystem'],
  ['unavailable', 'state.unavailable'],
])
const containerStates = new Set(['running', 'created', 'exited', 'paused', 'restarting', 'dead', 'removing'])
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
const defaultNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const taskPhases = ['validating', 'pulling', 'verifying', 'creating', 'starting', 'stopping', 'restarting', 'removing', 'removing_image', 'dispatching']
const stoppedStates = new Set(['created', 'exited', 'dead'])
const actionErrors = [
  'invalid_input', 'forbidden', 'image_not_allowed', 'image_volume_not_allowed',
  'container_name_in_use', 'image_reference_mismatch', 'engine_conflict',
  'engine_resource_not_found', 'image_pull_failed', 'docker_insufficient_space',
  'nas_not_configured', 'docker_not_configured', 'device_unavailable', 'device_timeout', 'engine_timeout',
  'read_timeout', 'task_insufficient_space', 'task_timed_out', 'task_configuration_invalid',
  'task_limits_unavailable', 'task_dependency_unavailable',
  'docker_vendor_identity_unconfigured', 'docker_host_not_configured', 'docker_host_status_unavailable',
  'docker_resource_limits_unavailable', 'docker_mutation_unavailable', 'protected_container', 'unmanaged_container',
  'task_outcome_uncertain', 'docker_container_active', 'docker_container_not_running',
  'image_cleanup_disabled', 'image_not_approved', 'image_multiple_tags', 'image_in_use', 'image_usage_unavailable',
]

// Docker lists Hub images in either abbreviated or fully qualified form.
function listedImageReference(reference) {
  const slash = reference.indexOf('/')
  if (slash >= 0) {
    const host = reference.slice(0, slash)
    if (host === 'docker.io' || host === 'index.docker.io') reference = reference.slice(slash + 1)
    else if (host.includes('.') || host.includes(':') || host === 'localhost') return reference
  }
  const repository = reference.slice(0, reference.indexOf('@') >= 0 ? reference.indexOf('@') : reference.lastIndexOf(':'))
  return 'docker.io/' + (repository.includes('/') ? '' : 'library/') + reference
}

function selectImages(approved, local) {
  if (local === undefined) return approved
  if (!Array.isArray(local?.images)) return []
  const present = new Set(local.images.flatMap(image => [...image.tags, ...image.digests]).map(listedImageReference))
  return approved.filter(reference => present.has(listedImageReference(reference)))
}

const containerEffects = {
  refresh: ['containers', 'docker-status'],
  possibleDispatchPhases: ['dispatching'],
}
const actionEffects = {
  pull: {
    refresh: ['images', 'docker-status'],
    possibleDispatchPhases: ['dispatching', 'verifying'],
  },
  create: containerEffects,
  start: containerEffects,
  stop: containerEffects,
  restart: containerEffects,
  remove: containerEffects,
  'remove-image': { refresh: ['images', 'docker-status'], possibleDispatchPhases: ['dispatching'] },
}

function defaultTranslate(key, values = {}) {
  return deviceMessages['zh-CN'][key].replace(/\{([a-z]+)\}/gi, (match, name) => values[name] ?? match)
}

function readDevice(payload) {
  if (typeof payload?.model !== 'string' || !deviceHealth.has(payload.health)) {
    throw new TypeError('Invalid device status response')
  }
  return payload
}

function statusText(payload, t = defaultTranslate) {
  const { model, health } = readDevice(payload)
  return t('value.summary', { model, state: t(deviceHealth.get(health)) })
}

export function createDeviceManagement({ t = defaultTranslate, formatNumber = defaultNumber.format } = {}) {
  const missing = t('value.missing')
  const label = key => t(`field.${key}`)
  const columns = definitions => definitions.map(([key, field = key]) => ({ key, label: label(field) }))
  const displayText = text => typeof text === 'string' && text.length > 0 ? text : missing

  function bytes(value) {
    if (!Number.isSafeInteger(value) || value < 0) return missing
    const index = value === 0 ? 0 : Math.min(Math.floor(Math.log2(value) / 10), units.length - 1)
    return t('value.bytes', {
      count: formatNumber(value / 1024 ** index, { maximumFractionDigits: 1 }),
      unit: units[index],
    })
  }

  function capacity(value) {
    if (!value) return missing
    return t('value.capacity', { available: bytes(value.availableBytes), total: bytes(value.totalBytes) })
  }

  function metric(count, one, many) {
    return t(count === 1 ? one : many, { count: formatNumber(count) })
  }

  function summary(payload) {
    const { model, health, architecture, cpuCores, memory, uptimeSeconds } = readDevice(payload)
    const cpu = [architecture, Number.isInteger(cpuCores) ? metric(cpuCores, 'value.coreOne', 'value.cores') : undefined]
      .filter(Boolean).join(' · ')
    const uptime = Number.isFinite(uptimeSeconds)
      ? metric(Math.floor(uptimeSeconds / 60), 'value.minuteOne', 'value.minutes')
      : missing
    return [
      { label: label('device'), value: model },
      { label: label('status'), value: t(deviceHealth.get(health)) },
      { label: label('processor'), value: cpu || missing },
      { label: label('memory'), value: capacity(memory) },
      { label: label('uptime'), value: uptime },
    ]
  }

  function dockerSummary({ engine }) {
    return [
      { label: label('status'), value: t(engine.status === 'ok' ? 'state.ready' : 'state.unavailable') },
      { label: label('version'), value: displayText(engine.engineVersion) },
      { label: label('architecture'), value: displayText(engine.architecture) },
      ...[
        ['runningContainers', engine.runningContainers],
        ['localImages', engine.images],
      ].flatMap(([field, count]) => Number.isSafeInteger(count) ? [{ label: label(field), value: formatNumber(count) }] : []),
    ]
  }

  function containerRows({ containers }, local) {
    const images = Array.isArray(local?.images) ? local.images : []
    const imageNames = new Map(images.flatMap(({ id, tags, digests }) =>
      tags?.length ? [id, ...digests ?? []].map(reference => [reference, tags[0]]) : []))
    return containers.map(container => ({
      id: container.id,
      name: container.names[0] ?? container.id,
      image: imageNames.get(container.image) ?? displayText(container.image),
      state: t(containerStates.has(container.state) ? `state.${container.state}` : 'state.unknown'),
      engineState: container.state,
      access: t(container.protected === true ? 'state.protected' :
        container.managed === true ? 'state.managed' : 'state.readOnly'),
      managed: container.managed,
      protected: container.protected,
      ...(Number.isSafeInteger(container.createdAt) && { createdAt: container.createdAt }),
      ...(Array.isArray(container.ports) && { ports: container.ports }),
    }))
  }

  function imageForm(action) {
    const { inputSchema } = deviceActionDescriptors[action]
    return {
      action,
      label: t(`action.${action}`),
      resource: action === 'pull' ? 'images' : 'containers',
      source: action === 'create' ? 'images' : undefined,
      disabledLabel: t(action === 'pull' ? 'action.noApprovedImage' : 'action.needsImage'),
      schema(payload, local) {
        const approved = payload?.allowedImages
        if (!Array.isArray(approved) || approved.some(image => typeof image !== 'string')) return null
        const images = action === 'create' ? selectImages(approved, local) : approved
        if (images.length === 0) return null
        const properties = {
          image: { ...inputSchema.properties.image, title: label('image'), enum: [...images] },
        }
        if (action === 'create') {
          properties.name = { ...inputSchema.properties.name, title: label('containerName') }
        }
        return { ...inputSchema, properties }
      },
    }
  }

  function containerActions(row) {
    if (row.managed !== true || row.protected !== false ||
        typeof row.id !== 'string' || !/^[a-f0-9]{64}$/.test(row.id)) return []
    const input = { id: row.id }
    const values = { name: row.name }

    function action(kind, confirmation, destructive) {
      return {
        action: kind, label: t(`action.${kind}`), ariaLabel: t(`aria.${kind}Container`, values), input,
        ...(confirmation && { confirm: t(`action.${confirmation}`, values) }),
        ...(destructive && { destructive: true }),
      }
    }

    if (row.engineState === 'running') {
      return [action('stop', 'confirmStop'), action('restart', 'confirmRestart')]
    }
    if (!stoppedStates.has(row.engineState)) return []
    const remove = action('remove', 'confirmRemove', true)
    return row.engineState === 'dead' ? [remove] : [action('start'), remove]
  }

  return {
    label: t('module.title'),
    readStatus: payload => statusText(payload, t),
    sections: [
      {
        id: 'device',
        label: t('section.device'),
        source: 'status',
        summary,
        tables: [{
          id: 'storage-pools',
          label: t('section.storagePools'),
          columns: columns([['name'], ['state', 'status'], ['filesystem'], ['capacity']]),
          rows: ({ storagePools }) => storagePools.map(pool => ({
            id: pool.id,
            name: pool.id,
            state: t(poolHealth.get(pool.health) ?? 'state.unknown'),
            filesystem: displayText(pool.filesystem),
            capacity: capacity(pool.capacity),
          })),
        }],
      },
      {
        id: 'docker',
        label: t('section.docker'),
        source: 'docker-status',
        summary: dockerSummary,
        canOperate: (action, payload) => (['stop', 'remove'].includes(action) ? payload.stopAvailable : payload.managementAvailable) !== false,
        operationNotice: payload => payload.managementAvailable === false
          ? payload.stopAvailable === true
            ? t('action.stopOnlyBudgetMissing')
            : t('error.docker_vendor_identity_unconfigured')
          : null,
        forms: [imageForm('pull'), imageForm('create')],
        tables: [
          {
            id: 'containers',
            label: t('section.containers'),
            source: 'containers',
            relatedSource: 'images',
            columns: columns([['name'], ['image'], ['state', 'status'], ['access']]),
            rows: containerRows,
            rowActions: containerActions,
          },
          {
            id: 'images',
            label: t('section.images'),
            source: 'images',
            columns: columns([['reference', 'image'], ['size']]),
            rows: ({ images }) => images.map(image => ({
              id: image.id,
              reference: (image.tags.length > 0 ? image.tags : image.digests).join(t('value.listSeparator')) || image.id,
              size: bytes(image.sizeBytes),
            })),
          },
        ],
      },
    ],
    taskPhases: Object.fromEntries(taskPhases.map(phase => [phase, t(`phase.${phase}`)])),
    labels: { errors: Object.fromEntries(actionErrors.map(code => [code, t(`error.${code}`)])) },
    actionEffects,
  }
}

export const deviceManagement = createDeviceManagement()
export { deviceMessages }

export function createDeviceBrowserPlugin({
  React, ManagementPage, request, watchTask, canManage = false, useTranslation,
}) {
  const { createElement, useMemo } = React ?? {}
  if (typeof createElement !== 'function' || typeof ManagementPage !== 'function' ||
      typeof request !== 'function' || !['boolean', 'function'].includes(typeof canManage) ||
      (canManage !== false && typeof watchTask !== 'function') ||
      (useTranslation !== undefined && (typeof useTranslation !== 'function' || typeof useMemo !== 'function'))) {
    throw new TypeError('Device browser requires the host renderer and scoped services')
  }
  const useManagePermission = typeof canManage === 'function' ? canManage : () => canManage
  const useManagement = useTranslation
    ? function useLocalizedManagement() {
      const { locale, t, formatNumber } = useTranslation()
      return useMemo(() => createDeviceManagement({ t, formatNumber }), [locale, t, formatNumber])
    }
    : () => deviceManagement

  function DeviceManagementPage() {
    return createElement(ManagementPage, {
      ...useManagement(),
      request,
      watchTask,
      canManage: useManagePermission() === true,
    })
  }

  return {
    name: 'device-browser',
    inject: ['platformDashboard'],
    messages: deviceMessages,
    apply(ctx) {
      ctx.platformDashboard.register({
        label: { key: 'module.title', fallback: deviceManagement.label },
        sidebar: true,
        load({ signal }) {
          return request('status', {}, { signal })
        },
        read(payload, translation) {
          return statusText(payload, translation?.t)
        },
        page: DeviceManagementPage,
      })
    },
  }
}
