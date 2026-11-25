import { assertMutableContainer, DockerPolicyError, normalizeContainerOperation } from './docker-policy.js'

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const name = /^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/
const displayNetwork = /^[a-zA-Z0-9:_.-]{1,128}$/
const healthStates = new Set(['starting', 'healthy', 'unhealthy'])
const states = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'])

export function dateOrNull(value) {
  if (typeof value !== 'string' || value.startsWith('0001-') || !timestamp.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

export function countOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function normalizeContainerLogInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'id') ||
      Reflect.ownKeys(input).some(key => key !== 'id' && key !== 'tail')) {
    throw new DockerPolicyError('invalid_input')
  }
  const { id } = normalizeContainerOperation({ id: input.id })
  const tail = Object.hasOwn(input, 'tail') ? input.tail : 200
  if (!Number.isInteger(tail) || tail < 1 || tail > 500) throw new DockerPolicyError('invalid_input')
  return { id, tail }
}

export function projectContainerDetail(listed, inspected, config) {
  if (!inspected || inspected.Id !== listed.id) throw new DockerPolicyError('invalid_engine_response')
  let managed = listed.managed
  let protectedContainer = listed.protected
  try {
    assertMutableContainer(inspected, listed.id, config)
  } catch (error) {
    if (error.code === 'protected_container') protectedContainer = true
    else if (error.code === 'unmanaged_container' || error.code === 'invalid_engine_response') managed = false
    else throw error
  }

  const current = inspected.State
  const health = current?.Health?.Status
  const network = inspected.HostConfig?.NetworkMode
  return {
    id: listed.id,
    name: typeof inspected.Name === 'string' && name.test(inspected.Name) ? inspected.Name.slice(1)
      : listed.names.find(candidate => !candidate.includes('/')),
    image: listed.image,
    state: states.has(current?.Status) ? current.Status : listed.state,
    createdAt: dateOrNull(inspected.Created),
    startedAt: dateOrNull(current?.StartedAt),
    finishedAt: dateOrNull(current?.FinishedAt),
    exitCode: countOrNull(current?.ExitCode),
    health: healthStates.has(health) ? health : null,
    restartCount: countOrNull(inspected.RestartCount),
    networkMode: typeof network === 'string' && displayNetwork.test(network) ? network : null,
    managed,
    protected: protectedContainer,
  }
}
