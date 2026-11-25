import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projectContainerStats } from '../plugins/device/src/container-stats.js'
import { createDockerSocketEngine } from '../src/drivers/docker-engine.js'

const id = 'a'.repeat(64)
const snapshot = {
  id,
  read: '2026-11-18T01:23:45.222222222Z',
  cpu_stats: { cpu_usage: { total_usage: 1500 }, system_cpu_usage: 5000, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: 900 }, system_cpu_usage: 1000 },
  memory_stats: { usage: 400, limit: 800, stats: { total_inactive_file: 50, cache: 12 } },
  networks: {
    privateInterface: { rx_bytes: 1, tx_bytes: 2 },
    eth1: { rx_bytes: 4, tx_bytes: 8 },
  },
  blkio_stats: { io_service_bytes_recursive: [
    { major: 8, minor: 1, op: 'Read', value: 8 },
    { major: 8, minor: 2, op: 'write', value: 16 },
    { major: 8, minor: 2, op: 'READ', value: 7 },
    { major: 8, minor: 2, op: 'Total', value: 100 },
  ] },
  pids_stats: { current: 3, limit: 128 },
  name: '/fixture',
}

test('projects CPU deltas, cgroup working set, network totals and block I/O without raw detail', () => {
  assert.deepEqual(projectContainerStats(id, snapshot), {
    id, sampledAt: '2026-11-18T01:23:45.222Z', cpuPercent: 60,
    memoryBytes: 350, memoryLimitBytes: 800, networkRxBytes: 5, networkTxBytes: 10,
    blockReadBytes: 15, blockWriteBytes: 16, pids: 3,
  })
  const cgroup2 = {
    ...snapshot,
    cpu_stats: { ...snapshot.cpu_stats, cpu_usage: { total_usage: 1500, percpu_usage: [1, 2] }, online_cpus: null },
    memory_stats: { usage: 500, limit: 1000, stats: { inactive_file: 300 } },
  }
  assert.equal(projectContainerStats(id, cgroup2).cpuPercent, 30)
  assert.equal(projectContainerStats(id, cgroup2).memoryBytes, 200)
  const largeCounters = {
    ...snapshot,
    cpu_stats: { ...snapshot.cpu_stats, system_cpu_usage: 1e16 + 4000 },
    precpu_stats: { ...snapshot.precpu_stats, system_cpu_usage: 1e16 },
  }
  assert.equal(projectContainerStats(id, largeCounters).cpuPercent, 60)
})

test('uses null for missing and invalid counters while reporting real zero values', () => {
  const unusable = {
    ...snapshot,
    read: '0001-01-01T00:00:00Z',
    precpu_stats: { cpu_usage: { total_usage: 2000 }, system_cpu_usage: 5000 },
    memory_stats: { usage: 0, limit: 0, stats: { inactive_file: 1 } },
    networks: { a: { rx_bytes: Number.MAX_SAFE_INTEGER, tx_bytes: 0 }, b: { rx_bytes: 1, tx_bytes: 0 } },
    blkio_stats: { io_service_bytes_recursive: null },
    pids_stats: { current: -1 },
  }
  assert.deepEqual(projectContainerStats(id, unusable), {
    id, sampledAt: null, cpuPercent: null, memoryBytes: 0, memoryLimitBytes: null,
    networkRxBytes: null, networkTxBytes: 0, blockReadBytes: null, blockWriteBytes: null, pids: null,
  })
  assert.equal(projectContainerStats(id, { ...snapshot, networks: {} }).networkRxBytes, 0)
  assert.throws(() => projectContainerStats(id, { id: 'another' }), { code: 'invalid_engine_response' })
  assert.throws(() => projectContainerStats(id, []), { code: 'invalid_engine_response' })
})

test('stats use one bounded non-streaming Engine request and require a full ID', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dstat-'))
  const socketPath = join(directory, 'docker.sock')
  const reached = []
  const server = createServer((request, response) => {
    reached.push([request.method, request.url])
    if (request.url.includes('b'.repeat(64))) return
    response.end(JSON.stringify(snapshot))
  })
  server.listen(socketPath)
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true })
  })
  await once(server, 'listening')
  const docker = createDockerSocketEngine({ socketPath, requestTimeoutMs: 100 })
  assert.throws(() => docker.containerStats('app'), TypeError)
  assert.deepEqual(await docker.containerStats(id), snapshot)
  await assert.rejects(docker.containerStats('b'.repeat(64)), { code: 'engine_timeout', status: 504 })
  assert.deepEqual(reached, [
    ['GET', '/v1.41/containers/' + id + '/stats?stream=false'],
    ['GET', '/v1.41/containers/' + 'b'.repeat(64) + '/stats?stream=false'],
  ])
})
