import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('isolated browser sessions can trash and restore files without compromising the active storage routes', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-trash-'))
  let app
  t.after(async () => {
    try { await app?.close() } finally { await rm(dataDirectory, { recursive: true, force: true }) }
  })
  const username = 'trash-fixture-user'
  const password = randomBytes(24).toString('base64url')
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let id
  try {
    ({ id } = await identity.bootstrapAdministrator({ username, password, permissions: administratorPermissions }))
  } finally {
    identity.close()
  }
  app = await startApplication({ port: 0, dataDirectory })
  const origin = 'http://127.0.0.1:' + app.address.port
  const fetchPage = (path, options) => fetch(origin + path, { ...options, signal: AbortSignal.timeout(5000) })
  const login = await fetchPage('/v1/plugins/identity/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200)
  const Cookie = login.headers.get('set-cookie').split(';')[0]
  await login.arrayBuffer()
  const namespace = '/v1/plugins/storage/user/' + id
  const trash = namespace + '/trash'
  const browser = (path, { method = 'GET', requestOrigin = origin, input, bytes } = {}) => {
    const headers = { Cookie, Origin: requestOrigin }
    if (input !== undefined) headers['Content-Type'] = 'application/json'
    if (bytes !== undefined) headers['Content-Type'] = 'application/octet-stream'
    return fetchPage(path, { method, headers, body: input === undefined ? bytes : JSON.stringify(input) })
  }
  assert.equal((await fetchPage(trash)).status, 401)
  assert.equal((await browser('/v1/plugins/storage/user/' + randomUUID() + '/trash')).status, 403)
  const folderResponse = await browser(namespace + '/entries', { method: 'POST', input: { name: 'Reports' } })
  assert.equal(folderResponse.status, 201)
  const folder = await folderResponse.json()
  const content = Buffer.from([0x52, 0x4D, 0xF7, 0x12])
  const upload = await browser(namespace + '/files?' + new URLSearchParams({ name: '验证.bin', parentId: folder.id }), {
    method: 'POST', bytes: content,
  })
  assert.equal(upload.status, 201)
  const file = await upload.json()
  const path = namespace + '/entries/' + file.id + '/content'
  const badOrigin = 'http://localhost:' + app.address.port
  const wrong = await browser(trash, { method: 'POST', requestOrigin: badOrigin, input: { id: folder.id } })
  assert.equal(wrong.status, 403)
  assert.equal((await browser(path)).status, 200)
  const move = await browser(trash, { method: 'POST', input: { id: folder.id } })
  assert.equal(move.status, 201)
  const trashed = await move.json()
  assert.equal(trashed.id, folder.id)
  assert.equal(trashed.size, content.length)
  assert.equal(trashed.name, 'Reports')
  assert.equal((await browser(path)).status, 404)
  assert.deepEqual((await (await browser(trash)).json()).entries, [trashed])
  assert.equal((await browser(trash + '/' + folder.id, { method: 'DELETE', requestOrigin: badOrigin })).status, 403)

  const restoration = await browser(trash + '/' + folder.id + '/restore', { method: 'POST', input: {} })
  assert.equal(restoration.status, 200)
  assert.equal((await restoration.json()).entry.id, folder.id)
  assert.deepEqual(Buffer.from(await (await browser(path)).arrayBuffer()), content)
  assert.equal((await browser(trash + '/' + file.id, { method: 'DELETE' })).status, 404)

  assert.equal((await browser(trash, { method: 'POST', input: { id: folder.id } })).status, 201)
  assert.equal((await browser(trash + '/' + folder.id, { method: 'DELETE' })).status, 204)
  assert.deepEqual((await (await browser(trash)).json()).entries, [])
  assert.equal((await browser(trash + '/' + folder.id + '/restore', { method: 'POST', input: {} })).status, 404)

  async function mkdir(name, parentId) {
    const response = await browser(namespace + '/entries', { method: 'POST', input: { name, parentId } })
    assert.equal(response.status, 201)
    return (await response.json()).id
  }
  const original = await mkdir('Batch parent')
  const child = await mkdir('Detached child', original)
  const sibling = await mkdir('Other selected entry')
  const selected = [original, sibling]
  const post = (suffix, ids, requestOrigin) => browser(trash + suffix, {
    method: 'POST', input: { ids }, requestOrigin,
  })
  const trashedIds = async () => (await (await browser(trash)).json()).entries.map(entry => entry.id)
  const visibleIds = async parentId => (await (await browser(namespace + '/entries' +
    (parentId ? '?parentId=' + parentId : ''))).json()).map(entry => entry.id)

  assert.equal((await post('', selected, badOrigin)).status, 403)
  assert.equal((await post('', [original, original])).status, 400)
  assert.equal((await post('', Array.from({ length: 101 }, () => randomUUID()))).status, 413)
  assert.equal((await post('', [original, child])).status, 409)
  assert.equal((await post('', [sibling, randomUUID()])).status, 404)
  assert.deepEqual(await trashedIds(), [])
  assert.ok((await visibleIds()).includes(sibling))
  assert.ok((await visibleIds(original)).includes(child))

  assert.equal((await post('', [child])).status, 201)
  const moveMany = await post('', selected)
  assert.equal(moveMany.status, 201)
  assert.deepEqual((await moveMany.json()).entries.map(entry => entry.id), selected)
  const all = [child, sibling, original]
  assert.equal((await post('/restore', all, badOrigin)).status, 403)
  const conflict = await mkdir('Other selected entry')
  assert.equal((await post('/restore', all)).status, 409)
  assert.deepEqual(new Set(await trashedIds()), new Set(all), 'A conflict leaves the entire batch in Trash')
  assert.ok(!(await visibleIds()).includes(original))
  assert.equal((await browser(namespace + '/entries/' + conflict, { method: 'DELETE' })).status, 204)

  const batch = await post('/restore', all)
  assert.equal(batch.status, 200)
  assert.deepEqual((await batch.json()).entries.map(({ entry, restoredToRoot }) =>
    ({ id: entry.id, parentId: entry.parentId, restoredToRoot })), [
    { id: child, parentId: original, restoredToRoot: false },
    { id: sibling, parentId: null, restoredToRoot: false },
    { id: original, parentId: null, restoredToRoot: false },
  ])
  assert.deepEqual(await trashedIds(), [])
  assert.deepEqual(await visibleIds(original), [child])

  await post('', [child])
  const replacement = await mkdir('Detached child', original)
  await post('', [original])
  assert.equal((await post('/restore', [original, child])).status, 409, 'Restoring together never duplicates a descendant name')
  assert.deepEqual(new Set(await trashedIds()), new Set([child, original]))
  assert.equal((await browser(trash + '/' + original + '/restore', { method: 'POST', input: {} })).status, 200)
  assert.deepEqual(await visibleIds(original), [replacement])
})
