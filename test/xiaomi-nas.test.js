import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import { createXiaomiNasAdapter } from '../src/drivers/xiaomi-nas.js'

const mountEscapes = { ' ': '\\040', '\t': '\\011', '\n': '\\012', '\\': '\\134' }
const encodeMountPoint = path => path.replace(/[ \t\n\\]/g, char => mountEscapes[char])
const stats = { bsize: 4096n, blocks: 2_000_000_000n, bfree: 1_999_000_000n, bavail: 1_900_000_000n }
const observedAt = '2026-11-18T00:00:00.000Z'

async function fixture(t, { filesystem = 'fuse.cfs', mounted = true, poolName = 'synthetic-pool' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-nas-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const procRoot = join(root, 'proc')
  const poolPath = join(root, poolName)
  const mountInfoPath = join(procRoot, 'self', 'mountinfo')
  const parentLine = `20 1 8:3 / ${encodeMountPoint(root)} rw - ext4 synthetic-parent rw`
  const poolLine = `38 20 0:47 / ${encodeMountPoint(poolPath)} rw shared:9 - ${filesystem} synthetic-source rw`
  await mkdir(join(procRoot, 'self'), { recursive: true })
  await mkdir(poolPath)
  await Promise.all([
    writeFile(mountInfoPath, mounted ? `${parentLine}\n${poolLine}\n` : `${parentLine}\n`),
    writeFile(join(procRoot, 'cpuinfo'), 'processor\t: 0\nmodel name\t: Synthetic\n\nprocessor\t: 3\n'),
    writeFile(join(procRoot, 'meminfo'), 'MemTotal: 3932160 kB\nMemAvailable: 2169920 kB\n'),
    writeFile(join(procRoot, 'uptime'), '12345.67 10017.10\n'),
  ])

  const calls = []
  return {
    procRoot, poolPath, mountInfoPath, parentLine, poolLine, calls,
    adapter(options = {}) {
      return createXiaomiNasAdapter({
        procRoot,
        poolPath,
        machine: () => 'aarch64',
        now: () => Date.parse(observedAt),
        statfs: async (...args) => {
          calls.push(args)
          return stats
        },
        ...options,
      })
    },
  }
}

test('reports RP05 and exact pool capacity from an escaped CFS mount fixture', async t => {
  const input = await fixture(t, { poolName: 'synthetic pool\\00' })
  const output = await input.adapter().status()
  assert.deepEqual(output, {
    model: 'RP05',
    family: 'xiaomi-nas',
    observedAt,
    health: 'ready',
    architecture: 'arm64',
    cpuCores: 2,
    memory: { totalBytes: 4_026_531_840, availableBytes: 2_221_998_080 },
    uptimeSeconds: 12345.67,
    storagePools: [{
      id: 'pool0',
      health: 'ready',
      filesystem: 'fuse.cfs',
      capacity: {
        totalBytes: 8_192_000_000_000,
        freeBytes: 8_187_904_000_000,
        availableBytes: 7_782_400_000_000,
      },
    }],
  })
  assert.deepEqual(input.calls, [[input.poolPath, { bigint: true }]])
  assert.equal(JSON.stringify(output).includes('synthetic'), false)
})

test('never samples the parent filesystem when the exact pool mount is absent', async t => {
  const input = await fixture(t, { mounted: false })
  const similarPath = encodeMountPoint(`${input.poolPath}-backup`)
  const similarLine = input.poolLine.replace(encodeMountPoint(input.poolPath), similarPath)
  await writeFile(input.mountInfoPath, `${input.parentLine}\n${similarLine}\n`)

  const output = await input.adapter().status()
  assert.equal(output.health, 'degraded')
  assert.deepEqual(output.storagePools, [{
    id: 'pool0', health: 'unmounted', filesystem: null, capacity: null,
  }])
  assert.deepEqual(input.calls, [])
})

test('a generic FUSE mount is accepted only when explicitly configured', async t => {
  const input = await fixture(t, { filesystem: 'fuse' })
  const output = await input.adapter().status()
  assert.deepEqual(output.storagePools, [{
    id: 'pool0', health: 'unexpected_filesystem', filesystem: null, capacity: null,
  }])
  assert.deepEqual(input.calls, [])
  const approved = await input.adapter({ filesystems: ['fuse'] }).status()
  assert.equal(approved.storagePools[0].health, 'ready')
  assert.equal(approved.storagePools[0].filesystem, 'fuse')
})

test('drops capacity if the pool mount is replaced while being sampled', async t => {
  const input = await fixture(t)
  const output = await input.adapter({
    statfs: async () => {
      const replacement = input.poolLine.replace(/^38 /, '39 ')
      await writeFile(input.mountInfoPath, `${input.parentLine}\n${replacement}\n`)
      return stats
    },
  }).status()
  assert.deepEqual(output.storagePools, [{
    id: 'pool0', health: 'unavailable', filesystem: null, capacity: null,
  }])
})

test('rejects stacked or incomplete mount metadata before sampling capacity', async t => {
  const input = await fixture(t)
  const stacked = input.poolLine.replace(/^38 20 /, '39 38 ')
  await writeFile(input.mountInfoPath, `${input.parentLine}\n${input.poolLine}\n${stacked}\n`)
  assert.equal((await input.adapter().status()).storagePools[0].health, 'unavailable')
  const stackedParent = input.parentLine.replace(/^20 1 /, '40 20 ')
  await writeFile(input.mountInfoPath, `${input.parentLine}\n${input.poolLine}\n${stackedParent}\n`)
  assert.equal((await input.adapter().status()).storagePools[0].health, 'unavailable')
  await writeFile(input.mountInfoPath, 'incomplete\n')
  assert.equal((await input.adapter().status()).storagePools[0].health, 'unavailable')
  assert.deepEqual(input.calls, [])
})

test('reports partial status without leaking path or unsafe numeric counters', async t => {
  const input = await fixture(t)
  await writeFile(join(input.procRoot, 'meminfo'), 'MemTotal: 9007199254740991 kB\nMemAvailable: 0 kB\n')
  await writeFile(join(input.procRoot, 'uptime'), 'invalid\n')
  const output = await input.adapter({
    statfs: async () => ({ ...stats, blocks: 2n ** 53n }),
  }).status()
  assert.equal(output.health, 'degraded')
  assert.equal(output.uptimeSeconds, null)
  assert.equal(output.memory, null)
  assert.equal(output.cpuCores, 2)
  assert.equal(output.storagePools[0].health, 'unavailable')
  assert.equal(output.storagePools[0].capacity, null)
  const failed = await input.adapter({
    statfs: async () => { throw new Error(`private metadata at ${input.poolPath}`) },
  }).status()
  assert.equal(failed.storagePools[0].health, 'unavailable')
  assert.equal(JSON.stringify(failed).includes(input.poolPath), false)
})

test('allows unavailable optional hardware details and honors cancellation', async t => {
  const input = await fixture(t)
  await rm(join(input.procRoot, 'cpuinfo'))
  const adapter = input.adapter({ machine: () => input.procRoot })
  const output = await adapter.status()
  assert.equal(output.health, 'ready')
  assert.equal(output.architecture, null)
  assert.equal(output.cpuCores, null)
  await assert.rejects(adapter.status(AbortSignal.abort()), { name: 'AbortError' })

  const controller = new AbortController()
  await assert.rejects(input.adapter({
    statfs: async () => {
      controller.abort()
      return stats
    },
  }).status(controller.signal), { name: 'AbortError' })
})

test('concurrent readers share one sample and abort does not affect other readers', { timeout: 3000 }, async t => {
  const input = await fixture(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve(stats))
  const probeSignals = new Set()
  let statCalls = 0
  const adapter = input.adapter({
    readFile(path, options) {
      probeSignals.add(options.signal)
      return readFile(path, options)
    },
    statfs() {
      statCalls += 1
      started.resolve()
      return release.promise
    },
  })

  const controller = new AbortController()
  const cancelled = assert.rejects(adapter.status(controller.signal), { name: 'AbortError' })
  const second = adapter.status()
  await started.promise
  controller.abort()
  await cancelled
  assert.equal(statCalls, 1)
  assert.equal(probeSignals.size, 1)
  const [probeSignal] = probeSignals
  assert.equal(probeSignal.aborted, false)

  const third = adapter.status()
  release.resolve(stats)
  const [firstSnapshot, secondSnapshot] = await Promise.all([second, third])
  assert.equal(statCalls, 1)
  assert.deepEqual(firstSnapshot, secondSnapshot)
  assert.notEqual(firstSnapshot, secondSnapshot)
  firstSnapshot.storagePools[0].capacity.availableBytes = 0
  assert.equal(secondSnapshot.storagePools[0].capacity.availableBytes, 7_782_400_000_000)
})

test('deadline bounds callers without starting a second syscall while statfs drains', { timeout: 3000 }, async t => {
  const input = await fixture(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve(stats))
  const timeout = { message: 'device_timeout', code: 'device_timeout', status: 504 }
  let probeSignal
  let statCalls = 0
  const adapter = input.adapter({
    statusTimeoutMs: 100,
    readFile(path, options) {
      probeSignal = options.signal
      return readFile(path, options)
    },
    statfs() {
      statCalls += 1
      started.resolve()
      return statCalls === 1 ? release.promise : stats
    },
  })

  const first = assert.rejects(adapter.status(), timeout)
  const second = assert.rejects(adapter.status(), timeout)
  await started.promise
  await Promise.all([first, second])
  assert.equal(probeSignal.aborted, true)
  await assert.rejects(adapter.status(), timeout)
  assert.equal(statCalls, 1)

  release.resolve(stats)
  await nextTurn()
  assert.equal((await adapter.status()).health, 'ready')
  assert.equal(statCalls, 2)
})

test('requires explicitly configured absolute paths', () => {
  assert.throws(() => createXiaomiNasAdapter(), TypeError)
  assert.throws(() => createXiaomiNasAdapter({ procRoot: '/fixture', poolPath: 'relative' }), TypeError)
  for (const statusTimeoutMs of [0, NaN, 1.5, '100', 2_147_483_648]) {
    assert.throws(() => createXiaomiNasAdapter({ procRoot: '/fixture', poolPath: '/pool', statusTimeoutMs }), TypeError)
  }
})
