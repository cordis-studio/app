import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createProxyServicesPlugin } from '../plugins/proxy-services/server.js'
import { createHost } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const binary = process.env.CORDISS_TEST_MIHOMO
const service = { service: 'cordiss-mihomo' }
const permissions = ['device:read', 'plugins:develop']
const manifest = JSON.parse(await readFile(new URL('../plugins/proxy-services/cordiss.plugin.json', import.meta.url), 'utf8'))

async function listen(t, handler) {
  const server = createServer(handler)
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  return server
}

async function waitFor(read, found) {
  const deadline = Date.now() + 6_000
  while (Date.now() < deadline) {
    const value = await read()
    if (found(value)) return value
    await delay(30)
  }
  assert.fail('Managed proxy state did not converge')
}

function through(port, destination) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: 'http://' + destination + '/chain',
      headers: { Host: destination }, agent: false, signal: AbortSignal.timeout(3_000) }, async response => {
      try {
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() })
      } catch (error) { reject(error) }
    })
    req.once('error', reject)
    req.end()
  })
}

test('owned proxy actions apply and persist DNS, delay, and an aggregated chain, with scoped platform authorization', {
  skip: !binary, timeout: 30_000,
}, async t => {
  let useCount = 0
  const destination = await listen(t, (_req, res) => { useCount += 1; res.end('CordisS chain reached the fixture') })
  const address = socket => '127.0.0.1:' + socket.address().port
  const hits = []
  async function hop(label, target) {
    const proxy = await listen(t)
    proxy.on('connect', (req, client, head) => {
      if (req.url !== address(target)) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      hits.push(label)
      const outbound = connect(target.address().port, '127.0.0.1')
      client.once('close', () => outbound.destroy())
      outbound.on('error', () => client.destroy())
      outbound.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) outbound.write(head)
        client.pipe(outbound).pipe(client)
      })
    })
    return proxy
  }
  const second = await hop('second', destination)
  const first = await hop('first', second)
  const reserved = await listen(t)
  const mixedPort = reserved.address().port
  await new Promise(resolve => reserved.close(resolve))

  const directory = await mkdtemp(join(tmpdir(), 'cordiss-owned-actions-'))
  const state = await openPluginState(directory)
  const host = await createHost({ pluginState: state })
  const origin = 'http://127.0.0.1:' + (await host.listen(0)).port
  host.installActionRoutes({ browserOrigin: origin })
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request, credential }) => {
      const id = credential === 'api-key' ? 'owner' : request.headers.cookie
      if (!['owner', 'viewer'].includes(id)) return null
      return { id, kind: 'user', permissions: id === 'owner' ? permissions : ['device:read'], credential: { kind: credential } }
    })
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
  })
  let systemEnabled = false
  let writes = 0
  let restores = 0
  const localPlatform = {
    async status({ endpoint } = {}) {
      return {
        systemProxy: { available: Boolean(endpoint), enabled: systemEnabled, state: systemEnabled ? 'enabled' : 'disabled' },
        loginStartup: { available: false, enabled: false, state: 'unsupported' },
      }
    },
    async set({ feature, enabled, endpoint, authorize }) {
      await authorize()
      assert.equal(feature, 'systemProxy')
      if (enabled && !endpoint) throw Object.assign(new Error(), { code: 'localProxyNotReady' })
      assert.deepEqual(endpoint, { host: '127.0.0.1', port: mixedPort })
      writes += 1
      systemEnabled = enabled
      return this.status({ endpoint })
    },
    async restoreSystemProxy() {
      if (systemEnabled) restores += 1
      systemEnabled = false
    },
  }
  const plugin = createProxyServicesPlugin({
    managedDeployment: { binary, mixedPort }, localPlatform, managedTestOptions: { allowLoopback: true, resolveAddress: async () => undefined },
  })
  const mount = () => mountServerPlugin(host, manifest, plugin, { grants: permissions })
  let drop
  t.after(async () => {
    try { await drop?.() }
    finally {
      await host.close()
      state.close()
      await rm(directory, { force: true, recursive: true })
    }
  })
  drop = await mount()
  async function action(name, input = service, cookie = 'owner', headers = {}) {
    const response = await fetch(origin + '/v1/actions/proxy-services.' + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, ...headers },
      body: JSON.stringify({ input }),
    })
    return { status: response.status, body: await response.json() }
  }
  async function call(...args) {
    const { status, body } = await action(...args)
    assert.equal(status, 200, JSON.stringify(body))
    return body.result
  }
  const [owned] = (await call('services', {})).services
  assert.equal(owned.id, service.service)
  assert.equal(owned.owned, true)
  assert.equal(owned.localPlatform, true)
  assert.deepEqual((await call('services', {}, 'viewer')).services, [])
  assert.equal((await action('status', service, 'viewer')).status, 403)

  async function importHop(name, listener) {
    const content = JSON.stringify({ proxies: [{ name, type: 'http', server: '127.0.0.1', port: listener.address().port }] })
    return call('source-save', { kind: 'inline', label: name, content })
  }
  const entry = await importHop('Entry', first)
  await importHop('Exit', second)
  const view = await call('managed-profile')
  assert.equal(view.ready, true)
  assert.deepEqual(view.nodes.map(node => node.label), ['Entry', 'Exit'])
  await call('source-save', { kind: 'inline', label: 'Pending', content: JSON.stringify({ proxies: [
    { name: 'Pending node', type: 'http', server: 'pending.fixture.net', port: 443 },
  ] }) })
  const inventory = await waitFor(() => call('nodes'), value => value.nodes.filter(node => node.configuredOnly).length === 1)
  assert.equal(inventory.nodes.filter(node => node.configuredOnly).length, 1)
  assert.match(inventory.nodes.find(node => node.configuredOnly).name, /^Pending node \[n-/)
  const builtIns = inventory.nodes.filter(node => ['Direct', 'Reject', 'Pass', 'Compatible', 'RejectDrop'].includes(node.type))
  assert(builtIns.some(node => node.type === 'Direct'))
  assert(builtIns.every(node => node.builtIn === true))
  const chain = { id: 'c-' + '5'.repeat(24), label: 'Both sources', nodeIds: view.nodes.map(node => node.id) }
  const profile = {
    dns: { enabled: true, nameservers: ['127.0.0.1'] }, unifiedDelay: true, chains: [chain],
  }
  const save = { ...service, profile, expectedRevision: view.revision }
  assert.equal((await action('managed-profile-save', save, 'viewer')).status, 403)
  const { revision } = await call('managed-profile-save', save)
  assert.equal((await action('managed-profile-save', save)).status, 409)
  assert.deepEqual((await call('managed-profile')).availableChains, [chain.id])
  const group = (await call('status')).groups.find(group => group.name === 'CordisS')
  const alias = group.members.find(name => name.includes(chain.id))
  assert(alias)
  const toggle = { ...service, feature: 'systemProxy', enabled: true, expected: false }
  assert.equal((await action('local-platform-set', toggle)).status, 503)
  await call('select', { ...service, group: group.name, node: alias, expectedCurrent: group.current })
  assert.deepEqual(await through(mixedPort, address(destination)), { status: 200, body: 'CordisS chain reached the fixture' })
  assert.deepEqual(hits, ['first', 'second'])

  const groupProfile = await call('managed-profile')
  const customGroup = { id: 'pg-' + 'a'.repeat(24), label: 'Fixture group', nodeIds: [view.nodes[0].id] }
  await call('managed-profile-save', { ...service, expectedRevision: groupProfile.revision,
    profile: { ...groupProfile.profile, groups: [customGroup] } })
  const afterGroup = await call('managed-profile')
  assert.deepEqual(afterGroup.profile.groups, [customGroup])
  assert((await call('status')).groups.some(item => item.name.includes(customGroup.id)))
  assert.equal((await call('status')).groups.find(item => item.name === 'CordisS').current, alias,
    'Adding a group preserves the selected route')
  const legacyProfile = { ...afterGroup.profile }; delete legacyProfile.groups
  await call('managed-profile-save', { ...service, expectedRevision: afterGroup.revision, profile: legacyProfile })
  assert.deepEqual((await call('managed-profile')).profile.groups, [customGroup], 'Older clients do not erase user groups')

  assert.equal((await action('runtime-setting', { ...service, field: 'tun', value: true, expected: false })).status, 403)
  const current = await call('runtime')
  await call('runtime-setting', { ...service, field: 'ipv6', value: true, expected: current.ipv6 })
  assert.equal((await call('runtime')).ipv6, true)
  assert.equal((await action('local-platform-set', toggle, 'viewer')).status, 403)
  assert.equal((await action('local-platform-set', toggle, 'owner', { Authorization: 'Bearer fixture-key' })).status, 404)
  assert.equal(writes, 0)
  assert.equal((await call('local-platform-set', toggle)).systemProxy.enabled, true)
  assert.equal((await action('local-platform-set', toggle)).status, 409)
  assert.equal(writes, 1)
  assert.equal((await action('managed-restart', service, 'viewer')).status, 403)
  const selectedBeforeRestart = (await call('status')).groups.find(item => item.name === 'CordisS').current
  assert.equal((await call('managed-restart')).ready, true)
  assert.equal((await call('status')).groups.find(item => item.name === 'CordisS').current, selectedBeforeRestart)
  assert.equal(systemEnabled, true)
  assert.equal(restores, 0)

  await call('source-remove', entry)
  await waitFor(() => call('managed-profile'), value => value.availableChains.length === 0)
  await waitFor(() => call('status'), value => value.groups.find(group => group.name === 'CordisS')?.current === 'REJECT')
  const removedRoute = await through(mixedPort, address(destination)).catch(() => null)
  assert.notEqual(removedRoute?.status, 200)
  assert.equal(useCount, 1)
  assert.deepEqual((await call('managed-profile')).availableChains, [])
  await drop()
  drop = undefined
  assert.equal(restores, 1)
  drop = await mount()
  const reloaded = await call('managed-profile')
  assert(reloaded.revision > revision)
  assert.deepEqual(reloaded.profile, { ...profile, groups: [customGroup], rules: [], fallback: 'proxy' })
  assert.deepEqual(reloaded.availableChains, [])
  assert.equal((await call('runtime')).ipv6, true)
})
