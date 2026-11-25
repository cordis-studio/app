import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const host = '127.0.0.1'
const ordinaryListeners = ['port', 'socks-port', 'mixed-port']
const configKeys = new Set([
  ...ordinaryListeners, 'mode', 'log-level', 'unified-delay', 'ipv6', 'allow-lan', 'profile', 'dns',
  'sniffer', 'proxies', 'proxy-groups', 'rules',
])
const maxConfigBytes = 4 * 1024 * 1024
const maxApiBytes = 4 * 1024 * 1024
const startTimeout = 8_000
const operationTimeout = 6_000
const listenPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535
const isRecord = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

// Keep the owned worker tied to its CordisS parent's inherited pipe even when
// the host cannot run its normal disposal callback.
const ownerWatchdog = `
  import { spawn } from 'node:child_process'
  import { rmSync } from 'node:fs'

  const [binary, ...args] = process.argv.slice(1)
  let child, force, abandoned = false
  function stop() {
    if (force || !child) return
    child.kill('SIGTERM')
    force = setTimeout(() => child.kill('SIGKILL'), 600)
    force.unref()
  }
  function finish(code) {
    clearTimeout(force)
    if (abandoned) {
      try { rmSync(process.cwd(), { recursive: true, force: true }) } catch {}
    }
    process.exit(code ?? 1)
  }
  process.stdin.once('end', () => {
    abandoned = true
    stop()
  })
  process.stdin.resume()
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  child = spawn(binary, args, { env: {}, stdio: 'ignore' })
  child.once('error', () => finish(1))
  child.once('exit', finish)
`

function failure(code, status) {
  return Object.assign(new Error(code), { code, status })
}

export function managedProxyDeploymentFromEnv(env) {
  const binary = env.CORDISS_PROXY_MANAGED_ENGINE
  const rawPort = env.CORDISS_PROXY_MANAGED_PORT
  if (binary === undefined && rawPort === undefined) return null
  if (typeof binary !== 'string' || !isAbsolute(binary) || (rawPort !== undefined &&
      (typeof rawPort !== 'string' || !/^\d{4,5}$/.test(rawPort) || !listenPort(Number(rawPort))))) {
    throw failure('managed_engine_configuration_invalid')
  }
  return { binary, mixedPort: rawPort === undefined ? undefined : Number(rawPort) }
}

async function reservePort(port = 0) {
  const server = createServer(socket => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port, exclusive: true }, resolve)
  })
  return {
    port: server.address().port,
    release: () => new Promise(resolve => server.close(resolve)),
  }
}

function canConnect(port, signal) {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const socket = connect({ host, port, signal })
    function finish(connected) {
      socket.destroy()
      resolve(connected)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

function spawnOwnedProcess(binary, args, options) {
  return spawn(process.execPath, ['--input-type=module', '-e', ownerWatchdog, binary, ...args], {
    ...options, stdio: ['pipe', 'ignore', 'ignore'],
  })
}

function childProcess(spawnProcess, binary, args, directory) {
  const child = spawnProcess(binary, args, { cwd: directory, env: {}, stdio: 'ignore', windowsHide: true })
  let alive = true
  const exited = new Promise(resolve => {
    const finish = code => { alive = false; resolve(code) }
    child.once('exit', finish)
    child.once('error', () => finish(null))
  })
  async function terminate() {
    if (!alive) return
    child.kill('SIGTERM')
    const stopped = await Promise.race([exited.then(() => true), delay(800, false, { ref: false })])
    if (!stopped) {
      child.kill('SIGKILL')
      await exited
    }
  }
  return { alive: () => alive, exited, terminate }
}

function requestController(port, secret, path, { method = 'GET', signal, body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host, port, path, method, signal, agent: false,
      headers: {
        Authorization: 'Bearer ' + secret,
        Accept: 'application/json',
        ...(payload !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    }, async response => {
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          if (size > maxApiBytes) throw failure('managed_engine_readback_failed')
          chunks.push(chunk)
        }
        const status = response.statusCode
        const data = status === 200 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
        resolve({ status, data })
      } catch {
        response.destroy()
        reject(failure('managed_engine_readback_failed'))
      }
    })
    outgoing.once('error', () => reject(failure('managed_engine_unreachable')))
    outgoing.end(payload)
  })
}

function dnsListenPort(config) {
  if (!config.dns?.listen) return 0
  const port = /^127\.0\.0\.1:(\d{4,5})$/.exec(config.dns.listen)?.[1]
  if (config.dns.enable !== true || !listenPort(Number(port))) throw failure('managed_engine_configuration_invalid', 400)
  return Number(port)
}

function normalizeConfig(config, { controllerPort, mixedPort, fixedMixedPort, secret }) {
  if (!isRecord(config) || Object.keys(config).some(key => !configKeys.has(key))) {
    throw failure('managed_engine_configuration_invalid', 400)
  }
  const normalized = {
    port: 0, 'socks-port': 0, 'mixed-port': mixedPort, mode: 'rule', 'log-level': 'info',
    ipv6: false, 'unified-delay': false, 'allow-lan': false, dns: { enable: false },
    ...config,
    'bind-address': config['allow-lan'] === true ? '*' : host, tun: { enable: false }, 'geo-auto-update': false,
    'find-process-mode': 'off', 'external-controller': host + ':' + controllerPort, secret,
  }
  const ports = ordinaryListeners.map(field => normalized[field])
  if (ports.some(port => port !== 0 && !listenPort(port)) ||
      (fixedMixedPort && normalized['mixed-port'] !== mixedPort) ||
      typeof normalized['allow-lan'] !== 'boolean' || !isRecord(normalized.dns) || typeof normalized.dns.enable !== 'boolean') {
    throw failure('managed_engine_configuration_invalid', 400)
  }
  const used = [controllerPort, ...ports, dnsListenPort(normalized)].filter(Boolean)
  if (new Set(used).size !== used.length) throw failure('managed_engine_port_conflict', 409)
  let serialized
  try { serialized = JSON.stringify(normalized) }
  catch { throw failure('managed_engine_configuration_invalid', 400) }
  if (Buffer.byteLength(serialized) > maxConfigBytes) throw failure('managed_engine_configuration_invalid', 400)
  return { config: JSON.parse(serialized), serialized }
}

function changedRoutes(previous, candidate) {
  const adapters = next => new Map((next?.config.proxies ?? []).map(proxy => [proxy.name, JSON.stringify(proxy)]))
  const current = adapters(candidate)
  if ([...adapters(previous)].some(([name, config]) => current.get(name) !== config)) return true
  const aggregates = next => new Map((next?.config['proxy-groups'] ?? [])
    .filter(group => / \[a-[a-f0-9]{24}\]$/.test(group.name)).map(group => [group.name, JSON.stringify(group)]))
  const nextAggregates = aggregates(candidate)
  return [...aggregates(previous)].some(([name, config]) => nextAggregates.get(name) !== config)
}

export async function createManagedProxyRuntime({ binary, mixedPort: requestedPort, spawnProcess = spawnOwnedProcess, geoDatabase } = {}) {
  // Run a loopback service without the OS privileges that Mihomo uses for
  // system routing integrations.
  if (!['darwin', 'linux'].includes(process.platform) || process.getuid() === 0) {
    throw failure('managed_engine_platform_unsupported')
  }
  if (typeof binary !== 'string' || !isAbsolute(binary) ||
      (requestedPort !== undefined && !listenPort(requestedPort))) {
    throw failure('managed_engine_configuration_invalid')
  }
  try {
    binary = await realpath(binary)
    const info = await stat(binary)
    if (!info.isFile() || ![0, process.getuid()].includes(info.uid) || (info.mode & 0o7022)) throw new Error()
    await access(binary, constants.X_OK)
  } catch {
    throw failure('managed_engine_binary_unavailable')
  }

  const controller = await reservePort()
  let proxyReservation
  try {
    if (requestedPort === undefined || requestedPort === controller.port) {
      proxyReservation = await reservePort()
    }
  } finally {
    await controller.release()
    await proxyReservation?.release()
  }
  const mixedPort = requestedPort ?? proxyReservation.port
  const controllerPort = requestedPort === controller.port ? proxyReservation.port : controller.port
  const fixedMixedPort = requestedPort !== undefined
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'cordiss-managed-')))
  if (geoDatabase) {
    try { await writeFile(join(directory, 'Country.mmdb'), geoDatabase, { mode: 0o600, flag: 'wx' }) }
    catch (error) { await rm(directory, { recursive: true, force: true }); throw error }
  }
  const activeFile = join(directory, 'config.json')
  const stagedFile = join(directory, 'candidate.json')
  const secret = randomBytes(32).toString('base64url')
  const service = Object.freeze({
    id: 'cordiss-mihomo', label: 'CordisS · Mihomo', url: 'http://' + host + ':' + controllerPort + '/',
    secret, managed: true, owned: true,
  })
  const lifetime = new AbortController()
  let queue = Promise.resolve()
  let child, active, closing

  function schedule(work) {
    const next = queue.then(work)
    queue = next.catch(() => {})
    return next
  }
  function request(path, options) {
    return requestController(controllerPort, secret, path, options)
  }
  function operationSignal(timeout = operationTimeout) {
    return AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)])
  }

  async function checkAvailable(previous, candidate) {
    const desiredDns = dnsListenPort(candidate.config)
    const previousDns = previous ? dnsListenPort(previous.config) : 0
    const changes = ordinaryListeners.filter(field => candidate.config[field] !== previous?.config[field])
      .map(field => candidate.config[field])
    if (desiredDns !== previousDns) changes.push(desiredDns)
    // Reserve changed ports together and release before Mihomo can bind them.
    // The authenticated listener readback catches loss of that reservation race.
    const reservations = []
    try {
      for (const port of changes.filter(Boolean)) reservations.push(await reservePort(port))
    } catch {
      throw failure('managed_engine_port_conflict', 409)
    } finally {
      await Promise.all(reservations.map(reservation => reservation.release()))
    }
  }

  async function confirm({ config }, signal) {
    const [version, general, proxies, dns] = await Promise.all([
      request('/version', { signal }),
      request('/configs', { signal }),
      request('/proxies', { signal }),
      // An invalid type exercises the handler's enabled check without forwarding
      // a verification query to the operator's selected resolvers.
      request('/dns/query?type=CORDISS_INVALID', { signal }),
    ])
    const names = [...(config.proxies ?? []), ...(config['proxy-groups'] ?? [])].map(proxy => proxy.name)
    const protectedValues = [...ordinaryListeners, 'allow-lan', 'bind-address', 'ipv6', 'unified-delay', 'log-level', 'mode']
    if (version.data?.meta !== true || typeof version.data.version !== 'string' ||
        protectedValues.some(key => general.data?.[key] !== config[key]) || general.data?.tun?.enable !== false ||
        names.some(name => !Object.hasOwn(proxies.data?.proxies ?? {}, name)) ||
        dns.status !== (config.dns.enable ? 400 : 500)) {
      throw failure('managed_engine_readback_failed', 502)
    }
    const ports = [...ordinaryListeners.map(key => config[key]), dnsListenPort(config)].filter(Boolean)
    const listeners = await Promise.all(ports.map(port => canConnect(port, signal)))
    if (listeners.includes(false)) throw failure('managed_engine_readback_failed', 502)
    if (!child?.alive()) throw failure('managed_engine_unreachable', 503)
  }

  async function validate(signal) {
    const validator = childProcess(spawnProcess, binary, ['-t', '-d', directory, '-f', stagedFile], directory)
    try {
      const result = await Promise.race([validator.exited, delay(startTimeout, null, { signal, ref: false })])
      if (result !== 0) throw failure('managed_engine_configuration_rejected', 400)
    } finally {
      await validator.terminate()
    }
  }

  async function start(candidate) {
    child = childProcess(spawnProcess, binary, ['-d', directory, '-f', activeFile], directory)
    const signal = operationSignal(startTimeout)
    while (child.alive() && !signal.aborted) {
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(300)])
      const response = await request('/version', { signal: probeSignal }).catch(() => null)
      if (response?.data?.meta === true) return confirm(candidate, signal)
      await delay(60, undefined, { signal, ref: false }).catch(() => {})
    }
    throw failure('managed_engine_unreachable', 503)
  }

  async function halt() {
    const previous = child
    child = undefined
    await previous?.terminate()
    await rm(activeFile, { force: true })
  }

  async function restore(previous) {
    await halt()
    if (!previous || lifetime.signal.aborted) return
    await writeFile(activeFile, previous.serialized, { mode: 0o600, flag: 'wx' })
    try {
      await start(previous)
    } catch {
      await halt()
      throw failure('managed_engine_rollback_failed', 502)
    }
  }

  async function apply(config, { signal, authorize, commit } = {}) {
    const candidate = normalizeConfig(config, { controllerPort, mixedPort, fixedMixedPort, secret })
    return schedule(async () => {
      const preparation = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      const check = async () => {
        preparation.throwIfAborted()
        if (await authorize?.() === false) throw failure('forbidden', 403)
        preparation.throwIfAborted()
      }
      preparation.throwIfAborted()
      const previous = active
      const live = child?.alive()
      if (live && candidate.serialized === previous?.serialized) {
        await confirm(previous, operationSignal())
        await check()
        await commit?.()
        return { mixedPort: candidate.config['mixed-port'] }
      }

      await checkAvailable(live ? previous : undefined, candidate)
      try {
        await writeFile(stagedFile, candidate.serialized, { mode: 0o600, flag: 'wx' })
        await validate(preparation)
        await check()
        try {
          if (live && child.alive()) {
            // Reload the complete CordisS-generated file from the private engine directory.
            const result = await request('/configs?force=true', {
              method: 'PUT', body: { path: stagedFile }, signal: operationSignal(),
            })
            if (result.status !== 204) throw failure('managed_engine_reload_failed', 502)
            await confirm(candidate, operationSignal())
            if (changedRoutes(previous, candidate)) {
              const closed = await request('/connections', { method: 'DELETE', signal: operationSignal() })
              if (closed.status !== 204) throw failure('managed_engine_reload_failed', 502)
            }
            await rename(stagedFile, activeFile)
          } else {
            await rename(stagedFile, activeFile)
            await start(candidate)
          }
          await check()
          await commit?.()
          active = candidate
        } catch (error) {
          try { await restore(previous) }
          catch { active = undefined; throw failure('managed_engine_rollback_failed', 502) }
          throw error
        }
      } finally {
        await rm(stagedFile, { force: true })
      }
      return { mixedPort: candidate.config['mixed-port'] }
    })
  }

  async function restart({ signal, authorize, group } = {}) {
    return schedule(async () => {
      const previous = active
      if (!previous || !child?.alive()) throw failure('managed_engine_unreachable', 503)
      const operation = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      const check = async () => {
        operation.throwIfAborted()
        if (await authorize?.() === false) throw failure('forbidden', 403)
        operation.throwIfAborted()
      }
      const selector = previous.config['proxy-groups']?.find(item => item.name === group && item.type === 'select')
      let selected
      if (selector) {
        const current = await request('/proxies/' + encodeURIComponent(group), { signal: operationSignal() })
        if (current.status === 200 && selector.proxies.includes(current.data?.now)) selected = current.data.now
      }
      await check()
      try {
        await halt()
        await writeFile(activeFile, previous.serialized, { mode: 0o600, flag: 'wx' })
        await start(previous)
        await check()
        if (selected) {
          const changed = await request('/proxies/' + encodeURIComponent(group), {
            method: 'PUT', body: { name: selected }, signal: operationSignal(),
          })
          const verified = await request('/proxies/' + encodeURIComponent(group), { signal: operationSignal() })
          if (changed.status !== 204 || verified.data?.now !== selected) throw failure('managed_engine_reload_failed', 502)
        }
        active = previous
        return { mixedPort }
      } catch (error) {
        try { await restore(previous) } catch { active = undefined; throw failure('managed_engine_rollback_failed', 502) }
        throw error
      }
    })
  }

  function stop() {
    return schedule(async () => {
      active = undefined
      await halt()
    })
  }

  function close() {
    if (closing) return closing
    lifetime.abort()
    closing = stop().finally(() => rm(directory, { recursive: true, force: true }))
    return closing
  }

  function localProxy({ routingGroup } = {}) {
    return schedule(async () => {
      if (!fixedMixedPort || !child?.alive() || !active || lifetime.signal.aborted) return null
      const signal = operationSignal(1_500)
      const response = await request('/configs', { signal }).catch(() => null)
      if (response?.data?.['mixed-port'] !== mixedPort || response.data['allow-lan'] !== active.config['allow-lan'] ||
          response.data['bind-address'] !== active.config['bind-address'] || !await canConnect(mixedPort, signal) || !child.alive()) return null
      if (routingGroup && response.data.mode !== 'direct') {
        const current = await request('/proxies', { signal }).catch(() => null)
        const proxies = current?.data?.proxies
        const visited = new Set()
        let selection = response.data.mode === 'global' ? 'GLOBAL' : routingGroup
        while (typeof selection === 'string' && !visited.has(selection) && proxies && Object.hasOwn(proxies, selection)) {
          visited.add(selection)
          const proxy = proxies[selection]
          if (!Array.isArray(proxy.all)) {
            if (['Reject', 'RejectDrop', 'Pass', 'Compatible'].includes(proxy.type)) return null
            return { host, port: mixedPort }
          }
          selection = proxy.now
        }
        return null
      }
      return { host, port: mixedPort }
    })
  }

  return { service, mixedPort, fixedMixedPort, get running() { return Boolean(child?.alive() && active) }, apply, restart, stop, close, localProxy }
}
