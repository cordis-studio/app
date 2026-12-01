import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openIdentityStore } from '../plugins/identity/src/index.js'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'
import { openLocalPhotoBridgeServer } from '../src/drivers/local-photo-bridge-server.js'
import { fixture } from './fixtures/virtual-photo-sftp-fixture.mjs'
import { photo as jpegWithThumbnail } from './fixtures/jpeg-thumbnail-fixture.mjs'

test('local albums use current grants and support file writes without opening SSH', { timeout: 60_000 }, async t => {
  const temp = await mkdtemp('/tmp/cordiss-photo-host-')
  const data = join(temp, 'data'), album = join(temp, 'album'), ipc = join(data, '.local-photo-bridge')
  await mkdir(album); await mkdir(join(data, 'identity'), { recursive: true, mode: 0o700 })
  const jpeg = jpegWithThumbnail()
  await writeFile(join(album, 'picture.jpg'), jpeg)
  const adminCredentials = { username: 'local-admin', password: 'synthetic-local-admin-01!' }
  const readerCredentials = { username: 'local-reader', password: 'synthetic-local-reader-01!' }
  const identity = openIdentityStore({ databasePath: join(data, 'identity', 'identity.sqlite') })
  let admin
  try {
    admin = await identity.bootstrapAdministrator({ ...adminCredentials, permissions: administratorPermissions })
    const session = await identity.login(adminCredentials)
    const group = identity.createGroup(session.principal, { name: 'Other readers', permissions: ['storage:access', 'storage:read'] })
    await identity.createSubject(session.principal, { ...readerCredentials, kind: 'user', groupIds: [group.id] })
  } finally { identity.close() }
  const sftp = await fixture()
  let app, bridge, policy = true
  t.after(async () => {
    try { await app?.close(); await bridge?.close(); await new Promise(done => sftp.server.close(done)) }
    finally { await rm(temp, { recursive: true, force: true }) }
  })
  const start = () => startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory: data, pluginStore: [], hostFiles: [], externalStorage: [] },
    { verifySftpPolicy: async () => ({ allowed: policy, stamp: 'a'.repeat(64) }) })
  app = await start()
  let origin = `http://127.0.0.1:${app.address.port}`
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200); return response.headers.get('set-cookie').split(';')[0]
  }
  let cookie = await login(adminCredentials)
  async function action(name, input) {
    return fetch(origin + '/v1/actions/external-storage.' + name, { method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
  }
  const saved = await action('sftp-save-source', { label: 'Synthetic', host: sftp.source.host, port: sftp.source.port,
    username: sftp.source.username, fingerprint: sftp.source.fingerprint })
  assert.equal(saved.status, 200)
  const source = (await saved.json()).result; sftp.setPublicKey(source.publicKey)
  assert.equal((await action('sftp-activate', { id: source.id, revision: source.revision })).status, 200)
  const created = await action('photo-virtual-save', { source: source.id, label: 'Local album', parts: ['data'], groupIds: [] })
  assert.equal(created.status, 200)
  const photoSource = (await created.json()).result
  await app.close(); app = null
  await mkdir(ipc, { mode: 0o700 })
  await writeFile(join(ipc, 'config.json'), JSON.stringify({ version: 1, socketPath: join(ipc, 'service.sock'), roots: [{ photoId: photoSource.id,
    locationId: 'local-album', label: 'Local album', canonicalRoot: '/data', subjects: [admin.id] }] }), { mode: 0o600 })
  bridge = await openLocalPhotoBridgeServer({ socketPath: join(ipc, 'service.sock'), locations: [{ id: 'local-album', root: album }] })
  policy = false
  app = await start(); origin = `http://127.0.0.1:${app.address.port}`
  cookie = await login(adminCredentials)
  const reader = await login(readerCredentials), count = sftp.counts().authCount
  const get = (who, path) => fetch(origin + path, { headers: { Cookie: who } })
  const page = await get(cookie, '/v1/plugins/media/photos?' + new URLSearchParams({ source: photoSource.id }))
  assert.equal(page.status, 200)
  const photo = (await page.json()).entries.find(entry => entry.name === 'picture.jpg')
  assert.ok(photo)
  const thumbnail = await get(cookie, photo.thumbnailUrl)
  assert.equal(thumbnail.status, 200); assert.ok((await thumbnail.arrayBuffer()).byteLength < jpeg.length)
  const preview = await get(cookie, photo.previewUrl)
  assert.equal(preview.status, 200); assert.deepEqual(Buffer.from(await preview.arrayBuffer()), jpeg)
  assert.equal(sftp.counts().authCount, count)
  assert.notEqual((await get(reader, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: photoSource.id }))).status, 200)
  assert.deepEqual(await (await get(reader, '/v1/plugins/host-files/locations')).json(), [])
  const listingPath = '/v1/plugins/host-files/listing?location=local-album'
  const listing = await (await get(cookie, listingPath)).json()
  assert.equal(listing.capabilities.upload, true)
  const upload = await fetch(origin + '/v1/plugins/host-files/upload?location=local-album&name=new.jpg', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/octet-stream', 'X-Upload-Size': String(jpeg.length) }, body: jpeg,
  })
  assert.equal(upload.status, 204)
  assert.deepEqual(await readFile(join(album, 'new.jpg')), jpeg)
  const updated = await (await get(cookie, '/v1/plugins/media/photos?' + new URLSearchParams({ source: photoSource.id }))).json()
  assert.ok(updated.entries.some(entry => entry.name === 'new.jpg'))
  assert.equal(sftp.counts().authCount, count)
})
