import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, readFile, statfs } from 'node:fs/promises'
import { cpus, freemem, machine, networkInterfaces, platform, release, totalmem, uptime } from 'node:os'
import { isIP } from 'node:net'
import { uptime as processUptime } from 'node:process'
import { promisify } from 'node:util'
import { httpResponse } from './host.js'

const cpuInterval = 2_000
const storageInterval = 30_000
const historyWindow = 120_000
const maximumGap = 10_000
const run = promisify(execFile)
const interfaceName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/
const inactiveLinkStates = new Set(['down', 'lowerlayerdown', 'notpresent', 'dormant', 'testing'])

async function readSystemCommand(command, args) {
  const { stdout } = await run(command, args, {
    timeout: 750, maxBuffer: 65_536, env: { ...process.env, LC_ALL: 'C' },
  })
  return stdout
}

async function readSystemFile(path, maximumBytes = 65_536) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const buffer = Buffer.allocUnsafe(maximumBytes)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length)
      if (bytesRead === 0) return buffer.toString('utf8', 0, length)
      length += bytesRead
    }
    throw new Error('Host metrics source is too large')
  } finally {
    await file.close()
  }
}

export function parseDarwinDefaultRoute(output) {
  const name = /^\s*interface:\s+(\S+)\s*$/m.exec(output)?.[1]
  const flags = /^\s*flags:\s+<([^>]+)>\s*$/m.exec(output)?.[1]?.split(',')
  if (!interfaceName.test(name ?? '') || !flags) throw new Error('Invalid Darwin route output')
  return { interface: name, up: flags.includes('UP') && !flags.includes('REJECT') && !flags.includes('BLACKHOLE') }
}

export function parseDarwinInterfaceCounters(output, name) {
  for (const row of output.split('\n')) {
    const fields = row.trim().split(/\s+/)
    if (fields[0]?.replace(/\*$/, '') !== name || !/^<Link#[0-9]+>$/.test(fields[2] ?? '')) continue
    const receive = byteCounter(fields.at(-5))
    const transmit = byteCounter(fields.at(-2))
    return { receive, transmit }
  }
  return null
}

function parseRouteFlags(value) {
  return /^[a-fA-F0-9]{1,8}$/.test(value ?? '') ? Number.parseInt(value, 16) : 0
}

export function parseLinuxDefaultRoute(output, ipv6 = false) {
  let selected
  let selectedMetric = Infinity
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/)
    const name = fields[ipv6 ? 9 : 0]
    if (!interfaceName.test(name ?? '') || name === 'lo') continue
    const isDefault = ipv6
      ? fields[0] === '0'.repeat(32) && fields[1] === '00' && fields[3] === '00'
      : fields[1] === '00000000' && fields[7] === '00000000'
    if (!isDefault) continue
    const flags = parseRouteFlags(fields[ipv6 ? 8 : 3])
    const metric = ipv6 ? Number.parseInt(fields[5], 16) : Number(fields[6])
    if (!Number.isSafeInteger(metric) || metric < 0) continue
    const up = Boolean(flags & 0x1) && !(flags & 0x200)
    if (!selected || up && !selected.up || up === selected.up && metric < selectedMetric) {
      selected = { interface: name, up }
      selectedMetric = metric
    }
  }
  return selected ?? null
}

function byteCounter(value) {
  return /^[0-9]{1,20}$/.test(value ?? '') ? BigInt(value) : null
}

export function parseLinuxInterfaceCounters(output, name) {
  for (const line of output.split('\n')) {
    const colon = line.lastIndexOf(':')
    if (colon < 0 || line.slice(0, colon).trim() !== name) continue
    const fields = line.slice(colon + 1).trim().split(/\s+/)
    if (fields.length !== 16) return null
    return { receive: byteCounter(fields[0]), transmit: byteCounter(fields[8]) }
  }
  return null
}

async function darwinRoute(family) {
  try {
    return parseDarwinDefaultRoute(await readSystemCommand('/sbin/route', ['-n', 'get', family, 'default']))
  } catch (error) {
    if (error.code === 1 && /not in table|not found/.test(error.stderr ?? '')) return null
    throw error
  }
}

async function linuxRoute(path, ipv6) {
  try {
    return parseLinuxDefaultRoute(await readSystemFile(path), ipv6)
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function defaultInterface(lookup) {
  const ipv4 = await lookup(false)
  if (ipv4?.up) return ipv4
  const ipv6 = await lookup(true)
  return ipv6?.up ? ipv6 : ipv4 ?? ipv6 ?? (ipv4 === null || ipv6 === null ? null : undefined)
}

function interfaceAddress(name) {
  try {
    const addresses = (networkInterfaces()[name] ?? []).filter(item => !item.internal && isIP(item.address))
    const ipv4 = addresses.filter(item => isIP(item.address) === 4)
    const lan = ipv4.find(item => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(item.address))
    return (lan ?? ipv4[0] ?? addresses.find(item => isIP(item.address) === 6 && !/^fe80:/i.test(item.address)))?.address ?? null
  } catch { return null }
}

async function networkCounters() {
  const system = platform()
  if (system !== 'darwin' && system !== 'linux') return null
  const darwin = system === 'darwin'
  const route = await defaultInterface(ipv6 => darwin ? darwinRoute(ipv6 ? '-inet6' : '-inet')
    : linuxRoute(ipv6 ? '/proc/net/ipv6_route' : '/proc/net/route', ipv6))
  if (route === undefined) return null
  if (route === null) return { status: 'no-default-route', interface: null }
  const name = route.interface
  if (!route.up) return { status: 'down', interface: name }
  const address = interfaceAddress(name)
  const [link, counters] = await Promise.all([
    darwin ? readSystemCommand('/sbin/ifconfig', [name]).then(output => {
      const flags = /flags=[0-9a-f]+<([^>]+)>/i.exec(output)?.[1]?.split(',')
      return flags ? flags.includes('UP') && !/^[ \t]*status:\s+inactive\s*$/m.test(output) : null
    })
      : readSystemFile(`/sys/class/net/${name}/operstate`, 64).then(output => !inactiveLinkStates.has(output.trim())),
    darwin ? readSystemCommand('/usr/sbin/netstat', ['-ibn', '-I', name]).then(output => parseDarwinInterfaceCounters(output, name))
      : readSystemFile('/proc/net/dev').then(output => parseLinuxInterfaceCounters(output, name)),
  ].map(read => read.catch(() => null)))
  return { status: link === false ? 'down' : 'connected', interface: name, ...(address && { address }), ...counters }
}

async function systemIdentity() {
  const system = platform()
  let osVersion = null
  let bootedAt = Date.now() - uptime() * 1_000
  if (system === 'darwin') {
    const [versionInfo, bootInfo] = await Promise.all([
      readSystemCommand('/usr/bin/sw_vers', ['-productVersion']),
      readSystemCommand('/usr/sbin/sysctl', ['-n', 'kern.boottime']),
    ].map(read => read.catch(() => '')))
    osVersion = /^\d+(?:\.\d+){0,3}$/.test(versionInfo.trim()) ? versionInfo.trim() : null
    const match = /\bsec = ([0-9]+), usec = ([0-9]+)/.exec(bootInfo)
    if (match) bootedAt = Number(match[1]) * 1_000 + Number(match[2]) / 1_000
  } else if (system === 'linux') {
    const [versionInfo, bootInfo] = await Promise.all([
      readSystemFile('/etc/os-release', 16_384).catch(() => readSystemFile('/usr/lib/os-release', 16_384)),
      readSystemFile('/proc/stat', 131_072),
    ].map(read => read.catch(() => '')))
    osVersion = /^VERSION_ID=(?:"([\w.-]+)"|'([\w.-]+)'|([\w.-]+))$/m.exec(versionInfo)?.slice(1).find(Boolean) ?? null
    const time = /^btime ([0-9]+)$/m.exec(bootInfo)?.[1]
    if (time) bootedAt = Number(time) * 1_000
  }
  return { platform: system, release: release(), architecture: machine(), osVersion,
    bootedAt: Number.isFinite(bootedAt) && bootedAt > 0 ? Math.round(bootedAt) : null }
}

function cpuCounters() {
  const processors = cpus()
  let idle = 0
  let total = 0
  for (const { times } of processors) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { cores: processors.length, idle, total }
}

export function parseDarwinAvailableMemory(output) {
  const pageSize = Number(/\bpage size of ([0-9]+) bytes\b/.exec(output)?.[1])
  const fields = Object.fromEntries(Array.from(
    output.matchAll(/^(Pages free|File-backed pages|Pages purgeable):[ \t]+([0-9]+)\.[ \t]*$/gm),
    ([, name, value]) => [name, Number(value)],
  ))
  return pageSize * (fields['Pages free'] + fields['File-backed pages'] + fields['Pages purgeable'])
}

export function parseLinuxAvailableMemory(output) {
  return Number(/^MemAvailable:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/m.exec(output)?.[1]) * 1024
}

async function memoryCapacity() {
  const totalBytes = totalmem()
  if (totalBytes <= 0) return null
  let availableBytes
  try {
    if (platform() === 'darwin') {
      const { stdout } = await run('/usr/bin/vm_stat', [], {
        timeout: 750, maxBuffer: 16_384, env: { ...process.env, LC_ALL: 'C' },
      })
      availableBytes = parseDarwinAvailableMemory(stdout)
    } else if (platform() === 'linux') {
      availableBytes = parseLinuxAvailableMemory(await readFile('/proc/meminfo', 'utf8'))
    }
  } catch { /* Some hosts only expose the portable free-page counter. */ }
  const includesCache = !Number.isFinite(availableBytes)
  availableBytes = Math.max(0, Math.min(totalBytes, includesCache ? freemem() : availableBytes))
  return { totalBytes, usedBytes: totalBytes - availableBytes, availableBytes, includesCache }
}

async function storageCapacity(directory) {
  const { blocks, bfree, bavail, bsize } = await statfs(directory)
  if (blocks <= 0 || bsize <= 0 || bfree < 0 || bfree > blocks) return null
  return {
    totalBytes: blocks * bsize,
    usedBytes: (blocks - bfree) * bsize,
    availableBytes: Math.max(0, Math.min(bfree, bavail)) * bsize,
  }
}

const localSensors = {
  cpu: cpuCounters, memory: memoryCapacity, storage: storageCapacity, network: networkCounters,
  system: systemIdentity, processUptime, uptime, now: Date.now, elapsed: () => performance.now(),
}

function readSensor(read) {
  try { return read() } catch { return null }
}

function seconds(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function counterRate(current, previous, elapsed) {
  if (typeof current !== 'bigint' || typeof previous !== 'bigint' || current < previous) return null
  return Number(current - previous) * 1_000 / elapsed
}

export function createHostMetrics({ dataDirectory, sensors = localSensors }) {
  let sampledAt
  let previousCpu
  let latestCpu = null
  let memory = null
  let memoryRead
  let uptimeSeconds = null
  let storage = null
  let storageRead
  let nextStorageAt = -Infinity
  let previousNetwork
  let network = null
  let networkRead
  let system = null
  let systemRead
  let processUptimeSeconds = null
  const history = []

  function recordNetwork(counters) {
    const clock = readSensor(sensors.elapsed ?? sensors.now)
    const elapsed = clock - previousNetwork?.clock
    const continuous = counters?.status === 'connected' && previousNetwork?.status === 'connected' &&
      counters.interface === previousNetwork.interface && elapsed > 0 && elapsed < maximumGap
    const rxBytesPerSecond = continuous ? counterRate(counters.receive, previousNetwork.receive, elapsed) : null
    const txBytesPerSecond = continuous ? counterRate(counters.transmit, previousNetwork.transmit, elapsed) : null
    const ratesPossible = counters?.status === 'connected' && typeof counters.receive === 'bigint' && typeof counters.transmit === 'bigint'
    network = counters && {
      status: counters.status,
      interface: counters.interface,
      ...(typeof counters.address === 'string' && isIP(counters.address) && { address: counters.address }),
      rxBytesPerSecond,
      txBytesPerSecond,
      trafficStatus: !ratesPossible ? 'unavailable' : rxBytesPerSecond === null || txBytesPerSecond === null ? 'sampling' : 'ready',
    }
    previousNetwork = counters && { ...counters, clock }
  }

  function collect() {
    const now = sensors.now()
    const counters = readSensor(sensors.cpu)
    const sincePrevious = now - sampledAt
    const recent = sincePrevious > 0 && sincePrevious < maximumGap
    if (Number.isFinite(sampledAt) && !recent) history.length = 0
    const idle = counters?.idle - previousCpu?.idle
    const total = counters?.total - previousCpu?.total
    const usage = recent && counters?.cores === previousCpu?.cores && Number.isFinite(total) && total > 0 && idle >= 0 && idle <= total
      ? (total - idle) / total
      : null
    if (usage !== null) history.push({ at: now, usage })
    while (history.length && history[0].at < now - historyWindow) history.shift()
    latestCpu = counters?.cores > 0 ? { cores: counters.cores, usage } : null
    previousCpu = counters
    sampledAt = now
    uptimeSeconds = readSensor(sensors.uptime)
    processUptimeSeconds = seconds(readSensor(sensors.processUptime))

    if (!networkRead && sensors.network) {
      networkRead = Promise.resolve().then(() => sensors.network()).then(recordNetwork, () => recordNetwork(null))
        .finally(() => { networkRead = undefined })
    }
    if (!systemRead && sensors.system) {
      systemRead = Promise.resolve().then(() => sensors.system()).then(value => { system = value }, () => {})
    }

    if (!memoryRead) {
      memoryRead = Promise.resolve().then(() => sensors.memory()).then(value => {
        memory = value
      }, () => {
        memory = null
      }).finally(() => { memoryRead = undefined })
    }
    if (!storageRead && (now >= nextStorageAt || nextStorageAt > now + storageInterval)) {
      nextStorageAt = now + storageInterval
      storageRead = Promise.resolve().then(() => sensors.storage(dataDirectory)).then(value => {
        storage = value
      }, () => {
        storage = null
      }).finally(() => { storageRead = undefined })
    }
    return Promise.all([memoryRead, storageRead, networkRead, systemRead])
  }

  function snapshot() {
    return {
      sampledAt,
      cpu: latestCpu && { ...latestCpu, history: history.slice() },
      memory,
      storage,
      uptimeSeconds: seconds(uptimeSeconds),
      network,
      system: system && { ...system, processUptimeSeconds },
    }
  }

  return { collect, snapshot }
}

export function createHostMetricsPlugin({ dataDirectory, onSnapshot, sensors }) {
  return {
    name: 'host-metrics',
    inject: ['platformRoutes'],
    apply(ctx) {
      const metrics = createHostMetrics({ dataDirectory, ...(sensors && { sensors }) })
      const collect = () => { void metrics.collect().then(() => onSnapshot?.(metrics.snapshot())).catch(() => {}) }
      collect()
      ctx.effect(() => {
        const timer = setInterval(collect, cpuInterval)
        timer.unref()
        return () => clearInterval(timer)
      }, 'Collect local host metrics')
      ctx.platformRoutes.register('snapshot', { public: true, authenticate: 'optional' }, (_request, { principal }) => {
        if (!principal) return httpResponse(401, { error: 'unauthorized' })
        if (principal.kind !== 'user' || principal.credential?.kind !== 'session') {
          return httpResponse(403, { error: 'forbidden' })
        }
        return metrics.snapshot()
      })
    },
  }
}
