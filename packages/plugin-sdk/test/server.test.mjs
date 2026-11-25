import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context, FiberState, Service } from 'cordis'
import { SDK_VERSION } from '../sdk/manifest.mjs'
import { defineServerPlugin, mountServerPlugin } from '../server/runtime.mjs'

const owner = Symbol('test plugin owner')
const manifest = (id, fields = {}) => ({
  id, version: '0.1.0', sdkVersion: SDK_VERSION,
  entries: { backend: 'dist/backend.mjs' }, ...fields,
})
const publicRoute = { public: true }

async function createHostFixture(t, { actions: supportsActions = false } = {}) {
  const context = new Context()
  t.after(() => context.fiber.dispose())
  const routes = new Map()
  const actions = new Map()
  const fibers = new Map()

  function register(ctx, table, key, value) {
    ctx.effect(() => {
      if (table.has(key)) throw new Error(`Duplicate registration: ${key}`)
      table.set(key, { value, fiber: ctx.fiber })
      return () => { table.delete(key) }
    })
  }

  class PlatformRoutes extends Service {
    constructor(ctx) { super(ctx, 'platformRoutes') }
    register(path, access, handler) {
      register(this.ctx, routes, `/v1/plugins/${this.ctx[owner]}/${path}`, { access, handler })
    }
  }
  await context.use(PlatformRoutes)

  if (supportsActions) {
    class PlatformActions extends Service {
      constructor(ctx) { super(ctx, 'platformActions') }
      register(name, registration, handler) {
        register(this.ctx, actions, `${this.ctx[owner]}.${name}`, { registration, handler })
      }
    }
    await context.use(PlatformActions)
  }

  function getActive(table, key) {
    const entry = table.get(key)
    return entry?.fiber.state === FiberState.ACTIVE ? entry.value : undefined
  }

  async function mountPlugin(id, plugin, config) {
    if (fibers.has(id)) throw new Error(`Plugin already mounted: ${id}`)
    const fiber = context.extend({ [owner]: id }).use(plugin, config)
    fibers.set(id, fiber)
    async function stop() {
      try {
        await fiber.dispose()
      } finally {
        if (fibers.get(id) === fiber) fibers.delete(id)
      }
    }
    try {
      await fiber
      if (fiber.state !== FiberState.ACTIVE) throw new Error(`Plugin is not active: ${id}`)
      return stop
    } catch (error) {
      await stop()
      throw error
    }
  }

  return {
    context, mountPlugin, fibers,
    route: path => getActive(routes, path),
    action: name => getActive(actions, name),
  }
}

test('validates backend identity, SDK grants, and Cordis config before plugin setup', async t => {
  const host = await createHostFixture(t)
  const data = manifest('example', { permissions: ['example:read'] })
  let observedConfig
  const plugin = defineServerPlugin({
    id: 'example',
    Config: {
      '~standard': {
        vendor: 'test', version: 1,
        validate(value) {
          return typeof value?.greeting === 'string'
            ? { value: { greeting: value.greeting.trim() } }
            : { issues: [{ message: 'Expected greeting' }] }
        },
      },
    },
    setup(scope, config) {
      observedConfig = config
      scope.route('protected', { permission: 'example:read' }, () => config)
    },
  })
  await assert.rejects(mountServerPlugin(host, manifest('other'), plugin), /does not match/)
  await assert.rejects(mountServerPlugin(host, {
    ...data, entries: { browser: 'dist/browser.mjs' },
  }, plugin), /does not match/)
  await assert.rejects(mountServerPlugin(host, data, plugin), /missing host grant: example:read/)
  const grants = ['example:read']
  await assert.rejects(mountServerPlugin(host, data, plugin, { grants: 'example:read' }), /must be a collection/)
  await assert.rejects(mountServerPlugin(host, data, plugin, { grants }), /Expected greeting/)
  assert.equal(observedConfig, undefined)
  const stop = await mountServerPlugin(host, data, plugin, { grants, config: { greeting: ' hello ' } })
  const path = '/v1/plugins/example/protected'
  assert.deepEqual(host.route(path).access, { permission: 'example:read' })
  assert.deepEqual(host.route(path).handler(), { greeting: 'hello' })
  await stop()
  assert.equal(host.route(path), undefined)
})

test('rejects namespace escape, duplicate registrations and undeclared grants, then allows retry', async t => {
  const host = await createHostFixture(t)
  const data = manifest('example')
  const path = '/v1/plugins/example/hello'
  let cleanups = 0
  const plugin = defineServerPlugin({
    id: 'example',
    setup(scope, extra) {
      scope.effect(() => () => { cleanups += 1 })
      scope.route('hello', publicRoute, () => 'hello')
      if (extra) scope.route(extra.path, extra.access, () => 'test')
    },
  })

  for (const invalid of ['../other', 'one/%2e%2e/other', '/v1/status', 'hello\n']) {
    await assert.rejects(mountServerPlugin(host, data, plugin, {
      config: { path: invalid, access: publicRoute },
    }), /relative path/)
    assert.equal(host.route(path), undefined)
  }
  await assert.rejects(mountServerPlugin(host, data, plugin, {
    config: { path: 'hello', access: publicRoute },
  }), /Duplicate registration/)
  await assert.rejects(mountServerPlugin(host, data, plugin, {
    config: { path: 'guarded', access: { permission: 'other:read' } },
    grants: ['other:read'],
  }), /outside the plugin manifest grants/)
  assert.equal(host.route(path), undefined)
  assert.equal(cleanups, 6)

  const stop = await mountServerPlugin(host, data, plugin)
  await assert.rejects(mountServerPlugin(host, data, plugin), /already mounted/)
  assert.equal(host.route(path).handler(), 'hello')
  await stop()
  assert.equal(cleanups, 7)
})

test('awaits asynchronous setup, closes registration and awaits both effect and setup cleanup', async t => {
  const host = await createHostFixture(t)
  const available = Promise.withResolvers()
  const registered = Promise.withResolvers()
  const cleanups = []
  let savedScope
  const plugin = defineServerPlugin({
    id: 'async',
    async setup(scope) {
      savedScope = scope
      scope.route('hello', publicRoute, () => true)
      scope.effect(() => async () => { cleanups.push('effect') })
      registered.resolve()
      await available.promise
      return () => { cleanups.push('setup') }
    },
  })
  const mounting = mountServerPlugin(host, manifest('async'), plugin)
  await registered.promise
  try {
    assert.equal(host.route('/v1/plugins/async/hello'), undefined)
  } finally {
    available.resolve()
  }
  const stop = await mounting
  assert.equal(host.route('/v1/plugins/async/hello').handler(), true)
  assert.throws(() => savedScope.route('late', publicRoute, () => true), /setup has ended/)
  await stop()
  assert.deepEqual(cleanups.sort(), ['effect', 'setup'])
})

test('versioned Cordis services enforce publication and suspend and reload dependent plugins', async t => {
  const host = await createHostFixture(t)
  const providerManifest = manifest('provider', { provides: { catalog: '1.0.0' } })
  const consumerManifest = manifest('consumer', { requires: { catalog: '1.0.0' } })
  const consumerPath = '/v1/plugins/consumer/catalog'
  let setupRuns = 0
  let consumerCleanups = 0
  const provider = defineServerPlugin({
    id: 'provider',
    setup(scope, label) { scope.provide('catalog', { label }) },
  })
  const consumer = defineServerPlugin({
    id: 'consumer',
    setup(scope) {
      const catalog = scope.service('catalog')
      scope.route('catalog', publicRoute, () => catalog.label)
      setupRuns += 1
      return () => { consumerCleanups += 1 }
    },
  })

  await assert.rejects(mountServerPlugin(host, consumerManifest, consumer), /requires service catalog@1\.0\.0/)
  const wrongVersion = await mountServerPlugin(host, {
    ...providerManifest, provides: { catalog: '2.0.0' },
  }, provider, { config: 'different' })
  await assert.rejects(mountServerPlugin(host, consumerManifest, consumer), /requires service catalog@1\.0\.0/)
  await wrongVersion()
  let failedCleanup = false
  await assert.rejects(mountServerPlugin(host, providerManifest, {
    id: 'provider', setup() { return () => { failedCleanup = true } },
  }), /did not publish declared services: catalog/)
  assert.equal(failedCleanup, true)

  const stopProvider = await mountServerPlugin(host, providerManifest, provider, { config: 'first' })
  const stopConsumer = await mountServerPlugin(host, consumerManifest, consumer)
  assert.equal(host.route(consumerPath).handler(), 'first')
  await assert.rejects(mountServerPlugin(host, manifest('second-provider', { provides: { catalog: '1.0.0' } }), {
    id: 'second-provider', setup(scope) { scope.provide('catalog', {}) },
  }), /service .* has been registered/)
  assert.equal(host.route(consumerPath).handler(), 'first')
  await stopProvider()
  assert.equal(host.route(consumerPath), undefined)
  assert.equal(consumerCleanups, 1)
  await mountServerPlugin(host, providerManifest, provider, { config: 'second' })
  await host.fibers.get('consumer')
  assert.equal(setupRuns, 2)
  assert.equal(host.route(consumerPath).handler(), 'second')
  await stopConsumer()
  assert.equal(consumerCleanups, 2)
})

test('restricts action registration to opt-in plugins and declared grants and preserves exposure metadata', async t => {
  const registration = {
    permission: 'example:read', title: 'Read', description: 'Read a test record',
    inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, readOnly: true,
  }
  const exposedRegistration = { ...registration, exposeToAi: true }
  const data = manifest('example', { permissions: ['example:read'] })
  const grants = ['example:read']
  const plugin = defineServerPlugin({
    id: 'example', actions: true,
    setup(ctx, config) {
      ctx.platformActions.register('read', exposedRegistration, ({ input, principal }) => ({ input, actor: principal.id }))
      ctx.platformActions.register('internal', registration, () => ({}))
      if (config?.extra) ctx.platformActions.register('private', { ...registration, permission: 'other:read' }, () => ({}))
    },
  })

  const withoutActions = await createHostFixture(t)
  await assert.rejects(mountServerPlugin(withoutActions, data, plugin, { grants }), /requires platformActions/)
  const host = await createHostFixture(t, { actions: true })
  const id = 'example.read'
  await assert.rejects(mountServerPlugin(host, data, plugin, {
    grants: [...grants, 'other:read'], config: { extra: true },
  }), /action permission is outside the plugin manifest grants/)
  assert.equal(host.action(id), undefined)

  const stop = await mountServerPlugin(host, data, plugin, { grants })
  const action = host.action(id)
  assert.deepEqual(action.registration, exposedRegistration)
  assert.equal(host.action('example.internal').registration.exposeToAi, false)
  const principal = { id: 'test-user', kind: 'user', permissions: grants }
  assert.deepEqual(action.handler({ input: { depth: 2 }, principal }), {
    input: { depth: 2 }, actor: 'test-user',
  })
  await stop()
  assert.equal(host.action(id), undefined)
  assert.equal(host.action('example.internal'), undefined)
})

test('mounts scoped GET and protected JSON routes against CordisS and removes them via stop', {
  skip: !process.env.CORDISS_TEST_HOST_MODULE && 'Set CORDISS_TEST_HOST_MODULE to an existing CordisS src/host.js',
}, async t => {
  const { createHost } = await import(pathToFileURL(process.env.CORDISS_TEST_HOST_MODULE))
  const host = await createHost()
  t.after(() => host.close())
  const { address, port } = await host.listen(0)
  const prefix = `http://${address}:${port}/v1/plugins/sdk-test`
  const permission = 'sdk-test:write'
  const data = manifest('sdk-test', { permissions: [permission] })
  let allowWrite = true
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => {
      const id = request.headers['x-fixture-caller']
      return id ? { id, kind: 'user', permissions: id === 'writer' && allowWrite ? [permission] : [] } : null
    })
    ctx.provide('platformAuthorize', access => {
      assert.equal(access.pluginId, 'sdk-test')
      assert.equal(access.permission, permission)
      return access.principal.permissions.includes(access.permission)
    })
  })

  let reauthorize
  const plugin = defineServerPlugin({
    id: 'sdk-test',
    setup(ctx) {
      ctx.route('hello', publicRoute, () => ({ ok: true }))
      ctx.route('items/:itemId', { permission, method: 'POST', body: 'json' }, (_request, scope) => {
        reauthorize = scope.reauthorize
        return { actor: scope.principal.id, item: scope.params.itemId, value: scope.input.value }
      })
    },
  })
  const stop = await mountServerPlugin(host, data, plugin, { grants: [permission] })
  const response = await fetch(`${prefix}/hello`)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })

  const itemUrl = `${prefix}/items/record-1`
  const post = id => fetch(itemUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(id && { 'X-Fixture-Caller': id }) },
    body: JSON.stringify({ value: 17, principal: { id: 'impersonated' } }),
  })
  assert.equal((await fetch(itemUrl)).status, 405)
  assert.equal((await post()).status, 401)
  assert.equal((await post('reader')).status, 403)
  const write = await post('writer')
  assert.equal(write.status, 200)
  assert.deepEqual(await write.json(), { actor: 'writer', item: 'record-1', value: 17 })
  assert.equal(await reauthorize(), true)
  allowWrite = false
  assert.equal(await reauthorize(), false)
  await stop()
  assert.equal((await fetch(`${prefix}/hello`)).status, 404)
  assert.equal((await post('writer')).status, 404)
})

test('runs an SDK action through the host action protocol and revokes it on stop', {
  skip: !process.env.CORDISS_TEST_ACTION_HOST_MODULE && 'Set CORDISS_TEST_ACTION_HOST_MODULE to the action-enabled host',
}, async t => {
  const { createHost } = await import(pathToFileURL(process.env.CORDISS_TEST_ACTION_HOST_MODULE))
  const host = await createHost()
  t.after(() => host.close())
  const stopActionRoutes = host.installActionRoutes?.()
  if (stopActionRoutes) t.after(stopActionRoutes)
  const { address, port } = await host.listen(0)
  const actionUrl = `http://${address}:${port}/v1/actions/sdk-action.count`
  const permission = 'sdk-action:read'
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => {
      const writer = request.headers.authorization === 'Bearer fixture-allowed'
      return { id: 'fixture-caller', kind: 'service', credential: { kind: 'api-key' }, permissions: writer ? [permission] : [] }
    })
    ctx.provide('platformAuthorize', access => access.principal.permissions.includes(access.permission))
  })
  const plugin = defineServerPlugin({
    id: 'sdk-action', actions: true,
    setup(ctx) {
      ctx.platformActions.register('count', {
        exposeToAi: true, permission, title: 'Read count', description: 'Read a fixture count', readOnly: true,
        inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { actor: { type: 'string' }, count: { type: 'integer' } }, required: ['actor', 'count'], additionalProperties: false },
      }, ({ input, principal }) => ({ actor: principal.id, count: input.count }))
    },
  })
  const stop = await mountServerPlugin(host, manifest('sdk-action', { permissions: [permission] }), plugin, { grants: [permission] })
  const post = (token, input) => fetch(actionUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ input }),
  })
  assert.equal((await post('fixture-denied', { count: 17 })).status, 403)
  assert.equal((await post('fixture-allowed', { count: 'wrong' })).status, 400)
  const result = await post('fixture-allowed', { count: 17 })
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { result: { actor: 'fixture-caller', count: 17 } })
  await stop()
  assert.equal((await post('fixture-allowed', { count: 17 })).status, 404)
})
