import assert from 'node:assert/strict'
import test from 'node:test'
import { Context, Service } from 'cordis'
import { SDK_VERSION } from '../sdk/manifest.mjs'
import { mountServerPlugin } from '../server/runtime.mjs'

const manifest = id => ({ id, version: '1.0.0', sdkVersion: SDK_VERSION, entries: { backend: 'dist/backend.mjs' } })

async function createHost(t) {
  const context = new Context()
  t.after(() => context.fiber.dispose())
  await context.use(class PlatformRoutes extends Service {
    constructor(ctx) { super(ctx, 'platformRoutes') }
  })
  return {
    context,
    async mountPlugin(_id, plugin, config) {
      const fiber = context.use(plugin, config)
      try {
        await fiber
        return () => fiber.dispose()
      } catch (error) {
        await fiber.dispose()
        throw error
      }
    },
  }
}

test('credential capability requires a host grant for a reserved issuer and a live v1 provider', async t => {
  const host = await createHost(t)
  const options = { credentials: 1 }
  let setupCalls = 0
  const proxy = { id: 'proxy-services', setup() { setupCalls++ } }
  await assert.rejects(mountServerPlugin(host, manifest(proxy.id), proxy, options), /credentials are unavailable/)
  assert.equal(setupCalls, 0)

  const wrongVersion = await host.context.use(ctx => {
    ctx.provide('platformCredentials', { forPlugin: () => ({ version: 2 }) })
  })
  await assert.rejects(mountServerPlugin(host, manifest(proxy.id), proxy, options), /credentials are unavailable/)
  assert.equal(setupCalls, 0)
  await wrongVersion.dispose()

  const issuerCalls = []
  await host.context.use(ctx => {
    ctx.provide('platformCredentials', { forPlugin(id) { issuerCalls.push(id); return { version: 1 } } })
  })
  const other = { id: 'example', setup() { assert.fail('unrelated plugin must not get credential authority') } }
  await assert.rejects(mountServerPlugin(host, manifest(other.id), other, options), /cannot be granted/)
  for (const id of ['example', 'model-services', 'proxy-services']) {
    const stop = await mountServerPlugin(host, manifest(id), { id, setup(scope) {
      assert.equal(scope.credentials, undefined)
    } })
    await stop()
  }
  assert.deepEqual(issuerCalls, [])
})

test('registered personal handlers and their scoped credential caller follow the plugin lifecycle', async t => {
  const host = await createHost(t)
  const id = 'model-services'
  const active = new Map()
  const registering = Promise.withResolvers()
  let credentialScope
  const scoped = {
    version: 1,
    get(type, keyId) { return { type, id: keyId } },
    rename(type, keyId, name) { return { type, id: keyId, name } },
    usage() { return { summary: { total: 0, lastUsedAt: null }, events: [], nextCursor: null } },
    registerPersonal(type, registration, isActive) {
      assert.equal(isActive(), false)
      active.set(type, { registration, isActive })
      return () => { active.delete(type) }
    },
  }
  const mountProvider = () => host.context.use(ctx => {
    ctx.provide('platformCredentials', { forPlugin(issuer) { assert.equal(issuer, id); return scoped } })
  })
  const provider = await mountProvider()
  const registration = { actions: ['revoke'] }
  const createPlugin = (fail, ready) => ({ id, async setup(scope) {
    credentialScope = scope.credentials
    assert.equal(credentialScope.version, 1)
    assert.ok(Object.isFrozen(credentialScope))
    credentialScope.registerPersonal('model-api', registration)
    if (fail) throw new Error('startup failure')
    registering.resolve()
    await ready
  } })
  const options = { credentials: 1 }
  await assert.rejects(mountServerPlugin(host, manifest(id), createPlugin(true), options), /startup failure/)
  assert.equal(active.size, 0)
  const failedScope = credentialScope

  const ready = Promise.withResolvers()
  const mounting = mountServerPlugin(host, manifest(id), createPlugin(false, ready.promise), options)
  await registering.promise
  assert.equal(active.get('model-api').isActive(), false)
  ready.resolve()
  const stop = await mounting
  assert.equal(active.get('model-api').registration, registration)
  assert.equal(active.get('model-api').isActive(), true)
  assert.deepEqual(credentialScope.get('model-api', 'key-identifier'), { type: 'model-api', id: 'key-identifier' })
  assert.equal(credentialScope.rename('model-api', 'key-identifier', 'Example key').name, 'Example key')
  assert.deepEqual(credentialScope.usage('model-api', 'key-identifier'), {
    summary: { total: 0, lastUsedAt: null }, events: [], nextCursor: null,
  })
  assert.equal(credentialScope.recordUsage, undefined)
  assert.throws(() => failedScope.get('model-api', 'key-identifier'))
  assert.throws(() => credentialScope.registerPersonal('model-api', registration), /setup has ended/)

  await provider.dispose()
  assert.equal(active.get('model-api').isActive(), false)
  assert.throws(() => credentialScope.get('model-api', 'key-identifier'), { code: 'credentials_unavailable', status: 503 })
  await mountProvider()
  assert.throws(() => credentialScope.get('model-api', 'key-identifier'), { code: 'credentials_unavailable', status: 503 })
  await stop()
  assert.equal(active.size, 0)
  assert.throws(() => credentialScope.get('model-api', 'key-identifier'))
})
