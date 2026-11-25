import { addAbortListener } from 'node:events'
import { readFile as readLocalFile, statfs as statLocalFs } from 'node:fs/promises'
import { machine as localMachine } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const linuxEscapes = { '040': ' ', '011': '\t', '012': '\n', '134': '\\' }
const largestJsonInteger = BigInt(Number.MAX_SAFE_INTEGER)
const architectureNames = new Map([
  ['aarch64', 'arm64'],
  ['arm64', 'arm64'],
  ['armv7l', 'arm'],
  ['x86_64', 'x64'],
  ['x64', 'x64'],
])

class DeviceTimeout extends Error {
  constructor() {
    super('device_timeout')
    this.code = 'device_timeout'
    this.status = 504
  }
}

function jsonByteCount(value) {
  if (value < 0n || value > largestJsonInteger) throw new Error('Byte count out of range')
  return Number(value)
}

function readMemory(text) {
  const total = /^MemTotal:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/m.exec(text)
  const available = /^MemAvailable:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/m.exec(text)
  if (!total || !available) return null

  const totalBytes = jsonByteCount(BigInt(total[1]) * 1024n)
  const availableBytes = jsonByteCount(BigInt(available[1]) * 1024n)
  if (totalBytes === 0 || availableBytes > totalBytes) return null
  return { totalBytes, availableBytes }
}

function readUptime(text) {
  const match = /^([0-9]+(?:\.[0-9]+)?)(?=\s|$)/.exec(text)
  if (!match) return null
  const seconds = Number(match[1])
  return seconds <= Number.MAX_SAFE_INTEGER ? seconds : null
}

function countCores(text) {
  const processors = new Set()
  for (const match of text.matchAll(/^processor[ \t]*:[ \t]+([0-9]+)[ \t]*$/gm)) {
    processors.add(match[1])
  }
  return processors.size || null
}

function validFilesystem(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9_.-]{0,31}$/.test(name)
}

function findPoolMount(text, poolPath) {
  const relevantMountPoints = new Set()
  let mount
  for (const line of text.split('\n')) {
    if (line === '') continue
    const separator = line.indexOf(' - ')
    if (separator === -1) throw new Error('Invalid mountinfo entry')
    const fields = line.slice(0, separator).split(' ')
    const right = line.slice(separator + 3).split(' ')
    if (fields.length < 6 || right.length < 3 ||
        !/^[0-9]+$/.test(fields[0]) || !/^[0-9]+:[0-9]+$/.test(fields[2])) {
      throw new Error('Invalid mountinfo entry')
    }
    const mountPoint = fields[4].replace(/\\(040|011|012|134)/g, (_, code) => linuxEscapes[code])
    if (mountPoint === poolPath || mountPoint === '/' || poolPath.startsWith(`${mountPoint}/`)) {
      if (relevantMountPoints.has(mountPoint)) throw new Error('Ambiguous pool mount')
      relevantMountPoints.add(mountPoint)
    }
    if (mountPoint === poolPath) {
      if (!validFilesystem(right[0])) throw new Error('Invalid filesystem type')
      mount = { line, filesystem: right[0] }
    }
  }
  return mount
}

function readCapacity({ bsize, blocks, bfree, bavail }) {
  if ([bsize, blocks, bfree, bavail].some(count => typeof count !== 'bigint') ||
      bsize <= 0n || blocks <= 0n || bfree > blocks || bavail > bfree) {
    throw new Error('Invalid filesystem capacity')
  }
  return {
    totalBytes: jsonByteCount(bsize * blocks),
    freeBytes: jsonByteCount(bsize * bfree),
    availableBytes: jsonByteCount(bsize * bavail),
  }
}

async function sample(signal, read, fallback = null) {
  signal.throwIfAborted()
  let result
  try {
    result = await read()
  } catch {
    result = fallback
  }
  signal.throwIfAborted()
  return result
}

function awaitWithAbort(value, signal) {
  if (!signal) return value
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => reject(signal.reason))
    value.then(
      result => {
        abort[Symbol.dispose]()
        resolve(result)
      },
      error => {
        abort[Symbol.dispose]()
        reject(error)
      },
    )
  })
}

/**
 * The explicit paths refer to a trusted Linux procfs tree and a pool mount
 * in the same mount namespace. Injected readFile returns UTF-8 strings, and
 * statfs receives { bigint: true } and returns bigint block counters.
 * A new sample starts only after the previous filesystem reads have settled.
 */
export function createXiaomiNasAdapter({
  procRoot,
  poolPath,
  poolId = 'pool0',
  filesystems = ['fuse.cfs', 'cfs'],
  readFile = readLocalFile,
  statfs = statLocalFs,
  machine = localMachine,
  now = Date.now,
  statusTimeoutMs = 3_000,
} = {}) {
  if ([procRoot, poolPath].some(path => typeof path !== 'string' || !isAbsolute(path)) ||
      typeof poolId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(poolId) ||
      !Array.isArray(filesystems) || !filesystems.length || !filesystems.every(validFilesystem)) {
    throw new TypeError('Absolute proc and pool paths, a pool ID and known filesystems are required')
  }
  if (!Number.isSafeInteger(statusTimeoutMs) || statusTimeoutMs < 1 || statusTimeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid device status timeout')
  }

  const proc = resolve(procRoot)
  const mountPath = resolve(poolPath)
  const expectedFilesystems = new Set(filesystems)
  let activeSample

  function poolStatus(health, filesystem = null, capacity = null) {
    return { id: poolId, health, filesystem, capacity }
  }

  async function readStatus(signal) {
    const readProc = file => readFile(join(proc, file), { encoding: 'utf8', signal })
    const readPoolMount = async () => findPoolMount(await readProc('self/mountinfo'), mountPath)

    // Clear the flight only after every filesystem read has drained, including
    // statfs, which cannot take an AbortSignal.
    const observations = await Promise.allSettled([
      sample(signal, () => architectureNames.get(machine()) ?? null),
      sample(signal, async () => countCores(await readProc('cpuinfo'))),
      sample(signal, async () => readMemory(await readProc('meminfo'))),
      sample(signal, async () => readUptime(await readProc('uptime'))),
      sample(signal, async () => {
        const before = await readPoolMount()
        if (!before) return poolStatus('unmounted')
        if (!expectedFilesystems.has(before.filesystem)) return poolStatus('unexpected_filesystem')

        signal.throwIfAborted()
        const stats = await statfs(mountPath, { bigint: true })
        signal.throwIfAborted()
        const after = await readPoolMount()
        if (after?.line !== before.line) return poolStatus('unavailable')
        return poolStatus('ready', before.filesystem, readCapacity(stats))
      }, poolStatus('unavailable')),
    ])
    signal.throwIfAborted()
    const [architecture, cpuCores, memory, uptimeSeconds, pool] = observations.map(observation => observation.value)

    return {
      model: 'RP05',
      family: 'xiaomi-nas',
      observedAt: new Date(now()).toISOString(),
      health: memory && uptimeSeconds !== null && pool.health === 'ready' ? 'ready' : 'degraded',
      architecture,
      cpuCores,
      memory,
      uptimeSeconds,
      storagePools: [pool],
    }
  }

  function startSample() {
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(Object.freeze(new DeviceTimeout())), statusTimeoutMs)
    const pending = Promise.resolve().then(() => readStatus(controller.signal))
    activeSample = awaitWithAbort(pending, controller.signal)
    function clearSample() {
      clearTimeout(deadline)
      activeSample = undefined
    }
    pending.then(clearSample, clearSample)
    return activeSample
  }

  return Object.freeze({
    async status(signal) {
      signal?.throwIfAborted()
      const snapshot = await awaitWithAbort(activeSample ?? startSample(), signal)
      signal?.throwIfAborted()
      return structuredClone(snapshot)
    },
  })
}
