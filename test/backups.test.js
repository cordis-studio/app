import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync, gunzipSync } from 'node:zlib'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageService } from '@personal-platform/storage'
import { createArchive, planArchive, readArchiveTree } from '../plugins/backups/archive.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

function extractFiles(archive) {
  const tar = gunzipSync(archive)
  const files = new Map()
  let path
  for (let offset = 0; offset < tar.length;) {
    const block = tar.subarray(offset, offset + 512)
    if (block.every(byte => byte === 0)) break
    assert.equal(block.subarray(257, 262).toString(), 'ustar')
    const name = block.subarray(0, 100).toString().split('\0')[0]
    const type = String.fromCharCode(block[156])
    const size = parseInt(block.subarray(124, 135).toString(), 8)
    const recorded = parseInt(block.subarray(148, 154).toString(), 8)
    const checksumInput = Buffer.from(block)
    checksumInput.fill(0x20, 148, 156)
    assert.equal(recorded, checksumInput.reduce((sum, byte) => sum + byte, 0))
    const bytes = tar.subarray(offset + 512, offset + 512 + size)
    if (type === 'x') {
      const record = /^([0-9]+) path=(.*)\n$/u.exec(bytes.toString())
      assert.equal(Number(record[1]), size)
      path = record[2]
    } else {
      files.set(path ?? name, type === '5' ? null : bytes)
      path = undefined
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

test('backup planning permits large files and rejects unsafe archive path segments', async () => {
  const signal = new AbortController().signal
  const entry = { id: 'fixture', name: 'fixture.txt', kind: 'file', size: 1 }
  const plan = replacement => planArchive({
    list: async () => [{ ...entry, ...replacement }], parentId: null, excludedRoot: '.cordiss-backups', signal,
  })
  assert.equal((await plan({ size: 80 * 1024 ** 2 })).entries[0].entry.size, 80 * 1024 ** 2)
  await assert.rejects(plan({ name: '../escaped.txt' }), { code: 'invalid_input' })
})

test('only bounded regular entries in a complete archive can be restored', async () => {
  const signal = new AbortController().signal
  const entry = { id: 'source', name: 'fixture.txt', kind: 'file', size: 1 }
  async function archive(path) {
    return buffer(createArchive({
      entries: [{ entry, path }],
      read: async () => ({ entry, stream: Readable.from([Buffer.from('x')]) }),
      signal, reportProgress() {}, authorize: async () => true,
    }))
  }
  const read = async value => {
    const items = []
    for await (const item of readArchiveTree(Readable.from([value]), signal)) {
      items.push(item.kind === 'file' ? { path: item.path, kind: item.kind, bytes: await buffer(item.body) } : item)
    }
    return items
  }
  assert.deepEqual(await read(await archive('fixture.txt')), [{ path: ['fixture.txt'], kind: 'file', bytes: Buffer.from('x') }])
  for (const path of ['../escape.txt', 'nested-without-parent/fixture.txt', '/absolute.txt']) {
    await assert.rejects(read(await archive(path)), { code: 'backup_invalid_archive' })
  }
  const tar = gunzipSync(await archive('fixture.txt'))
  tar[156] = '2'.charCodeAt(0)
  tar.fill(0x20, 148, 156)
  const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0)
  tar.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  await assert.rejects(read(gzipSync(tar)), { code: 'backup_invalid_archive' })
  await assert.rejects(read(gzipSync(tar.subarray(0, 512))), { code: 'backup_invalid_archive' })
})

test('tree staging is discarded on cancellation and reauthorization failure without publishing a folder', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-restores-'))
  const storage = await createStorageService({ directory, quotas: { defaultBytes: 32 } })
  t.after(async () => {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  })
  const actor = { kind: 'user', id: 'fixture', permissions: ['storage:read', 'storage:write', 'storage:quota'] }
  const namespace = 'user:' + actor.id
  const controller = new AbortController()
  const input = { name: 'Restored', items: [{ path: ['a.txt'], kind: 'file', bytes: Buffer.from('one') }] }
  await assert.rejects(storage.writeTree(actor, namespace, {
    ...input, signal: controller.signal,
    async onProgress() { controller.abort() },
  }), { code: 'aborted' })
  let checks = 0
  await assert.rejects(storage.writeTree(actor, namespace, {
    ...input, refreshPrincipal: async () => ++checks === 1 ? actor : null,
  }), { code: 'unauthenticated' })
  assert.deepEqual(await storage.list(actor, namespace), [])
  assert.deepEqual(await storage.quota(actor, namespace), { usedBytes: 0, reservedBytes: 0, limitBytes: 32 })
  await assert.rejects(storage.writeTree(actor, namespace, {
    name: 'Too large', items: [{ path: ['a.txt'], kind: 'file', bytes: Buffer.alloc(33) }],
  }), { code: 'quota_exceeded' })
  assert.equal((await storage.writeTree(actor, namespace, input)).name, 'Restored')
})

test('the backups plugin archives ordinary user files and confines listing, downloads and removal to the owner', {
  timeout: 15_000,
}, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-backups-'))
  let app
  t.after(async () => {
    try { await app?.close() } finally { await rm(dataDirectory, { recursive: true }) }
  })
  const adminCredentials = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') }
  const viewerCredentials = { username: 'fixture-viewer', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let admin
  try {
    admin = await identity.bootstrapAdministrator({ ...adminCredentials, permissions: administratorPermissions })
    const session = await identity.login(adminCredentials)
    const group = identity.createGroup(session.principal, { name: 'Fixture readers', permissions: ['storage:access', 'storage:read'] })
    await identity.createSubject(session.principal, { ...viewerCredentials, kind: 'user', groupIds: [group.id] })
    identity.logout(session.principal)
  } finally {
    identity.close()
  }
  app = await startApplication({ port: 0, dataDirectory })
  const origin = 'http://127.0.0.1:' + app.address.port
  const backups = '/v1/plugins/backups/archives'
  const action = '/v1/actions/backups.create'
  const files = `/v1/plugins/storage/user/${admin.id}`
  const auth = (cookie, type) => ({ Origin: origin, ...(cookie && { Cookie: cookie }), ...(type && { 'Content-Type': type }) })
  const post = (path, input, cookie) => fetch(origin + path, {
    method: 'POST', headers: auth(cookie, 'application/json'), body: JSON.stringify(input),
  })
  async function login(credentials) {
    const result = await post('/v1/plugins/identity/login', credentials)
    assert.equal(result.status, 200)
    await result.arrayBuffer()
    return result.headers.get('set-cookie').split(';', 1)[0]
  }
  const adminCookie = await login(adminCredentials)
  const viewerCookie = await login(viewerCredentials)
  const get = (path, cookie) => fetch(origin + path, { headers: auth(cookie) })
  const mkdir = async (name, parentId) => {
    const response = await post(files + '/entries', { name, parentId }, adminCookie)
    assert.equal(response.status, 201)
    return response.json()
  }
  const folder = await mkdir('资料', null)
  const long = await mkdir('归档文件'.repeat(12), folder.id)
  const leaf = '报告'.repeat(18) + '.txt'
  const payload = Buffer.from('数据\n')
  const params = new URLSearchParams({ name: leaf, parentId: long.id })
  const uploaded = await fetch(origin + files + '/files?' + params, {
    method: 'POST',
    headers: { ...auth(adminCookie, 'application/octet-stream'), 'X-Upload-Size': String(payload.length) },
    body: payload,
  })
  assert.equal(uploaded.status, 201)
  const source = await uploaded.json()

  assert.equal((await get(backups)).status, 401)
  assert.deepEqual(await (await get(backups, adminCookie)).json(), { archives: [] })
  assert.equal((await post(action, { input: { parentId: null } }, viewerCookie)).status, 403)
  assert.equal((await post(action, { input: { parentId: '../outside' } }, adminCookie)).status, 400)
  const accepted = await post(action, { input: { parentId: folder.id } }, adminCookie)
  assert.equal(accepted.status, 200)
  const { result: { taskId } } = await accepted.json()
  async function settled(id) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const snapshot = await (await get('/v1/plugins/tasks/status?id=' + id, adminCookie)).json()
      if (!['queued', 'running', 'cancelling'].includes(snapshot.status)) return snapshot
      await delay(25)
    }
    assert.fail('Backup task did not settle')
  }
  const snapshot = await settled(taskId)
  assert.equal(snapshot.status, 'succeeded')
  assert.equal(snapshot.result.entries, 2)
  const { archives } = await (await get(backups, adminCookie)).json()
  assert.equal(archives.length, 1)
  assert.equal(archives[0].id, snapshot.result.archiveId)
  assert.deepEqual(await (await get(backups, viewerCookie)).json(), { archives: [] })

  const archiveUrl = backups + '/' + archives[0].id
  assert.equal((await get(archiveUrl, viewerCookie)).status, 404)
  assert.equal((await get(backups + '/' + source.id, adminCookie)).status, 404)
  const contentsUrl = archiveUrl + '/contents'
  assert.equal((await get(contentsUrl)).status, 401)
  assert.equal((await get(contentsUrl, viewerCookie)).status, 404)
  assert.equal((await get(backups + '/' + source.id + '/contents', adminCookie)).status, 404)
  async function readRoot() {
    const response = await get(files + '/entries', adminCookie)
    assert.equal(response.status, 200)
    return response.json()
  }
  const root = await readRoot()
  const response = await get(contentsUrl, adminCookie)
  assert.equal(response.status, 200)
  const rounded = value => new Date(Math.floor(Date.parse(value) / 1000) * 1000).toISOString()
  assert.deepEqual(await response.json(), { entries: [
    { id: 0, parentId: null, name: long.name, kind: 'directory', size: null, updatedAt: rounded(long.updatedAt) },
    { id: 1, parentId: 0, name: leaf, kind: 'file', size: payload.length, updatedAt: rounded(source.updatedAt) },
  ] })
  assert.deepEqual(await readRoot(), root)
  const request = await get(archiveUrl, adminCookie)
  assert.equal(request.status, 200)
  assert.match(request.headers.get('content-disposition'), /^attachment; filename="cordiss-backup-.*\.tar\.gz"$/)
  const archived = extractFiles(Buffer.from(await request.arrayBuffer()))
  assert.deepEqual(archived, new Map([[long.name + '/', null], [long.name + '/' + leaf, payload]]))

  const invalid = Buffer.from('truncated archive')
  const storedFolder = root.find(entry => entry.name === '.cordiss-backups')
  const malformed = await fetch(origin + files + '/files?' + new URLSearchParams({
    name: 'cordiss-backup-20260101T000000Z-aabbccddeeff.tar.gz', parentId: storedFolder.id,
  }), {
    method: 'POST', headers: { ...auth(adminCookie, 'application/octet-stream'), 'X-Upload-Size': String(invalid.length) }, body: invalid,
  })
  assert.equal(malformed.status, 201)
  const failure = await get(backups + '/' + (await malformed.json()).id + '/contents', adminCookie)
  assert.equal(failure.status, 422)
  assert.deepEqual(await failure.json(), { error: 'backup_invalid_archive' })

  const restore = '/v1/actions/backups.restore'
  const restoration = { archiveId: archives[0].id, destinationId: null, name: '恢复资料' }
  assert.equal((await post(restore, { input: restoration }, viewerCookie)).status, 403)
  assert.equal((await post(restore, { input: { ...restoration, name: '../越界' } }, adminCookie)).status, 400)
  assert.equal((await post(restore, { input: { ...restoration, name: folder.name } }, adminCookie)).status, 409)
  const restoring = await post(restore, { input: restoration }, adminCookie)
  assert.equal(restoring.status, 200)
  const recovered = await settled((await restoring.json()).result.taskId)
  assert.equal(recovered.type, 'backups.restore')
  assert.equal(recovered.status, 'succeeded')
  assert.equal(recovered.result.name, restoration.name)
  assert.equal(recovered.result.entries, 2)
  const children = async parentId => (await get(files + '/entries?parentId=' + parentId, adminCookie)).json()
  const [createdFolder] = await children(recovered.result.folderId)
  assert.equal(createdFolder.name, long.name)
  const [createdFile] = await children(createdFolder.id)
  assert.equal(createdFile.name, leaf)
  assert.notEqual(createdFile.id, source.id)
  assert.deepEqual(Buffer.from(await (await get(files + '/entries/' + createdFile.id + '/content', adminCookie)).arrayBuffer()), payload)
  assert.equal((await post(restore, { input: restoration }, adminCookie)).status, 409)

  const remove = (cookie, requestOrigin = origin) => fetch(origin + archiveUrl, {
    method: 'DELETE', headers: { Cookie: cookie, Origin: requestOrigin },
  })
  assert.equal((await remove(adminCookie, 'http://example.invalid')).status, 403)
  assert.equal((await remove(viewerCookie)).status, 404)
  assert.equal((await remove(adminCookie)).status, 204)
  assert.equal((await get(archiveUrl, adminCookie)).status, 404)
  const original = await get(files + '/entries/' + source.id + '/content', adminCookie)
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), payload)
})
