import assert from 'node:assert/strict'
import test from 'node:test'
import example from '@personal-platform/example-plugin'
import { createHost } from '../src/host.js'

async function startHost(t) {
  const host = await createHost()
  t.after(() => host.close())
  const { address, port } = await host.listen(0)
  assert.equal(address, '127.0.0.1')
  return { host, request: (path, options) => fetch(`http://${address}:${port}${path}`, options) }
}

test('audit hook failures do not affect an authenticated response', async t => {
  const { host, request } = await startHost(t)
  let failAtStart = true
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => ({ id: 'fixture', kind: 'user', credential: { kind: 'api-key' } }))
    ctx.provide('platformAuthorize', () => true)
    ctx.provide('platformBeginKeyUsage', () => {
      if (failAtStart) throw new Error('private audit error')
      return () => { throw new Error('private audit completion error') }
    })
  })
  await host.mountPlugin('audit-test', {
    inject: ['platformRoutes'],
    apply(ctx) { ctx.platformRoutes.register('read', { permission: 'audit:read' }, () => ({ ok: true })) },
  })
  for (const failure of [true, false]) {
    failAtStart = failure
    const response = await request('/v1/plugins/audit-test/read', { headers: { Authorization: 'Bearer fixture' } })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  }
})

test('starts on loopback and removes and restores routes when reloading a plugin', async t => {
  const { host, request } = await startHost(t)
  const health = await request('/v1/status')
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { status: 'ok' })

  const path = '/v1/plugins/example/hello'
  assert.equal((await request(path)).status, 404)
  const dispose = await host.mountPlugin('example', example)
  const first = await request(path)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { message: 'Hello from Cordis' })
  await assert.rejects(host.mountPlugin('example', example), /already mounted/)

  const wrongMethod = await request(path, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET')
  await Promise.all([dispose(), dispose()])
  assert.equal((await request(path)).status, 404)

  await host.mountPlugin('example', example, { message: '  本机已就绪  ' })
  const restored = await request(path)
  assert.equal(restored.status, 200)
  assert.deepEqual(await restored.json(), { message: '本机已就绪' })
})

test('rejects invalid configuration or missing services and lets a corrected load retry', async t => {
  const { host, request } = await startHost(t)
  const path = '/v1/plugins/example/hello'

  await assert.rejects(host.mountPlugin('example', example, { message: ' ' }), /Message must contain/)
  const missing = {
    inject: ['missingService'],
    apply() { assert.fail('plugin must wait for its required dependency') },
  }
  await assert.rejects(host.mountPlugin('example', missing), /not active/)
  assert.equal((await request(path)).status, 404)

  await host.mountPlugin('example', example)
  assert.equal((await request(path)).status, 200)
})

test('rejects namespace escape or duplicate routes and rolls back a partial load', async t => {
  const { host, request } = await startHost(t)
  const route = { public: true }
  const handler = () => ({ ok: true })

  function registerRoutes(ctx, path) {
    ctx.platformRoutes.register('hello', route, handler)
    ctx.platformRoutes.register(path, route, handler)
  }
  registerRoutes.inject = ['platformRoutes']

  await assert.rejects(host.mountPlugin('example', registerRoutes, '../other'), /relative path/)
  await assert.rejects(host.mountPlugin('example', registerRoutes, 'hello'), /already registered/)
  assert.equal((await request('/v1/plugins/example/hello')).status, 404)
  assert.equal((await request('/v1/status')).status, 200)
  await host.mountPlugin('example', example)
  assert.equal((await request('/v1/plugins/example/hello')).status, 200)
})

test('hides routes until an asynchronous plugin load succeeds', async t => {
  const { host, request } = await startHost(t)
  const registering = Promise.withResolvers()
  const activation = Promise.withResolvers()
  const loading = host.mountPlugin('example', {
    inject: ['platformRoutes'],
    async apply(ctx) {
      ctx.platformRoutes.register('hello', { public: true }, () => ({ ok: true }))
      registering.resolve()
      await activation.promise
    },
  })
  const path = '/v1/plugins/example/hello'
  await registering.promise
  try {
    assert.equal((await request(path)).status, 404)
  } finally {
    activation.resolve()
    await loading
  }
  assert.equal((await request(path)).status, 200)
})

test('checks authorization on every request before invoking the protected handler', async t => {
  const { host, request } = await startHost(t)
  let handled = 0
  await host.mountPlugin('guarded', {
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('read', { permission: 'guarded:read' }, () => {
        handled += 1
        return { ok: true }
      })
    },
  })
  const path = '/v1/plugins/guarded/read'
  assert.equal((await request(path)).status, 503)

  const provider = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => ({ id: 'tester', kind: 'user' }))
    ctx.provide('platformAuthorize', ({ request: current, permission }) => {
      assert.equal(permission, 'guarded:read')
      if (current.headers['x-test-auth'] === 'error') throw new Error('authorizer failed')
      return current.headers['x-test-auth'] === 'allow'
    })
  })
  assert.equal((await request(path)).status, 403)
  assert.equal((await request(path, { headers: { 'X-Test-Auth': 'error' } })).status, 503)
  assert.equal(handled, 0)

  assert.equal((await request(path, { headers: { 'X-Test-Auth': 'allow' } })).status, 200)
  await provider.dispose()
  assert.equal((await request(path, { headers: { 'X-Test-Auth': 'allow' } })).status, 503)
  assert.equal(handled, 1)
})
