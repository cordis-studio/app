import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import identity, { openIdentityStore } from '@personal-platform/identity-plugin'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createHost, httpResponse } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'
import proxy from '../plugins/proxy-services/server.js'

const manifest = JSON.parse(await readFile(new URL('../plugins/proxy-services/cordiss.plugin.json', import.meta.url), 'utf8'))

test('an owner must opt in before an authorized API key can switch a managed proxy node', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-agent-'))
  const databasePath = join(directory, 'identity.sqlite')
  const credentials = { username: 'fixture-owner', password: 'synthetic proxy password' }
  const manager = openIdentityStore({ databasePath })
  const permissions = ['actions:discover', 'device:read', 'plugins:develop']
  const account = await manager.bootstrapAdministrator({ ...credentials, permissions })
  const session = await manager.login(credentials)
  const key = manager.createKey(session.principal, { name: 'agent-manager', permissions })
  const reader = manager.createKey(session.principal,
    { name: 'agent-reader', permissions: ['actions:discover', 'device:read'] })
  const state = await openPluginState(directory)
  let current = 'node-a', changes = 0, revokeOnRead = false, disableOnRead = false
  const controllerSecret = 'synthetic-controller-secret'
  const envName = 'CORDISS_TEST_AGENT_SELECT_SECRET'
  const previous = process.env[envName]
  process.env[envName] = controllerSecret
  const controller = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + controllerSecret) return res.writeHead(401).end()
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    if (req.url === '/version') return json({ version: 'fixture', meta: true })
    if (req.url === '/proxies' && req.method === 'GET') {
      if (revokeOnRead) { revokeOnRead = false; manager.revokeKey(session.principal, { id: key.key.id }) }
      if (disableOnRead) {
        disableOnRead = false
        state.forPlugin('proxy-services').update(root => { root.agentProxySelection = false })
      }
      return json({ proxies: { SELECT: { name: 'SELECT', type: 'Selector', now: current, all: ['node-a', 'node-b'] } } })
    }
    if (req.url === '/proxies/SELECT' && req.method === 'PUT') {
      let body = ''
      for await (const chunk of req) body += chunk
      current = JSON.parse(body).name
      changes++
      return res.writeHead(204).end()
    }
    if (req.url === '/proxies/SELECT' && req.method === 'GET') {
      return json({ name: 'SELECT', type: 'Selector', now: current, all: ['node-a', 'node-b'] })
    }
    return res.writeHead(404).end()
  })
  controller.listen(0, '127.0.0.1')
  await once(controller, 'listening')
  const host = await createHost({ pluginState: state })
  let drop
  t.after(async () => {
    await drop?.()
    await host.close()
    state.close()
    manager.close()
    controller.closeAllConnections()
    await new Promise(resolve => controller.close(resolve))
    if (previous === undefined) delete process.env[envName]
    else process.env[envName] = previous
    await rm(directory, { recursive: true, force: true })
  })
  const { port } = await host.listen(0), origin = 'http://127.0.0.1:' + port
  host.installActionRoutes({ browserOrigin: origin })
  await host.mountPlugin('identity', identity, { origin, databasePath, respond: httpResponse })
  const config = { refreshSeconds: 30, services: [{ id: 'fixture', label: 'Fixture',
    url: 'http://127.0.0.1:' + controller.address().port, managed: true, secretEnv: envName,
    subjects: [account.id] }] }
  async function install() {
    return mountServerPlugin(host, manifest, proxy, { grants: manifest.permissions,
      config })
  }
  const select = (token, expectedCurrent, node) => fetch(origin + '/v1/actions/proxy-services.select', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: { service: 'fixture', group: 'SELECT', node, expectedCurrent } }),
  })
  const owner = (name, input = {}) => fetch(origin + '/v1/actions/proxy-services.' + name, {
    method: 'POST', headers: { Cookie: 'cordiss-session=' + session.token, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
  })
  drop = await install()
  assert.equal((await select(key.token, 'node-a', 'node-b')).status, 403)
  assert.equal(changes, 0)
  const setting = await (await owner('agent-selection')).json()
  assert.deepEqual(setting.result, { enabled: false, persistent: true })
  assert.equal((await fetch(origin + '/v1/actions/proxy-services.agent-selection-set', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: { expected: false, enabled: true } }),
  })).status, 404)
  assert.equal((await owner('agent-selection-set', { expected: false, enabled: true })).status, 200)
  assert.equal(state.forPlugin('proxy-services').read().agentProxySelection, true)
  await drop(); drop = await install()
  assert.equal((await (await owner('agent-selection')).json()).result.enabled, true)
  assert.equal((await select(reader.token, 'node-a', 'node-b')).status, 403)
  assert.equal((await select(key.token, 'wrong', 'node-b')).status, 409)
  assert.equal((await select(key.token, 'node-a', 'node-b')).status, 200)
  assert.equal(current, 'node-b')
  assert.equal(changes, 1)
  disableOnRead = true
  assert.equal((await select(key.token, 'node-b', 'node-a')).status, 403)
  assert.equal(current, 'node-b')
  assert.equal((await owner('agent-selection-set', { expected: false, enabled: true })).status, 200)
  revokeOnRead = true
  assert.equal((await select(key.token, 'node-b', 'node-a')).status, 403)
  assert.equal(current, 'node-b')
  assert.equal(changes, 1)
  assert.equal((await select(key.token, 'node-b', 'node-a')).status, 401)
})
