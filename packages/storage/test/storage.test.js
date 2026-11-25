import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createStorageService } from '../src/storage.js'

const ownPermissions = ['storage:read', 'storage:write', 'storage:delete', 'storage:quota']
const alice = { kind: 'user', id: 'alice', permissions: ownPermissions }
const aliceSpace = 'user:alice'

function upload(name, content, options = {}) {
  const chunk = Buffer.from(content)
  return { name, size: chunk.length, body: Readable.from(chunk), ...options }
}

function rejectsCode(operation, code) {
  return assert.rejects(async () => operation(), { code })
}

async function fixture(t, quotas, getGroupIds) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-storage-'))
  let service
  t.after(async () => {
    try {
      await service?.close()
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
  return {
    directory,
    async open(options = {}) {
      service = await createStorageService({ directory, quotas, getGroupIds, ...options })
      return service
    },
    async close() {
      await service.close()
      service = undefined
    },
  }
}

async function waitForReservation(service, bytes) {
  const signal = AbortSignal.timeout(2500)
  while ((await service.quota(alice, aliceSpace)).reservedBytes !== bytes) {
    await delay(5, undefined, { signal })
  }
}

async function withDeadline(promise) {
  const controller = new AbortController()
  try {
    const timeout = delay(2500, undefined, { signal: controller.signal }).then(() => {
      assert.fail('Operation did not settle before the deadline')
    })
    return await Promise.race([promise, timeout])
  } finally {
    controller.abort()
  }
}

test('enforces separate identity, operation, namespace, and delegated plugin permissions', async (t) => {
  const service = await (await fixture(t)).open()
  const bob = { kind: 'user', id: 'bob', permissions: ownPermissions }
  const sameNamedService = { kind: 'service', id: 'alice', permissions: ownPermissions }
  const pluginSpace = 'plugin:vault'
  const privateFolder = await service.mkdir(alice, aliceSpace, { name: 'Alice folder' })
  const privateFile = await service.write(alice, aliceSpace, upload('notes', 'synthetic private data', {
    parentId: privateFolder.id,
  }))

  await rejectsCode(() => service.list(undefined, aliceSpace), 'unauthenticated')
  await rejectsCode(() => service.list(bob, aliceSpace), 'forbidden')
  await rejectsCode(() => service.read(sameNamedService, aliceSpace, privateFile.id), 'forbidden')
  assert.deepEqual(await service.list(sameNamedService, 'service:alice'), [])

  const sharedReader = { ...bob, permissions: ['storage:read:user:alice'] }
  assert.deepEqual(await service.list(sharedReader, aliceSpace), [privateFolder])
  const read = await service.read(sharedReader, aliceSpace, privateFile.id)
  assert.equal(await text(read.stream), 'synthetic private data')
  await rejectsCode(() => service.remove(sharedReader, aliceSpace, privateFile.id), 'forbidden')
  await rejectsCode(() => service.quota(sharedReader, aliceSpace), 'forbidden')
  await rejectsCode(() => service.read(bob, 'user:bob', privateFile.id), 'not_found')

  await rejectsCode(() => service.list(alice, pluginSpace), 'forbidden')
  const actor = {
    ...alice,
    permissions: [...ownPermissions, 'storage:write:plugin:vault'],
    plugin: { id: 'vault', permissions: ['storage:read:plugin:vault'] },
  }
  await rejectsCode(() => service.list(actor, pluginSpace), 'forbidden')
  await rejectsCode(() => service.list(actor, aliceSpace), 'forbidden')
  await rejectsCode(() => service.write(actor, pluginSpace, upload('archive', 'x')), 'forbidden')
  actor.plugin.permissions.push('storage:write:plugin:vault', 'storage:read:user:alice')
  const pluginFile = await service.write(actor, pluginSpace, upload('archive', 'synthetic ciphertext'))
  assert.deepEqual(await service.list(actor, aliceSpace), [privateFolder])
  actor.permissions.push('storage:read:plugin:vault')
  assert.deepEqual(await service.list(actor, pluginSpace), [pluginFile])
  await rejectsCode(() => service.read(actor, pluginSpace, privateFile.id), 'not_found')
})

test('uses stable IDs across directory moves and reopen and exposes path-free file streams', async (t) => {
  const disk = await fixture(t)
  let service = await disk.open()
  const parent = await service.mkdir(alice, aliceSpace, { name: '文件' })
  const child = await service.mkdir(alice, aliceSpace, { parentId: parent.id, name: 'Nested' })
  const payload = async function* () {
    yield Buffer.from('one ')
    yield Buffer.from('two')
  }
  const file = await service.write(alice, aliceSpace, {
    parentId: child.id,
    name: 'report.txt',
    size: 7,
    body: payload(),
  })

  for (const name of ['..', 'bad/name', 'bad\\name', 'bad\0name', '\u0344'.repeat(100)]) {
    await rejectsCode(() => service.mkdir(alice, aliceSpace, { name }), 'invalid_input')
  }
  await rejectsCode(() => service.mkdir(alice, aliceSpace, { name: parent.name }), 'conflict')
  await rejectsCode(() => service.move(alice, aliceSpace, parent.id, { parentId: child.id }), 'conflict')
  await rejectsCode(() => service.remove(alice, aliceSpace, parent.id), 'conflict')

  const moved = await service.move(alice, aliceSpace, file.id, { parentId: null, name: 'moved.txt' })
  assert.equal(moved.id, file.id)
  assert.equal(moved.parentId, null)
  assert.equal(moved.size, 7)
  assert.deepEqual(await service.list(alice, aliceSpace, { parentId: child.id }), [])
  await service.remove(alice, aliceSpace, child.id)
  await service.remove(alice, aliceSpace, parent.id)

  await disk.close()
  service = await disk.open()
  assert.deepEqual(await service.list(alice, aliceSpace), [moved])
  const read = await service.read(alice, aliceSpace, moved.id)
  assert.deepEqual(read.entry, moved)
  assert.equal(read.stream.path, undefined)
  assert.equal(read.stream.fd, undefined)
  assert.equal(JSON.stringify(read.entry).includes(disk.directory), false)
  const sources = []
  read.stream.on('unpipe', source => sources.push(source))
  assert.equal(await text(read.stream), 'one two')
  assert.ok(sources.every(source => !('fd' in source) && !('path' in source)))

  await service.remove(alice, aliceSpace, moved.id)
  await rejectsCode(() => service.read(alice, aliceSpace, moved.id), 'not_found')
  assert.equal((await service.quota(alice, aliceSpace)).usedBytes, 0)
})

test('journals a trashed subtree across reopen and restores without replacing a live entry', async t => {
  const disk = await fixture(t, { defaultBytes: 10 })
  const owner = { ...alice, credential: { kind: 'session' } }
  let service = await disk.open({ initializeUserHomes: true })
  await service.list(owner, aliceSpace)
  const reports = await service.mkdir(owner, aliceSpace, { name: 'Reports' })
  const nested = await service.mkdir(owner, aliceSpace, { parentId: reports.id, name: 'Nested' })
  const file = await service.write(owner, aliceSpace, upload('data.bin', 'abcd', { parentId: nested.id }))
  const snapshot = async () => JSON.parse(await readFile(join(disk.directory, 'inventory.json'), 'utf8'))
  assert.equal((await snapshot()).version, 3)

  const removed = await service.moveToTrash(owner, aliceSpace, nested.id)
  assert.deepEqual(removed, {
    id: nested.id, name: 'Nested', kind: 'directory', size: 4,
    originalParentId: reports.id, originalPath: ['Reports'], deletedAt: removed.deletedAt,
  })
  assert.ok(Number.isFinite(Date.parse(removed.deletedAt)))
  assert.equal((await snapshot()).version, 4)
  assert.deepEqual(await service.list(owner, aliceSpace, { parentId: reports.id }), [])
  await rejectsCode(() => service.read(owner, aliceSpace, file.id), 'not_found')
  await rejectsCode(() => service.write(owner, aliceSpace, upload('too much', '1234567')), 'quota_exceeded')
  assert.equal((await service.quota(owner, aliceSpace)).usedBytes, 4)
  await disk.close()

  service = await disk.open()
  assert.deepEqual(await service.listTrash(owner, aliceSpace), [removed])
  const sameName = await service.mkdir(owner, aliceSpace, { parentId: reports.id, name: nested.name })
  await rejectsCode(() => service.restoreTrash(owner, aliceSpace, nested.id), 'conflict')
  assert.deepEqual(await service.listTrash(owner, aliceSpace), [removed])
  assert.deepEqual(await service.list(owner, aliceSpace, { parentId: reports.id }), [sameName])
  const restored = await service.restoreTrash(owner, aliceSpace, nested.id, { name: 'Recovered' })
  assert.equal(restored.entry.id, nested.id)
  assert.equal(restored.entry.parentId, reports.id)
  assert.equal(restored.entry.name, 'Recovered')
  assert.equal(restored.restoredToRoot, false)
  assert.equal(await text((await service.read(owner, aliceSpace, file.id)).stream), 'abcd')

  await service.moveToTrash(owner, aliceSpace, nested.id)
  await service.remove(owner, aliceSpace, sameName.id)
  await service.remove(owner, aliceSpace, reports.id)
  const fallback = await service.restoreTrash(owner, aliceSpace, nested.id)
  assert.equal(fallback.restoredToRoot, true)
  assert.equal(fallback.entry.parentId, null)
  assert.equal(await text((await service.read(owner, aliceSpace, file.id)).stream), 'abcd')
  await service.moveToTrash(owner, aliceSpace, nested.id)
  await service.purgeTrash(owner, aliceSpace, nested.id)
  assert.deepEqual(await service.listTrash(owner, aliceSpace), [])
  assert.equal((await service.quota(owner, aliceSpace)).usedBytes, 0)
  assert.deepEqual(await readdir(join(disk.directory, 'blobs')), [])
  await rejectsCode(() => service.restoreTrash(owner, aliceSpace, nested.id), 'not_found')
})

test('blocks trash changes for delegated identities, revoked authorization, and unfinished uploads', async t => {
  const service = await (await fixture(t)).open()
  const directory = await service.mkdir(alice, aliceSpace, { name: 'Reports' })
  const impersonating = { kind: 'user', id: 'bob', permissions: ownPermissions.map(cap => cap + ':user:alice') }
  await rejectsCode(() => service.listTrash(impersonating, aliceSpace), 'forbidden')
  await rejectsCode(() => service.moveToTrash(impersonating, aliceSpace, directory.id), 'forbidden')
  await rejectsCode(() => service.moveToTrash({
    ...alice, plugin: { id: 'reports', permissions: ['storage:delete:user:alice'] },
  }, aliceSpace, directory.id), 'forbidden')
  await rejectsCode(() => service.moveToTrash(alice, aliceSpace, directory.id, {
    refreshPrincipal: () => ({ ...alice, permissions: ['storage:read'] }),
  }), 'forbidden')
  const started = Promise.withResolvers()
  const controller = new AbortController()
  const request = service.moveToTrash(alice, aliceSpace, directory.id, {
    signal: controller.signal,
    refreshPrincipal: () => { started.resolve(); return new Promise(() => {}) },
  })
  await started.promise
  controller.abort()
  await rejectsCode(() => request, 'aborted')
  assert.deepEqual(await service.listTrash(alice, aliceSpace), [])
  const stream = new PassThrough()
  const writing = service.write(alice, aliceSpace, { name: 'busy', parentId: directory.id, body: stream, size: 1 })
  await waitForReservation(service, 1)
  await rejectsCode(() => service.moveToTrash(alice, aliceSpace, directory.id), 'conflict')
  stream.end('x')
  const file = await writing
  assert.equal(await text((await service.read(alice, aliceSpace, file.id)).stream), 'x')
})

test('initializes default folders once for the authenticated browser looking at its own home', async (t) => {
  const disk = await fixture(t)
  let service = await disk.open()
  const document = await service.write(alice, aliceSpace, upload('文档', 'Keep my file'))
  const parent = await service.mkdir(alice, aliceSpace, { name: 'Existing folder' })
  await disk.close()
  const options = { initializeUserHomes: true }
  service = await disk.open(options)
  const browser = { ...alice, credential: { kind: 'session' } }
  const readOnly = { ...browser, permissions: ['storage:read'] }
  const foreignHome = 'user:bob'
  const delegated = { ...browser, plugin: { id: 'files', permissions: ['storage:read:user:alice'] } }

  assert.deepEqual(await service.list(browser, aliceSpace, { parentId: parent.id }), [])
  assert.deepEqual(await service.list(alice, aliceSpace), [parent, document])
  assert.deepEqual(await service.list(delegated, aliceSpace), [parent, document])
  assert.deepEqual(await service.list({ ...browser, permissions: ['storage:read:user:bob'] }, foreignHome), [])
  await rejectsCode(() => service.list({ ...browser, permissions: [] }, aliceSpace), 'forbidden')

  const results = await Promise.all([
    service.list(readOnly, aliceSpace),
    service.list(browser, aliceSpace),
  ])
  assert.deepEqual(results[0], results[1])
  assert.deepEqual(new Set(results[0].map(entry => entry.name)),
    new Set(['Existing folder', '文档', '图库', '音乐', '视频', '下载']))
  assert.deepEqual(results[0].find(entry => entry.name === '文档'), document)
  assert.ok(results[0].filter(entry => entry.id !== document.id)
    .every(entry => entry.kind === 'directory' && entry.parentId === null && entry.size === 0))
  await rejectsCode(() => service.mkdir(readOnly, aliceSpace, { name: 'read-only directory' }), 'forbidden')

  const music = results[0].find(entry => entry.name === '音乐')
  const gallery = results[0].find(entry => entry.name === '图库')
  await service.remove(browser, aliceSpace, music.id)
  const renamed = await service.move(browser, aliceSpace, gallery.id, { name: 'Private photos' })
  const expected = results[0].filter(entry => entry.id !== music.id)
    .map(entry => entry.id === gallery.id ? renamed : entry)
  await disk.close()
  service = await disk.open()
  assert.deepEqual(new Set(await service.list(alice, aliceSpace)), new Set(expected))
  await service.mkdir(alice, aliceSpace, { name: 'Extra folder' })
  await disk.close()
  service = await disk.open(options)
  const restored = await service.list(browser, aliceSpace)
  assert.deepEqual(new Set(restored.filter(entry => entry.name !== 'Extra folder')), new Set(expected))
  assert.ok(!restored.some(entry => entry.name === '音乐' || entry.name === '图库'))
  assert.deepEqual(await service.list({ ...browser, permissions: ['storage:read:user:bob'] }, foreignHome), [])
})

test('leaves an in-flight upload using a default home name intact', async (t) => {
  const service = await (await fixture(t)).open({ initializeUserHomes: true })
  const browser = { ...alice, credential: { kind: 'session' } }
  const body = new PassThrough()
  const uploaded = service.write(browser, aliceSpace, { name: '文档', size: 1, body })
  try {
    await waitForReservation(service, 1)
    assert.deepEqual(await service.list(browser, aliceSpace), [])
    body.end('x')
    const file = await uploaded
    const root = await service.list(browser, aliceSpace)
    assert.equal(root.length, 5)
    assert.deepEqual(root.find(entry => entry.name === '文档'), file)
  } finally {
    body.destroy()
    await Promise.allSettled([uploaded])
  }
})

test('applies storage policy overrides, restrictive group limits and namespace defaults', async (t) => {
  const quotas = {
    users: { alice: 10 },
    groups: { wide: 20, tight: 8 },
    memberships: { alice: ['wide', 'tight'], bob: ['wide', 'tight'] },
    namespaces: { 'plugin:vault': 12, 'service:cache': 0 },
    defaultBytes: 100,
  }
  const service = await (await fixture(t, quotas)).open()
  const bob = { ...alice, id: 'bob', groups: ['wide'] }
  const cache = { ...alice, kind: 'service', id: 'cache' }
  const pluginReader = { ...alice, permissions: ['storage:quota:plugin:vault'] }
  assert.equal((await service.quota(alice, aliceSpace)).limitBytes, 10)
  assert.equal((await service.quota(bob, 'user:bob')).limitBytes, 8)
  assert.equal((await service.quota({ ...alice, id: 'default' }, 'user:default')).limitBytes, 100)
  assert.equal((await service.quota(pluginReader, 'plugin:vault')).limitBytes, 12)
  assert.equal((await service.quota(cache, 'service:cache')).limitBytes, 0)
  await rejectsCode(() => service.write(cache, 'service:cache', upload('nonempty', 'x')), 'quota_exceeded')
  const empty = await service.write(cache, 'service:cache', upload('empty', ''))
  assert.equal(empty.size, 0)
})

test('reads live group limits for the target owner rather than the requesting actor', async t => {
  const memberships = new Map([['alice', ['wide']], ['bob', ['tight']]])
  const owners = []
  const quotas = {
    groups: { wide: 20, tight: 8 },
    memberships: { alice: ['tight'] },
    defaultBytes: 100,
  }
  const service = await (await fixture(t, quotas, owner => {
    owners.push(owner)
    return memberships.get(owner) ?? []
  })).open()
  const bob = {
    kind: 'user',
    id: 'bob',
    groupIds: ['tight'],
    permissions: ['storage:quota:user:alice', 'storage:write:user:alice', 'storage:quota'],
  }
  assert.equal((await service.quota(bob, 'user:bob')).limitBytes, 8)
  assert.equal((await service.quota(bob, aliceSpace)).limitBytes, 20)
  await service.write(bob, aliceSpace, upload('delegated', '123456789'))

  memberships.set('alice', ['wide', 'tight'])
  assert.equal((await service.quota(alice, aliceSpace)).limitBytes, 8)
  assert.deepEqual(await service.quota(bob, aliceSpace), { limitBytes: 8, usedBytes: 9, reservedBytes: 0 })
  await rejectsCode(() => service.write(bob, aliceSpace, upload('over-quota', 'x')), 'quota_exceeded')
  assert.ok(owners.slice(1).every(owner => owner === 'alice'))

  memberships.set('alice', [])
  assert.equal((await service.quota(alice, aliceSpace)).limitBytes, 100)
  // A malformed authoritative result must not silently extend the quota.
  memberships.set('alice', ['invalid id'])
  await rejectsCode(() => service.quota(alice, aliceSpace), 'unavailable')
})

test('reserves declared bytes while streaming and rejects a concurrent overflow', async (t) => {
  const service = await (await fixture(t, { defaultBytes: 10 })).open()
  const body = new PassThrough()
  const first = service.write(alice, aliceSpace, { name: 'first', size: 8, body })
  first.catch(() => {})
  try {
    await waitForReservation(service, 8)
    assert.deepEqual(await service.quota(alice, aliceSpace), {
      usedBytes: 0,
      reservedBytes: 8,
      limitBytes: 10,
    })
    assert.deepEqual(await service.list(alice, aliceSpace), [])
    await rejectsCode(() => service.write(alice, aliceSpace, upload('overflow', '123')), 'quota_exceeded')
    await service.write(alice, aliceSpace, upload('fits', '12'))
    body.end('12345678')
    await first
    assert.deepEqual(await service.quota(alice, aliceSpace), {
      usedBytes: 10,
      reservedBytes: 0,
      limitBytes: 10,
    })
  } finally {
    body.destroy()
    await Promise.allSettled([first])
  }
})

test('replacement keeps stable IDs, makes a full reservation, and preserves earlier readers', async (t) => {
  const saved = 'a'.repeat(192 * 1024)
  const service = await (await fixture(t, { defaultBytes: saved.length + 4 })).open()
  const file = await service.write(alice, aliceSpace, upload('replaced.txt', saved))

  await rejectsCode(() => service.write(alice, aliceSpace, upload(file.name, 'x')), 'conflict')
  await rejectsCode(() => service.replace(alice, aliceSpace, file.id, upload('', 'large')), 'quota_exceeded')
  await rejectsCode(() => service.replace(alice, aliceSpace, file.id, upload('', 'x', {
    size: 4,
  })), 'size_mismatch')
  assert.deepEqual(await service.list(alice, aliceSpace), [file])
  assert.equal(await text((await service.read(alice, aliceSpace, file.id)).stream), saved)

  const old = await service.read(alice, aliceSpace, file.id)
  const body = new PassThrough()
  const replacing = service.replace(alice, aliceSpace, file.id, { size: 4, body })
  replacing.catch(() => {})
  try {
    await waitForReservation(service, 4)
    assert.deepEqual(await service.list(alice, aliceSpace), [file])
    assert.equal((await service.quota(alice, aliceSpace)).usedBytes, saved.length)
    await rejectsCode(() => service.replace(alice, aliceSpace, file.id, upload('', 'x')), 'conflict')
    await rejectsCode(() => service.remove(alice, aliceSpace, file.id), 'conflict')
    body.end('new!')

    const next = await replacing
    assert.equal(next.id, file.id)
    assert.equal(next.name, file.name)
    assert.equal(next.createdAt, file.createdAt)
    assert.equal(next.size, 4)
    assert.deepEqual(await service.list(alice, aliceSpace), [next])
    assert.equal(await text(old.stream), saved)
    assert.equal(await text((await service.read(alice, aliceSpace, file.id)).stream), 'new!')
    assert.deepEqual(await service.quota(alice, aliceSpace), {
      usedBytes: 4,
      reservedBytes: 0,
      limitBytes: saved.length + 4,
    })
  } finally {
    body.destroy()
    old.stream.destroy()
    await Promise.allSettled([replacing])
  }
})

test('refreshes write authority only after staging and preserves a revoked replacement', async (t) => {
  const disk = await fixture(t, { defaultBytes: 32 })
  const service = await disk.open()
  const original = await service.write(alice, aliceSpace, upload('existing', 'original'))
  const catalog = join(disk.directory, 'inventory.json')
  const before = await readFile(catalog)
  const refreshing = Promise.withResolvers()
  const currentPrincipal = Promise.withResolvers()
  let refreshCalls = 0
  const replacement = service.replace(alice, aliceSpace, original.id, upload('', 'replacement', {
    async refreshPrincipal() {
      refreshCalls += 1
      refreshing.resolve()
      return currentPrincipal.promise
    },
  }))
  const rejected = assert.rejects(replacement, { code: 'forbidden' })
  rejected.catch(() => {})
  const revoked = { ...alice, permissions: ['storage:read', 'storage:quota'] }

  try {
    await withDeadline(refreshing.promise)
    const blobs = join(disk.directory, 'blobs')
    const pendingWrites = await Promise.all((await readdir(blobs)).map((name) => readFile(join(blobs, name), 'utf8')))
    assert.deepEqual(pendingWrites.sort(), ['original', 'replacement'])
    assert.deepEqual(await readFile(catalog), before)
    currentPrincipal.resolve(revoked)
    await rejected
  } finally {
    currentPrincipal.resolve(revoked)
    await Promise.allSettled([rejected])
  }

  assert.equal(refreshCalls, 1)
  assert.equal(await text((await service.read(alice, aliceSpace, original.id)).stream), 'original')
  assert.deepEqual(await service.list(alice, aliceSpace), [original])
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  assert.equal((await readdir(join(disk.directory, 'blobs'))).length, 1)
  assert.deepEqual(await service.quota(alice, aliceSpace), {
    usedBytes: 8, reservedBytes: 0, limitBytes: 32,
  })

  const sameUserWithWrite = { ...alice, permissions: ['storage:write'] }
  const updated = await service.replace(alice, aliceSpace, original.id, upload('', 'authorized', {
    refreshPrincipal: async () => sameUserWithWrite,
  }))
  assert.equal(updated.id, original.id)
  assert.equal(await text((await service.read(alice, aliceSpace, original.id)).stream), 'authorized')
})

test('write refresh requires the original authenticated identity and capability', async (t) => {
  const disk = await fixture(t, { defaultBytes: 20 })
  const service = await disk.open()
  const scopedWrite = ['storage:write:user:alice']
  const rejectedPrincipals = [
    [null, 'unauthenticated'],
    [{ ...alice, id: 'bob', permissions: scopedWrite }, 'forbidden'],
    [{ ...alice, kind: 'service', permissions: scopedWrite }, 'forbidden'],
  ]
  for (const [currentPrincipal, code] of rejectedPrincipals) {
    let refreshCalls = 0
    await rejectsCode(() => service.write(alice, aliceSpace, upload('create', 'new', {
      async refreshPrincipal() {
        refreshCalls += 1
        return currentPrincipal
      },
    })), code)
    assert.equal(refreshCalls, 1)
    assert.deepEqual(await service.list(alice, aliceSpace), [])
    assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
    assert.deepEqual(await readdir(join(disk.directory, 'blobs')), [])
    assert.deepEqual(await service.quota(alice, aliceSpace), {
      usedBytes: 0, reservedBytes: 0, limitBytes: 20,
    })
  }

  await rejectsCode(() => service.write({ ...alice, permissions: [] }, aliceSpace, upload('create', 'new', {
    refreshPrincipal: async () => assert.fail('Refresh must follow initial authorization'),
  })), 'forbidden')
  const created = await service.write(alice, aliceSpace, upload('create', 'new', {
    refreshPrincipal: async () => ({ ...alice, permissions: scopedWrite }),
  }))
  assert.equal(await text((await service.read(alice, aliceSpace, created.id)).stream), 'new')
})

test('close cancels an upload awaiting permission refresh and releases the writer lease', async (t) => {
  const disk = await fixture(t, { defaultBytes: 8 })
  let service = await disk.open()
  const refreshing = Promise.withResolvers()
  const currentPrincipal = Promise.withResolvers()
  const pending = service.write(alice, aliceSpace, upload('pending', '12345678', {
    async refreshPrincipal() {
      refreshing.resolve()
      return currentPrincipal.promise
    },
  }))
  const aborted = assert.rejects(pending, { code: 'aborted' })
  aborted.catch(() => {})

  try {
    await withDeadline(refreshing.promise)
    await withDeadline(disk.close())
    await withDeadline(aborted)
    assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
    assert.deepEqual(await readdir(join(disk.directory, 'blobs')), [])
    service = await disk.open()
    assert.deepEqual(await service.list(alice, aliceSpace), [])
    assert.deepEqual(await service.quota(alice, aliceSpace), {
      usedBytes: 0, reservedBytes: 0, limitBytes: 8,
    })
    await service.write(alice, aliceSpace, upload('pending', '12345678'))
  } finally {
    currentPrincipal.resolve(alice)
    await Promise.allSettled([aborted])
  }
})

test('failed and aborted uploads release reservations, hide errors, and leave no temporary files', async (t) => {
  const disk = await fixture(t, { defaultBytes: 8 })
  const service = await disk.open()
  const brokenBody = Readable.from((async function* () {
    yield Buffer.from('ab')
    throw new Error(join(disk.directory, 'synthetic-secret'))
  })())
  await assert.rejects(
    service.write(alice, aliceSpace, { name: 'broken', size: 8, body: brokenBody }),
    (error) => {
      assert.equal(error.code, 'io_error')
      assert.equal(error.message.includes(disk.directory), false)
      assert.equal(error.path, undefined)
      return true
    },
  )
  await rejectsCode(() => service.write(alice, aliceSpace, upload('short', '1', { size: 2 })), 'size_mismatch')
  await rejectsCode(() => service.write(alice, aliceSpace, upload('long', '12', { size: 1 })), 'size_mismatch')

  const body = new PassThrough()
  const controller = new AbortController()
  const aborted = service.write(alice, aliceSpace, {
    name: 'abort',
    size: 8,
    body,
    signal: controller.signal,
  })
  const observed = assert.rejects(aborted, { code: 'aborted' })
  try {
    await waitForReservation(service, 8)
  } finally {
    controller.abort()
    await observed
  }

  assert.deepEqual(await service.list(alice, aliceSpace), [])
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  assert.deepEqual(await readdir(join(disk.directory, 'blobs')), [])
  const retried = await service.write(alice, aliceSpace, upload('abort', '12345678'))
  assert.equal(retried.size, 8)
})

test('aborting a write does not wait for a stalled producer', async (t) => {
  for (const kind of ['async iterable', 'Node stream']) {
    await t.test(kind, async (subtest) => {
      const disk = await fixture(subtest, { defaultBytes: 8 })
      let service = await disk.open()
      const started = Promise.withResolvers()
      const pending = Promise.withResolvers()
      const source = {
        [Symbol.asyncIterator]() { return this },
        next() {
          started.resolve()
          return pending.promise
        },
      }
      const body = kind === 'Node stream' ? Readable.from(source) : source
      const controller = new AbortController()
      const written = service.write(alice, aliceSpace, {
        name: 'stalled',
        size: 8,
        body,
        signal: controller.signal,
      })
      const aborted = assert.rejects(written, { code: 'aborted' })
      aborted.catch(() => {})

      try {
        await withDeadline(started.promise)
        controller.abort()
        await withDeadline(aborted)
        assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
        assert.equal((await service.quota(alice, aliceSpace)).reservedBytes, 0)
        await withDeadline(disk.close())
        service = await disk.open()
        assert.deepEqual(await service.list(alice, aliceSpace), [])
        await service.write(alice, aliceSpace, upload('stalled', '12345678'))
      } finally {
        controller.abort()
        pending.resolve({ done: true })
        await Promise.allSettled([aborted])
      }
    })
  }
})

test('invalid chunks and early source closure fail without leaving a reservation', async (t) => {
  const disk = await fixture(t, { defaultBytes: 8 })
  const service = await disk.open()
  await rejectsCode(() => service.write(alice, aliceSpace, {
    name: 'wrong-chunk',
    size: 8,
    body: Readable.from([Buffer.from('ab'), { unsupported: true }]),
  }), 'invalid_input')

  const body = new PassThrough()
  const reading = once(body, 'resume')
  const controller = new AbortController()
  const failed = assert.rejects(service.write(alice, aliceSpace, {
    name: 'early-close',
    size: 8,
    body,
    signal: controller.signal,
  }), { code: 'io_error' })
  failed.catch(() => {})
  try {
    await withDeadline(reading)
    body.destroy()
    await withDeadline(failed)
  } finally {
    controller.abort()
    await Promise.allSettled([failed])
  }

  // Simulate a Node stream whose error arrives before the queued reservation starts.
  const earlyError = new Promise((resolve, reject) => {
    setImmediate(() => {
      const earlyBody = new PassThrough()
      earlyBody.destroy(new Error('Input failed before the reservation'))
      service.write(alice, aliceSpace, { name: 'early-error', size: 8, body: earlyBody })
        .then(resolve, reject)
    })
  })
  await assert.rejects(earlyError, { code: 'io_error' })

  assert.deepEqual(await service.list(alice, aliceSpace), [])
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  assert.equal((await service.quota(alice, aliceSpace)).reservedBytes, 0)
})

test('process interruption discards uncommitted writes and recovers the durable catalog', async (t) => {
  const disk = await fixture(t, { defaultBytes: 8 })
  let service = await disk.open()
  const committed = await service.write(alice, aliceSpace, upload('committed', 'data'))
  await disk.close()

  const { href: storageUrl } = new URL('../src/storage.js', import.meta.url)
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { PassThrough } from 'node:stream'
    import { setTimeout } from 'node:timers/promises'
    import { readdir, stat } from 'node:fs/promises'
    import { join } from 'node:path'
    const { createStorageService } = await import(process.argv[1])
    const directory = process.argv[2]
    const service = await createStorageService({ directory, quotas: { defaultBytes: 8 } })
    const principal = { kind: 'user', id: 'alice', permissions: ['storage:write'] }
    const body = new PassThrough()
    service.write(principal, 'user:alice', { name: 'interrupted', size: 4, body })
      .catch((error) => { throw error })
    body.write('ab')
    const staging = join(directory, 'staging')
    while (true) {
      const [filename] = await readdir(staging)
      if (filename && (await stat(join(staging, filename))).size === 2) break
      await setTimeout(5)
    }
    process.send('partial write on disk')
    await new Promise(() => setInterval(() => {}, 1000))
  `, storageUrl, disk.directory], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const exited = once(child, 'exit')
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  try {
    const result = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(5000) }).then(([message]) => message),
      exited.then(([code, signal]) => assert.fail(`Writer exited early (${code ?? signal}): ${stderr}`)),
    ])
    assert.equal(result, 'partial write on disk')
    await rejectsCode(async () => {
      const concurrent = await createStorageService({ directory: disk.directory })
      await concurrent.close()
    }, 'unavailable')
  } finally {
    child.kill('SIGKILL')
    await exited
  }

  const orphan = join(disk.directory, 'blobs', randomUUID())
  await writeFile(orphan, 'orphaned data')
  service = await disk.open()
  assert.deepEqual(await service.list(alice, aliceSpace), [committed])
  assert.equal(await text((await service.read(alice, aliceSpace, committed.id)).stream), 'data')
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  await assert.rejects(readFile(orphan), { code: 'ENOENT' })
  assert.equal((await service.quota(alice, aliceSpace)).reservedBytes, 0)
  await service.write(alice, aliceSpace, upload('interrupted', '1234'))
})

test('an object blob symlink cannot redirect an authorized read outside of the store', async (t) => {
  const disk = await fixture(t)
  const service = await disk.open()
  const file = await service.write(alice, aliceSpace, upload('blob', 'same bytes'))
  const external = await mkdtemp(join(tmpdir(), 'cordiss-storage-sentinel-'))
  t.after(() => rm(external, { recursive: true, force: true }))
  const sentinel = join(external, 'sentinel')
  await writeFile(sentinel, 'other data')
  const blobs = join(disk.directory, 'blobs')
  const [blobId] = await readdir(blobs)
  const blob = join(blobs, blobId)
  await unlink(blob)
  await symlink(sentinel, blob)

  await rejectsCode(async () => text((await service.read(alice, aliceSpace, file.id)).stream), 'io_error')
  assert.equal(await readFile(sentinel, 'utf8'), 'other data')
})

test('a corrupt catalog fails closed without deleting blobs or rewriting the catalog', async (t) => {
  const disk = await fixture(t)
  const service = await disk.open()
  await service.write(alice, aliceSpace, upload('durable', 'saved'))
  await disk.close()

  const blobs = join(disk.directory, 'blobs')
  const [blobId] = await readdir(blobs)
  const catalog = join(disk.directory, 'inventory.json')
  const damaged = '{"version":1,"entries":'
  await writeFile(catalog, damaged)
  await assert.rejects(disk.open, { code: 'unavailable' })
  assert.equal(await readFile(catalog, 'utf8'), damaged)
  assert.equal(await readFile(join(blobs, blobId), 'utf8'), 'saved')

  await unlink(catalog)
  await assert.rejects(disk.open, { code: 'unavailable' })
  await assert.rejects(readFile(catalog), { code: 'ENOENT' })
  assert.equal(await readFile(join(blobs, blobId), 'utf8'), 'saved')
})

test('copies a managed subtree with independent file content and moves the batch atomically across restart', async t => {
  const disk = await fixture(t, { defaultBytes: 32 })
  let service = await disk.open()
  const source = await service.mkdir(alice, aliceSpace, { name: 'source' })
  const nested = await service.mkdir(alice, aliceSpace, { name: 'nested', parentId: source.id })
  const target = await service.mkdir(alice, aliceSpace, { name: 'target' })
  const leaf = await service.write(alice, aliceSpace, upload('contents', 'one', { parentId: nested.id }))
  const standalone = await service.write(alice, aliceSpace, upload('other', 'two'))

  const [copied, copiedFile] = await service.transfer(alice, aliceSpace, {
    ids: [source.id, standalone.id], mode: 'copy', parentId: target.id,
  })
  assert.notEqual(copied.id, source.id)
  assert.notEqual(copiedFile.id, standalone.id)
  assert.equal(copied.parentId, target.id)
  const [copiedNested] = await service.list(alice, aliceSpace, { parentId: copied.id })
  const [copiedLeaf] = await service.list(alice, aliceSpace, { parentId: copiedNested.id })
  assert.notEqual(copiedNested.id, nested.id)
  assert.notEqual(copiedLeaf.id, leaf.id)
  assert.equal(await text((await service.read(alice, aliceSpace, copiedLeaf.id)).stream), 'one')
  assert.equal((await service.quota(alice, aliceSpace)).usedBytes, 12)

  await rejectsCode(() => service.transfer(alice, aliceSpace, {
    ids: [source.id, standalone.id], mode: 'move', parentId: target.id,
  }), 'conflict')
  assert.deepEqual((await service.list(alice, aliceSpace)).map(entry => entry.name), ['other', 'source', 'target'])
  const moved = await service.transfer(alice, aliceSpace, {
    ids: [source.id, standalone.id], mode: 'move', parentId: copied.id,
  })
  assert.deepEqual(moved.map(entry => [entry.id, entry.parentId]), [
    [source.id, copied.id], [standalone.id, copied.id],
  ])

  await disk.close()
  service = await disk.open()
  await service.replace(alice, aliceSpace, leaf.id, upload('contents', 'new'))
  assert.equal(await text((await service.read(alice, aliceSpace, leaf.id)).stream), 'new')
  assert.equal(await text((await service.read(alice, aliceSpace, copiedLeaf.id)).stream), 'one')
  assert.equal(await text((await service.read(alice, aliceSpace, copiedFile.id)).stream), 'two')
})

test('managed transfers reject overlapping, oversized and unauthorized requests and clean up a revoked copy', async t => {
  const disk = await fixture(t, { defaultBytes: 9 })
  const service = await disk.open()
  const source = await service.mkdir(alice, aliceSpace, { name: 'source' })
  const target = await service.mkdir(alice, aliceSpace, { name: 'target' })
  const nested = await service.mkdir(alice, aliceSpace, { name: 'nested', parentId: source.id })
  const entry = await service.write(alice, aliceSpace, upload('content', 'bytes', { parentId: source.id }))
  const small = await service.write(alice, aliceSpace, upload('smaller', 'b'))
  const execute = (ids, parentId, mode = 'copy', extras = {}, principal = alice) =>
    service.transfer(principal, aliceSpace, { ids, parentId, mode, ...extras })

  await rejectsCode(() => execute([source.id, entry.id], target.id), 'conflict')
  await rejectsCode(() => execute([source.id], nested.id, 'move'), 'conflict')
  await rejectsCode(() => execute([source.id], nested.id), 'conflict')
  await rejectsCode(() => execute([source.id, source.id], target.id), 'invalid_input')
  await rejectsCode(() => execute(Array(101).fill(source.id), target.id), 'transfer_limit_exceeded')
  await rejectsCode(() => execute([source.id], target.id), 'quota_exceeded')
  await rejectsCode(() => execute([small.id], target.id, 'move', {}, {
    ...alice, permissions: ['storage:write'],
  }), 'forbidden')
  await rejectsCode(() => execute([small.id], target.id, 'copy', { signal: AbortSignal.abort() }), 'aborted')

  const initialBlobs = (await readdir(join(disk.directory, 'blobs'))).sort()
  let checks = 0
  await rejectsCode(() => execute([small.id], target.id, 'copy', {
    async refreshPrincipal() {
      return ++checks === 1 ? alice : { ...alice, permissions: ['storage:write'] }
    },
  }), 'forbidden')
  assert.equal(checks, 2)
  assert.deepEqual((await readdir(join(disk.directory, 'blobs'))).sort(), initialBlobs)
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  assert.deepEqual(await service.list(alice, aliceSpace, { parentId: target.id }), [])
  assert.equal((await service.quota(alice, aliceSpace)).usedBytes, 6)
})

const verifyAlice = { refreshPrincipal: () => alice }

test('conditional trash detects file revisions and every level of subtree changes with identical timestamps', async t => {
  t.mock.method(Date.prototype, 'toISOString', () => '2026-01-01T00:00:00.000Z')
  const service = await (await fixture(t)).open()
  const ancestor = await service.mkdir(alice, aliceSpace, { name: 'Ancestor' })
  const root = await service.mkdir(alice, aliceSpace, { name: 'Source', parentId: ancestor.id })
  const nested = await service.mkdir(alice, aliceSpace, { name: 'Nested', parentId: root.id })
  const leaf = await service.write(alice, aliceSpace, upload('data', 'same', { parentId: nested.id }))
  const prepare = id => service.createTransferSnapshot(alice, aliceSpace, id, verifyAlice)
  const commit = (id, snapshot) => service.trashTransferSnapshot(alice, aliceSpace, id, snapshot, verifyAlice)

  const fileSnapshot = await prepare(leaf.id)
  const rootSnapshot = await prepare(root.id)
  const replaced = await service.replace(alice, aliceSpace, leaf.id, upload('data', 'same'))
  assert.deepEqual(replaced, leaf)
  await rejectsCode(() => commit(leaf.id, fileSnapshot.snapshot), 'conflict')
  await rejectsCode(() => commit(root.id, rootSnapshot.snapshot), 'conflict')

  const changes = {
    'rename a descendant and rename it back': async () => {
      await service.move(alice, aliceSpace, nested.id, { name: 'Renamed' })
      await service.move(alice, aliceSpace, nested.id, { name: nested.name })
    },
    'move a descendant to a different parent': () => service.move(alice, aliceSpace, leaf.id, { parentId: root.id }),
    'add a descendant': () => service.mkdir(alice, aliceSpace, { name: 'Added', parentId: nested.id }),
    'remove a descendant': () => service.remove(alice, aliceSpace, leaf.id),
    'add and remove a transient descendant': async () => {
      const added = await service.mkdir(alice, aliceSpace, { name: 'Temporary', parentId: nested.id })
      await service.remove(alice, aliceSpace, added.id)
    },
    'rename an ancestor and rename it back': async () => {
      await service.move(alice, aliceSpace, ancestor.id, { name: 'Renamed' })
      await service.move(alice, aliceSpace, ancestor.id, { name: ancestor.name })
    },
    'trash and restore an ancestor': async () => {
      await service.moveToTrash(alice, aliceSpace, ancestor.id)
      await service.restoreTrash(alice, aliceSpace, ancestor.id)
    },
  }
  for (const [description, mutate] of Object.entries(changes)) {
    await t.test(description, async () => {
      const { snapshot } = await prepare(root.id)
      await mutate()
      await rejectsCode(() => commit(root.id, snapshot), 'conflict')
      assert.deepEqual(await service.list(alice, aliceSpace, { parentId: ancestor.id }), [root])
      assert.deepEqual(await service.listTrash(alice, aliceSpace), [])
    })
  }
})

test('conditional trash preserves a source with a child upload in progress', { timeout: 5000 }, async t => {
  const service = await (await fixture(t)).open()
  const root = await service.mkdir(alice, aliceSpace, { name: 'Source' })
  const { snapshot } = await service.createTransferSnapshot(alice, aliceSpace, root.id, verifyAlice)
  const commit = () => service.trashTransferSnapshot(alice, aliceSpace, root.id, snapshot, verifyAlice)
  const body = new PassThrough()
  const writing = service.write(alice, aliceSpace, { name: 'pending', parentId: root.id, size: 1, body })
  try {
    await waitForReservation(service, 1)
    await rejectsCode(commit, 'conflict')
  } finally {
    body.end('x')
    await writing
  }
  await rejectsCode(commit, 'conflict')
  assert.deepEqual(await service.listTrash(alice, aliceSpace), [])
  const [child] = await service.list(alice, aliceSpace, { parentId: root.id })
  assert.equal(await text((await service.read(alice, aliceSpace, child.id)).stream), 'x')
})

test('conditional trash checks permission in the commit queue and immediately before publishing', { timeout: 5000 }, async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const source = await service.mkdir(alice, aliceSpace, { name: 'Source' })
  const blocker = await service.mkdir(alice, aliceSpace, { name: 'Blocker' })
  const { snapshot } = await service.createTransferSnapshot(alice, aliceSpace, source.id, verifyAlice)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const firstCommit = service.moveToTrash(alice, aliceSpace, blocker.id, {
    refreshPrincipal() {
      entered.resolve()
      return release.promise
    },
  })
  await withDeadline(entered.promise)
  let current = alice
  const queuedCommit = service.trashTransferSnapshot(alice, aliceSpace, source.id, snapshot, {
    refreshPrincipal: () => current,
  })
  const denied = rejectsCode(() => queuedCommit, 'forbidden')
  try {
    await delay(0)
    current = { ...alice, permissions: ['storage:read'] }
  } finally {
    release.resolve(alice)
  }
  await Promise.all([firstCommit, denied])
  assert.deepEqual(await service.list(alice, aliceSpace), [source])

  let checks = 0
  await rejectsCode(() => service.trashTransferSnapshot(alice, aliceSpace, source.id, snapshot, {
    refreshPrincipal: () => ++checks === 1 ? alice : current,
  }), 'forbidden')
  assert.equal(checks, 2)
  assert.deepEqual(await service.list(alice, aliceSpace), [source])
  assert.deepEqual(await service.listTrash(alice, aliceSpace), [await firstCommit])
  assert.equal((await readdir(disk.directory)).some(name => name.startsWith('snapshot-')), false)
})

test('conditional trash retries one exact commit across concurrency and reopen and rejects replay after restore', async t => {
  const disk = await fixture(t)
  let service = await disk.open()
  const root = await service.mkdir(alice, aliceSpace, { name: 'Source' })
  const leaf = await service.write(alice, aliceSpace, upload('data', 'content', { parentId: root.id }))
  const { snapshot } = await service.createTransferSnapshot(alice, aliceSpace, root.id, verifyAlice)
  const competing = await service.createTransferSnapshot(alice, aliceSpace, root.id, verifyAlice)
  const commit = () => service.trashTransferSnapshot(alice, aliceSpace, root.id, snapshot, verifyAlice)
  const results = await Promise.all([commit(), commit()])
  const [receipt] = results
  assert.deepEqual(results, [receipt, receipt])
  assert.equal(receipt.id, root.id)
  assert.equal(receipt.size, 7)
  await rejectsCode(() => service.trashTransferSnapshot(alice, aliceSpace, root.id, competing.snapshot, verifyAlice), 'conflict')
  assert.deepEqual(await service.listTrash(alice, aliceSpace), [receipt])
  await rejectsCode(() => service.read(alice, aliceSpace, leaf.id), 'not_found')

  await disk.close()
  service = await disk.open()
  assert.deepEqual(await commit(), receipt)
  await service.restoreTrash(alice, aliceSpace, root.id)
  await rejectsCode(commit, 'conflict')
  assert.equal(await text((await service.read(alice, aliceSpace, leaf.id)).stream), 'content')
  assert.deepEqual(await service.listTrash(alice, aliceSpace), [])
})

test('transfer snapshots are opaque and bound to the owner, storage location and selected root', async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const bob = { ...alice, id: 'bob' }
  const root = await service.write(alice, aliceSpace, upload('sensitive-name', 'sensitive-content'))
  const other = await service.mkdir(alice, aliceSpace, { name: 'Other' })
  const bobRoot = await service.mkdir(bob, 'user:bob', { name: 'Source' })
  const result = await service.createTransferSnapshot(alice, aliceSpace, root.id, verifyAlice)
  const { snapshot } = result
  assert.deepEqual(result, { snapshot, entry: root })
  assert.equal(typeof snapshot, 'string')
  const [blobId] = await readdir(join(disk.directory, 'blobs'))
  for (const privateValue of [blobId, root.name, 'sensitive-content']) {
    assert.equal(snapshot.includes(privateValue), false)
  }
  await rejectsCode(() => service.trashTransferSnapshot(alice, aliceSpace, other.id, snapshot, verifyAlice), 'conflict')
  await rejectsCode(() => service.trashTransferSnapshot(bob, 'user:bob', bobRoot.id, snapshot, {
    refreshPrincipal: () => bob,
  }), 'conflict')
  await rejectsCode(() => service.createTransferSnapshot(bob, aliceSpace, root.id, {
    refreshPrincipal: () => bob,
  }), 'forbidden')
  for (const location of ['host:local', 'webdav:external']) {
    await rejectsCode(() => service.createTransferSnapshot(alice, location, root.id, verifyAlice), 'forbidden')
    await rejectsCode(() => service.trashTransferSnapshot(alice, location, root.id, snapshot, verifyAlice), 'forbidden')
  }
  for (const capability of ['storage:delete', 'storage:read']) {
    const revoked = { refreshPrincipal: () => ({ ...alice, permissions: [capability] }) }
    await rejectsCode(() => service.createTransferSnapshot(alice, aliceSpace, root.id, revoked), 'forbidden')
    await rejectsCode(() => service.trashTransferSnapshot(alice, aliceSpace, root.id, snapshot, revoked), 'forbidden')
  }
  await rejectsCode(() => service.createTransferSnapshot(alice, aliceSpace, root.id), 'unavailable')
  await rejectsCode(() => service.trashTransferSnapshot(alice, aliceSpace, root.id, snapshot), 'unavailable')
  assert.deepEqual(await service.listTrash(alice, aliceSpace), [])
  assert.equal(await text((await service.read(alice, aliceSpace, root.id)).stream), 'sensitive-content')
})
