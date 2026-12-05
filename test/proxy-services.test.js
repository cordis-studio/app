import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createHost } from '../src/host.js'
import backend, { createProxyServicesPlugin, normalizeProxyServices } from '../plugins/proxy-services/server.js'

const manifest = JSON.parse(await readFile(new URL('../plugins/proxy-services/cordiss.plugin.json', import.meta.url), 'utf8'))
const controllerSecret = 'synthetic-controller-token'
const secretEnv = 'CORDISS_PROXY_FIXTURE_TOKEN'
const groupName = '家庭出口'
const initial = 'Direct node'
const nextNode = 'Test node'

test('the recipient picker preserves the installed proxy plugin grants', () => {
  assert.deepEqual(manifest.permissions, ['device:read', 'plugins:develop'])
  assert.deepEqual(manifest.routeScopes ?? [], [])
})

test('validates controller settings before activation', () => {
  const example = { id: 'home', label: 'Home controller', url: 'https://router.invalid/control' }
  assert.equal(normalizeProxyServices([example])[0].url, 'https://router.invalid/control/')
  for (const url of [
    'http://router.invalid', 'https://user:pass@router.invalid', 'https://router.invalid/?secret=example',
    'file:///private/data', 'https://router.invalid//branch',
  ]) assert.throws(() => normalizeProxyServices([{ ...example, url }]), /Invalid proxy controller URL/)
  assert.throws(() => normalizeProxyServices([{ ...example, managed: true }]), /Invalid proxy service configuration/)
  assert.throws(() => normalizeProxyServices([example, example]), /Invalid proxy service configuration/)
})

test('local settings opt into a read-only loopback slot without replacing a configured service', async t => {
  const tokenEnv = 'CORDISS_MIHOMO_SECRET'
  const oldToken = process.env[tokenEnv]
  process.env[tokenEnv] = controllerSecret
  t.after(() => { if (oldToken === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = oldToken })
  const calls = []
  const plugin = createProxyServicesPlugin({
    fetcher: async (url, options) => {
      calls.push([url.origin, url.pathname, options.method, options.headers.Authorization])
      return Response.json(url.pathname === '/version' ? { version: 'v1.fixture', meta: true } : { proxies: {} })
    },
  })
  const validate = plugin.Config['~standard'].validate
  assert.deepEqual(validate().value.services, [])
  assert.equal(validate().value.agentSelectEnabled, false)
  assert.equal(validate({ agentSelectEnabled: true }).value.agentSelectEnabled, true)
  assert.ok(validate({ agentSelectEnabled: 'true' }).issues)
  assert.deepEqual(validate({ localPort: 9091 }).value.services, [])
  for (const config of [{ localPort: 65536 }, { localPort: 0 }, { localEnabled: 'true' }]) assert(validate(config).issues)
  const named = { id: 'local-mihomo', label: 'Configured', url: 'https://home.invalid/' }
  assert(validate({ localEnabled: true, services: [named] }).issues)
  assert.equal(validate({ services: [named] }).value.services[0].url, named.url)
  const config = validate({ localEnabled: true, localPort: 19090 }).value
  const actions = new Map()
  plugin.setup({
    effect() {},
    platformActions: { register(name, _metadata, handler) { actions.set(name, handler) } },
  }, config)
  const principal = { id: 'owner', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read', 'plugins:develop'] }
  const user = { principal, signal: new AbortController().signal, reauthorize: async () => true }
  const list = actions.get('services')(user)
  assert.equal(list.canConfigure, true)
  assert.deepEqual(list.services, [{ id: 'local-mihomo', label: 'Mihomo · 127.0.0.1', manageable: false }])
  assert.doesNotMatch(JSON.stringify(list), /CORDISS_MIHOMO_SECRET|synthetic-controller-token/)
  assert.equal(calls.length, 0)
  assert.equal((await actions.get('status')({ ...user, input: { service: 'local-mihomo' } })).state, 'ready')
  assert.deepEqual(calls, [
    ['http://127.0.0.1:19090', '/version', 'GET', 'Bearer ' + controllerSecret],
    ['http://127.0.0.1:19090', '/proxies', 'GET', 'Bearer ' + controllerSecret],
  ])
  await assert.rejects(actions.get('select')({ ...user, input: { service: 'local-mihomo' } }), { code: 'forbidden', status: 403 })
  assert.equal(calls.length, 2)
  delete process.env[tokenEnv]
  assert.equal((await actions.get('status')({ ...user, input: { service: 'local-mihomo' } })).state, 'ready')
  assert(calls.slice(2).every(call => call[3] === undefined))
})

test('an unavailable owned engine leaves existing controllers and subscription actions mounted', async () => {
  const plugin = createProxyServicesPlugin({
    services: [{ id: 'home', label: 'Home', url: 'https://controller.invalid/' }],
    managedDeployment: { binary: 'invalid-relative-engine' },
    fetcher: async url => Response.json(url.pathname === '/version' ? { version: 'fixture' } : { proxies: {} }),
  })
  const actions = new Map()
  const cleanups = []
  try {
    await plugin.setup({
      effect(factory) { cleanups.push(factory()) },
      route() {},
      pluginState: { read: () => ({}) },
      platformActions: { register(name, _metadata, handler) { actions.set(name, handler) } },
    }, plugin.Config['~standard'].validate().value)
    const principal = { id: 'owner', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read', 'plugins:develop'] }
    const user = { principal, signal: new AbortController().signal, reauthorize: async () => true }
    assert.deepEqual(actions.get('services')(user).services.map(service => service.id), ['cordiss-mihomo', 'home'])
    assert.equal((await actions.get('status')({ ...user, input: { service: 'home' } })).state, 'ready')
    const unavailable = await actions.get('status')({ ...user, input: { service: 'cordiss-mihomo' } })
    assert(['managed_setup_required', 'managed_unsupported'].includes(unavailable.state))
    assert(actions.has('source-save'))
    assert(!actions.has('managed-profile-save'))
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
})

test('standalone plugin projects real controller state and authorizes selector changes through the host', async t => {
  const old = process.env[secretEnv]
  process.env[secretEnv] = controllerSecret
  t.after(() => { if (old === undefined) delete process.env[secretEnv]; else process.env[secretEnv] = old })
  let current = initial
  let revokeOnPreflight = false
  let allowOperator = true
  let allowReader = true, revokeDuringStatus = false
  let changed = 0
  let calls = 0
  const details = () => ({
    name: groupName, type: 'Selector', now: current, all: [initial, nextNode],
    icon: 'http://ignore.invalid/icon', provider: 'private-provider-information',
  })
  const controller = createServer(async (request, response) => {
    calls++
    if (request.headers.authorization !== 'Bearer ' + controllerSecret) return response.writeHead(401).end()
    const path = new URL(request.url, 'http://localhost').pathname
    function json(value) { return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)) }
    if (path === '/control/version' && request.method === 'GET') {
      if (revokeDuringStatus) allowReader = false
      return json({ version: 'v1.19-fixture', meta: true })
    }
    if (path === '/control/proxies' && request.method === 'GET') {
      if (revokeOnPreflight) allowOperator = false
      return json({ proxies: {
        [groupName]: details(),
        Auto: { name: 'Auto', type: 'URLTest', now: initial, all: [initial, nextNode] },
        Hidden: { name: 'Hidden', type: 'Selector', hidden: true, all: [initial] },
        Endpoint: { name: 'Endpoint', type: 'Shadowsocks', server: 'internal-value.invalid' },
      } })
    }
    if (path === '/control/proxies/' + encodeURIComponent(groupName)) {
      if (request.method === 'GET') return json(details())
      if (request.method === 'PUT') {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        current = JSON.parse(Buffer.concat(chunks)).name
        changed++
        return response.writeHead(204).end()
      }
    }
    response.writeHead(404).end()
  })
  controller.listen(0, '127.0.0.1')
  await once(controller, 'listening')
  t.after(() => new Promise(resolve => controller.close(resolve)))

  const host = await createHost()
  t.after(() => host.close())
  const address = await host.listen(0)
  const origin = 'http://127.0.0.1:' + address.port
  host.installActionRoutes({ browserOrigin: origin })
  const rights = ['device:read', 'plugins:develop', 'actions:discover']
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request, credential }) => {
      if (credential === 'api-key') {
        const id = request.headers.authorization === 'Bearer fixture-key' ? 'owner'
          : request.headers.authorization === 'Bearer fixture-other-key' ? 'other'
            : request.headers.authorization === 'Bearer fixture-view-key' ? 'reader' : null
        return id ? { id, kind: 'user',
          permissions: id === 'reader' ? ['device:read', 'actions:discover'] : rights,
          credential: { kind: 'api-key' } } : null
      }
      const account = request.headers.cookie
      if (!['owner', 'reader', 'other'].includes(account)) return null
      return { id: account, kind: 'user', permissions: account === 'reader' ? ['device:read'] : rights, credential: { kind: 'session' } }
    })
    ctx.provide('platformAuthorize', ({ principal, permission }) =>
      principal.permissions.includes(permission) && (permission !== 'plugins:develop' || allowOperator) &&
      (permission !== 'device:read' || allowReader))
  })
  const drop = await mountServerPlugin(host, manifest, backend, {
    grants: manifest.permissions,
    config: { services: [
      { id: 'home', label: 'Home controller', url: 'http://127.0.0.1:' + controller.address().port + '/control',
        managed: true, secretEnv, subjects: ['owner', 'reader'] },
    ], refreshSeconds: 30 },
  })

  async function action(name, input, account = 'owner', options = {}) {
    const response = await fetch(origin + '/v1/actions/proxy-services.' + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: account, ...options },
      body: JSON.stringify({ input }),
    })
    const body = await response.json()
    return { status: response.status, body }
  }

  assert.deepEqual((await action('services', {}, 'other')).body.result.services, [])
  assert.equal((await action('status', { service: 'home' }, 'other')).status, 403)
  assert.equal(calls, 0)
  assert.deepEqual(await action('services', {}), { status: 200, body: { result: {
    refreshSeconds: 30, canConfigure: true, services: [{ id: 'home', label: 'Home controller', manageable: true }],
  } } })
  const read = await action('status', { service: 'home' }, 'reader')
  assert.equal(read.status, 200)
  assert.equal(read.body.result.implementation, 'mihomo')
  assert.equal(read.body.result.version, 'v1.19-fixture')
  assert.deepEqual(read.body.result.groups.map(group => group.name).sort(), ['Auto', groupName].sort())
  assert(read.body.result.groups.every(group => group.switchable === false))
  assert.doesNotMatch(JSON.stringify(read.body), /controller-token|internal-value|private-provider-information|ignore\.invalid/)

  const selection = { service: 'home', group: groupName, node: nextNode, expectedCurrent: initial }
  assert.equal((await action('select', selection, 'reader')).status, 403)
  assert.equal((await action('select', selection, 'owner', { Origin: 'http://untrusted.invalid' })).status, 403)
  assert.equal((await action('select', { ...selection, group: 'Auto' })).status, 400)
  assert.equal((await action('select', { ...selection, node: 'Unlisted' })).status, 400)
  assert.equal((await action('select', { ...selection, expectedCurrent: null })).status, 409)
  assert.equal((await action('select', { ...selection, url: 'https://untrusted.invalid' })).status, 400)
  assert.equal(changed, 0)
  revokeOnPreflight = true
  assert.equal((await action('select', selection)).status, 403)
  assert.equal(changed, 0)
  revokeOnPreflight = false
  allowOperator = true
  assert.deepEqual(await action('select', selection), {
    status: 200, body: { result: { group: groupName, current: nextNode } },
  })
  assert.equal(changed, 1)
  assert.equal((await action('status', { service: 'home' })).body.result.groups.find(group => group.name === groupName).current, nextNode)
  const agent = await action('status', { service: 'home' }, 'owner', { Authorization: 'Bearer fixture-key' })
  assert.equal(agent.status, 200)
  assert.ok(agent.body.result.groups.every(group => group.switchable === false))
  assert.doesNotMatch(JSON.stringify(agent.body), /controller-token|internal-value|private-provider-information|ignore\.invalid/)
  const agentServices = await action('services', {}, 'owner', { Authorization: 'Bearer fixture-key' })
  assert.equal(agentServices.body.result.canConfigure, false)
  assert.equal(agentServices.body.result.services[0].manageable, false)
  assert.equal((await action('status', { service: 'home' }, 'other', { Authorization: 'Bearer fixture-other-key' })).status, 403)
  assert.equal((await action('select', selection, 'owner', { Authorization: 'Bearer fixture-key' })).status, 404)
  const catalog = await (await fetch(origin + '/v1/actions', { headers: { Authorization: 'Bearer fixture-key' } })).json()
  for (const name of ['services', 'status', 'nodes', 'runtime', 'node-view']) {
    assert.ok(catalog.actions.some(entry => entry.id === 'proxy-services.' + name))
  }
  for (const name of ['select', 'logs', 'connections', 'rules']) {
    assert.equal(catalog.actions.some(entry => entry.id === 'proxy-services.' + name), false)
  }
  revokeDuringStatus = true
  assert.equal((await action('status', { service: 'home' }, 'owner', { Authorization: 'Bearer fixture-key' })).status, 403)
  allowReader = true
  revokeDuringStatus = false
  await drop()
  assert.equal((await action('services', {})).status, 404)

  const dropAgentControl = await mountServerPlugin(host, manifest, backend, {
    grants: manifest.permissions,
    config: { services: [
      { id: 'home', label: 'Home controller', url: 'http://127.0.0.1:' + controller.address().port + '/control',
        managed: true, secretEnv, subjects: ['owner', 'reader'] },
    ], refreshSeconds: 30, agentSelectEnabled: true },
  })
  const enabledServices = await action('services', {}, 'owner', { Authorization: 'Bearer fixture-key' })
  assert.equal(enabledServices.body.result.services[0].manageable, true)
  assert.equal(enabledServices.body.result.canConfigure, false)
  const enabledCatalog = await (await fetch(origin + '/v1/actions', { headers: { Authorization: 'Bearer fixture-key' } })).json()
  assert.ok(enabledCatalog.actions.some(entry => entry.id === 'proxy-services.select'))
  assert.equal((await action('select', { ...selection, expectedCurrent: nextNode, node: initial },
    'reader', { Authorization: 'Bearer fixture-view-key' })).status, 403)
  assert.equal((await action('select', { ...selection, expectedCurrent: initial, node: initial },
    'owner', { Authorization: 'Bearer fixture-key' })).status, 409)
  revokeOnPreflight = true
  assert.equal((await action('select', { ...selection, expectedCurrent: nextNode, node: initial },
    'owner', { Authorization: 'Bearer fixture-key' })).status, 403)
  assert.equal(changed, 1)
  revokeOnPreflight = false
  allowOperator = true
  assert.deepEqual(await action('select', { ...selection, expectedCurrent: nextNode, node: initial },
    'owner', { Authorization: 'Bearer fixture-key' }), {
    status: 200, body: { result: { group: groupName, current: initial } },
  })
  assert.equal(changed, 2)
  assert.equal((await action('runtime-setting', {}, 'owner', { Authorization: 'Bearer fixture-key' })).status, 404)
  await dropAgentControl()
})
