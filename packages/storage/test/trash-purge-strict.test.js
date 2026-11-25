import assert from 'node:assert/strict'
import { access, chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { createStorageService } from '../src/storage.js'

const owner = { id: 'alice', kind: 'user', permissions: ['storage:read', 'storage:write', 'storage:delete', 'storage:quota'] }
const scope = 'user:alice'
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-trash-purge-strict-'))
  const service = await createStorageService({ directory })
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }) })
  return { directory, service }
}
async function seed(service, name, content, parentId = null) {
  const bytes = Buffer.from(content)
  return service.write(owner, scope, { name, parentId, size: bytes.length, body: Readable.from([bytes]) })
}

test('confirmed trash purge removes a complete tree and an open read can finish', async t => {
  const { directory, service } = await fixture(t)
  const folder = await service.mkdir(owner, scope, { name: 'Folder' })
  const child = await seed(service, 'child.bin', 'synthetic child', folder.id)
  const other = await seed(service, 'other.bin', 'keep')
  const inventory = JSON.parse(await readFile(join(directory, 'inventory.json'), 'utf8'))
  const blobPath = join(directory, 'blobs', inventory.entries.find(item => item.id === child.id).blobId)
  const held = await service.read(owner, scope, child.id)
  const previousQuota = await service.quota(owner, scope)
  await service.moveToTrash(owner, scope, folder.id)
  await access(blobPath)
  const noDelete = { ...owner, permissions: ['storage:read'] }
  await assert.rejects(service.purgeTrash(noDelete, scope, folder.id), { code: 'forbidden' })
  await assert.rejects(service.purgeTrash(owner, scope, folder.id, { refreshPrincipal: async () => noDelete }), { code: 'forbidden' })
  assert.equal((await service.listTrash(owner, scope))[0].id, folder.id)
  await service.purgeTrash(owner, scope, folder.id)
  assert.deepEqual(await service.listTrash(owner, scope), [])
  assert.deepEqual((await service.list(owner, scope)).map(item => item.id), [other.id])
  assert.equal(await text(held.stream), 'synthetic child')
  await assert.rejects(access(blobPath), { code: 'ENOENT' })
  await assert.rejects(service.restoreTrash(owner, scope, folder.id), { code: 'not_found' })
  assert.equal((await service.quota(owner, scope)).usedBytes, previousQuota.usedBytes - child.size)
})

test('trash purge reports cleanup failure and startup recovery removes the orphan', {
  skip: typeof process.getuid !== 'function' || process.getuid() === 0 ? 'requires an unprivileged POSIX user' : false,
}, async t => {
  const { directory, service } = await fixture(t)
  const file = await seed(service, 'orphan.bin', 'synthetic bytes')
  await service.moveToTrash(owner, scope, file.id)
  const blobs = join(directory, 'blobs')
  await chmod(blobs, 0o500)
  try {
    await assert.rejects(service.purgeTrash(owner, scope, file.id), { code: 'io_error' })
    assert.deepEqual(await service.listTrash(owner, scope), [])
    assert.equal((await readdir(blobs)).length, 1)
    await assert.rejects(service.restoreTrash(owner, scope, file.id), { code: 'not_found' })
  } finally { await chmod(blobs, 0o700) }
  await service.close()
  const reopened = await createStorageService({ directory })
  try {
    assert.deepEqual(await reopened.listTrash(owner, scope), [])
    assert.equal((await readdir(blobs)).length, 0)
  } finally { await reopened.close() }
})
