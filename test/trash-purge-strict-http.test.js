import assert from 'node:assert/strict'
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('trash purge returns io_error when post-commit disk cleanup fails', {
  timeout: 15_000,
  skip: typeof process.getuid !== 'function' || process.getuid() === 0 ? 'requires an unprivileged POSIX user' : false,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-trash-purge-http-'))
  const credentials = { username: 'trash-purge-fixture', password: 'fixture-purge-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const account = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  identity.close()
  let app
  const blobs = join(dir, 'storage/blobs')
  t.after(async () => { await chmod(blobs, 0o700).catch(() => {}); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const base = `/v1/plugins/storage/user/${account.id}`
  const request = (path, options = {}) => fetch(origin + path, { ...options, headers: { Cookie: cookie, Origin: origin, ...options.headers } })
  const upload = await request(base + '/files?name=fixture.bin', { method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('fixture') })
  assert.equal(upload.status, 201)
  const file = await upload.json()
  const moved = await request(base + '/trash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: file.id }) })
  assert.equal(moved.status, 201)
  const wrongOrigin = await request(base + '/trash/' + file.id, { method: 'DELETE', headers: { Origin: `http://localhost:${app.address.port}` } })
  assert.equal(wrongOrigin.status, 403)
  assert.equal((await (await request(base + '/trash')).json()).entries.length, 1)
  await chmod(blobs, 0o500)
  try {
    const result = await request(base + '/trash/' + file.id, { method: 'DELETE' })
    assert.equal(result.status, 500)
    assert.deepEqual(await result.json(), { error: 'io_error' })
    assert.equal((await (await request(base + '/trash')).json()).entries.length, 0)
    assert.equal((await readdir(blobs)).length, 1)
  } finally { await chmod(blobs, 0o700) }
  await app.close(); app = null
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  assert.equal((await readdir(blobs)).length, 0)
})
