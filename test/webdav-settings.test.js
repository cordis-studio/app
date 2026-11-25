import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const xml = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>'

test('WebDAV management protects credentials, permissions, revisions and configured sources', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-webdav-settings-'))
  const admin = { username: 'dav-admin', password: 'temporary-admin-password' }
  const viewer = { username: 'dav-viewer', password: 'temporary-viewer-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity', 'identity.sqlite') })
  const created = await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = identity.createGroup(principal, { name: 'Files users', permissions: ['storage:access', 'storage:read'] })
  await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] }); identity.close()
  const requests = []
  const pendingStreams = []
  const dav = createServer((request, response) => {
    requests.push({ method: request.method, auth: request.headers.authorization })
    request.resume()
    if (request.method === 'PROPFIND') response.writeHead(207, { 'Content-Type': 'application/xml' }).end(xml)
    else if (request.method === 'GET' && request.url === '/dav/slow.bin') {
      response.writeHead(200, { 'Content-Length': '100' }); response.write('x'); pendingStreams.push(response)
    }
    else response.writeHead(404).end()
  })
  dav.listen(0, '127.0.0.1'); await once(dav, 'listening')
  const url = `http://127.0.0.1:${dav.address().port}/dav/`
  const previousLegacySecret = process.env.CORDISS_TEST_WEBDAV_LEGACY_PASSWORD
  process.env.CORDISS_TEST_WEBDAV_LEGACY_PASSWORD = 'legacy-fixture-secret'
  t.after(() => {
    if (previousLegacySecret === undefined) delete process.env.CORDISS_TEST_WEBDAV_LEGACY_PASSWORD
    else process.env.CORDISS_TEST_WEBDAV_LEGACY_PASSWORD = previousLegacySecret
  })
  const config = { port: 0, dataDirectory: dir, pluginStore: [], externalStorage: [
    { id: 'legacy', label: 'Legacy', url, subjects: [created.id], username: 'legacy-user', passwordEnv: 'CORDISS_TEST_WEBDAV_LEGACY_PASSWORD' },
  ] }
  let app = await startApplication(config)
  t.after(async () => { await app?.close(); await new Promise(done => dav.close(done)); await rm(dir, { recursive: true, force: true }) })
  let origin = `http://127.0.0.1:${app.address.port}`
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  let adminCookie = await login(admin), viewerCookie = await login(viewer)
  async function invoke(name, input, cookie = adminCookie, requestOrigin = origin) {
    const response = await fetch(origin + '/v1/actions/external-storage.' + name, { method: 'POST',
      headers: { Origin: requestOrigin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
    return { status: response.status, body: await response.json() }
  }
  async function sources(cookie = adminCookie) {
    return (await fetch(origin + '/v1/plugins/external-storage/sources', { headers: { Cookie: cookie } })).json()
  }
  const draft = { label: 'Private DAV', url, username: 'fixture-user', password: 'fixture-secret' }
  assert.equal((await invoke('save-source', draft, viewerCookie)).status, 403)
  assert.equal((await invoke('save-source', draft, adminCookie, 'https://other.invalid')).status, 403)
  assert.equal((await invoke('save-source', { ...draft, url: 'file:///etc/passwd' })).status, 400)
  assert.equal((await invoke('save-source', { ...draft, username: '' })).status, 400)
  const createdSource = await invoke('save-source', draft)
  assert.equal(createdSource.status, 200)
  const source = createdSource.body.result
  assert.equal(source.hasPassword, true); assert.equal(source.revision, 1)
  assert.equal(JSON.stringify(createdSource.body).includes('fixture-secret'), false)
  assert.deepEqual(await sources(viewerCookie), [])
  assert.deepEqual((await sources()).map(row => row.label).sort(), ['Legacy', 'Private DAV'])
  assert.equal((await invoke('source-details', { id: source.id }, viewerCookie)).status, 403)
  const tested = await invoke('test-source', { id: source.id, revision: source.revision, label: source.label, url, username: source.username })
  assert.equal(tested.status, 200)
  assert.equal(requests.at(-1).auth, 'Basic ' + Buffer.from('fixture-user:fixture-secret').toString('base64'))
  const streaming = await fetch(origin + '/v1/plugins/external-storage/content?source=' + source.id + '&path=slow.bin',
    { headers: { Cookie: adminCookie } })
  assert.equal(streaming.status, 200)
  const completeStream = streaming.arrayBuffer().then(() => true, () => false)
  const edit = await invoke('save-source', { id: source.id, revision: source.revision, label: 'Renamed DAV', url, username: source.username })
  assert.equal(edit.status, 200); assert.equal(edit.body.result.revision, 2); assert.equal(edit.body.result.hasPassword, true)
  pendingStreams.shift().end('x'.repeat(99))
  assert.equal(await completeStream, true, 'Renaming a location does not interrupt an existing transfer')
  assert.equal((await invoke('test-source', { id: source.id, revision: 2, label: 'Renamed DAV', url, username: source.username })).status, 200)
  assert.equal(requests.at(-1).auth, 'Basic ' + Buffer.from('fixture-user:fixture-secret').toString('base64'))
  assert.equal((await invoke('save-source', { id: source.id, revision: 1, label: 'Stale', url, username: source.username })).status, 409)
  assert.equal((await invoke('remove-source', { id: source.id, revision: 1 })).status, 409)
  const secondStream = await fetch(origin + '/v1/plugins/external-storage/content?source=' + source.id + '&path=slow.bin',
    { headers: { Cookie: adminCookie } })
  const secondComplete = secondStream.arrayBuffer().then(() => true, () => false)
  const credentialsChanged = await invoke('save-source', { id: source.id, revision: 2, label: 'Renamed DAV', url, username: 'updated-user' })
  assert.equal(credentialsChanged.status, 200)
  assert.equal(await secondComplete, false, 'Changing credentials aborts reads using the previous connection')
  const database = await readFile(join(dir, 'plugin-state', 'state.sqlite'))
  const wal = await readFile(join(dir, 'plugin-state', 'state.sqlite-wal')).catch(() => Buffer.alloc(0))
  assert.equal(Buffer.concat([database, wal]).includes(Buffer.from('fixture-secret')), false)
  const legacy = await invoke('source-details', { id: 'legacy' })
  assert.equal(legacy.body.result.revision, 0); assert.equal(legacy.body.result.hasPassword, true)
  const editedLegacy = await invoke('save-source', { id: 'legacy', revision: 0, label: 'Renamed legacy', url, username: 'legacy-user' })
  assert.equal(editedLegacy.status, 200)
  assert.equal((await invoke('test-source', { id: 'legacy', revision: 1, label: 'Renamed legacy', url, username: 'legacy-user' })).status, 200)
  assert.equal(requests.at(-1).auth, 'Basic ' + Buffer.from('legacy-user:legacy-fixture-secret').toString('base64'))
  await app.close(); config.externalStorage[0].subjects = ['another-account']
  app = await startApplication(config); origin = `http://127.0.0.1:${app.address.port}`
  adminCookie = await login(admin)
  assert.deepEqual((await sources()).map(row => row.label), ['Renamed DAV'], 'A legacy override cannot retain revoked grants')
  assert.equal((await invoke('source-details', { id: 'legacy' })).status, 404)
  config.externalStorage[0].subjects = [created.id]
  await app.close(); app = await startApplication(config); origin = `http://127.0.0.1:${app.address.port}`
  adminCookie = await login(admin); viewerCookie = await login(viewer)
  assert.deepEqual((await sources()).map(row => row.label).sort(), ['Renamed DAV', 'Renamed legacy'])
  assert.deepEqual(await sources(viewerCookie), [])
  const loaded = await invoke('source-details', { id: source.id })
  assert.equal(loaded.body.result.hasPassword, true)
  assert.equal(JSON.stringify(loaded.body).includes('fixture-secret'), false)
  assert.equal((await invoke('remove-source', { id: source.id, revision: 3 })).status, 200)
  assert.equal((await invoke('remove-source', { id: 'legacy', revision: 1 })).status, 200)
  assert.deepEqual(await sources(), [])
  assert.ok(requests.every(request => request.method !== 'DELETE'), 'Removing locations never deletes remote files')
  await app.close(); app = await startApplication(config); origin = `http://127.0.0.1:${app.address.port}`
  adminCookie = await login(admin)
  assert.deepEqual(await sources(), [], 'Legacy removal persists across restarts')
})
