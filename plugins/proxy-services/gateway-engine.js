import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pinnedAddress, withoutBrackets } from './gateway-network.js'

const nodeId = /^[a-zA-Z0-9_-]{1,96}$/

async function freePort() {
  const reservation = createServer()
  const port = await new Promise((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, '127.0.0.1', () => resolve(reservation.address().port))
  })
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
  return port
}

function readVersion(socketPath, signal) {
  return new Promise((resolve, reject) => {
    const check = request({ socketPath, path: '/version', signal, agent: false }, response => {
      response.resume()
      resolve(response.statusCode === 200)
    })
    check.once('error', reject)
    check.end()
  })
}

function readConnections(socketPath, signal) {
  return new Promise((resolve, reject) => {
    const check = request({ socketPath, path: '/connections', signal, agent: false }, async response => {
      try {
        if (response.statusCode !== 200) throw new Error('engine_status')
        const chunks = []
        let bytes = 0
        for await (const chunk of response) {
          bytes += chunk.length
          if (bytes > 2 * 1024 * 1024) throw new Error('engine_status')
          chunks.push(chunk)
        }
        resolve(JSON.parse(Buffer.concat(chunks)).connections ?? [])
      } catch (error) {
        response.destroy()
        reject(error)
      }
    })
    check.once('error', reject)
    check.end()
  })
}

function confirmRoutes(socketPath, lifetime) {
  const waiting = new Map()
  let reading = false

  async function poll() {
    if (reading) return
    reading = true
    while (waiting.size && !lifetime.aborted) {
      try {
        const connections = await readConnections(socketPath, AbortSignal.any([lifetime, AbortSignal.timeout(1_000)]))
        for (const connection of connections) {
          const check = waiting.get(Number(connection.metadata?.sourcePort))
          if (check && connection.chains?.includes(check.route)) check.finish(true)
        }
      } catch {}
      if (waiting.size && !lifetime.aborted) await delay(40)
    }
    reading = false
  }

  return (socket, id, requestSignal) => new Promise(resolve => {
    const signal = AbortSignal.any([lifetime, requestSignal, AbortSignal.timeout(4_000)])
    const sourcePort = socket.localPort
    if (!sourcePort || socket.destroyed || signal.aborted) return resolve(false)
    const abort = () => finish(false)
    function finish(success) {
      waiting.delete(sourcePort)
      signal.removeEventListener('abort', abort)
      socket.off('close', abort)
      resolve(success)
    }
    waiting.set(sourcePort, { route: 'upstream-' + id, finish })
    signal.addEventListener('abort', abort, { once: true })
    socket.once('close', abort)
    // The SOCKS handshake can finish before Mihomo connects to the selected upstream.
    // Wait for its connection tracker before sending client data or trying another route.
    void poll()
  })
}

function withPinnedEndpoint(proxy, address) {
  const originalHost = withoutBrackets(proxy.server)
  const result = { ...proxy, server: address }
  if (!isIP(originalHost)) {
    if (['trojan', 'hysteria', 'hysteria2', 'tuic', 'anytls'].includes(proxy.type)) result.sni ??= originalHost
    if (['vless', 'vmess'].includes(proxy.type) && proxy.tls) result.servername ??= originalHost
    if (['http', 'socks5'].includes(proxy.type) && proxy.tls) result.sni ??= originalHost
  }
  return result
}

const fingerprint = nodes => createHash('sha256').update(JSON.stringify(nodes)).digest('hex')

function makeConfig(proxies, socketPath, port, secret) {
  return {
    'socks-port': port,
    'bind-address': '127.0.0.1',
    'allow-lan': false,
    authentication: proxies.map(({ id }) => 'route-' + id + ':' + secret),
    'skip-auth-prefixes': [],
    mode: 'rule',
    'log-level': 'silent',
    'find-process-mode': 'off',
    'geo-auto-update': false,
    'external-controller-unix': socketPath,
    tun: { enable: false },
    dns: { enable: false },
    sniffer: { enable: false },
    proxies: proxies.map(({ id, proxy }) => ({ ...proxy, name: 'upstream-' + id, udp: false, 'udp-over-tcp': false })),
    rules: [...proxies.map(({ id }) => 'IN-USER,route-' + id + ',upstream-' + id), 'MATCH,REJECT'],
  }
}

export function createGatewayEngine({ binary, lifetime, allowLoopback }) {
  let engine
  let desired = new Map()
  const resolveNode = async ({ id, proxy }) => {
    if (!nodeId.test(id) || typeof proxy?.server !== 'string') throw new Error('node_invalid')
    const address = await pinnedAddress(proxy.server, AbortSignal.any([lifetime, AbortSignal.timeout(5_000)]), allowLoopback)
    return { id, proxy: withPinnedEndpoint(proxy, address) }
  }

  async function update(nodes) {
    lifetime.throwIfAborted()
    desired = new Map(nodes.map(({ id, proxy }) => [id, fingerprint(proxy)]))
    if (!nodes.length) return stop()
    const unique = new Map(nodes.map(node => [node.id, node]))
    const resolved = await Promise.allSettled([...unique.values()].sort((a, b) => a.id.localeCompare(b.id)).map(resolveNode))
    const failed = resolved.some(result => result.status === 'rejected')
    const proxies = resolved.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    lifetime.throwIfAborted()
    const resolvedIds = new Set(proxies.map(({ id }) => id))
    for (const id of desired.keys()) if (!resolvedIds.has(id)) desired.delete(id)
    if (!proxies.length) {
      await stop()
      return { degraded: true }
    }
    const digest = fingerprint(proxies)
    if (engine?.digest === digest && engine.alive()) {
      engine.ids = new Map(desired)
      return { degraded: failed }
    }

    const dir = await mkdtemp(join(tmpdir(), 'cordiss-mh-'))
    const file = join(dir, 'config.json')
    const socketPath = join(dir, 'api.sock')
    const childLifetime = new AbortController()
    let child
    let fallen
    let exited = false
    async function cleanup() {
      childLifetime.abort()
      if (child && !exited) {
        child.kill('SIGTERM')
        const ended = await Promise.race([fallen.then(() => true), delay(1_000, false, { ref: false })])
        if (!ended) {
          child.kill('SIGKILL')
          await fallen
        }
      }
      await rm(dir, { recursive: true, force: true })
    }

    try {
      const port = await freePort()
      const secret = randomBytes(32).toString('base64url')
      await writeFile(file, JSON.stringify(makeConfig(proxies, socketPath, port, secret)), { mode: 0o600 })
      lifetime.throwIfAborted()
      child = spawn(binary, ['-d', dir, '-f', file], { cwd: dir, env: {}, stdio: 'ignore' })
      fallen = new Promise(resolve => {
        child.once('error', () => { exited = true; resolve() })
        child.once('exit', () => { exited = true; resolve() })
      })
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8_000)])
      for (;;) {
        signal.throwIfAborted()
        if (exited) throw new Error('engine_start_failed')
        if (await readVersion(socketPath, signal).catch(() => false)) break
        await delay(75, undefined, { signal })
      }
      signal.throwIfAborted()
      if (exited) throw new Error('engine_start_failed')
      const previous = engine
      const confirm = confirmRoutes(socketPath, AbortSignal.any([lifetime, childLifetime.signal]))
      engine = { digest, port, secret, ids: new Map(desired), alive: () => !exited, cleanup, confirm }
      await previous?.cleanup()
      return { degraded: failed }
    } catch {
      await cleanup()
      return { degraded: true }
    }
  }

  async function stop() {
    const previous = engine
    engine = undefined
    await previous?.cleanup()
    return { degraded: false }
  }

  function forNode(id) {
    const active = engine
    if (!active?.alive() || !desired.has(id) || active.ids.get(id) !== desired.get(id)) return undefined
    return {
      port: active.port, username: 'route-' + id, password: active.secret,
      confirm: (socket, signal) => active.confirm(socket, id, signal),
    }
  }

  return { update, stop, forNode }
}
