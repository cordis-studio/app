import { dateOrNull } from './container-details.js'
import { DockerPolicyError } from './docker-policy.js'
import { maxInfrastructureConsumers, maxInfrastructureRows } from './infrastructure-limits.js'

const engineId = /^[a-f0-9]{64}$/
const volumeName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/
const containerName = /^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/
const safeToken = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/
const states = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value)
const boolOrNull = value => typeof value === 'boolean' ? value : null

function validNetworkName(value) {
  return typeof value === 'string' && Boolean(value.trim()) && Buffer.byteLength(value) <= 255 &&
    !/[\/\\\p{Cc}\p{Cs}]/u.test(value)
}

function containerIndex(containers, type) {
  const byResource = new Map()
  let complete = Array.isArray(containers)
  if (!complete) return { byResource, complete }
  for (const container of containers) {
    const name = Array.isArray(container?.Names) && container.Names.find(value => valid(value, containerName))
    const id = container?.Id
    const state = container?.State
    if (!name || !valid(id, engineId) || !states.has(state)) {
      complete = false
      continue
    }

    let references
    if (type === 'volumes') {
      const mounts = container.Mounts
      if (!Array.isArray(mounts)) {
        complete = false
        continue
      }
      if (mounts.some(mount => typeof mount?.Type !== 'string')) complete = false
      references = mounts.filter(mount => mount?.Type === 'volume').map(mount => mount.Name)
    } else {
      const networks = container.NetworkSettings?.Networks
      if (!isRecord(networks)) {
        complete = false
        continue
      }
      references = Object.values(networks).map(network => network?.NetworkID)
    }
    for (const reference of new Set(references)) {
      if (!valid(reference, type === 'volumes' ? volumeName : engineId)) {
        complete = false
        continue
      }
      if (!byResource.has(reference)) byResource.set(reference, new Map())
      byResource.get(reference).set(id, { id, name: name.slice(1), state })
    }
  }
  return { byResource, complete }
}

export function projectDockerInfrastructure(type, raw, containers) {
  const volumes = type === 'volumes'
  const list = volumes
    ? isRecord(raw) && Object.hasOwn(raw, 'Volumes') ? raw.Volumes ?? [] : undefined
    : raw
  if (!Array.isArray(list)) throw new DockerPolicyError('invalid_engine_response')

  const { byResource, complete } = containerIndex(containers, type)
  const resources = new Map()
  let partial = Boolean(volumes && Array.isArray(raw.Warnings) && raw.Warnings.length)
  for (const entry of list) {
    const name = entry?.Name
    const id = volumes ? name : entry?.Id
    if (!(volumes ? valid(name, volumeName) : validNetworkName(name) && valid(id, engineId)) || resources.has(id)) {
      partial = true
      continue
    }
    const usedBy = byResource.get(id)
    resources.set(id, {
      id, name,
      driver: valid(entry.Driver, safeToken) ? entry.Driver : null,
      scope: valid(entry.Scope, safeToken) ? entry.Scope : null,
      createdAt: dateOrNull(volumes ? entry.CreatedAt : entry.Created),
      containerCount: usedBy?.size ?? 0,
      containers: usedBy ? [...usedBy.values()]
        .sort((first, second) => first.name.localeCompare(second.name)).slice(0, maxInfrastructureConsumers) : [],
      ...(!volumes && { internal: boolOrNull(entry.Internal), ipv6: boolOrNull(entry.EnableIPv6) }),
    })
  }
  const rows = [...resources.values()].sort((first, second) =>
    first.name.localeCompare(second.name) || first.id.localeCompare(second.id))
  return {
    [type]: rows.slice(0, maxInfrastructureRows),
    usageComplete: complete,
    partial: partial || rows.length > maxInfrastructureRows,
  }
}
