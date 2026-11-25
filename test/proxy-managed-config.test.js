import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import test from 'node:test'
import {
  createManagedConfigBuilder, defaultManagedProfile, isManagedChainCompatible, isManagedChainHop,
  managedGroupName, normalizeManagedProfile,
} from '../plugins/proxy-services/managed-config.js'
import { createManagedProxyRuntime } from '../plugins/proxy-services/managed-runtime.js'

const binary = process.env.CORDISS_TEST_MIHOMO
const chainId = 'c-' + '0'.repeat(24)
const node = (index, proxy = {}) => ({
  id: `n-${index.toString(16).padStart(32, '0')}`,
  proxy: { name: `Node ${index}`, type: 'http', server: '1.1.1.1', port: 8080, ...proxy },
})
const profileWith = (nodes, options = {}) => ({
  ...defaultManagedProfile(), chains: [{ id: chainId, label: 'Test chain', nodeIds: nodes.map(({ id }) => id) }], ...options,
})

test('managed profiles validate resolver targets and chain shape', () => {
  const nodes = [node(1), node(2)]
  const profile = profileWith(nodes, {
    dns: { enabled: true, nameservers: ['1.1.1.1', 'UDP://[2606:4700:0:0::1111]:53', 'tls://9.9.9.9', '1.1.1.1'] },
    unifiedDelay: true,
  })
  assert.deepEqual(normalizeManagedProfile(profile).dns.nameservers, ['1.1.1.1', 'udp://[2606:4700::1111]:53', 'tls://9.9.9.9'])
  for (const target of ['127.0.0.1', 'udp://10.0.0.2:53', 'tcp://[::ffff:127.0.0.1]:53', 'udp://[fe80::1%en0]',
    'udp://8.8.8.8:65536', 'tls://8.8.8.8#skip-cert-verify=true', 'udp://resolver.example.org', 'https://1.1.1.1/dns-query',
    'udp://1.1.1.1:53?skip=1', 'udp://user@1.1.1.1']) {
    assert.throws(() => normalizeManagedProfile({ ...profile, dns: { enabled: true, nameservers: [target] } }), { code: 'invalid_input' })
  }
  assert.throws(() => normalizeManagedProfile({ ...profile, dns: { enabled: true, nameservers: [] } }), { code: 'invalid_input' })
  assert.throws(() => normalizeManagedProfile(profileWith([nodes[0], nodes[0]])), { code: 'invalid_input' })
  assert.throws(() => normalizeManagedProfile({ ...profile, chains: [...profile.chains, ...profile.chains] }), { code: 'invalid_input' })
  assert.deepEqual(normalizeManagedProfile(profile).chains, profile.chains)
  const quic = node(3, { type: 'hysteria2' })
  assert.equal(isManagedChainCompatible(profileWith([quic, nodes[0]]).chains[0], [quic, ...nodes]), true)
  assert.equal(isManagedChainCompatible(profileWith([nodes[0], quic]).chains[0], [quic, ...nodes]), false)
})

test('managed config pins source hosts without mutating records and closes missing chain routes', async () => {
  const lookups = []
  const build = createManagedConfigBuilder({
    resolveAddress: async host => {
      lookups.push(host)
      return host === 'blocked.example.org' ? '127.0.0.1' : '9.9.9.9'
    },
  })
  const entry = node(1, { type: 'vmess', server: 'proxy.example.org', name: 'Entry/one', tls: true, network: 'ws' })
  const middle = node(2, { server: 'proxy.example.org', type: 'http' })
  const exit = node(3, { server: 'proxy.example.org', type: 'socks5' })
  const blocked = node(4, { server: 'blocked.example.org' })
  const trojan = node(5, { server: 'proxy.example.org', type: 'trojan', network: 'ws', sni: 'tls.example.org' })
  const trojanWithHost = node(6, { ...trojan.proxy, 'ws-opts': { headers: { Host: 'ws.example.org' } } })
  const legacyHopping = node(7, { type: 'hysteria2', mport: '1000-2000' })
  const hopping = node(8, { type: 'hysteria2', mport: '1000-2000', ports: '3000-4000' })
  const profile = profileWith([entry, middle, exit])
  const first = await build({ profile, nodes: [entry, middle, exit, blocked, trojan, trojanWithHost, legacyHopping, hopping], mixedPort: 7800 })
  assert.deepEqual(lookups, [entry.proxy.server, blocked.proxy.server])
  assert.equal(first.chains[0].available, true)
  assert.equal(first.nodes.find(({ id }) => id === blocked.id).available, false)
  assert.equal(first.config.proxies[0].servername, entry.proxy.server)
  assert.equal(first.config.proxies[0]['ws-opts'].headers.Host, entry.proxy.server)
  assert.equal(first.config.proxies[0].server, '9.9.9.9')
  assert.equal(entry.proxy['ws-opts'], undefined)
  assert.equal(first.config.proxies[3]['ws-opts'].headers.Host, trojan.proxy.sni)
  assert.equal(first.config.proxies[4]['ws-opts'].headers.Host, 'ws.example.org')
  assert.equal(first.config.proxies[5].ports, legacyHopping.proxy.mport)
  assert.equal(first.config.proxies[6].ports, hopping.proxy.ports)
  const [aggregate] = first.config['proxy-groups']
  assert.equal(aggregate.proxies[0], 'REJECT')
  assert.equal(aggregate.proxies.at(-1), 'DIRECT')
  const intermediate = first.config.proxies.find(item => isManagedChainHop(item.name))
  assert(!aggregate.proxies.includes(intermediate.name))
  assert.equal(intermediate['dialer-proxy'], first.config.proxies[0].name)
  assert.equal(first.config.proxies.find(item => item.name === aggregate.proxies[1])['dialer-proxy'], intermediate.name)
  const second = await build({ profile, nodes: [entry, exit, blocked], mixedPort: 7800 })
  assert.deepEqual(lookups, [entry.proxy.server, blocked.proxy.server])
  assert.equal(second.chains[0].available, false)
  assert.equal(second.config['proxy-groups'][0].proxies.includes(aggregate.proxies[1]), false)
  assert(second.config.proxies.every(item => !Object.hasOwn(item, 'dialer-proxy')))
})

test('managed selector groups include routes from an inventory larger than the controller projection limit', async () => {
  const nodes = Array.from({ length: 501 }, (_, index) => node(index))
  const { config } = await createManagedConfigBuilder()({ profile: defaultManagedProfile(), nodes, mixedPort: 7800 })
  const names = config.proxies.map(proxy => proxy.name)
  const [aggregate, ...subgroups] = config['proxy-groups']
  const nodeGroups = subgroups.filter(group => aggregate.proxies.includes(group.name))
  assert.equal(nodeGroups.length, 3)
  assert.deepEqual(nodeGroups.flatMap(group => group.proxies.slice(1)), names)
  assert(nodeGroups.every(group => group.proxies.length <= 240))
})

test('DNS reconciliation keeps successful answers while retrying unresolved hosts', async () => {
  let now = 0
  let failing = true
  const lookedUp = []
  const build = createManagedConfigBuilder({ clock: () => now, resolveAddress: async host => {
    lookedUp.push(host)
    return host === 'late.example.org' && failing ? undefined : '9.9.9.9'
  } })
  const nodes = [node(1, { server: 'ready.example.org' }), node(2, { server: 'late.example.org' })]
  const input = { profile: defaultManagedProfile(), nodes, mixedPort: 7800 }
  const first = await build(input)
  assert.deepEqual(first.nodes.map(item => item.available), [true, false])
  now = 60_000
  failing = false
  const second = await build(input)
  assert.deepEqual(second.nodes.map(item => item.available), [true, true])
  assert.deepEqual(lookedUp, ['ready.example.org', 'late.example.org', 'late.example.org'])
  now = 301_000
  await build(input)
  assert.equal(lookedUp.filter(host => host === 'ready.example.org').length, 2)
})

test('custom proxy groups preserve legacy profiles and fail closed when members disappear', async () => {
  const nodes = [node(1), node(2)]
  const legacy = { dns: { enabled: false, nameservers: [] }, unifiedDelay: false, chains: [] }
  assert.deepEqual(normalizeManagedProfile(legacy).groups, [])
  const group = { id: 'pg-' + '1'.repeat(24), label: 'Work', nodeIds: nodes.map(item => item.id) }
  const build = createManagedConfigBuilder()
  const first = await build({ profile: { ...legacy, groups: [group] }, nodes, mixedPort: 7800 })
  const custom = first.config['proxy-groups'].find(item => item.name.includes(group.id))
  assert(custom)
  assert.equal(custom.type, 'select')
  assert.equal(custom.proxies[0], 'REJECT')
  assert.equal(custom.proxies.length, 4)
  assert(first.config['proxy-groups'][0].proxies.includes(custom.name))
  const afterRemoval = await build({ profile: { ...legacy, groups: [group] }, nodes: [], mixedPort: 7800 })
  assert.deepEqual(afterRemoval.config['proxy-groups'].find(item => item.name.includes(group.id)).proxies, ['REJECT', 'DIRECT'])
  assert.throws(() => normalizeManagedProfile({ ...legacy, groups: [{ ...group, nodeIds: [nodes[0].id, nodes[0].id] }] }))
})

async function listenFixture(t, handler) {
  const server = createServer(handler)
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise(resolve => server.close(resolve))
  })
  return server
}

async function proxyRequest(mixedPort, target) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: mixedPort, path: `http://${target}/through`, headers: { Host: target },
      agent: false, signal: AbortSignal.timeout(3_000),
    }, async response => {
      try {
        let body = ''
        response.setEncoding('utf8')
        for await (const chunk of response) body += chunk
        resolve({ status: response.statusCode, body })
      } catch (error) { reject(error) }
    })
    req.once('error', reject)
    req.end()
  })
}

test('isolated Mihomo forwards across the selected ordered chain and applies DNS and unified delay on reload', {
  skip: !binary || !['darwin', 'linux'].includes(process.platform) || process.getuid() === 0, timeout: 20_000,
}, async t => {
  let destinationHits = 0
  const destination = await listenFixture(t, (req, res) => {
    destinationHits++
    res.end(`fixture ${req.url}`)
  })
  const targetPort = destination.address().port
  const allowed = new Set([targetPort])
  const visits = []
  const upstreams = []
  for (let index = 0; index < 3; index++) {
    const server = await listenFixture(t)
    server.on('connect', (req, socket, head) => {
      const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(req.url)?.[1])
      if (!allowed.has(port)) return socket.destroy()
      visits.push([index, port])
      const remote = connect(port, '127.0.0.1')
      remote.on('error', () => socket.destroy())
      socket.once('close', () => remote.destroy())
      remote.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) remote.write(head)
        socket.pipe(remote).pipe(socket)
      })
    })
    const port = server.address().port
    allowed.add(port)
    upstreams.push(node(index, { server: '127.0.0.1', port }))
  }

  const dns = createSocket('udp4')
  let dnsQueries = 0
  dns.on('message', (message, sender) => {
    // Answer the A query for managed.test with the loopback fixture destination.
    const question = Buffer.from('076d616e6167656404746573740000010001', 'hex')
    if (!message.subarray(12, 12 + question.length).equals(question)) return
    dnsQueries++
    const header = Buffer.from('000081800001000100000000', 'hex')
    message.copy(header, 0, 0, 2)
    const answer = Buffer.from('c00c000100010000003c00047f000001', 'hex')
    dns.send(Buffer.concat([header, question, answer]), sender.port, sender.address)
  })
  dns.bind(0, '127.0.0.1')
  await once(dns, 'listening')
  t.after(() => dns.close())

  const runtime = await createManagedProxyRuntime({
    binary,
    spawnProcess(command, args, options) {
      if (process.platform !== 'darwin') return spawn(command, args, options)
      return spawn('/usr/bin/sandbox-exec', ['-p',
        '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))',
        command, ...args,
      ], options)
    },
  })
  t.after(() => runtime.close())
  const { service, mixedPort } = runtime
  const build = createManagedConfigBuilder({ allowLoopback: true })
  const first = await build({ profile: profileWith(upstreams), nodes: upstreams, mixedPort })
  await runtime.apply(first.config)
  const control = (path, method = 'GET', body) => fetch(new URL(path, service.url), {
    method, headers: { Authorization: `Bearer ${service.secret}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3_000),
  })

  const selector = 'proxies/' + encodeURIComponent(managedGroupName)
  const readGroup = async () => (await control(selector)).json()
  const chainName = first.config['proxy-groups'][0].proxies[1]
  assert.equal((await readGroup()).now, 'REJECT')
  assert.equal((await control(selector, 'PUT', { name: chainName })).status, 204)
  assert.equal((await readGroup()).now, chainName)
  assert.deepEqual(await proxyRequest(mixedPort, `127.0.0.1:${targetPort}`), { status: 200, body: 'fixture /through' })
  assert.deepEqual(visits.splice(0), [[0, upstreams[1].proxy.port], [1, upstreams[2].proxy.port], [2, targetPort]])
  assert.equal((await (await control('configs')).json())['unified-delay'], false)

  const updatedProfile = profileWith([upstreams[2], upstreams[0]], {
    dns: { enabled: true, nameservers: [`udp://127.0.0.1:${dns.address().port}`] }, unifiedDelay: true,
  })
  const second = await build({ profile: updatedProfile, nodes: upstreams, mixedPort })
  await runtime.apply(second.config)
  assert.equal((await (await control('configs')).json())['unified-delay'], true)
  assert.equal((await readGroup()).now, chainName)
  assert.deepEqual(await proxyRequest(mixedPort, `127.0.0.1:${targetPort}`), { status: 200, body: 'fixture /through' })
  assert.deepEqual(visits.splice(0), [[2, upstreams[0].proxy.port], [0, targetPort]])

  assert.equal((await control(selector, 'PUT', { name: 'DIRECT' })).status, 204)
  assert.deepEqual(await proxyRequest(mixedPort, `managed.test:${targetPort}`), { status: 200, body: 'fixture /through' })
  assert(dnsQueries > 0)
  assert.deepEqual(visits, [])

  assert.equal((await control(selector, 'PUT', { name: chainName })).status, 204)
  const orphaned = await build({ profile: updatedProfile, nodes: upstreams.slice(1), mixedPort })
  await runtime.apply(orphaned.config)
  assert.equal((await readGroup()).now, 'REJECT')
  const rejected = await proxyRequest(mixedPort, `127.0.0.1:${targetPort}`).catch(() => null)
  assert(rejected === null || rejected.status >= 400)
  assert.equal(destinationHits, 3)
  assert.deepEqual(visits, [])
})
