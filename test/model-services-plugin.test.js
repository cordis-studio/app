import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import backend from '../plugins/model-services/backend.mjs'
import { normalizeModelServiceConfig } from '../plugins/model-services/server.js'

const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
const grants = ['device:read']

test('normalizes model service configuration and keeps local controls separate from host sources', () => {
  const source = { id: 'home', label: 'Home server', provider: 'openai-compatible', url: 'https://example.invalid/proxy/' }
  const settings = normalizeModelServiceConfig({ localEnabled: true, localPort: 19111, services: [source] })
  assert.equal(settings.localPort, 19111)
  assert.equal(settings.services[0].url, 'https://example.invalid/proxy/v1/')
  for (const value of ['http://user@example.invalid/', 'file:///tmp/', 'http://example.invalid/?x=1', 'http://example.invalid/%2fnext']) {
    assert.throws(() => normalizeModelServiceConfig({ services: [{ ...source, url: value }] }), /Invalid model service/)
  }
  assert.throws(() => normalizeModelServiceConfig({ localPort: 0 }), /Invalid local model service/)
  assert.throws(() => normalizeModelServiceConfig({ services: [{ ...source, id: 'local' }] }), /Invalid model service identity/)
  assert.throws(() => normalizeModelServiceConfig({ services: [{ ...source, url: 'http://example.invalid/', tokenEnv: 'TOKEN' }] }),
    /Bearer credentials require HTTPS/)
})

test('installed model service routes enforce grants, read both providers, and project only safe metadata', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-service-'))
  const createCredentials = username => ({ username, password: randomBytes(24).toString('base64url') })
  const administrator = createCredentials('model-service-fixture')
  const reader = createCredentials('model-service-reader')
  const unauthorized = createCredentials('model-service-unauthorized')
  const auth = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  const user = await auth.bootstrapAdministrator({ ...administrator, permissions: administratorPermissions })
  try {
    const { principal } = await auth.login(administrator)
    const allowed = await auth.createGroup(principal, { name: 'Model readers', permissions: grants })
    await auth.createSubject(principal, { ...reader, kind: 'user', groupIds: [allowed.id] })
    await auth.createSubject(principal, { ...unauthorized, kind: 'user', groupIds: [] })
    auth.logout(principal)
  } finally { auth.close() }

  const tokenName = 'CORDISS_MODEL_SERVICE_FIXTURE_TOKEN'
  const token = randomBytes(24).toString('base64url')
  process.env[tokenName] = token
  const requests = []
  const service = createServer(async (request, response) => {
    requests.push([request.method, request.url])
    let payload
    if (request.url === '/ollama/api/tags') {
      if (request.headers.authorization !== 'Bearer ' + token) return response.writeHead(401).end()
      payload = { models: [
        { model: 'sample:7b', size: 1073741824, modified_at: '2026-11-18T00:00:00Z',
          details: { family: 'sample', parameter_size: '7B', quantization_level: 'Q4_K_M' }, digest: 'do-not-project' },
        { name: 'embedding:latest', size: 682 },
      ] }
    } else if (request.url === '/ollama/api/ps') {
      payload = { models: [{ model: 'sample:7b', context_length: 4096, size_vram: 1000000 }] }
    } else if (request.url === '/ollama/api/version') {
      payload = { version: '0.24.0' }
    } else if (request.url === '/ollama/api/show' && request.method === 'POST') {
      const records = []
      for await (const chunk of request) records.push(chunk)
      assert.deepEqual(JSON.parse(Buffer.concat(records)), { model: 'sample:7b' })
      payload = { capabilities: ['completion', 'tools', 'tools'], template: 'do-not-project', modelfile: 'do-not-project' }
    } else if (request.url === '/compat/v1/models') {
      payload = { data: [{ id: 'fixture-model', owned_by: 'Fixture', permission: ['do-not-project'] }] }
    } else if (request.url === '/bad/api/tags') {
      return response.writeHead(302, { Location: '/should-not-follow' }).end()
    } else return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  let app
  t.after(async () => {
    try {
      await app?.close()
      await new Promise(resolve => { service.close(resolve); service.closeAllConnections() })
    } finally {
      delete process.env[tokenName]
      await rm(directory, { recursive: true, force: true })
    }
  })
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  const remote = 'http://127.0.0.1:' + service.address().port
  const dispose = await mountServerPlugin(app.host, manifest, backend, { grants, credentials: 1, config: { services: [
    { id: 'home', label: 'Home', provider: 'ollama', url: remote + '/ollama', subjects: [user.id], tokenEnv: tokenName },
    { id: 'compatible', label: 'Compatible', provider: 'openai-compatible', url: remote + '/compat/v1' },
    { id: 'bad', label: 'Offline', provider: 'ollama', url: remote + '/bad' },
  ] } })
  const origin = 'http://127.0.0.1:' + app.address.port
  const base = origin + '/v1/plugins/model-services/'
  assert.equal((await fetch(base + 'services')).status, 401)

  async function signIn(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
    })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    const cookie = response.headers.get('set-cookie').split(';')[0]
    return path => fetch(base + path, { headers: { Cookie: cookie } })
  }

  const admin = await signIn(administrator)
  const other = await signIn(reader)
  const noPermission = await signIn(unauthorized)
  assert.equal((await noPermission('services')).status, 403)
  const serviceList = await (await admin('services')).json()
  assert.equal(serviceList.canConfigure, true)
  assert.deepEqual(serviceList.services.map(({ id }) => id), ['home', 'compatible', 'bad'])
  assert.doesNotMatch(JSON.stringify(serviceList), /127\.0\.0\.1|tokenEnv|subjects/)
  const anotherList = await (await other('services')).json()
  assert.equal(anotherList.canConfigure, false)
  assert.deepEqual(anotherList.services.map(({ id }) => id), ['compatible', 'bad'])
  assert.deepEqual(await (await other('inventory?service=home')).json(), { error: 'not_found' })
  assert.deepEqual(await (await admin('inventory?service=home&service=home')).json(), { error: 'invalid_input' })
  assert.deepEqual(requests, [])

  const modelResponse = await admin('inventory?service=home')
  assert.match(modelResponse.headers.get('cache-control'), /no-store/)
  const inventory = await modelResponse.json()
  assert.equal(inventory.version, '0.24.0')
  assert.equal(inventory.runtimeAvailable, true)
  assert.equal(inventory.models[0].id, 'sample:7b')
  assert.equal(inventory.models[0].runtime.contextLength, 4096)
  assert.equal(inventory.models[1].runtime, null)
  assert.doesNotMatch(JSON.stringify(inventory), /do-not-project/)
  assert.deepEqual(await (await admin('details?service=home&model=unrecognized')).json(), { error: 'not_found' })
  assert.equal(requests.filter(([, path]) => path.endsWith('/show')).length, 0)
  const detail = await (await admin('details?service=home&model=sample%3A7b')).json()
  assert.deepEqual(detail.capabilities, ['completion', 'tools'])
  assert.doesNotMatch(JSON.stringify(detail), /do-not-project/)
  const compatible = await (await other('inventory?service=compatible')).json()
  assert.deepEqual(compatible.models.map(({ id, owner }) => [id, owner]), [['fixture-model', 'Fixture']])
  assert.equal(compatible.runtimeAvailable, false)
  assert.doesNotMatch(JSON.stringify(compatible), /do-not-project/)
  assert.deepEqual(await (await admin('inventory?service=bad')).json(), { error: 'unreachable' })
  assert.ok(!requests.some(([, path]) => path === '/should-not-follow'))
  await dispose()
  assert.equal((await admin('services')).status, 404)
})
