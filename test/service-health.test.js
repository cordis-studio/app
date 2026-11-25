import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { normalizeHealthConfig, registerServiceHealth, sampleService } from '../plugins/service-health/backend.mjs'

test('service checks are opt-in and separate credentials from the configured address', () => {
  const initial = normalizeHealthConfig()
  assert.deepEqual(initial.targets, [])
  assert.equal(normalizeHealthConfig({ localEnabled: true, localPort: 9090, localPath: '/health' }).targets[0].url,
    'http://127.0.0.1:9090/health')
  assert.throws(() => normalizeHealthConfig({ localPath: '//elsewhere' }))
  assert.throws(() => normalizeHealthConfig({ localPath: '/../secrets' }))
  for (const url of ['http://remote.invalid/health', 'https://username:secret@service.invalid/', 'https://service.invalid/?token=abc']) {
    assert.throws(() => normalizeHealthConfig({ services: [{ id: 'service', label: 'Service', url }] }))
  }
})

test('read real HTTP health responses and never follow the redirect target', async t => {
  const seen = []
  const server = createServer((request, response) => {
    seen.push(request.url)
    assert.equal(request.method, 'GET')
    if (request.url === '/health') response.writeHead(204).end()
    else if (request.url === '/restricted') {
      assert.equal(request.headers.authorization, 'Bearer fixture-token')
      response.writeHead(401).end('Private response body')
    } else response.writeHead(302, { Location: '/must-not-be-read' }).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const root = 'http://127.0.0.1:' + server.address().port
  const signal = new AbortController().signal
  const target = { id: 'fixture', label: 'Fixture' }
  const ready = await sampleService({ ...target, url: root + '/health' }, signal)
  assert.equal(ready.status, 'healthy')
  assert.equal(ready.httpStatus, 204)
  assert.ok(ready.latencyMs >= 0)
  assert.equal((await sampleService({ ...target, url: root + '/redirect' }, signal)).status, 'redirect')
  const restricted = await sampleService({ ...target, url: root + '/restricted', tokenEnv: 'SERVICE_TOKEN' }, signal, fetch,
    { SERVICE_TOKEN: 'fixture-token' })
  assert.equal(restricted.status, 'restricted')
  assert.doesNotMatch(JSON.stringify(restricted), /fixture-token|Private response|127\.0\.0\.1/)
  const missing = await sampleService({ ...target, url: root + '/restricted', tokenEnv: 'SERVICE_TOKEN' }, signal, fetch, {})
  assert.equal(missing.status, 'credentials')
  assert.deepEqual(seen, ['/health', '/redirect', '/restricted'])
})

test('authorized account samples are filtered before starting requests and concurrent checks share the result', async () => {
  const config = normalizeHealthConfig({
    services: [{ id: 'own', label: 'Mine', url: 'https://one.invalid/health', subjects: ['alice'] },
      { id: 'other', label: 'Private', url: 'https://other.invalid/health', subjects: ['bob'] }],
  })
  let read
  let cleanup
  const checked = []
  registerServiceHealth({
    route(name, access, handler) {
      assert.equal(name, 'status')
      assert.equal(access.permission, 'device:read')
      read = handler
    },
    effect(prepare) { cleanup = prepare() },
  }, config, async target => { checked.push(target.id); return { id: target.id } })
  const principal = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read'] }
  const request = { url: '/status?refresh=1' }
  const results = await Promise.all([read(request, { principal }), read(request, { principal })])
  assert.deepEqual(results, [{ services: [{ id: 'own' }], intervalSeconds: 30, canConfigure: false },
    { services: [{ id: 'own' }], intervalSeconds: 30, canConfigure: false }])
  assert.deepEqual(checked, ['own'])
  assert.deepEqual((await read(request, {
    principal: { ...principal, credential: { kind: 'api-key' } },
  })).services, [])
  cleanup()
})
