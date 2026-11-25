import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { normalizeExternalSources, projectWebDavListing } from '../plugins/external-storage/server.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { maxDownloadBytes } from '../plugins/external-storage/transfer-limits.js'

const sample = Buffer.from([67, 111, 114, 100, 105, 115, 83, 0, 255])
function entry(href, props, status = '200 OK') {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat></d:response>`
}
const folder = '<d:resourcetype><d:collection/></d:resourcetype>'
const file = `<d:resourcetype/><d:getcontentlength>${sample.length}</d:getcontentlength><d:getlastmodified>Wed, 18 Nov 2026 19:30:00 GMT</d:getlastmodified>`
const document = rows => '<d:multistatus xmlns:d="DAV:">' + rows.join('') + '</d:multistatus>'

test('WebDAV lists successful direct children and rejects declarations and paths outside the collection', () => {
  const rows = document([
    entry('/vault/', folder),
    entry('/vault/Directory/', folder),
    entry('/vault/Hello%20world.dat', file),
    entry('/vault/inner/nested', file),
    entry('/other/escape', file),
    entry('https://different.invalid/vault/escape', file),
    entry('/vault/%2Fescape', file),
    entry('/vault/not-authorized', file, '403 Forbidden'),
  ])
  assert.deepEqual(projectWebDavListing(rows, new URL('https://dav.invalid/vault/')), {
    entries: [
      { name: 'Directory', kind: 'directory', size: null, updatedAt: null },
      { name: 'Hello world.dat', kind: 'file', size: sample.length, updatedAt: '2026-11-18T19:30:00.000Z' },
    ],
    truncated: false,
  })
  assert.throws(() => projectWebDavListing('<!DOCTYPE m>' + rows, new URL('https://dav.invalid/vault/')), /invalid_response/)
  assert.throws(() => normalizeExternalSources([{ id: 'bad', label: 'Bad', url: 'http://example.invalid/', subjects: ['user'] }]), /Invalid WebDAV URL/)
})

test('WebDAV preserves a known oversize even when its length is not a safe integer', () => {
  const lengths = [String(maxDownloadBytes), String(maxDownloadBytes + 1), '9007199254740992', '9'.repeat(500), '', '-1']
  const rows = lengths.map((length, index) => entry(`/vault/${index}.png`, `<d:resourcetype/><d:getcontentlength>${length}</d:getcontentlength>`))
  const entries = projectWebDavListing(document(rows), new URL('https://dav.invalid/vault/')).entries
  assert.equal(entries[0].size, maxDownloadBytes)
  assert.equal(entries[0].capabilities, undefined)
  for (const index of [1, 2, 3]) assert.equal(entries[index].capabilities.download, false)
  assert.equal(entries[2].size, null)
  for (const index of [4, 5]) {
    assert.equal(entries[index].size, null)
    assert.equal(entries[index].capabilities, undefined)
  }
})

test('an account can browse, download and import only its configured WebDAV source through CordisS', { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-webdav-'))
  const credentials = { username: 'webdav-fixture', password: randomBytes(24).toString('base64url') }
  const db = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  const caller = await db.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  db.close()
  const requests = []
  const slow = Promise.withResolvers()
  const webdav = createServer((request, response) => {
    requests.push([request.method, request.url, request.headers.depth])
    if (request.method === 'PROPFIND' && request.url === '/vault/') {
      request.resume()
      response.writeHead(207, { 'Content-Type': 'application/xml' }).end(document([
        entry('/vault/file.bin', file), entry('/vault/slow.bin', file),
      ]))
    } else if (request.method === 'GET' && request.url === '/vault/file.bin') {
      response.writeHead(200, { 'Content-Length': sample.length }).end(sample)
    } else if (request.method === 'GET' && request.url === '/vault/slow.bin') {
      response.writeHead(200, { 'Content-Length': sample.length })
      response.write(sample.subarray(0, 1))
      slow.resolve()
    } else response.writeHead(404).end()
  })
  webdav.listen(0, '127.0.0.1')
  await once(webdav, 'listening')
  let app
  t.after(async () => {
    await app?.close()
    await new Promise(resolve => webdav.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const url = 'http://127.0.0.1:' + webdav.address().port + '/vault/'
  app = await startApplication({
    port: 0, dataDirectory: directory,
    externalStorage: [
      { id: 'authorized', label: 'WebDAV fixture', url, subjects: [caller.id] },
      { id: 'hidden', label: 'Not visible', url, subjects: ['another-account'] },
    ],
  })
  const origin = 'http://127.0.0.1:' + app.address.port
  const base = origin + '/v1/plugins/external-storage'
  assert.equal((await fetch(base + '/sources')).status, 401)
  const login = await fetch(origin + '/v1/plugins/identity/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
  })
  assert.equal(login.status, 200)
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] }
  await login.arrayBuffer()
  const get = path => fetch(base + path, { headers })
  assert.deepEqual(await (await get('/sources')).json(), [{ id: 'authorized', label: 'WebDAV fixture', type: 'webdav', configured: true, editable: true }])
  assert.equal((await get('/listing?source=hidden')).status, 404)
  assert.equal((await get('/content?source=authorized&path=..%2Ffile.bin')).status, 400)
  assert.deepEqual((await (await get('/listing?source=authorized')).json()).entries.map(item => item.name), ['file.bin', 'slow.bin'])
  const content = await get('/content?source=authorized&path=file.bin')
  assert.equal(content.status, 200)
  assert.match(content.headers.get('content-disposition'), /^attachment;/)
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), sample)
  assert.deepEqual(requests, [['PROPFIND', '/vault/', '1'], ['GET', '/vault/file.bin', undefined]])

  function post(path, value) {
    return fetch(origin + path, {
      method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(value),
    })
  }
  const files = '/v1/plugins/storage/user/' + caller.id
  const targetResponse = await post(files + '/entries', { name: '外部文件', parentId: null })
  assert.equal(targetResponse.status, 201)
  const destination = await targetResponse.json()
  const invoke = input => post('/v1/actions/external-storage.import', { input })
  const target = { source: 'authorized', path: 'file.bin', parentId: destination.id }
  assert.equal((await invoke({ ...target, source: 'hidden' })).status, 403)
  assert.equal((await invoke({ ...target, path: '../file.bin' })).status, 400)
  async function start(input) {
    const response = await invoke(input)
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()).result.taskId
  }
  async function settled(id) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await (await fetch(origin + '/v1/plugins/tasks/status?id=' + id, { headers })).json()
      if (!['queued', 'running', 'cancelling'].includes(snapshot.status)) return snapshot
      await delay(25)
    }
    assert.fail('WebDAV import did not finish')
  }
  const saved = await settled(await start(target))
  assert.equal(saved.type, 'external-storage.import')
  assert.equal(saved.status, 'succeeded')
  assert.equal(saved.result.name, 'file.bin')
  assert.equal(saved.result.parentId, destination.id)
  assert.deepEqual(Buffer.from(await (await fetch(origin + files + '/entries/' + saved.result.fileId + '/content', { headers })).arrayBuffer()), sample)
  const duplicate = await settled(await start(target))
  assert.equal(duplicate.status, 'failed')
  assert.equal(duplicate.progress.phase, 'conflict')

  const cancellable = await start({ ...target, path: 'slow.bin' })
  await Promise.race([slow.promise, delay(2000).then(() => assert.fail('Remote body did not start'))])
  assert.equal((await post(`/v1/plugins/tasks/user/${caller.id}/items/${cancellable}/cancel`, {})).status, 200)
  assert.equal((await settled(cancellable)).status, 'cancelled')
  const children = await (await fetch(origin + files + '/entries?parentId=' + destination.id, { headers })).json()
  assert.deepEqual(children.map(item => item.id), [saved.result.fileId])
})
