import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createLocalPluginCatalog } from '@cordiss/plugin-sdk/host/local'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { credentialPluginFactory, preflightCredentialPluginUpdate } from '../src/credential-plugin-factory.js'
import { createHost } from '../src/host.js'
import { createPluginManager } from '../src/plugin-management.js'

const managerRoot = '/v1/plugins/plugin-manager/'
const sessionCookie = 'fixture-session=staged-cutover'
const principal = { id: 'fixture-operator', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
const previousVersion = '1.0.0'
const nextVersion = '2.0.0'
const settingsSchema = {
  type: 'object', properties: { label: { type: 'string', default: 'Fixture default' } },
  required: ['label'], additionalProperties: false,
}
const model = {
  id: 'model-services', type: 'model-api', factory: 'createModelServicesPlugin', route: 'v1/models',
  legacyToken: 'fixture-model-local', platformToken: 'fixture-model-platform', denied: 401,
}
const proxy = {
  id: 'proxy-services', type: 'proxy-subscription', factory: 'createProxyServicesPlugin', route: 'subscription/:token',
  legacyToken: 'fixture-proxy-local', platformToken: 'fixture-proxy-platform', denied: 404,
}
const plugins = [model, proxy]

function backend(plugin, contractVersion) {
  const { id, type, route, factory, legacyToken, denied } = plugin
  const headerAuth = id === model.id
  const authorization = headerAuth ? 'request.bearerToken' : 'context.params.token'
  const guard = contractVersion === undefined
    ? `token === ${JSON.stringify(legacyToken)}`
    : `ctx.credentials.resolve(${JSON.stringify(type)}, token) !== null`
  const authority = contractVersion === undefined ? 'legacy-local' : 'platform-v1'
  const implementation = `{
    id: ${JSON.stringify(id)},
    setup(ctx, config) {
      ctx.route(${JSON.stringify(route)}, { public: true, ${headerAuth ? 'bearer: true' : ''} }, (request, context) => {
        const token = ${authorization}
        return ${guard} ? { authority: ${JSON.stringify(authority)}, label: config.label }
          : ctx.respond(${denied}, { error: 'denied' })
      })
    },
  }`
  if (contractVersion === undefined) return `export default ${implementation}`
  return `export const credentialContractVersion = ${contractVersion}
    export const ${factory} = () => (${implementation})
    export default { id: ${JSON.stringify(id)}, setup() { throw new Error('Expected the credential-aware factory') } }`
}

async function writePackage(directory, plugin, version, contractVersion) {
  await mkdir(directory, { recursive: true })
  const manifest = {
    id: plugin.id, version, sdkVersion: '1.0.0', entries: { backend: 'backend.mjs' },
    permissions: [], routeScopes: [], configSchema: settingsSchema,
  }
  await Promise.all([
    writeFile(join(directory, 'cordiss.plugin.json'), JSON.stringify(manifest)),
    writeFile(join(directory, 'backend.mjs'), backend(plugin, contractVersion)),
  ])
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-credential-cutover-'))
  const dataDirectory = join(directory, 'manager-data')
  const shutdowns = []
  t.after(async () => {
    try {
      await Promise.all(shutdowns.map(close => close()))
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  const source = plugin => join(directory, `source-${plugin.id}`)
  const installation = plugin => join(dataDirectory, 'plugin-manager', plugin.id)
  const record = plugin => readFile(join(installation(plugin), 'installed.json'), 'utf8')
  const offer = (plugin, version, contractVersion) => writePackage(source(plugin), plugin, version, contractVersion)
  await Promise.all(plugins.map(plugin => offer(plugin, previousVersion)))

  async function boot({ guarded }) {
    const catalog = createLocalPluginCatalog({
      temporaryDirectory: directory,
      async mountBackend({ manifest, modulePath, grants, config }) {
        const loaded = await import(pathToFileURL(modulePath).href)
        const factory = guarded ? credentialPluginFactory(manifest.id, loaded) : undefined
        const options = { grants: grants.permissions, config }
        if (factory) return mountServerPlugin(host, manifest, factory(), { ...options, credentials: 1 })
        return mountServerPlugin(host, manifest, loaded.default, options)
      },
    })
    const host = await createHost({ allowLoopbackSecureContext: true })
    let allowed = true
    let denyAfterPreflight = false
    let missingProvider
    const manager = createPluginManager({
      catalog, dataDirectory, store: plugins.map(plugin => ({ directory: source(plugin), label: plugin.id })),
      ...(guarded && { async preflightUpdate(descriptor) {
        await preflightCredentialPluginUpdate(descriptor)
        if (denyAfterPreflight) allowed = false
      } }),
    })
    let closing
    function close() {
      closing ??= (async () => {
        try {
          await manager.close()
          await catalog.dispose()
        } finally {
          await host.close()
        }
      })()
      return closing
    }
    shutdowns.push(close)
    const address = await host.listen(0)
    const origin = `http://${address.address}:${address.port}`
    await host.context.use(ctx => {
      ctx.provide('platformAuthenticate', ({ request }) => request.headers.cookie === sessionCookie ? principal : null)
      ctx.provide('platformAuthorize', ({ request, permission }) => allowed && principal.permissions.includes(permission) &&
        (request.method === 'GET' || request.headers.origin === origin))
      if (guarded) ctx.provide('platformCredentials', {
        forPlugin(id) {
          const issuer = plugins.find(plugin => plugin.id === id)
          if (!issuer) return undefined
          if (issuer === missingProvider) return { version: 2 }
          return { version: 1, resolve(type, token) {
            return type === issuer.type && token === issuer.platformToken ? { id: 'fixture-credential' } : null
          } }
        },
      })
    })
    await manager.start()
    await host.mountPlugin('plugin-manager', manager.component)

    async function request(path, options) {
      const result = await fetch(origin + path, { signal: AbortSignal.timeout(5_000), ...options })
      return { status: result.status, body: await result.json() }
    }
    function admin(action, plugin, { requestOrigin = origin, input = { id: plugin.id } } = {}) {
      return request(managerRoot + action, { method: 'POST', headers: {
        Cookie: sessionCookie, Origin: requestOrigin, 'Content-Type': 'application/json',
      }, body: JSON.stringify(input) })
    }
    async function item(plugin) {
      const result = await request(managerRoot + 'catalog', { headers: { Cookie: sessionCookie } })
      assert.equal(result.status, 200)
      const entry = result.body.installed.find(record => record.id === plugin.id)
      assert.ok(entry)
      return entry
    }
    function access(plugin, token) {
      const path = '/v1/plugins/' + plugin.id + '/' + plugin.route.replace(':token', encodeURIComponent(token))
      return request(path, plugin === model ? { headers: { Authorization: `Bearer ${token}` } } : undefined)
    }
    return {
      close, admin, item, access,
      denyAfterPreparation() { denyAfterPreflight = true },
      authorize() { denyAfterPreflight = false; allowed = true },
      hideProvider(plugin) { missingProvider = plugin },
    }
  }

  return { boot, offer, record, installation }
}

test('credential-contract cutover keeps unsafe legacy packages inactive while allowing staged retry and restart', async t => {
  const { boot, offer, record, installation } = await fixture(t)
  const old = await boot({ guarded: false })
  for (const plugin of plugins) {
    assert.equal((await old.admin('install', plugin)).status, 200)
    assert.deepEqual(await old.access(plugin, plugin.legacyToken), {
      status: 200, body: { authority: 'legacy-local', label: 'Fixture default' },
    })
  }
  assert.equal((await old.admin(`config/${model.id}`, model, { input: { value: { label: 'Persisted fixture' }, revision: 0 } })).status, 200)
  assert.equal((await old.admin('disable', proxy)).status, 200)
  await old.close()
  const modelRecord = await record(model)
  const proxyRecord = await record(proxy)

  await Promise.all([offer(model, nextVersion, 2), offer(proxy, nextVersion, 1)])
  const next = await boot({ guarded: true })
  for (const plugin of plugins) {
    const entry = await next.item(plugin)
    assert.equal(entry.version, previousVersion)
    assert.equal(entry.enabled, false)
    assert.equal(entry.updateAvailable, true)
    assert.equal((await next.access(plugin, plugin.legacyToken)).status, 404)
  }
  assert.equal((await next.admin('enable', proxy)).status, 500)
  assert.equal(await record(proxy), proxyRecord)

  assert.equal((await next.admin('update', model, { requestOrigin: 'https://fixture-wrong-origin.invalid' })).status, 403)
  assert.equal((await next.admin('update', model)).status, 500, 'a staged package without v1 compatibility must not commit')
  assert.equal(await record(model), modelRecord)
  assert.equal((await next.item(model)).updateAvailable, true)
  assert.deepEqual((await readdir(installation(model))).filter(name => name.startsWith('revision-')), [])
  assert.equal((await next.access(model, model.legacyToken)).status, 404)

  next.denyAfterPreparation()
  assert.equal((await next.admin('update', proxy)).status, 403, 'authorization changes after preflight must prevent commit')
  next.authorize()
  assert.equal(await record(proxy), proxyRecord)
  assert.equal((await next.item(proxy)).updateAvailable, true)
  assert.deepEqual((await readdir(installation(proxy))).filter(name => name.startsWith('revision-')), [])

  await offer(model, nextVersion, 1)
  for (const plugin of plugins) {
    assert.equal((await next.admin('update', plugin)).status, 200)
    const entry = await next.item(plugin)
    assert.equal(entry.version, nextVersion)
    assert.equal(entry.enabled, false)
    assert.equal((await next.access(plugin, plugin.legacyToken)).status, 404)
    assert.equal((await next.access(plugin, plugin.platformToken)).status, 404)
  }
  const stagedModel = JSON.parse(await record(model))
  const stagedProxy = JSON.parse(await record(proxy))
  assert.deepEqual(stagedModel.settings, { label: 'Persisted fixture' })
  assert.equal(stagedModel.settingsRevision, 1)
  assert.ok(/^revision-/.test(stagedModel.packageRevision))
  assert.equal(stagedModel.enabled, true)
  assert.equal(stagedProxy.enabled, false)
  await next.close()

  const restart = await boot({ guarded: true })
  assert.equal((await restart.item(model)).enabled, true)
  assert.deepEqual(await restart.access(model, model.platformToken), {
    status: 200, body: { authority: 'platform-v1', label: 'Persisted fixture' },
  })
  assert.equal((await restart.access(model, model.legacyToken)).status, model.denied)
  assert.equal((await restart.item(proxy)).enabled, false)
  assert.equal((await restart.access(proxy, proxy.platformToken)).status, 404)
  restart.hideProvider(proxy)
  assert.equal((await restart.admin('enable', proxy)).status, 500)
  assert.equal((await restart.item(proxy)).enabled, false)
  assert.deepEqual(JSON.parse(await record(proxy)), stagedProxy)
  assert.equal((await restart.access(proxy, proxy.legacyToken)).status, 404)
  restart.hideProvider(undefined)
  assert.equal((await restart.admin('enable', proxy)).status, 200)
  assert.deepEqual(await restart.access(proxy, proxy.platformToken), {
    status: 200, body: { authority: 'platform-v1', label: 'Fixture default' },
  })
  await restart.close()

  const restored = await boot({ guarded: true })
  for (const plugin of plugins) {
    const entry = await restored.item(plugin)
    assert.equal(entry.enabled, true)
    assert.equal(entry.version, nextVersion)
    assert.equal((await restored.access(plugin, plugin.platformToken)).body.authority, 'platform-v1')
    assert.equal((await restored.access(plugin, plugin.legacyToken)).status, plugin.denied)
  }
})
