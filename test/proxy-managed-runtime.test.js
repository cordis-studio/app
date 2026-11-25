import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createManagedProxyRuntime, managedProxyDeploymentFromEnv } from '../plugins/proxy-services/managed-runtime.js'

const host = '127.0.0.1'
const fixtureBinary = process.env.CORDISS_TEST_MIHOMO

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    if (server.listening) return new Promise(resolve => server.close(resolve))
  })
  return server
}

async function queryDnsFixture(t) {
  const socket = createSocket('udp4')
  const queries = []
  socket.on('message', (query, peer) => {
    let end = 12
    while (query[end]) end += 1 + query[end]
    if (end + 5 > query.length) return
    const name = []
    for (let index = 12; index < end;) {
      const labelSize = query[index++]
      name.push(query.subarray(index, index + labelSize).toString())
      index += labelSize
    }
    queries.push(name.join('.'))
    const header = Buffer.from(query.subarray(0, 12))
    header.writeUInt16BE(0x8180, 2)
    header.writeUInt16BE(1, 4)
    const answerA = query.readUInt16BE(end + 1) === 1
    header.writeUInt16BE(Number(answerA), 6)
    header.fill(0, 8)
    const answer = Buffer.from('c00c000100010000003c00047f000001', 'hex')
    socket.send(Buffer.concat([header, query.subarray(12, end + 5), ...(answerA ? [answer] : [])]), peer.port, peer.address)
  })
  socket.bind(0, host)
  await once(socket, 'listening')
  t.after(() => new Promise(resolve => socket.close(resolve)))
  return { address: 'udp://' + host + ':' + socket.address().port, queries }
}

function proxyGet(port, target) {
  return new Promise((resolve, reject) => {
    const outbound = request({
      host, port, path: target, headers: { Host: new URL(target).host }, agent: false, signal: AbortSignal.timeout(2_000),
    }, async response => {
      try {
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() })
      } catch (error) { reject(error) }
    })
    outbound.once('error', reject)
    outbound.end()
  })
}

test('owned runtime deployment is explicitly enabled by a local executable and optional fixed port', () => {
  assert.equal(managedProxyDeploymentFromEnv({}), null)
  assert.deepEqual(managedProxyDeploymentFromEnv({ CORDISS_PROXY_MANAGED_ENGINE: '/opt/mihomo' }),
    { binary: '/opt/mihomo', mixedPort: undefined })
  assert.deepEqual(managedProxyDeploymentFromEnv({
    CORDISS_PROXY_MANAGED_ENGINE: '/opt/mihomo', CORDISS_PROXY_MANAGED_PORT: '19999',
  }), { binary: '/opt/mihomo', mixedPort: 19999 })
  for (const env of [
    { CORDISS_PROXY_MANAGED_PORT: '8000' },
    { CORDISS_PROXY_MANAGED_ENGINE: 'mihomo' },
    { CORDISS_PROXY_MANAGED_ENGINE: '/opt/mihomo', CORDISS_PROXY_MANAGED_PORT: '80' },
  ]) assert.throws(() => managedProxyDeploymentFromEnv(env), { code: 'managed_engine_configuration_invalid' })
})

test('owned Mihomo reloads DNS and unified delay, restores the last verified config, and cleans up', {
  skip: !fixtureBinary || process.platform !== 'darwin' || process.getuid() === 0, timeout: 30_000,
}, async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'cordiss-managed-test-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  await mkdir(join(fixture, 'binary'), { mode: 0o700 })
  const binary = join(fixture, 'binary', 'mihomo')
  await copyFile(fixtureBinary, binary)
  const target = await listen(t, (_req, res) => res.end('managed proxy fixture'))
  const fixed = await listen(t)
  const mixedPort = fixed.address().port
  await new Promise(resolve => fixed.close(resolve))
  const occupied = await listen(t)
  const dns = await queryDnsFixture(t)
  let runtimeDirectory
  const children = []
  const runtime = await createManagedProxyRuntime({ binary, mixedPort, spawnProcess(file, args, options) {
    runtimeDirectory = options.cwd
    const child = spawn('/usr/bin/sandbox-exec', ['-p',
      '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))',
      file, ...args,
    ], options)
    if (!args.includes('-t')) children.push(child)
    return child
  } })
  t.after(() => runtime.close())
  const { service } = runtime
  const controller = (path, authorization = service.secret) => fetch(new URL(path, service.url), {
    headers: authorization ? { Authorization: 'Bearer ' + authorization } : {},
    signal: AbortSignal.timeout(2_000),
  })
  const original = {
    'mixed-port': mixedPort, dns: { enable: false }, proxies: [],
    'proxy-groups': [{ name: 'Managed route', type: 'select', proxies: ['DIRECT', 'REJECT'] }],
    rules: ['MATCH,Managed route'],
  }
  assert.equal(runtime.running, false)
  assert.equal(await runtime.localProxy(), null)
  await runtime.apply(original)
  assert.equal(runtime.running, true)
  assert.equal((await stat(runtimeDirectory)).mode & 0o777, 0o700)
  assert.equal((await stat(join(runtimeDirectory, 'config.json'))).mode & 0o777, 0o600)
  assert.equal((await controller('version', 'wrong')).status, 401)
  assert.deepEqual(await runtime.localProxy(), { host, port: mixedPort })
  assert.equal((await controller('dns/query?type=CORDISS_INVALID')).status, 500)
  assert.deepEqual(await proxyGet(mixedPort, 'http://' + host + ':' + target.address().port + '/'), {
    status: 200, body: 'managed proxy fixture',
  })

  const enabled = {
    ...original, 'unified-delay': true,
    dns: { enable: true, 'enhanced-mode': 'redir-host', ipv6: false, nameserver: [dns.address], 'default-nameserver': [dns.address] },
  }
  let authorized = 0
  let committed = 0
  await runtime.apply(enabled, { authorize: () => { authorized++ }, commit: () => { committed++ } })
  assert.equal(authorized, 2)
  assert.equal(committed, 1)
  assert.equal(children.length, 1)
  assert.equal((await (await controller('configs')).json())['unified-delay'], true)
  const name = 'managed-lookup.cordiss.invalid'
  const dnsResult = await (await controller('dns/query?name=' + name + '&type=A')).json()
  assert.equal(dnsResult.Answer[0].data, host)
  assert(dns.queries.includes(name))
  assert.deepEqual(await proxyGet(mixedPort, 'http://' + name + ':' + target.address().port + '/'), {
    status: 200, body: 'managed proxy fixture',
  })

  await assert.rejects(runtime.apply(original, { authorize: () => false }), { code: 'forbidden' })
  await assert.rejects(runtime.apply({ ...original, port: occupied.address().port }), { code: 'managed_engine_port_conflict' })
  await assert.rejects(runtime.apply({ ...original, tun: { enable: true } }), { code: 'managed_engine_configuration_invalid' })
  await assert.rejects(runtime.apply({ ...original, rules: ['MATCH,Nonexistent'] }),
    { code: 'managed_engine_configuration_rejected' })
  assert.equal(children.length, 1)
  assert.equal((await (await controller('configs')).json())['unified-delay'], true)

  await assert.rejects(runtime.apply(original, { commit() { throw new Error('fixture state commit failed') } }),
    /fixture state commit failed/)
  assert.equal(children.length, 2)
  assert.equal((await (await controller('configs')).json())['unified-delay'], true)
  assert.equal((await controller('dns/query?type=CORDISS_INVALID')).status, 400)
  assert.deepEqual(await runtime.localProxy(), { host, port: mixedPort })

  await runtime.apply(original)
  assert.equal((await controller('dns/query?type=CORDISS_INVALID')).status, 500)
  assert.equal((await (await controller('configs')).json())['unified-delay'], false)
  await runtime.stop()
  assert.equal(runtime.running, false)
  await assert.rejects(controller('version'))
  await assert.rejects(stat(join(runtimeDirectory, 'config.json')), { code: 'ENOENT' })
  await runtime.apply(enabled)
  assert.equal(runtime.running, true)
  const exited = once(children.at(-1), 'exit')
  children.at(-1).kill('SIGKILL')
  await exited
  assert.equal(runtime.running, false)
  assert.equal(await runtime.localProxy(), null)
  await runtime.close()
  await assert.rejects(stat(runtimeDirectory), { code: 'ENOENT' })
})

test('an owned Mihomo worker releases its listener and private files if CordisS is killed', {
  skip: !fixtureBinary || process.platform !== 'darwin' || process.getuid() === 0, timeout: 15_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-owned-parent-test-'))
  const binary = join(directory, 'mihomo')
  await copyFile(fixtureBinary, binary)
  const runtimeModule = new URL('../plugins/proxy-services/managed-runtime.js', import.meta.url).href
  const owner = spawn('/usr/bin/sandbox-exec', ['-p',
    '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))',
    process.execPath, '--input-type=module', '-e', `
      const { createManagedProxyRuntime } = await import(process.argv[1])
      const runtime = await createManagedProxyRuntime({ binary: process.argv[2] })
      await runtime.apply({ rules: ['MATCH,REJECT'] })
      process.stdout.write(JSON.stringify(runtime.service))
    `, runtimeModule, binary,
  ], { cwd: directory, env: { TMPDIR: directory }, stdio: ['ignore', 'pipe', 'ignore'] })
  const ownerExit = once(owner, 'exit')
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL')
    await ownerExit
    await rm(directory, { recursive: true, force: true })
  })
  const [data] = await once(owner.stdout, 'data', { signal: AbortSignal.timeout(8_000) })
  const service = JSON.parse(data)
  const version = () => fetch(new URL('version', service.url), {
    headers: { Authorization: 'Bearer ' + service.secret }, signal: AbortSignal.timeout(400),
  })
  assert.equal((await version()).status, 200)
  assert((await readdir(directory)).some(name => name.startsWith('cordiss-managed-')))
  owner.kill('SIGKILL')
  await ownerExit
  const deadline = Date.now() + 4_000
  while ((await readdir(directory)).some(name => name.startsWith('cordiss-managed-')) && Date.now() < deadline) {
    await delay(30)
  }
  assert(!(await readdir(directory)).some(name => name.startsWith('cordiss-managed-')))
  await assert.rejects(version())
})
