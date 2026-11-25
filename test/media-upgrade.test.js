import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const pluginDir = fileURLToPath(new URL('../plugins/media-subscriptions/', import.meta.url))
const manifest = JSON.parse(await readFile(join(pluginDir, 'cordiss.plugin.json'), 'utf8'))

test('updating an installed media plugin preserves its original RSS setting and package', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-media-update-'))
  const old = join(dir, 'old-package'); const data = join(dir, 'data')
  await mkdir(join(old, 'dist'), { recursive: true })
  const { provides, ...oldManifest } = manifest
  oldManifest.version = '0.1.2'
  await writeFile(join(old, 'cordiss.plugin.json'), JSON.stringify(oldManifest))
  const oldBackend = `export default { id: 'media-subscriptions', Config: { '~standard': { version: 1, vendor: 'fixture', validate: value => ({ value }) } }, setup(ctx) { ctx.route('feed', { permission: 'storage:access' }, () => ({ old: true })) } }`
  await writeFile(join(old, 'dist/backend.mjs'), oldBackend)
  await writeFile(join(old, 'dist/browser.mjs'), 'export default { name: "media-subscriptions", apply() {} }')
  await writeFile(join(old, 'dist/style.css'), '')
  const credentials = { username: 'media-upgrade', password: 'media-upgrade-password' }
  const identity = openIdentityStore({ databasePath: join(data, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const apps = []
  t.after(async () => { for (const app of apps) await app.close().catch(() => {}); await rm(dir, { recursive: true, force: true }) })
  async function boot(directory) {
    const app = await startApplication({ port: 0, dataDirectory: data, pluginStore: [{ directory, trusted: true,
      label: 'Media fixture', permissions: ['storage:access'] }] })
    apps.push(app)
    const origin = `http://127.0.0.1:${app.address.port}`
    const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';', 1)[0]
    const request = (path, input) => fetch(origin + '/v1/plugins/plugin-manager/' + path, { method: input ? 'POST' : 'GET',
      headers: { origin, cookie, 'content-type': 'application/json' }, ...(input && { body: JSON.stringify(input) }) })
    return { app, request, origin, cookie }
  }
  const first = await boot(old)
  assert.equal((await first.request('install', { id: 'media-subscriptions' })).status, 200)
  const settings = { feedUrl: 'https://feeds.example.org/show.xml', refreshMinutes: 20 }
  assert.equal((await first.request('config/media-subscriptions', { value: settings, revision: 0 })).status, 200)
  await first.app.close()
  const second = await boot(pluginDir)
  const catalog = await (await second.request('catalog')).json()
  assert.equal(catalog.installed.find(item => item.id === 'media-subscriptions').updateAvailable, true)
  const upgraded = await second.request('update', { id: 'media-subscriptions' })
  assert.equal(upgraded.status, 200)
  const detail = await (await second.request('detail/media-subscriptions')).json()
  assert.deepEqual(detail.configuration.value, settings)
  const sources = await fetch(second.origin + '/v1/plugins/media-subscriptions/sources', { headers: { cookie: second.cookie } })
  assert.equal((await sources.json()).sources[0].id, 'legacy-feed')
  assert.equal(await readFile(join(data, 'plugin-manager/media-subscriptions/package/dist/backend.mjs'), 'utf8'), oldBackend)
})
