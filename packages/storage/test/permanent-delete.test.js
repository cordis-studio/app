import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createStorageService } from '../src/storage.js'

const permissions = ['storage:read', 'storage:write', 'storage:delete', 'storage:quota']
const alice = { id: 'alice', kind: 'user', permissions }
const scope = 'user:alice'
const upload = (name, content, parentId = null, options = {}) => {
  const bytes = Buffer.from(content)
  return { name, parentId, size: bytes.length, body: Readable.from([bytes]), ...options }
}
const options = principal => ({ refreshPrincipal: async () => principal, withCurrentPrincipal: use => use(principal) })
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-permanent-delete-'))
  const service = await createStorageService({ directory })
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }) })
  return { service, directory }
}

test('atomic permanent deletion removes selected files and full subtrees without creating trash', async t => {
  const { service, directory } = await fixture(t)
  const folder = await service.mkdir(alice, scope, { name: 'Folder' })
  const child = await service.write(alice, scope, upload('child.txt', 'child', folder.id))
  const file = await service.write(alice, scope, upload('other.txt', 'other'))
  const untouched = await service.write(alice, scope, upload('keep.txt', 'keep'))
  const blobsBefore = await readdir(join(directory, 'blobs'))
  const held = await service.read(alice, scope, file.id)
  const prepared = await service.preparePermanentDelete(alice, scope, [folder.id, file.id], options(alice))
  const bob = { ...alice, id: 'bob' }
  await assert.rejects(service.commitPermanentDelete(bob, 'user:bob', prepared.snapshot, options(bob)), { code: 'conflict' })
  assert.deepEqual(prepared.entries.map(item => item.id), [folder.id, file.id])
  assert.deepEqual(await service.commitPermanentDelete(alice, scope, prepared.snapshot, options(alice)), { deleted: 2 })
  assert.deepEqual((await service.list(alice, scope)).map(item => item.id), [untouched.id])
  assert.deepEqual(await service.listTrash(alice, scope), [])
  assert.equal((await readdir(join(directory, 'blobs'))).length, blobsBefore.length - 2)
  assert.equal(await text(held.stream), 'other', 'An already-open read survives unlink until its stream closes')
  await assert.rejects(service.read(alice, scope, child.id), { code: 'not_found' })
  await assert.rejects(service.commitPermanentDelete(alice, scope, prepared.snapshot, options(alice)), { code: 'conflict' })
  const inventory = JSON.parse(await readFile(join(directory, 'inventory.json'), 'utf8'))
  assert.ok(!inventory.entries.some(item => item.id === folder.id || item.id === child.id || item.id === file.id))
})

test('overlapping selections, cancellations and changes never partially delete a tree', async t => {
  const { service } = await fixture(t)
  const folder = await service.mkdir(alice, scope, { name: 'Folder' })
  const child = await service.write(alice, scope, upload('child.txt', 'child', folder.id))
  const file = await service.write(alice, scope, upload('other.txt', 'other'))
  await assert.rejects(service.preparePermanentDelete(alice, scope, [folder.id, child.id], options(alice)), { code: 'conflict' })
  const cancelled = await service.preparePermanentDelete(alice, scope, [file.id], options(alice))
  assert.deepEqual(await service.cancelPermanentDelete(alice, scope, cancelled.snapshot, options(alice)), { ok: true })
  await assert.rejects(service.commitPermanentDelete(alice, scope, cancelled.snapshot, options(alice)), { code: 'conflict' })

  const changed = await service.preparePermanentDelete(alice, scope, [folder.id, file.id], options(alice))
  await service.move(alice, scope, child.id, { name: 'changed.txt' })
  await service.move(alice, scope, child.id, { name: 'child.txt' })
  await assert.rejects(service.commitPermanentDelete(alice, scope, changed.snapshot, options(alice)), { code: 'conflict' })
  assert.equal((await service.list(alice, scope)).length, 2)
  assert.equal((await service.list(alice, scope, { parentId: folder.id })).length, 1)
  assert.deepEqual(await service.listTrash(alice, scope), [])
})

test('in-flight writes, missing lock and revoked authorization fail closed', async t => {
  const { service } = await fixture(t)
  const folder = await service.mkdir(alice, scope, { name: 'Folder' })
  const file = await service.write(alice, scope, upload('file.txt', 'original', folder.id))
  const snapshot = await service.preparePermanentDelete(alice, scope, [folder.id], options(alice))
  const body = new PassThrough(), controller = new AbortController()
  const pending = service.write(alice, scope, { name: 'in-flight.txt', parentId: folder.id, size: 4, body, signal: controller.signal })
  body.write('a')
  for (let i = 0; i < 100 && !(await service.quota(alice, scope)).reservedBytes; i++) await delay(5)
  assert.ok((await service.quota(alice, scope)).reservedBytes > 0)
  await assert.rejects(service.commitPermanentDelete(alice, scope, snapshot.snapshot, options(alice)), { code: 'conflict' })
  controller.abort(); await assert.rejects(pending)
  const lockless = await service.preparePermanentDelete(alice, scope, [file.id], options(alice))
  await assert.rejects(service.commitPermanentDelete(alice, scope, lockless.snapshot, { refreshPrincipal: async () => alice }), { code: 'unavailable' })
  const revoked = { ...alice, permissions: ['storage:read'] }
  await assert.rejects(service.commitPermanentDelete(alice, scope, lockless.snapshot, {
    refreshPrincipal: async () => alice, withCurrentPrincipal: use => use(revoked),
  }), { code: 'forbidden' })
  const anotherAccount = { ...alice, id: 'bob' }
  await assert.rejects(service.commitPermanentDelete(alice, scope, lockless.snapshot, {
    refreshPrincipal: async () => alice, withCurrentPrincipal: use => use(anotherAccount),
  }), { code: 'forbidden' })
  await assert.rejects(service.preparePermanentDelete(revoked, scope, [file.id], options(revoked)), { code: 'forbidden' })
  assert.equal((await service.list(alice, scope, { parentId: folder.id }))[0].id, file.id)
  assert.deepEqual(await service.listTrash(alice, scope), [])
})

test('parallel confirmations publish only one deletion and invalidate the other snapshot', async t => {
  const { service } = await fixture(t)
  const file = await service.write(alice, scope, upload('file.txt', 'once'))
  const first = await service.preparePermanentDelete(alice, scope, [file.id], options(alice))
  const second = await service.preparePermanentDelete(alice, scope, [file.id], options(alice))
  const results = await Promise.allSettled([
    service.commitPermanentDelete(alice, scope, first.snapshot, options(alice)),
    service.commitPermanentDelete(alice, scope, second.snapshot, options(alice)),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'conflict')
  assert.deepEqual(await service.list(alice, scope), [])
  assert.deepEqual(await service.listTrash(alice, scope), [])
})

test('failed physical cleanup reports uncertainty and a later reopen reclaims the orphan', {
  skip: typeof process.getuid !== 'function' || process.getuid() === 0 ? 'requires an unprivileged POSIX user' : false,
}, async t => {
  const { service, directory } = await fixture(t)
  const file = await service.write(alice, scope, upload('orphan.txt', 'cleanup'))
  const snapshot = await service.preparePermanentDelete(alice, scope, [file.id], options(alice))
  const blobs = join(directory, 'blobs')
  await chmod(blobs, 0o500)
  try {
    await assert.rejects(service.commitPermanentDelete(alice, scope, snapshot.snapshot, options(alice)), { code: 'io_error' })
    assert.deepEqual(await service.list(alice, scope), [])
    assert.equal((await readdir(blobs)).length, 1)
  } finally { await chmod(blobs, 0o700) }
  await service.close()
  const reopened = await createStorageService({ directory })
  try {
    assert.deepEqual(await reopened.list(alice, scope), [])
    assert.equal((await readdir(blobs)).length, 0)
  } finally { await reopened.close() }
})
