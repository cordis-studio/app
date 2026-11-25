import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions, readConfiguration } from '../src/configuration.js'

test('full host pins a configured root symlink before opening identity, state, storage and tasks', { timeout: 20_000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'cordiss-host-root-'))
  const root = join(base, 'authoritative'), replacement = join(base, 'replacement'), alias = join(base, 'data')
  await mkdir(root, { mode: 0o700 }); await mkdir(replacement, { mode: 0o700 }); await symlink(root, alias)
  const credentials = { username: 'root-fixture', password: 'synthetic-password' }
  const identity = openIdentityStore({ databasePath: join(root, 'identity', 'identity.sqlite') })
  const admin = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  identity.close()
  let app
  t.after(async () => { await app?.close(); await rm(base, { recursive: true, force: true }) })
  const config = { port: 0, dataDirectory: alias, pluginStore: [] }
  app = await startApplication(config)
  assert.equal(config.dataDirectory, alias)
  await unlink(alias); await symlink(replacement, alias)
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 200)
  assert.equal((await login.json()).principal.id, admin.id)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const created = await fetch(origin + '/v1/plugins/storage/user/' + admin.id + '/entries', { method: 'POST',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'synthetic' }) })
  assert.equal(created.status, 201)
  assert.deepEqual(await readdir(replacement), [])
  const actual = await readdir(root)
  for (const entry of ['identity', 'plugin-state', 'storage', 'tasks']) assert.ok(actual.includes(entry))
})

test('full host rejects an untrusted root before creating state or identity files', { timeout: 20_000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'cordiss-host-root-deny-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const target = join(base, 'loose'), alias = join(base, 'data')
  await mkdir(target, { mode: 0o700 }); await chmod(target, 0o755); await symlink(target, alias)
  await assert.rejects(startApplication({ port: 0, dataDirectory: alias, pluginStore: [] }), { code: 'unavailable' })
  assert.deepEqual(await readdir(target), [])
})

test('the direct host rejects relative roots before writes while normal configuration resolves them', { timeout: 20_000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'cordiss-host-relative-')), target = join(base, 'new-root')
  let app
  t.after(async () => { await app?.close(); await rm(base, { recursive: true, force: true }) })
  const configured = relative(process.cwd(), target)
  await assert.rejects(startApplication({ port: 0, dataDirectory: configured, pluginStore: [] }), TypeError)
  await assert.rejects(lstat(target), { code: 'ENOENT' })
  const config = await readConfiguration({ PORT: '0', CORDISS_DATA_DIR: configured })
  assert.equal(config.dataDirectory, target)
  app = await startApplication({ ...config, pluginStore: [] })
  const entries = await readdir(target)
  for (const entry of ['identity', 'plugin-state', 'storage', 'tasks']) assert.ok(entries.includes(entry))
})

for (const name of ['storage', 'tasks']) {
  test(`full host rejects an internal ${name} symlink`, { timeout: 20_000 }, async t => {
    const base = await mkdtemp(join(tmpdir(), 'cordiss-host-subdir-'))
    t.after(() => rm(base, { recursive: true, force: true }))
    const target = join(base, 'root'), outside = join(base, 'outside'), alias = join(base, 'data')
    await mkdir(target, { mode: 0o700 }); await mkdir(outside, { mode: 0o700 })
    await symlink(target, alias); await symlink(outside, join(target, name))
    await assert.rejects(startApplication({ port: 0, dataDirectory: alias, pluginStore: [] }), { code: 'unavailable' })
    assert.deepEqual(await readdir(outside), [])
  })
}
