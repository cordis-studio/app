import assert from 'node:assert/strict'
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { createStorageService } from '../src/storage.js'

const permissions = ['storage:read', 'storage:write', 'storage:delete', 'storage:quota']
const alice = { id: 'alice', kind: 'user', permissions }
const bob = { id: 'bob', kind: 'user', permissions }
const opts = principal => ({ refreshPrincipal: () => principal, withCurrentPrincipal: use => use(principal) })
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-empty-trash-'))
  const service = await createStorageService({ directory })
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }) })
  return { directory, service }
}
async function trashFolder(service, principal, name) {
  const scope = 'user:' + principal.id
  const folder = await service.mkdir(principal, scope, { name })
  await service.moveToTrash(principal, scope, folder.id)
  return folder
}
async function trashFile(service, principal, name, content = 'synthetic') {
  const scope = 'user:' + principal.id, bytes = Buffer.from(content)
  const file = await service.write(principal, scope, { name, size: bytes.length, body: Readable.from([bytes]) })
  const held = await service.read(principal, scope, file.id)
  await service.moveToTrash(principal, scope, file.id)
  return { file, held }
}

test('full snapshots page over 100 entries and isolate other users', async t => {
  const { service } = await fixture(t)
  const ids = []
  for (let index = 0; index < 105; index++) ids.push((await service.mkdir(alice, 'user:alice', { name: `folder-${index}` })).id)
  await service.moveManyToTrash(alice, 'user:alice', ids.slice(0, 100))
  await service.moveManyToTrash(alice, 'user:alice', ids.slice(100))
  const first = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  assert.equal(first.count, 105)
  assert.equal(first.entries.length, 100)
  assert.equal(first.nextOffset, 100)
  const page = await service.pageEmptyTrash(alice, 'user:alice', first.snapshot, 100, opts(alice))
  assert.equal(page.count, 105)
  assert.equal(page.entries.length, 5)
  assert.equal(page.nextOffset, null)
  assert.deepEqual(new Set([...first.entries, ...page.entries].map(entry => entry.id)), new Set(ids))
  const middle = await service.pageEmptyTrash(alice, 'user:alice', first.snapshot, 1, opts(alice))
  assert.equal(middle.entries.length, 100)
  assert.equal(middle.nextOffset, 101)
  assert.deepEqual(await service.pageEmptyTrash(alice, 'user:alice', first.snapshot, 105, opts(alice)),
    { count: 105, entries: [], nextOffset: null })
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', first.snapshot, 106, opts(alice)), { code: 'invalid_input' })
  const foreign = await trashFolder(service, bob, 'Other user')
  assert.equal((await service.pageEmptyTrash(alice, 'user:alice', first.snapshot, 0, opts(alice))).count, 105)
  await assert.rejects(service.pageEmptyTrash(bob, 'user:bob', first.snapshot, 0, opts(bob)), { code: 'conflict' })
  await assert.rejects(service.commitEmptyTrash(bob, 'user:bob', first.snapshot, opts(bob)), { code: 'conflict' })
  assert.deepEqual(await service.commitEmptyTrash(alice, 'user:alice', first.snapshot, opts(alice)), { deleted: 105 })
  assert.deepEqual(await service.listTrash(alice, 'user:alice'), [])
  assert.deepEqual((await service.listTrash(bob, 'user:bob')).map(item => item.id), [foreign.id])
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', first.snapshot, opts(alice)), { code: 'conflict' })
})

test('every own trash change invalidates even if the same set is later recreated', async t => {
  const { service } = await fixture(t)
  const first = await trashFolder(service, alice, 'First')
  const snapshot = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  const added = await trashFolder(service, alice, 'Added')
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', snapshot.snapshot, 0, opts(alice)), { code: 'conflict' })
  await service.restoreTrash(alice, 'user:alice', added.id)
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snapshot.snapshot, opts(alice)), { code: 'conflict' })
  const recreated = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  await service.restoreTrash(alice, 'user:alice', first.id)
  await service.moveToTrash(alice, 'user:alice', first.id)
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', recreated.snapshot, opts(alice)), { code: 'conflict' })
  const removed = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  await service.purgeTrash(alice, 'user:alice', first.id)
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', removed.snapshot, 0, opts(alice)), { code: 'conflict' })
  assert.deepEqual(await service.listTrash(alice, 'user:alice'), [])
})

test('empty snapshots, cancellation and per-user eviction are safe', async t => {
  const { service } = await fixture(t)
  const empty = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  assert.deepEqual({ count: empty.count, entries: empty.entries, nextOffset: empty.nextOffset },
    { count: 0, entries: [], nextOffset: null })
  assert.deepEqual(await service.commitEmptyTrash(alice, 'user:alice', empty.snapshot, opts(alice)), { deleted: 0 })
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', empty.snapshot, opts(alice)), { code: 'conflict' })
  const beforeAdd = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  const fresh = await trashFolder(service, alice, 'Fresh')
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', beforeAdd.snapshot, opts(alice)), { code: 'conflict' })
  assert.deepEqual((await service.listTrash(alice, 'user:alice')).map(entry => entry.id), [fresh.id])
  const cancelled = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  assert.deepEqual(await service.cancelEmptyTrash(alice, 'user:alice', cancelled.snapshot, opts(alice)), { ok: true })
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', cancelled.snapshot, 0, opts(alice)), { code: 'conflict' })
  const other = await service.prepareEmptyTrash(bob, 'user:bob', opts(bob))
  const own = []
  for (let i = 0; i < 5; i++) own.push(await service.prepareEmptyTrash(alice, 'user:alice', opts(alice)))
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', own[0].snapshot, 0, opts(alice)), { code: 'conflict' })
  assert.equal((await service.pageEmptyTrash(alice, 'user:alice', own[4].snapshot, 0, opts(alice))).count, 1)
  assert.equal((await service.pageEmptyTrash(bob, 'user:bob', other.snapshot, 0, opts(bob))).count, 0)
})

test('permission changes and unavailable locks cannot publish a snapshot', async t => {
  const { service } = await fixture(t)
  const { file, held } = await trashFile(service, alice, 'file.bin')
  const snap = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  const noRead = { ...alice, permissions: ['storage:delete'] }
  const noDelete = { ...alice, permissions: ['storage:read'] }
  await assert.rejects(service.prepareEmptyTrash(noRead, 'user:alice', opts(noRead)), { code: 'forbidden' })
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', snap.snapshot, 0, opts(noDelete)), { code: 'forbidden' })
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, { refreshPrincipal: () => alice }), { code: 'unavailable' })
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, {
    refreshPrincipal: () => alice, withCurrentPrincipal: use => use(noRead),
  }), { code: 'forbidden' })
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, {
    refreshPrincipal: () => alice, withCurrentPrincipal: use => use(bob),
  }), { code: 'forbidden' })
  const controller = new AbortController(); controller.abort()
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, { ...opts(alice), signal: controller.signal }), { code: 'aborted' })
  assert.deepEqual((await service.listTrash(alice, 'user:alice')).map(entry => entry.id), [file.id])
  assert.deepEqual(await service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, opts(alice)), { deleted: 1 })
  assert.equal(await text(held.stream), 'synthetic')
})

test('expired snapshots never expose entries or publish, including expiry inside the lock', async t => {
  const { service } = await fixture(t)
  const file = await trashFolder(service, alice, 'Expiring')
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const expired = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  now = 60 * 60 * 1000
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', expired.snapshot, 0, opts(alice)), { code: 'conflict' })
  const atCommit = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', atCommit.snapshot, {
    refreshPrincipal: () => alice, withCurrentPrincipal(use) { now += 60 * 60 * 1000; return use(alice) },
  }), { code: 'conflict' })
  assert.deepEqual((await service.listTrash(alice, 'user:alice')).map(entry => entry.id), [file.id])
})

test('unattended snapshots are released when their lifetime ends', async t => {
  const { service } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const snap = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  t.mock.timers.tick(60 * 60 * 1000)
  await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', snap.snapshot, 0, opts(alice)), { code: 'conflict' })
})

test('global snapshot exhaustion rejects preparation without evicting another user', async t => {
  const { service } = await fixture(t)
  const first = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  for (let index = 0; index < 255; index++) {
    const owner = { id: `user-${index}`, kind: 'user', permissions }
    await service.prepareEmptyTrash(owner, 'user:' + owner.id, opts(owner))
  }
  const extra = { id: 'user-extra', kind: 'user', permissions }
  await assert.rejects(service.prepareEmptyTrash(extra, 'user:user-extra', opts(extra)), { code: 'transfer_limit_exceeded' })
  assert.equal((await service.pageEmptyTrash(alice, 'user:alice', first.snapshot, 0, opts(alice))).count, 0)
})

test('cleanup failure reports uncertainty and recovery reclaims orphaned data', {
  skip: typeof process.getuid !== 'function' || process.getuid() === 0 ? 'requires an unprivileged POSIX user' : false,
}, async t => {
  const { service, directory } = await fixture(t)
  const { held } = await trashFile(service, alice, 'orphan.bin')
  const second = await trashFile(service, alice, 'orphan-two.bin', 'second')
  const snap = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  const blobs = join(directory, 'blobs'); await chmod(blobs, 0o500)
  try {
    await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, opts(alice)), { code: 'io_error' })
    assert.deepEqual(await service.listTrash(alice, 'user:alice'), [])
    assert.equal((await readdir(blobs)).length, 2)
    await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, opts(alice)), { code: 'conflict' })
  } finally { await chmod(blobs, 0o700) }
  assert.equal(await text(held.stream), 'synthetic')
  assert.equal(await text(second.held.stream), 'second')
  await service.close()
  const reopened = await createStorageService({ directory })
  try { assert.equal((await readdir(blobs)).length, 0) } finally { await reopened.close() }
})

test('a separate purge that publishes but fails cleanup invalidates an existing snapshot', {
  skip: typeof process.getuid !== 'function' || process.getuid() === 0 ? 'requires an unprivileged POSIX user' : false,
}, async t => {
  const { service, directory } = await fixture(t)
  const first = await trashFile(service, alice, 'first.bin')
  const second = await trashFile(service, alice, 'second.bin')
  const snap = await service.prepareEmptyTrash(alice, 'user:alice', opts(alice))
  const blobs = join(directory, 'blobs'); await chmod(blobs, 0o500)
  try {
    await assert.rejects(service.purgeTrash(alice, 'user:alice', first.file.id), { code: 'io_error' })
    await assert.rejects(service.pageEmptyTrash(alice, 'user:alice', snap.snapshot, 0, opts(alice)), { code: 'conflict' })
    await assert.rejects(service.commitEmptyTrash(alice, 'user:alice', snap.snapshot, opts(alice)), { code: 'conflict' })
    assert.deepEqual((await service.listTrash(alice, 'user:alice')).map(entry => entry.id), [second.file.id])
  } finally { await chmod(blobs, 0o700) }
  assert.equal(await text(first.held.stream), 'synthetic')
  assert.equal(await text(second.held.stream), 'synthetic')
})
