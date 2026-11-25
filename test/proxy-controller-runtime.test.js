import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createHost } from '../src/host.js'
import backend, { createProxyServicesPlugin } from '../plugins/proxy-services/server.js'

const manifest = JSON.parse(await readFile(new URL('../plugins/proxy-services/cordiss.plugin.json', import.meta.url), 'utf8'))
const secretEnv = 'CORDISS_TEST_RUNTIME_CONTROLLER_SECRET'
const controllersEnv = 'CORDISS_PROXY_CONTROLLERS_FILE'
const token = 'test-controller-token-only'
const service = { service: 'demo' }
const mihomo = process.env.CORDISS_TEST_MIHOMO

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  return server
}

async function mount(t, controllerPort, { allow = () => true, directory, probeUrl } = {}) {
  const previous = process.env[secretEnv]
  process.env[secretEnv] = token
  t.after(() => { if (previous === undefined) delete process.env[secretEnv]; else process.env[secretEnv] = previous })
  const host = await createHost()
  t.after(() => host.close())
  const origin = 'http://127.0.0.1:' + (await host.listen(0)).port
  host.installActionRoutes({ browserOrigin: origin })
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => {
      const id = request.headers.cookie
      if (!['owner', 'viewer', 'other'].includes(id)) return null
      const permissions = id === 'viewer' ? ['device:read'] : ['device:read', 'plugins:develop']
      return { id, permissions, kind: 'user', credential: { kind: 'session' } }
    })
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission) && allow(permission))
  })
  const services = [{
    id: 'demo', label: 'Isolated test engine', url: 'http://127.0.0.1:' + controllerPort,
    managed: true, secretEnv, subjects: ['owner', 'viewer'],
  }]
  if (directory) {
    const prior = process.env[controllersEnv]
    const file = join(directory, 'controllers.json')
    await writeFile(file, JSON.stringify(services), { mode: 0o600 })
    process.env[controllersEnv] = file
    t.after(() => { if (prior === undefined) delete process.env[controllersEnv]; else process.env[controllersEnv] = prior })
  }
  const drop = await mountServerPlugin(host, manifest, probeUrl ? createProxyServicesPlugin({ probeUrl }) : backend, {
    grants: manifest.permissions, config: directory ? {} : { services },
  })
  async function action(name, input = service, account = 'owner', signal) {
    const response = await fetch(origin + '/v1/actions/proxy-services.' + name, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: account },
      body: JSON.stringify({ input }), signal,
    })
    return { status: response.status, ...(await response.json()) }
  }
  return { action, drop }
}

async function until(check, description) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(30)
  }
  assert.fail(description)
}

test('controller actions project only authorized data and confirm mutations, and log streaming follows plugin lifetime', async t => {
  let mode = 'Rule', active = true, mayWrite = true, writes = 0, upstream = 0, logRequests = 0
  let revokeOnPreflight = false
  let logOpen = false
  let blockPreflight = false, waitingForConfig = false, cancelledConfig = false
  const connection = {
    id: 'connection-1', upload: 200, download: 500, chains: ['Policy'], rule: 'Domain', start: '2026-01-01T00:00:00.000Z',
    metadata: { network: 'tcp', host: 'fixture-target.invalid', destinationPort: '443', sourceIP: '192.0.2.3' },
  }
  const controller = await listen(t, async (req, res) => {
    upstream++
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end()
    function json(body) { return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
    if (req.url === '/version') return json({ version: 'fixture' })
    if (req.url === '/configs' && req.method === 'GET') {
      if (blockPreflight) {
        waitingForConfig = true
        res.once('close', () => { cancelledConfig = true })
        return
      }
      if (revokeOnPreflight) mayWrite = false
      return json({ mode, port: 0, 'mixed-port': 7890, 'allow-lan': false, ipv6: true, tun: { enable: false }, secret: token })
    }
    if (req.url === '/configs' && req.method === 'PATCH') {
      const parts = []
      for await (const chunk of req) parts.push(chunk)
      const payload = JSON.parse(Buffer.concat(parts))
      if (Object.keys(payload).join() !== 'mode') return res.writeHead(400).end()
      mode = payload.mode
      writes++
      return res.writeHead(204).end()
    }
    if (req.url === '/proxies') return json({ proxies: {
      Policy: { name: 'Policy', type: 'Selector', all: ['Direct'] },
      Direct: { name: 'Direct', type: 'Direct', alive: true, udp: true, history: [{ delay: 12 }], server: 'upstream-private.invalid' },
      'Actual node': { name: 'Actual node', type: 'Socks5', alive: true, udp: true, history: [{ delay: 12 }] },
    } })
    if (req.url === '/providers/proxies') return json({ providers: { Private: { proxies: [{ name: 'Provider node', type: 'Shadowsocks', password: token }] } } })
    if (req.url === '/connections') return json({ uploadTotal: 200, downloadTotal: 500, connections: active ? [connection] : null })
    if (req.url === '/connections/connection-1' && req.method === 'DELETE') {
      active = false
      writes++
      return res.writeHead(204).end()
    }
    if (req.url === '/rules') return json({ rules: [
      { type: 'Domain', payload: 'fixture-target.invalid', proxy: 'Policy', extra: { disabled: true } },
      { type: 'Match', payload: '', proxy: 'DIRECT' },
    ] })
    if (req.url?.startsWith('/logs?')) {
      logRequests++
      logOpen = true
      res.once('close', () => { logOpen = false })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"type":"info","payload":"[TCP] private-source ')
      res.write('192.0.2.3 ' + token + '"}\n')
      res.write('{"type":"warning","payload":"TLS error upstream-private.invalid password=fixture-secret https://fixture.invalid/path?token=fixture-secret"}\n')
      return
    }
    res.writeHead(404).end()
  })
  const { action, drop } = await mount(t, controller.address().port, { allow: permission => permission !== 'plugins:develop' || mayWrite })

  assert.equal((await action('connections', service, 'other')).status, 403)
  assert.equal((await action('logs', service, 'other')).status, 403)
  assert.equal(upstream, 0)
  const nodes = await action('nodes')
  assert.equal(nodes.status, 200)
  assert.equal(nodes.result.providersAvailable, true)
  assert.deepEqual(nodes.result.nodes.map(node => [node.name, node.delay]), [
    ['Actual node', 12], ['Direct', 12], ['Provider node', null],
  ])
  assert.equal(nodes.result.nodes.find(node => node.name === 'Direct').builtIn, true)
  assert.equal(nodes.result.nodes.find(node => node.name === 'Provider node').sourceLabel, 'Private')
  assert.doesNotMatch(JSON.stringify(nodes), /test-controller-token-only|upstream-private/)
  const runtime = await action('runtime')
  assert.equal(runtime.status, 200)
  assert.deepEqual(runtime.result, { mode: 'rule', httpPort: 0, socksPort: null, mixedPort: 7890, allowLan: false,
    ipv6: true, tun: false, logLevel: null, manageable: true })
  const operator = await action('connections')
  const viewer = await action('connections', service, 'viewer')
  assert.equal(operator.result.connections[0].destination, 'fixture-target.invalid')
  assert.equal(viewer.result.connections[0].destination, null)
  assert.equal(viewer.result.manageable, false)
  assert.doesNotMatch(JSON.stringify(operator), /192\.0\.2\.3/)
  const rules = await action('rules')
  assert.deepEqual(rules.result.rules.map(rule => [rule.index, rule.type, rule.payload, rule.disabled]), [
    [0, 'Domain', 'fixture-target.invalid', true], [1, 'Match', null, false],
  ])
  assert.equal((await action('rules', service, 'viewer')).result.rules[0].payload, null)
  assert.equal((await action('mode', { ...service, expectedMode: 'global', mode: 'direct' })).status, 409)
  assert.equal((await action('mode', { ...service, expectedMode: 'rule', mode: 'global', 'allow-lan': true })).status, 400)
  const change = { ...service, expectedMode: 'rule', mode: 'global' }
  assert.equal((await action('mode', change, 'viewer')).status, 403)
  revokeOnPreflight = true
  assert.equal((await action('mode', change)).status, 403)
  assert.equal(writes, 0)
  revokeOnPreflight = false
  mayWrite = true
  assert.deepEqual(await action('mode', change), { status: 200, result: { mode: 'global' } })
  assert.equal(mode, 'global')
  assert.equal((await action('disconnect', { ...service, id: 'connection-1' }, 'viewer')).status, 403)
  assert.equal((await action('disconnect', { ...service, id: '%2f' })).status, 400)
  assert.deepEqual(await action('disconnect', { ...service, id: 'connection-1' }), { status: 200, result: { id: 'connection-1' } })
  assert.equal((await action('disconnect', { ...service, id: 'connection-1' })).status, 409)
  assert.equal(active, false)
  assert.equal(writes, 2)
  blockPreflight = true
  const browserRequest = new AbortController()
  const mutation = action('mode', { ...service, expectedMode: 'global', mode: 'rule' }, 'owner', browserRequest.signal)
  await until(() => waitingForConfig, 'Browser mutation never reached controller preflight')
  browserRequest.abort()
  await assert.rejects(mutation, { name: 'AbortError' })
  await until(() => cancelledConfig, 'Cancelled browser mutation kept its controller preflight open')
  assert.equal(writes, 2)

  const logs = await until(async () => {
    const response = await action('logs')
    assert.equal(response.status, 200)
    return response.result.events.length === 2 && response.result
  }, 'The controller stream did not deliver two log events')
  assert.equal(logs.state, 'ready')
  assert.deepEqual(logs.events.map(event => [event.level, event.kind]), [['warning', 'general'], ['info', 'tcp']])
  assert.match(logs.events[0].message, /TLS error upstream-private\.invalid/)
  assert.doesNotMatch(JSON.stringify(logs), /test-controller-token-only|192\.0\.2\.3|fixture-secret/)
  const viewerLogs = await action('logs', service, 'viewer')
  assert(viewerLogs.result.events.every(event => event.message === null))
  assert.equal(logRequests, 1)
  assert.equal(logOpen, true)
  await drop()
  await until(() => !logOpen, 'Plugin disposal did not close the upstream log stream')
  assert.equal((await action('logs')).status, 404)
})

test('authorized settings, latency and closing all connections use guarded controller operations', async t => {
  let ipv6 = false, active = true, writes = 0, mayWrite = true, revoke = false
  const controller = await listen(t, async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end()
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    if (req.url === '/configs' && req.method === 'GET') {
      if (revoke) mayWrite = false
      return json({ mode: 'rule', ipv6, 'allow-lan': false, port: 0, 'socks-port': 0, 'mixed-port': 0,
        tun: { enable: false }, 'log-level': 'info' })
    }
    if (req.url === '/configs' && req.method === 'PATCH') {
      let body = ''; for await (const chunk of req) body += chunk
      const value = JSON.parse(body)
      if (typeof value.ipv6 !== 'boolean' || Object.keys(value).length !== 1) return res.writeHead(400).end()
      ipv6 = value.ipv6; writes++; return res.writeHead(204).end()
    }
    if (req.url === '/proxies') return json({ proxies: { DIRECT: { name: 'DIRECT', type: 'Direct', alive: true } } })
    if (req.url === '/providers/proxies') return json({ providers: {} })
    if (req.url.startsWith('/proxies/DIRECT/delay?')) {
      assert.equal(new URL(req.url, 'http://localhost').searchParams.get('url'), 'https://www.gstatic.com/generate_204')
      return json({ delay: 42 })
    }
    if (req.url === '/connections' && req.method === 'GET') return json({ uploadTotal: 1, downloadTotal: 2,
      connections: active ? [{ id: 'fixture-one', upload: 1, download: 2 }] : [] })
    if (req.url === '/connections' && req.method === 'DELETE') { active = false; writes++; return res.writeHead(204).end() }
    res.writeHead(404).end()
  })
  const { action } = await mount(t, controller.address().port, { allow: permission => permission !== 'plugins:develop' || mayWrite })
  const change = { ...service, field: 'ipv6', value: true, expected: false }
  assert.equal((await action('runtime-setting', change, 'viewer')).status, 403)
  assert.equal((await action('runtime-setting', { ...change, expected: true })).status, 409)
  assert.equal((await action('runtime-setting', { ...change, value: 2 })).status, 400)
  revoke = true
  assert.equal((await action('runtime-setting', change)).status, 403)
  assert.equal(writes, 0)
  revoke = false; mayWrite = true
  assert.deepEqual(await action('runtime-setting', change), { status: 200, result: { field: 'ipv6', value: true } })
  assert.equal(ipv6, true)
  assert.equal((await action('measure', { ...service, node: 'DIRECT' }, 'viewer')).status, 403)
  assert.equal((await action('measure', { ...service, node: 'missing' })).status, 400)
  assert.deepEqual(await action('measure', { ...service, node: 'DIRECT' }), { status: 200, result: { node: 'DIRECT', delay: 42 } })
  assert.equal((await action('disconnect-all', service, 'viewer')).status, 403)
  assert.deepEqual(await action('disconnect-all'), { status: 200, result: { closed: 1 } })
  assert.equal(active, false)
  assert.equal(writes, 2)
})

test('isolated Mihomo accepts runtime API changes and routes and closes a real loopback request', {
  skip: !mihomo || process.platform !== 'darwin', timeout: 15_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-test-mihomo-'))
  let child, exited
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(directory, { recursive: true, force: true })
  })
  const target = await listen(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).write('loopback response')
  })
  const probe = await listen(t, (_req, res) => { setTimeout(() => res.writeHead(204).end(), 30) })
  const reservations = await Promise.all([listen(t), listen(t)])
  const [port, mixedPort] = reservations.map(server => server.address().port)
  await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve))))
  const engineConfig = join(directory, 'engine.yaml')
  await writeFile(engineConfig, JSON.stringify({
    'mixed-port': mixedPort, 'external-controller': '127.0.0.1:' + port, secret: token,
    'allow-lan': false, 'bind-address': '127.0.0.1', mode: 'rule', ipv6: false, 'log-level': 'info',
    tun: { enable: false }, dns: { enable: false }, 'geo-auto-update': false,
    proxies: [{ name: 'Fixture node', type: 'http', server: '127.0.0.1', port: target.address().port }],
    'proxy-groups': [{ name: 'Fixture route', type: 'select', proxies: ['DIRECT', 'Fixture node', 'REJECT'] }],
    rules: ['MATCH,Fixture route'],
  }), { mode: 0o600 })
  child = spawn('/usr/bin/sandbox-exec', ['-p',
    '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))',
    mihomo, '-d', directory, '-f', engineConfig,
  ], { cwd: directory, stdio: 'ignore' })
  exited = once(child, 'exit')
  await until(async () => {
    assert.equal(child.exitCode, null, 'Isolated controller exited before readiness')
    try {
      return (await fetch('http://127.0.0.1:' + port + '/version', {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(300),
      })).ok
    } catch { return false }
  }, 'Isolated controller failed to listen')
  const { action, drop } = await mount(t, port, { directory, probeUrl: `http://127.0.0.1:${probe.address().port}/` })
  assert.equal((await action('runtime')).result.mixedPort, mixedPort)
  assert.deepEqual(await action('runtime-setting', { ...service, field: 'ipv6', value: true, expected: false }),
    { status: 200, result: { field: 'ipv6', value: true } })
  assert.equal((await action('runtime')).result.ipv6, true)
  assert.equal((await action('status')).result.state, 'ready')
  assert((await action('nodes')).result.nodes.some(node => node.name === 'Fixture node'))
  const nativeProbe = await fetch('http://127.0.0.1:' + port + '/proxies/DIRECT/delay?' + new URLSearchParams({ timeout: '5000', url: `http://127.0.0.1:${probe.address().port}/` }), { headers: { Authorization: 'Bearer ' + token } })
  const nativeBody = await nativeProbe.text()
  assert.equal(nativeProbe.status, 200, nativeBody)
  const measured = await action('measure', { ...service, node: 'DIRECT' })
  assert.equal(measured.status, 200, JSON.stringify(measured))
  assert(measured.result.delay > 0)
  assert.equal((await action('rules')).result.rules[0].proxy, 'Fixture route')
  assert.deepEqual(await action('mode', { ...service, expectedMode: 'rule', mode: 'global' }), { status: 200, result: { mode: 'global' } })
  assert.equal((await action('runtime')).result.mode, 'global')
  assert.equal((await action('mode', { ...service, expectedMode: 'global', mode: 'rule' })).status, 200)
  assert.equal((await action('logs')).result.state, 'ready')
  await delay(100)
  const fixtureAddress = '127.0.0.1:' + target.address().port
  const traffic = request({ host: '127.0.0.1', port: mixedPort, path: 'http://' + fixtureAddress + '/fixture',
    headers: { Host: fixtureAddress } })
  t.after(() => traffic.destroy())
  traffic.end()
  const [response] = await once(traffic, 'response', { signal: AbortSignal.timeout(2000) })
  assert.equal(response.statusCode, 200)
  const [body] = await once(response, 'data', { signal: AbortSignal.timeout(2000) })
  assert.equal(body.toString(), 'loopback response')
  const flow = await until(async () => (await action('connections')).result?.connections.find(entry => entry.chains.includes('Fixture route')),
    'The real proxy request was not visible through the controller')
  const logs = await until(async () => (await action('logs')).result?.events.find(event => event.kind === 'tcp'),
    'The real controller did not emit a TCP event')
  assert.equal(logs.level, 'info')
  assert((await action('disconnect-all')).result.closed >= 1)
  assert(!(await action('connections')).result.connections.some(entry => entry.id === flow.id))
  const before = (await action('status')).result.groups.find(group => group.name === 'Fixture route').current
  assert.equal((await action('select', { ...service, group: 'Fixture route', node: 'REJECT', expectedCurrent: before })).status, 200)
  assert.equal((await action('status')).result.groups.find(group => group.name === 'Fixture route').current, 'REJECT')
  child.kill('SIGKILL')
  await exited
  assert.equal((await action('status')).result.state, 'unreachable')
  assert.equal((await action('connections')).status, 503)
  assert.equal((await action('mode', { ...service, expectedMode: 'rule', mode: 'direct' })).status, 503)
  await until(async () => (await action('logs')).result?.state === 'unreachable', 'Controller crash did not close the log stream')
  await drop()
  assert.equal((await action('status')).status, 404)
})

test('node observations include the latest controller time even when the probe fails', async t => {
  const time = '2026-11-23T03:00:00.123Z'
  let history = [{ time, delay: 0 }]
  const listener = await listen(t, (req, res) => {
    if (req.url === '/proxies') {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ proxies: {
        Measured: { name: 'Measured', type: 'Shadowsocks', alive: history.at(-1).delay > 0, history },
        Pending: { name: 'Pending', type: 'Shadowsocks', alive: true, history: [] },
      } }))
    }
    res.writeHead(404).end()
  })
  const { action } = await mount(t, listener.address().port)
  const measured = async () => {
    const { status, result } = await action('nodes')
    assert.equal(status, 200)
    return result.nodes.find(node => node.name === 'Measured')
  }
  const initial = await action('nodes')
  assert.equal(initial.status, 200)
  assert.equal(Object.hasOwn(initial.result.nodes.find(node => node.name === 'Pending'), 'delayObservedAt'), false)
  assert.equal((await measured()).delay, null)
  assert.equal((await measured()).delayObservedAt, Date.parse(time))
  const nextTime = '2026-11-23T03:00:02.456Z'
  history = [...history, { time: nextTime, delay: 70 }]
  const newer = await measured()
  assert.equal(newer.delay, 70)
  assert.equal(newer.delayObservedAt, Date.parse(nextTime))
})
