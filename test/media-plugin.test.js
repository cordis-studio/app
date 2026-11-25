import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('media owns its library and delivers byte-range previews through CordisS', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-media-'))
  let app
  t.after(async () => {
    try { await app?.close() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  const credential = name => ({ username: name, password: randomBytes(24).toString('base64url') })
  const adminCredentials = credential('media-owner')
  const readerCredentials = credential('media-reader')
  const noReadCredentials = credential('media-no-storage-read')
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  let ownerId, token
  try {
    ownerId = (await identity.bootstrapAdministrator({ ...adminCredentials, permissions: administratorPermissions })).id
    const { principal } = await identity.login(adminCredentials)
    const groups = await Promise.all([
      identity.createGroup(principal, { name: 'Media readers', permissions: ['storage:access', 'storage:read'] }),
      identity.createGroup(principal, { name: 'Media entries only', permissions: ['storage:access'] }),
    ])
    await identity.createSubject(principal, { ...readerCredentials, kind: 'user', groupIds: [groups[0].id] })
    await identity.createSubject(principal, { ...noReadCredentials, kind: 'user', groupIds: [groups[1].id] })
    token = identity.createKey(principal, { name: 'Temporary media key', permissions: ['storage:access', 'storage:read'] }).token
    identity.logout(principal)
  } finally {
    identity.close()
  }

  app = await startApplication({ port: 0, dataDirectory: directory })
  const origin = 'http://127.0.0.1:' + app.address.port
  const media = '/v1/plugins/media/'
  const storage = '/v1/plugins/storage/user/' + ownerId
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const session = await login(adminCredentials)
  const reader = await login(readerCredentials)
  const noRead = await login(noReadCredentials)

  function request(path, { cookie = session, headers = {}, ...options } = {}) {
    return fetch(origin + path, { ...options, headers: { ...(cookie && { Cookie: cookie }), ...headers } })
  }
  function get(path, options) {
    return request(media + path, options)
  }
  async function upload(name, bytes, parentId) {
    const query = new URLSearchParams({ name })
    if (parentId) query.set('parentId', parentId)
    const response = await request(storage + '/files?' + query, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from(bytes),
    })
    assert.equal(response.status, 201)
    return response.json()
  }
  const folderResponse = await request(storage + '/entries', {
    method: 'POST', body: JSON.stringify({ name: 'Holiday' }),
    headers: { Origin: origin, 'Content-Type': 'application/json' },
  })
  assert.equal(folderResponse.status, 201)
  const folder = await folderResponse.json()
  const file = await upload('Coast.MP4', '0123456789', folder.id)
  const audio = await upload('Road.wav', 'a synthetic audio fixture')
  const picture = await upload('poster.png', 'a synthetic image fixture')
  const svg = await upload('not-a-preview.svg', '<svg/>')

  assert.equal((await get('library', { cookie: null })).status, 401)
  assert.equal((await get('library', { cookie: null, headers: { Authorization: 'Bearer ' + token } })).status, 403)
  assert.equal((await get('library', { cookie: noRead })).status, 403)
  const library = await (await get('library')).json()
  assert.deepEqual(library.entries.map(entry => entry.mediaType).sort(), ['audio', 'image', 'video'])
  const filtered = await (await get('library?type=video&q=COAST')).json()
  assert.equal(filtered.truncated, false)
  assert.equal(filtered.entries[0].id, file.id)
  assert.deepEqual(filtered.entries[0].path, ['Holiday'])
  assert.deepEqual((await (await get('library', { cookie: reader })).json()).entries, [])
  assert.equal((await get('content/' + file.id, { cookie: reader })).status, 404)
  assert.equal((await get('content/' + svg.id)).status, 415)
  assert.equal((await get('library?type=video&type=audio')).status, 400)
  const resume = 'resume?ids=' + [file.id, audio.id, picture.id].join(',')
  assert.deepEqual((await (await get(resume)).json()).entries.map(entry => entry.id), [file.id, audio.id])
  assert.deepEqual(await (await get(resume, { cookie: reader })).json(), { entries: [] })
  assert.equal((await get(resume, { cookie: noRead })).status, 403)
  assert.equal((await get('resume?ids=not-an-id')).status, 400)
  assert.equal((await get('resume?ids=' + Array(13).fill(file.id).join(','))).status, 400)

  const full = await get('content/' + file.id)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'video/mp4')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(full.headers.get('cache-control'), 'no-store')
  assert.equal(await full.text(), '0123456789')

  const range = await get('content/' + file.id, { headers: { Range: 'bytes=2-5' } })
  assert.equal(range.status, 206)
  assert.equal(range.headers.get('content-range'), 'bytes 2-5/10')
  assert.equal(range.headers.get('content-length'), '4')
  assert.equal(await range.text(), '2345')

  const suffix = await get('content/' + file.id, { headers: { Range: 'bytes=-3' } })
  assert.equal(suffix.status, 206)
  assert.equal(await suffix.text(), '789')
  const clamped = await get('content/' + file.id, { headers: { Range: 'bytes=8-200' } })
  assert.equal(clamped.status, 206)
  assert.equal(await clamped.text(), '89')

  const rejected = await get('content/' + file.id, { headers: { Range: 'bytes=10-' } })
  assert.equal(rejected.status, 416)
  assert.equal(rejected.headers.get('content-range'), 'bytes */10')
  const head = await get('content/' + file.id, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), '10')
  assert.equal(await head.text(), '')
  const moved = await request(storage + '/trash', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: audio.id }),
  })
  assert.equal(moved.status, 201)
  assert.deepEqual((await (await get(resume)).json()).entries.map(entry => entry.id), [file.id])
})
