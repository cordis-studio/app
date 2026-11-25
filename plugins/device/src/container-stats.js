import { countOrNull, dateOrNull } from './container-details.js'
import { DockerPolicyError } from './docker-policy.js'

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cpuCounter(value) {
  // The Engine uses uint64 time counters. JSON may round very old nanosecond counters,
  // but their sampling deltas can still give a useful percentage.
  return Number.isInteger(value) && value >= 0 && value <= 2 ** 64 ? value : null
}

function cpuPercent(current, previous) {
  const total = cpuCounter(current?.cpu_usage?.total_usage)
  const previousTotal = cpuCounter(previous?.cpu_usage?.total_usage)
  const system = cpuCounter(current?.system_cpu_usage)
  const previousSystem = cpuCounter(previous?.system_cpu_usage)
  const perCpu = current?.cpu_usage?.percpu_usage
  const cores = countOrNull(current?.online_cpus) || (Array.isArray(perCpu) ? perCpu.length : 0)
  if (total === null || previousTotal === null || system === null || previousSystem === null ||
      total < previousTotal || system <= previousSystem || cores === 0) return null
  return (total - previousTotal) / (system - previousSystem) * cores * 100
}

function memory(snapshot) {
  const usage = countOrNull(snapshot?.usage)
  const limit = countOrNull(snapshot?.limit) || null
  const cache = countOrNull(snapshot?.stats?.total_inactive_file) ??
    countOrNull(snapshot?.stats?.inactive_file) ?? countOrNull(snapshot?.stats?.cache)
  const memoryBytes = cache !== null && usage !== null && cache <= usage ? usage - cache : usage
  return { memoryBytes, memoryLimitBytes: limit }
}

function sumCounts(values) {
  let total = 0
  for (const value of values) {
    if (countOrNull(value) === null || value > Number.MAX_SAFE_INTEGER - total) return null
    total += value
  }
  return total
}

function network(snapshot) {
  const interfaces = record(snapshot) ? Object.values(snapshot) : null
  return {
    networkRxBytes: interfaces && sumCounts(interfaces.map(value => value?.rx_bytes)),
    networkTxBytes: interfaces && sumCounts(interfaces.map(value => value?.tx_bytes)),
  }
}

function block(snapshot) {
  const entries = Array.isArray(snapshot) ? snapshot : null
  const bytes = operation => entries && sumCounts(entries
    .filter(entry => typeof entry?.op === 'string' && entry.op.toLowerCase() === operation)
    .map(entry => entry.value))
  return { blockReadBytes: bytes('read'), blockWriteBytes: bytes('write') }
}

export function projectContainerStats(id, snapshot) {
  if (!record(snapshot) || (snapshot.id !== undefined && snapshot.id !== id)) {
    throw new DockerPolicyError('invalid_engine_response')
  }
  return {
    id,
    sampledAt: dateOrNull(snapshot.read),
    cpuPercent: cpuPercent(snapshot.cpu_stats, snapshot.precpu_stats),
    ...memory(snapshot.memory_stats),
    ...network(snapshot.networks),
    ...block(snapshot.blkio_stats?.io_service_bytes_recursive),
    pids: countOrNull(snapshot.pids_stats?.current),
  }
}
