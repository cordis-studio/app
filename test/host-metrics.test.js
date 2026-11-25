import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import {
  createHostMetrics, createHostMetricsPlugin, parseDarwinAvailableMemory, parseDarwinDefaultRoute, parseDarwinInterfaceCounters,
  parseLinuxAvailableMemory, parseLinuxDefaultRoute, parseLinuxInterfaceCounters,
} from '../src/host-metrics.js'

test('the host passes collected memory readings to platform alert handling', async () => {
  let resolveSnapshot, cleanup
  const observed = new Promise(resolve => { resolveSnapshot = resolve })
  const plugin = createHostMetricsPlugin({ dataDirectory: '/fixture', onSnapshot: resolveSnapshot, sensors: {
    now: () => 1000, cpu: () => ({ cores: 1, idle: 1, total: 2 }), uptime: () => 1,
    memory: () => ({ totalBytes: 100, usedBytes: 95, includesCache: false }), storage: () => null,
  } })
  plugin.apply({ effect(factory) { cleanup = factory() }, platformRoutes: { register() {} } })
  try { assert.deepEqual((await observed).memory, { totalBytes: 100, usedBytes: 95, includesCache: false }) }
  finally { cleanup() }
})

test('physical memory availability accounts for reclaimable caches', () => {
  const snapshot = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     123.
Pages speculative:                               10.
Pages purgeable:                                 11.
File-backed pages:                             1024.
Anonymous pages:                               1984.
`
  assert.equal(parseDarwinAvailableMemory(snapshot), (123 + 11 + 1024) * 16384)
  assert.ok(Number.isNaN(parseDarwinAvailableMemory(snapshot.replace('File-backed pages:', 'Other pages:'))))
  assert.equal(parseLinuxAvailableMemory('MemTotal: 2048 kB\nMemFree: 40 kB\nMemAvailable: 512 kB\n'), 512 * 1024)
})

test('network parsers identify default routes and take byte counters once per interface', () => {
  assert.deepEqual(parseDarwinDefaultRoute('destination: default\n  interface: en0\n flags: <UP,GATEWAY,DONE>\n'),
    { interface: 'en0', up: true })
  assert.deepEqual(parseDarwinDefaultRoute('  interface: utun1\n flags: <UP,REJECT,DONE>\n'),
    { interface: 'utun1', up: false })
  assert.throws(() => parseDarwinDefaultRoute('interface: -arbitrary-flag\n flags: <UP>\n'), /Invalid Darwin route output/)
  const darwin = `Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
en1 1500 <Link#3> aa:bb:cc:dd:ee:ff 1 0 42 2 0 45 0
en0 1500 <Link#4>                    1 0 9007199254740998 2 0 9007199254740999 0
en0 1500 192.0.2 192.0.2.4 1 - 115 2 - 223 -
`
  assert.deepEqual(parseDarwinInterfaceCounters(darwin, 'en0'), { receive: 9007199254740998n, transmit: 9007199254740999n })

  const routes = `Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
eth0 00000000 0100000A 0003 0 0 200 00000000 0 0 0
eth1 00000000 0100000A 0003 0 0 120 00000000 0 0 0
eth2 00000000 0100000A 0203 0 0 100 00000000 0 0 0
eth3 00000000 00000000 0001 0 0 0 FFFFFFFF 0 0 0
`
  assert.deepEqual(parseLinuxDefaultRoute(routes), { interface: 'eth1', up: true })
  const zeros = '0'.repeat(32)
  const route6 = `${zeros} 00 ${zeros} 00 fe800000000000000000000000000001 00000400 00000000 00000000 00000003 eth0\n`
  assert.deepEqual(parseLinuxDefaultRoute(route6, true), { interface: 'eth0', up: true })
  assert.equal(parseLinuxDefaultRoute(route6.replace('eth0', 'lo'), true), null)
  assert.deepEqual(parseLinuxInterfaceCounters('eth1: 13 0 0 0 0 0 0 0 27 0 0 0 0 0 0 0', 'eth1'),
    { receive: 13n, transmit: 27n })
  assert.equal(parseLinuxInterfaceCounters('eth1: 13 0 0', 'eth1'), null)
})

test('host metrics use interval deltas, retain only recent history and handle unavailable volume stats', async () => {
  const directory = '/fixture/data-volume'
  let now = 1_000
  let cpu = { cores: 8, idle: 40_000, total: 54_000 }
  let storageReads = 0
  const volume = { totalBytes: 1_000_000, usedBytes: 400_000, availableBytes: 550_000 }
  const metrics = createHostMetrics({ dataDirectory: directory, sensors: {
    cpu: () => cpu,
    memory: () => ({ totalBytes: 1024, usedBytes: 512 }),
    storage: async suppliedDirectory => {
      assert.equal(suppliedDirectory, directory)
      storageReads++
      if (storageReads === 1) throw new Error('Volume unavailable')
      return volume
    },
    uptime: () => 7200.5,
    now: () => now,
  } })

  await metrics.collect()
  assert.deepEqual(metrics.snapshot(), {
    sampledAt: 1_000, cpu: { cores: 8, usage: null, history: [] },
    memory: { totalBytes: 1024, usedBytes: 512 }, storage: null, uptimeSeconds: 7200, network: null, system: null,
  })
  now += 2_000
  cpu = { cores: 8, idle: 40_150, total: 54_200 }
  await metrics.collect()
  assert.deepEqual(metrics.snapshot().cpu, { cores: 8, usage: 0.25, history: [{ at: 3_000, usage: 0.25 }] })
  for (let index = 0; index < 75; index++) {
    now += 2_000
    cpu = { ...cpu, idle: cpu.idle + 150, total: cpu.total + 200 }
    await metrics.collect()
  }
  const live = metrics.snapshot()
  assert.ok(live.cpu.history.length > 1 && live.cpu.history.length <= 61)
  assert.ok(live.cpu.history.every(point => point.at >= now - 120_000))
  assert.deepEqual(live.storage, volume)
  assert.equal(storageReads, 6)
  now += 12_000
  assert.equal(metrics.snapshot().sampledAt, live.sampledAt, 'Reading state does not create or advance a sample')
  await metrics.collect()
  assert.deepEqual(metrics.snapshot().cpu, { cores: 8, usage: null, history: [] }, 'Do not draw across a host suspension')
})

test('network speeds reflect sampled traffic and restart after interface change, failures or sleep', async () => {
  let elapsed = 1_000
  let now = 1_790_000_000_000
  let network = { status: 'connected', interface: 'en0', receive: 9_007_199_254_740_990n, transmit: 300n }
  const system = { platform: 'darwin', release: '25.5.0', osVersion: '26.5.2', architecture: 'arm64', bootedAt: now - 600_000 }
  let processUptime = 2
  const metrics = createHostMetrics({ sensors: { now: () => now, elapsed: () => elapsed,
    memory: () => null, storage: () => null, network: () => network, processUptime: () => processUptime,
    system: () => system,
  } })

  await metrics.collect()
  const snapshot = () => metrics.snapshot().network
  assert.deepEqual(snapshot(), { status: 'connected', interface: 'en0', rxBytesPerSecond: null, txBytesPerSecond: null, trafficStatus: 'sampling' })
  assert.deepEqual(metrics.snapshot().system, { ...system, processUptimeSeconds: 2 })

  elapsed += 2_000
  now -= 60_000
  processUptime += 2.7
  network = { ...network, receive: network.receive + 13_000n, transmit: 700n }
  await metrics.collect()
  assert.deepEqual(snapshot(), { status: 'connected', interface: 'en0', rxBytesPerSecond: 6_500, txBytesPerSecond: 200, trafficStatus: 'ready' })
  assert.deepEqual(metrics.snapshot().system, { ...system, processUptimeSeconds: 4 })

  elapsed += 2_000
  network = { ...network, receive: 0n }
  await metrics.collect()
  assert.equal(snapshot().rxBytesPerSecond, null)
  assert.equal(snapshot().txBytesPerSecond, 0, 'An unchanged valid counter is zero traffic')

  elapsed += 2_000
  network = { ...network, interface: 'en1', receive: 500n, transmit: 1_100n }
  await metrics.collect()
  assert.deepEqual(snapshot(), { status: 'connected', interface: 'en1', rxBytesPerSecond: null, txBytesPerSecond: null, trafficStatus: 'sampling' })
  elapsed += 20_000
  network = { ...network, receive: 700n, transmit: 1_200n }
  await metrics.collect()
  assert.equal(snapshot().rxBytesPerSecond, null)

  network = { status: 'down', interface: 'en1' }
  await metrics.collect()
  assert.equal(snapshot().status, 'down')
  assert.equal(snapshot().trafficStatus, 'unavailable')
  network = { status: 'no-default-route', interface: null }
  await metrics.collect()
  assert.equal(snapshot().status, 'no-default-route')
  network = null
  await metrics.collect()
  assert.equal(snapshot(), null)
})

test('real CordisS host metrics require a browser session and are never cached', { timeout: 10_000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-host-metrics-'))
  let application
  t.after(async () => {
    try { await application?.close() } finally { await rm(dataDirectory, { recursive: true, force: true }) }
  })
  const credentials = { username: 'fixture-metrics', password: 'loopback-metrics-fixture' }
  const store = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let apiKey
  try {
    await store.bootstrapAdministrator(credentials)
    const session = await store.login(credentials)
    apiKey = store.createKey(session.principal, { name: 'Fixture key', permissions: [] }).token
  } finally {
    store.close()
  }
  application = await startApplication({ port: 0, dataDirectory })
  const origin = `http://127.0.0.1:${application.address.port}`
  const endpoint = origin + '/v1/plugins/host-metrics/snapshot'
  assert.equal((await fetch(endpoint)).status, 401)
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${apiKey}` } })).status, 403)
  const login = await fetch(origin + '/v1/plugins/identity/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';', 1)[0]
  const response = await fetch(endpoint, { headers: { Cookie: cookie } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const { sampledAt, memory, storage, uptimeSeconds, network, system } = await response.json()
  assert.ok(Number.isInteger(sampledAt) && sampledAt <= Date.now())
  assert.ok(memory.totalBytes > 0 && memory.usedBytes >= 0 && memory.usedBytes <= memory.totalBytes)
  assert.ok(storage.totalBytes > 0 && storage.usedBytes >= 0 && storage.availableBytes <= storage.totalBytes)
  assert.ok(uptimeSeconds > 0)
  assert.ok(system.platform && system.release && system.architecture && system.processUptimeSeconds >= 0)
  assert.ok(system.bootedAt > 0 && system.bootedAt <= Date.now())
  if (network) {
    assert.deepEqual(Object.keys(network).sort(), [...(network.address ? ['address'] : []), 'interface', 'rxBytesPerSecond', 'status', 'trafficStatus', 'txBytesPerSecond'])
    assert.ok(['connected', 'down', 'no-default-route'].includes(network.status))
  }
})
