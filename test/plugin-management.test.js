import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createLocalPluginCatalog } from '@cordiss/plugin-sdk/host/local'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import identity, { openIdentityStore } from '@personal-platform/identity-plugin'
import { createHost, httpResponse } from '../src/host.js'
import { createPluginManager } from '../src/plugin-management.js'

const prefix = '/v1/plugins/plugin-manager/'
const administrator = { username: 'installer', password: 'fixture-installer-password' }
const viewer = { username: 'viewer', password: 'fixture-viewer-password' }
const backend = `export default { id: 'store-fixture', setup(ctx) {
  ctx.route('ready', { public: true }, () => ({ ready: true }))
}}`

async function fixture(t, source = backend, configSchema) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-plugin-manager-'))
  const shutdowns = []
  t.after(async () => {
    try {
      await Promise.all(shutdowns.map(close => close()))
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
  const packageDirectory = join(directory, 'offered-plugin')
  await mkdir(packageDirectory)
  const manifest = {
    id: 'store-fixture',
    version: '1.2.3',
    sdkVersion: '1.0.0',
    entries: { backend: 'backend.mjs', browser: 'browser.mjs', styles: ['page.css'] },
    permissions: [],
    routeScopes: [],
    ...(configSchema && { configSchema }),
  }
  await Promise.all([
    writeFile(join(packageDirectory, 'cordiss.plugin.json'), JSON.stringify(manifest)),
    writeFile(join(packageDirectory, 'backend.mjs'), source),
    writeFile(join(packageDirectory, 'browser.mjs'), 'export default function browserFixture() {}'),
    writeFile(join(packageDirectory, 'page.css'), '.example { color: green; }'),
    writeFile(join(packageDirectory, 'undeclared.txt'), 'not part of the install'),
  ])

  const dataDirectory = join(directory, 'data')
  await mkdir(dataDirectory)
  const databasePath = join(dataDirectory, 'identity.sqlite')
  const store = openIdentityStore({ databasePath })
  let apiKey
  try {
    await store.bootstrapAdministrator({ ...administrator, permissions: ['plugins:develop'] })
    const session = await store.login(administrator)
    await store.createSubject(session.principal, { kind: 'user', ...viewer, groupIds: [] })
    apiKey = store.createKey(session.principal, { name: 'Developer API', permissions: ['plugins:develop'] }).token
  } finally {
    store.close()
  }

  const candidates = [{ directory: packageDirectory, label: { 'zh-CN': '本机测试插件', en: 'Local test plugin' },
    description: 'Fixture description', config: { privateSetting: true } }]
  let promote = false

  async function boot({ releaseManaged } = {}) {
    const catalog = createLocalPluginCatalog({
      async mountBackend({ modulePath, manifest, grants, config }) {
        const { default: definition } = await import(pathToFileURL(modulePath).href)
        return mountServerPlugin(host, manifest, definition, { grants: grants.permissions, config })
      },
    })
    const host = await createHost({ pluginAssets: catalog.handle })
    const manager = createPluginManager({
      catalog,
      dataDirectory,
      store: promote ? [] : candidates,
      core: [{ id: 'identity', version: '0.1.0', label: 'Identity' },
        ...(promote ? [{ id: 'store-fixture', version: '1.2.3', label: 'Built-in fixture' }] : [])],
      bundledCore: promote ? [{ ...candidates[0], id: 'store-fixture' }] : [],
      releaseManaged,
    })
    const address = await host.listen(0)
    const origin = 'http://127.0.0.1:' + address.port
    async function close() {
      await manager.close()
      await catalog.dispose()
      await host.close()
    }
    shutdowns.push(close)
    await host.mountPlugin('identity', identity, { databasePath, origin, respond: httpResponse })
    await manager.start()
    await host.mountPlugin('plugin-manager', manager.component)
    const request = (pathname, options) => fetch(origin + pathname, options)
    async function login(account) {
      const response = await request('/v1/plugins/identity/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(account),
      })
      assert.equal(response.status, 200)
      return response.headers.get('set-cookie').split(';', 1)[0]
    }
    async function admin(operation, id, session, options = {}) {
      return request(prefix + operation, {
        method: id === undefined ? 'GET' : 'POST',
        headers: { Origin: origin, Cookie: session, 'Content-Type': 'application/json', ...options },
        body: id === undefined ? undefined : JSON.stringify({ id }),
      })
    }
    return { catalog, close, request, login, admin, origin }
  }

  return { boot, dataDirectory, packageDirectory, apiKey, candidate: candidates[0], promote: () => { promote = true } }
}

test('release-managed source activates only for the matching installed revision and leaves rollback data intact', async t => {
  const schema = { type: 'object', properties: { port: { type: 'integer', minimum: 1, default: 3000 } },
    required: ['port'], additionalProperties: false }
  const { boot, dataDirectory, packageDirectory } = await fixture(t, backend, schema)
  const first = await boot(), session = await first.login(administrator)
  assert.equal((await first.admin('install', 'store-fixture', session)).status, 200)
  const update = (running, cookie) => running.request(prefix + 'config/store-fixture', {
    method: 'POST', headers: { Origin: running.origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: { port: 4567 }, revision: 0 }),
  })
  assert.equal((await update(first, session)).status, 200)
  const revision = first.catalog.list().find(item => item.manifest.id === 'store-fixture').revision
  const root = join(dataDirectory, 'plugin-manager/store-fixture')
  const oldRecord = await readFile(join(root, 'installed.json'), 'utf8')
  const oldPackage = await readFile(join(root, 'package/backend.mjs'), 'utf8')
  await first.close()
  const manifestPath = join(packageDirectory, 'cordiss.plugin.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.version = '1.2.4'; await writeFile(manifestPath, JSON.stringify(manifest))
  await writeFile(join(packageDirectory, 'backend.mjs'), backend.replace('ready: true', "ready: 'updated'"))

  const independent = await boot({ releaseManaged: { 'store-fixture': '0'.repeat(64) } })
  assert.deepEqual(await (await independent.request('/v1/plugins/store-fixture/ready')).json(), { ready: true })
  await independent.close()
  const updated = await boot({ releaseManaged: { 'store-fixture': revision } })
  assert.deepEqual(await (await updated.request('/v1/plugins/store-fixture/ready')).json(), { ready: 'updated' })
  const updatedSession = await updated.login(administrator)
  const detail = await (await updated.request(prefix + 'detail/store-fixture', { headers: { Cookie: updatedSession } })).json()
  assert.deepEqual(detail.configuration.value, { port: 4567 })
  assert.equal(await readFile(join(root, 'installed.json'), 'utf8'), oldRecord)
  assert.equal(await readFile(join(root, 'package/backend.mjs'), 'utf8'), oldPackage)
  await updated.close()
  const rollback = await boot()
  assert.deepEqual(await (await rollback.request('/v1/plugins/store-fixture/ready')).json(), { ready: true })
})

test('release-managed source keeps an installed disabled plugin disabled', async t => {
  const { boot, dataDirectory, packageDirectory } = await fixture(t)
  const first = await boot(), session = await first.login(administrator)
  assert.equal((await first.admin('install', 'store-fixture', session)).status, 200)
  const revision = first.catalog.list().find(item => item.manifest.id === 'store-fixture').revision
  assert.equal((await first.admin('disable', 'store-fixture', session)).status, 200)
  const record = join(dataDirectory, 'plugin-manager/store-fixture/installed.json'), previous = await readFile(record, 'utf8')
  await first.close()
  const manifestPath = join(packageDirectory, 'cordiss.plugin.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.version = '1.2.4'; await writeFile(manifestPath, JSON.stringify(manifest))
  await writeFile(join(packageDirectory, 'backend.mjs'), backend.replace('ready: true', "ready: 'updated'"))
  const next = await boot({ releaseManaged: { 'store-fixture': revision } }), nextSession = await next.login(administrator)
  const catalog = await (await next.admin('catalog', undefined, nextSession)).json()
  assert.equal(catalog.installed.find(item => item.id === 'store-fixture').enabled, false)
  assert.equal((await next.request('/v1/plugins/store-fixture/ready')).status, 404)
  assert.equal(await readFile(record, 'utf8'), previous)
})

test('promoting an installed extension to a configurable built-in preserves settings and package', async t => {
  const schema = { type: 'object', properties: { port: { type: 'integer', minimum: 1, default: 3000 } },
    required: ['port'], additionalProperties: false }
  const { boot, dataDirectory, promote } = await fixture(t, backend, schema)
  const first = await boot()
  const session = await first.login(administrator)
  assert.equal((await first.admin('install', 'store-fixture', session)).status, 200)
  const update = (running, cookie, value, revision) => running.request(prefix + 'config/store-fixture', {
    method: 'POST', headers: { Origin: running.origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value, revision }),
  })
  assert.equal((await update(first, session, { port: 4567 }, 0)).status, 200)
  const root = join(dataDirectory, 'plugin-manager/store-fixture')
  const oldPackage = await readFile(join(root, 'package/backend.mjs'), 'utf8')
  const oldRecord = await readFile(join(root, 'installed.json'), 'utf8')
  await first.close()

  promote()
  const second = await boot()
  const secondSession = await second.login(administrator)
  const catalog = await (await second.admin('catalog', undefined, secondSession)).json()
  assert.equal(catalog.store.length, 0)
  const item = catalog.installed.find(row => row.id === 'store-fixture')
  assert.equal(item.core, true)
  assert.equal(item.mutable, false)
  assert.equal(item.enabled, true)
  assert.equal(catalog.installed.filter(row => row.id === 'store-fixture').length, 1)
  const detail = await (await second.request(prefix + 'detail/store-fixture', { headers: { Cookie: secondSession } })).json()
  assert.deepEqual(detail.configuration.value, { port: 4567 })
  assert.equal(detail.configuration.revision, 1)
  assert.equal((await second.admin('disable', 'store-fixture', secondSession)).status, 403)
  assert.deepEqual(await (await second.request('/v1/plugins/store-fixture/ready')).json(), { ready: true })
  assert.equal(await readFile(join(root, 'package/backend.mjs'), 'utf8'), oldPackage)
  assert.equal(await readFile(join(root, 'installed.json'), 'utf8'), oldRecord)
  assert.equal((await update(second, secondSession, { port: 5678 }, 1)).status, 200)
  assert.equal((await update(second, secondSession, { port: 6789 }, 1)).status, 409)
  await second.close()

  const third = await boot()
  const thirdSession = await third.login(administrator)
  const restored = await (await third.request(prefix + 'detail/store-fixture', { headers: { Cookie: thirdSession } })).json()
  assert.deepEqual(restored.configuration.value, { port: 5678 })
  assert.equal(restored.configuration.revision, 2)
  assert.equal(await readFile(join(root, 'package/backend.mjs'), 'utf8'), oldPackage)
})

test('a bundled core plugin works before installation and persists its first configuration', async t => {
  const schema = { type: 'object', properties: { port: { type: 'integer', minimum: 1, default: 3000 } },
    required: ['port'], additionalProperties: false }
  const { boot, dataDirectory, promote } = await fixture(t, backend, schema)
  promote()
  const first = await boot()
  const session = await first.login(administrator)
  const catalog = await (await first.admin('catalog', undefined, session)).json()
  assert.equal(catalog.store.length, 0)
  assert.equal(catalog.installed.find(row => row.id === 'store-fixture')?.core, true)
  assert.equal((await first.request('/v1/plugins/store-fixture/ready')).status, 200)
  const response = await first.request(prefix + 'config/store-fixture', {
    method: 'POST', headers: { Origin: first.origin, Cookie: session, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: { port: 4321 }, revision: 0 }),
  })
  assert.equal(response.status, 200)
  await assert.rejects(readFile(join(dataDirectory, 'plugin-manager/store-fixture/package/backend.mjs')), { code: 'ENOENT' })
  await first.close()

  const second = await boot()
  const secondSession = await second.login(administrator)
  const detail = await (await second.request(prefix + 'detail/store-fixture', { headers: { Cookie: secondSession } })).json()
  assert.deepEqual(detail.configuration.value, { port: 4321 })
  assert.equal(detail.configuration.revision, 1)
})

test('updating an installed plugin preserves its settings and rolls back a failed activation', async t => {
  const schema = { type: 'object', properties: { port: { type: 'integer', minimum: 1, default: 3000 } },
    required: ['port'], additionalProperties: false }
  const { boot, dataDirectory, packageDirectory } = await fixture(t, backend, schema)
  const first = await boot()
  const session = await first.login(administrator)
  assert.equal((await first.admin('install', 'store-fixture', session)).status, 200)
  assert.equal((await first.request(prefix + 'config/store-fixture', { method: 'POST',
    headers: { Origin: first.origin, Cookie: session, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: { port: 4567 }, revision: 0 }),
  })).status, 200)
  const oldRecord = await readFile(join(dataDirectory, 'plugin-manager/store-fixture/installed.json'), 'utf8')
  await first.close()
  const manifestPath = join(packageDirectory, 'cordiss.plugin.json')
  const offered = JSON.parse(await readFile(manifestPath, 'utf8'))
  offered.version = '1.3.0'
  await writeFile(manifestPath, JSON.stringify(offered))
  await writeFile(join(packageDirectory, 'backend.mjs'),
    `export default { id: 'store-fixture', setup() { throw Error('fixture failed') } }`)

  const second = await boot()
  const secondSession = await second.login(administrator)
  const before = await (await second.admin('catalog', undefined, secondSession)).json()
  assert.equal(before.installed.find(item => item.id === 'store-fixture').updateAvailable, true)
  assert.equal((await second.admin('update', 'store-fixture', secondSession)).status, 500)
  assert.deepEqual(await (await second.request('/v1/plugins/store-fixture/ready')).json(), { ready: true })
  assert.equal(await readFile(join(dataDirectory, 'plugin-manager/store-fixture/installed.json'), 'utf8'), oldRecord)
  await writeFile(join(packageDirectory, 'backend.mjs'), `export default { id: 'store-fixture', setup(ctx) {
    ctx.route('ready', { public: true }, () => ({ ready: 'updated' }))
  } }`)
  assert.equal((await second.admin('update', 'store-fixture', secondSession)).status, 200)
  assert.deepEqual(await (await second.request('/v1/plugins/store-fixture/ready')).json(), { ready: 'updated' })
  const detail = await (await second.request(prefix + 'detail/store-fixture', { headers: { Cookie: secondSession } })).json()
  assert.equal(detail.plugin.version, '1.3.0')
  assert.deepEqual(detail.configuration.value, { port: 4567 })
  assert.equal(detail.configuration.revision, 1)
  assert.equal((await second.admin('update', 'store-fixture', secondSession)).status, 409)
  assert.equal(await readFile(join(dataDirectory, 'plugin-manager/store-fixture/package/backend.mjs'), 'utf8'), backend)
  await second.close()

  const third = await boot()
  const thirdSession = await third.login(administrator)
  const restored = await (await third.request(prefix + 'detail/store-fixture', { headers: { Cookie: thirdSession } })).json()
  assert.equal(restored.plugin.version, '1.3.0')
  assert.deepEqual(restored.configuration.value, { port: 4567 })
  assert.deepEqual(await (await third.request('/v1/plugins/store-fixture/ready')).json(), { ready: 'updated' })
})

test('updates cannot silently expand installed permissions or route scopes', async t => {
  const { boot, packageDirectory, candidate } = await fixture(t)
  const initial = await boot()
  const session = await initial.login(administrator)
  assert.equal((await initial.admin('install', 'store-fixture', session)).status, 200)
  await initial.close()
  const manifestPath = join(packageDirectory, 'cordiss.plugin.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.version = '1.3.0'
  for (const [permissions, scopes] of [[['device:read'], []], [[], ['dashboard.widgets']]]) {
    manifest.permissions = permissions
    manifest.routeScopes = scopes
    candidate.permissions = permissions
    candidate.scopes = scopes
    await writeFile(manifestPath, JSON.stringify(manifest))
    const running = await boot()
    const activeSession = await running.login(administrator)
    const catalog = await (await running.admin('catalog', undefined, activeSession)).json()
    assert.equal(catalog.installed.find(item => item.id === 'store-fixture').updateAvailable, undefined)
    assert.equal((await running.admin('update', 'store-fixture', activeSession)).status, 409)
    assert.equal((await (await running.request('/v1/plugins/store-fixture/ready')).json()).ready, true)
    await running.close()
  }
})

test('administrator installs a real local plugin, enables and disables it, and restores durable state after restart', async t => {
  const { boot, packageDirectory, dataDirectory, apiKey } = await fixture(t)
  const initial = await boot()
  const session = await initial.login(administrator)
  const limited = await initial.login(viewer)
  assert.equal((await initial.request(prefix + 'catalog')).status, 401)
  assert.equal((await initial.admin('catalog', undefined, limited)).status, 403)
  assert.equal((await initial.request(prefix + 'catalog', {
    headers: { Authorization: 'Bearer ' + apiKey },
  })).status, 403)

  const { installed, store } = await (await initial.admin('catalog', undefined, session)).json()
  assert.deepEqual(installed, [{ id: 'identity', label: 'Identity', version: '0.1.0',
    description: '', enabled: true, mutable: false, core: true }])
  assert.deepEqual(store, [{ id: 'store-fixture', label: { 'zh-CN': '本机测试插件', en: 'Local test plugin' },
    description: 'Fixture description', version: '1.2.3', installed: false }])
  assert.equal((await initial.admin('disable', 'identity', session)).status, 403)
  assert.equal((await initial.admin('install', '../store-fixture', session)).status, 400)
  assert.equal((await initial.admin('install', 'store-fixture', session, { Origin: 'http://localhost:3000' })).status, 403)

  const configuredDirectory = join(dataDirectory, 'configured-backend')
  await mkdir(configuredDirectory)
  await Promise.all([
    writeFile(join(configuredDirectory, 'cordiss.plugin.json'), JSON.stringify({
      id: 'store-fixture', version: '2.0.0', sdkVersion: '1.0.0', entries: { backend: 'backend.mjs' },
      permissions: [], routeScopes: [],
    })),
    writeFile(join(configuredDirectory, 'backend.mjs'), backend),
  ])
  await initial.catalog.install(configuredDirectory, { trusted: true })
  assert.deepEqual(initial.catalog.list(), [])
  const configured = await (await initial.admin('catalog', undefined, session)).json()
  assert.deepEqual(configured.store, [])
  assert.equal(configured.installed.find(row => row.id === 'store-fixture')?.mutable, false)
  assert.equal((await initial.admin('install', 'store-fixture', session)).status, 409)
  await initial.catalog.uninstall('store-fixture')

  const added = await initial.admin('install', 'store-fixture', session)
  assert.equal(added.status, 200)
  const active = await added.json()
  assert.equal(active.installed.find(row => row.id === 'store-fixture')?.enabled, true)
  assert.equal(active.store[0].installed, true)
  const route = '/v1/plugins/store-fixture/ready'
  assert.deepEqual(await (await initial.request(route)).json(), { ready: true })
  assert.equal(initial.catalog.list()[0].manifest.id, 'store-fixture')
  const published = await (await initial.request('/_cordiss/plugins')).json()
  const browserModule = '/_cordiss/plugins/store-fixture/' + published.plugins[0].revision + '/browser.mjs'
  assert.equal(await (await initial.request(browserModule)).text(), 'export default function browserFixture() {}')
  const folder = join(dataDirectory, 'plugin-manager/store-fixture/package')
  assert.equal(await readFile(join(folder, 'backend.mjs'), 'utf8'), backend)
  await assert.rejects(readFile(join(folder, 'undeclared.txt')), { code: 'ENOENT' })
  assert.equal((await initial.admin('install', 'store-fixture', session)).status, 409)

  const disabled = await initial.admin('disable', 'store-fixture', session)
  assert.equal(disabled.status, 200)
  assert.equal((await disabled.json()).installed.find(row => row.id === 'store-fixture')?.enabled, false)
  assert.equal((await initial.request(route)).status, 404)
  assert.equal((await initial.request(browserModule)).status, 404)
  assert.deepEqual(initial.catalog.list(), [])
  await initial.close()
  // The store source can disappear after a package has been installed.
  await rm(packageDirectory, { recursive: true, force: true })

  const second = await boot()
  const secondSession = await second.login(administrator)
  const restored = await (await second.admin('catalog', undefined, secondSession)).json()
  assert.equal(restored.installed.find(row => row.id === 'store-fixture')?.enabled, false)
  assert.deepEqual(restored.store, [])
  assert.equal((await second.request(route)).status, 404)
  assert.equal((await second.admin('enable', 'store-fixture', secondSession)).status, 200)
  assert.deepEqual(await (await second.request(route)).json(), { ready: true })
  await second.close()

  const third = await boot()
  assert.deepEqual(await (await third.request(route)).json(), { ready: true })
  assert.equal(third.catalog.list()[0].manifest.id, 'store-fixture')
})

test('an invalid or failing package install leaves no durable record or active plugin and a retry is serialized', async t => {
  const failure = `export default { id: 'store-fixture', setup() { throw Error('fixture activation failure') }}`
  const { boot, packageDirectory, dataDirectory } = await fixture(t, failure)
  const app = await boot()
  const session = await app.login(administrator)
  const installedFile = join(dataDirectory, 'plugin-manager/store-fixture/installed.json')
  const source = join(packageDirectory, 'backend.mjs')
  const failureResponse = await app.admin('install', 'store-fixture', session)
  assert.equal(failureResponse.status, 500)
  assert.deepEqual(await failureResponse.json(), { error: 'operation_failed' })
  await assert.rejects(readFile(installedFile), { code: 'ENOENT' })
  assert.deepEqual(app.catalog.list(), [])

  const external = join(packageDirectory, 'outside.mjs')
  await writeFile(external, backend)
  await rm(source)
  await symlink(external, source)
  assert.equal((await app.admin('install', 'store-fixture', session)).status, 500)
  await assert.rejects(readFile(installedFile), { code: 'ENOENT' })
  await rm(source)
  await writeFile(source, backend)
  const outcomes = await Promise.all([
    app.admin('install', 'store-fixture', session),
    app.admin('install', 'store-fixture', session),
  ])
  assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 409])
  assert.equal(app.catalog.list().length, 1)
})

test('plugin details expose only declared settings, validate edits and restore a failed activation', async t => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object', additionalProperties: false, required: ['message'],
    properties: { message: { type: 'string', title: 'Message', minLength: 1, maxLength: 16, default: 'Default' } },
  }
  const definition = `export default { id: 'store-fixture', setup(ctx, config) {
    if (config.message === 'reject') throw new Error('could not mount');
    ctx.route('ready', { public: true }, () => ({ message: config.message, protectedPresent: config.privateSetting === true }));
  }}`
  const { boot } = await fixture(t, definition, schema)
  const app = await boot()
  const session = await app.login(administrator)
  const detailPath = prefix + 'detail/store-fixture'
  const configPath = prefix + 'config/store-fixture'
  const read = (path = detailPath, cookie = session) => app.request(path, { headers: { Cookie: cookie } })
  const write = (revision, value, cookie = session) => app.request(configPath, {
    method: 'POST', body: JSON.stringify({ value, revision }),
    headers: { Cookie: cookie, Origin: app.origin, 'Content-Type': 'application/json' },
  })
  const effective = async () => (await app.request('/v1/plugins/store-fixture/ready')).json()

  assert.equal((await read()).status, 404)
  const core = await (await read(prefix + 'detail/identity')).json()
  assert.equal(core.plugin.core, true)
  assert.equal(core.configuration, null)
  assert.equal((await app.admin('install', 'store-fixture', session)).status, 200)
  const initial = await (await read()).json()
  assert.deepEqual(initial.configuration, { schema, value: { message: 'Default' }, revision: 0 })
  assert.equal(JSON.stringify(initial).includes('privateSetting'), false)
  assert.deepEqual(await effective(), { message: 'Default', protectedPresent: true })
  const limited = await app.login(viewer)
  assert.equal((await read(detailPath, limited)).status, 403)
  assert.equal((await write(0, { message: 'No' }, limited)).status, 403)
  for (const value of [{ message: '' }, { message: 'Invalid', privateSetting: false }, {}]) {
    const invalid = await write(0, value)
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error, 'invalid_configuration')
  }
  const changed = await write(0, { message: 'Updated' })
  assert.equal(changed.status, 200)
  assert.deepEqual((await changed.json()).configuration.value, { message: 'Updated' })
  assert.deepEqual(await effective(), { message: 'Updated', protectedPresent: true })
  assert.equal((await write(0, { message: 'Stale' })).status, 409)
  assert.equal((await write(1, { message: 'reject' })).status, 500)
  assert.deepEqual(await effective(), { message: 'Updated', protectedPresent: true })
  assert.equal((await (await read()).json()).configuration.revision, 1)

  assert.equal((await app.admin('disable', 'store-fixture', session)).status, 200)
  const disabled = await write(1, { message: 'After restart' })
  assert.equal(disabled.status, 200)
  assert.equal((await disabled.json()).plugin.enabled, false)
  await app.close()

  const restarted = await boot()
  const nextSession = await restarted.login(administrator)
  assert.equal((await restarted.admin('enable', 'store-fixture', nextSession)).status, 200)
  assert.deepEqual(await (await restarted.request('/v1/plugins/store-fixture/ready')).json(),
    { message: 'After restart', protectedPresent: true })
})
