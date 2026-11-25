import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { createStorageService } from '../src/storage.js'
import { createVaultStorageProvider } from '../src/vault-storage.js'

const namespace = 'plugin:private-vault'
const root = 'root'
const previousBlock = 'a'.repeat(64)
const firstBlock = 'b'.repeat(64)
const secondBlock = 'c'.repeat(64)

const bytes = (value) => Buffer.from(value)
const grant = (operation) => `storage:${operation}:${namespace}`

function user(id, operations = ['read', 'write', 'delete', 'quota']) {
  const permissions = operations.map(grant)
  return { kind: 'user', id, permissions, plugin: { id: 'private-vault', permissions } }
}

function rejectsCode(operation, code) {
  return assert.rejects(async () => operation(), { code })
}

async function fixture(t, quotas) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-vault-storage-'))
  let storage
  t.after(async () => {
    try {
      await storage?.close()
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
  return {
    directory,
    async open() {
      storage = await createStorageService({ directory, quotas })
      return { storage, provider: createVaultStorageProvider(storage) }
    },
    async close() {
      await storage.close()
      storage = undefined
    },
  }
}

function openFor(provider, id, principal = user(id)) {
  return provider.open({ ownerId: id, principal })
}

async function writeObject(store, id, data) {
  const transaction = await store.begin()
  return store.commit({ transaction, id, expected: null, data: bytes(data) })
}

async function readObject(store, id) {
  const entry = await store.get(id)
  if (entry === null) return null
  assert.ok(entry.data instanceof Uint8Array)
  assert.match(entry.version, /^[0-9a-f-]{36}$/)
  return { version: entry.version, data: Buffer.from(entry.data).toString() }
}

test('concurrent compare-and-swap publishes one complete set of vault objects', async (t) => {
  const { storage, provider } = await (await fixture(t)).open()
  const alice = user('alice')
  assert.equal(provider.version, 1)
  const vault = await openFor(provider, 'alice', alice)
  const secondSession = await openFor(provider, 'alice', alice)
  assert.equal(await readObject(vault, root), null)

  const initial = await vault.begin()
  await vault.stage({ transaction: initial, id: previousBlock, data: bytes('previous') })
  assert.equal(await readObject(secondSession, previousBlock), null)
  const expected = await vault.commit({
    transaction: initial, id: root, expected: null, data: bytes('root-0'),
  })
  assert.deepEqual(await readObject(secondSession, root), { version: expected, data: 'root-0' })
  assert.equal((await readObject(secondSession, previousBlock)).data, 'previous')

  const [left, right] = await Promise.all([vault.begin(), secondSession.begin()])
  await Promise.all([
    vault.stage({ transaction: left, id: firstBlock, data: bytes('left-one') }),
    secondSession.stage({ transaction: right, id: secondBlock, data: bytes('right-one') }),
  ])
  assert.equal(await readObject(vault, firstBlock), null)
  assert.equal(await readObject(vault, secondBlock), null)
  assert.equal((await readObject(vault, root)).version, expected)

  const attempts = [
    { vault, transaction: left, block: firstBlock, data: 'left-one' },
    { vault: secondSession, transaction: right, block: secondBlock, data: 'right-one' },
  ]
  const results = await Promise.allSettled(attempts.map(({ vault, transaction, data }) => (
    vault.commit({ transaction, id: root, expected, data: bytes(data), remove: [previousBlock] })
  )))
  const winnerIndex = results.findIndex((result) => result.status === 'fulfilled')
  assert.notEqual(winnerIndex, -1)
  const loserIndex = 1 - winnerIndex
  const { block, data } = attempts[winnerIndex]
  const version = results[winnerIndex].value
  assert.notEqual(version, expected)
  assert.equal(results[loserIndex].status, 'rejected')
  assert.equal(results[loserIndex].reason.code, 'conflict')
  assert.deepEqual(await readObject(vault, root), { version, data })
  assert.equal((await readObject(vault, block)).data, data)
  assert.equal(await readObject(vault, previousBlock), null)
  assert.equal(await readObject(vault, attempts[loserIndex].block), null)

  const duplicate = await vault.begin()
  await rejectsCode(() => vault.stage({ transaction: duplicate, id: block, data: bytes('overwrite') }), 'conflict')
  await rejectsCode(() => vault.commit({
    transaction: duplicate, id: root, expected: null, data: bytes('overwrite'),
  }), 'conflict')
  await attempts[loserIndex].vault.abort(attempts[loserIndex].transaction)
  await vault.abort(duplicate)
  assert.deepEqual(await storage.list(alice, namespace), [])
  assert.equal((await storage.quota(alice, namespace)).reservedBytes, 0)
})

test('binds owner and transaction access to the current authenticated principal', async (t) => {
  const { provider, storage } = await (await fixture(t)).open()
  const requestIdentity = new AsyncLocalStorage()
  const requestProvider = createVaultStorageProvider(storage, {
    namespace,
    getPrincipal: () => requestIdentity.getStore(),
  })
  await rejectsCode(() => provider.open({ ownerId: 'alice' }), 'forbidden')
  await rejectsCode(() => openFor(provider, 'bob', user('alice')), 'forbidden')
  await rejectsCode(() => openFor(provider, 'alice', { ...user('alice'), kind: 'service' }), 'forbidden')
  await rejectsCode(() => requestIdentity.run(user('alice'), () => requestProvider.open({ ownerId: 'bob' })), 'forbidden')
  const requestHandle = await requestIdentity.run(user('alice'), () => requestProvider.open({ ownerId: 'alice' }))
  await rejectsCode(() => requestHandle.get(root), 'forbidden')
  const alice = Object.fromEntries(Object.entries(requestHandle).map(([method, run]) => [
    method, (...args) => requestIdentity.run(user('alice'), () => run(...args)),
  ]))
  const bob = await openFor(provider, 'bob')

  await writeObject(alice, root, 'alice-ciphertext')
  assert.equal(await readObject(bob, root), null)
  await writeObject(bob, root, 'bob-ciphertext')
  assert.equal((await readObject(alice, root)).data, 'alice-ciphertext')
  assert.equal((await readObject(bob, root)).data, 'bob-ciphertext')

  const transaction = await alice.begin()
  await rejectsCode(() => bob.stage({ transaction, id: firstBlock, data: bytes('other scope') }), 'not_found')
  await alice.stage({ transaction, id: firstBlock, data: bytes('alice-only') })
  const previousRoot = await alice.get(root)
  await alice.commit({ transaction, id: root, expected: previousRoot.version, data: bytes('alice-1') })
  assert.equal((await readObject(alice, firstBlock)).data, 'alice-only')
  assert.equal(await readObject(bob, firstBlock), null)
})

test('rechecks staged identifiers on commit even when head IDs differ', async (t) => {
  const { provider } = await (await fixture(t)).open()
  const vault = await openFor(provider, 'alice')
  const first = await vault.begin()
  const second = await vault.begin()
  await vault.stage({ transaction: first, id: firstBlock, data: bytes('immutable') })
  await rejectsCode(() => vault.stage({
    transaction: first, id: firstBlock, data: bytes('duplicate'),
  }), 'conflict')
  await vault.stage({ transaction: second, id: firstBlock, data: bytes('stale') })
  await vault.commit({ transaction: first, id: root, expected: null, data: bytes('primary-head') })
  await rejectsCode(() => vault.commit({
    transaction: second, id: secondBlock, expected: null, data: bytes('secondary-head'),
  }), 'conflict')
  assert.equal(await vault.get(secondBlock), null)
  assert.equal((await readObject(vault, root)).data, 'primary-head')
  assert.equal((await readObject(vault, firstBlock)).data, 'immutable')
  await vault.abort(second)
})

test('a partial blob publication rolls back before updating the committed index', async (t) => {
  const disk = await fixture(t)
  const { storage, provider } = await disk.open()
  const vault = await openFor(provider, 'alice')
  const expected = await writeObject(vault, root, 'old-head')
  const transaction = await vault.begin()
  const staging = join(disk.directory, 'staging')

  await vault.stage({ transaction, id: firstBlock, data: bytes('publish-first') })
  await vault.stage({ transaction, id: secondBlock, data: bytes('missing-at-publish') })
  const files = await readdir(staging)
  const contents = await Promise.all(files.map((name) => readFile(join(staging, name), 'utf8')))
  const missing = files[contents.indexOf('missing-at-publish')]
  assert.ok(missing)
  await unlink(join(staging, missing))

  await rejectsCode(() => vault.commit({
    transaction, id: root, expected, data: bytes('new-head'),
  }), 'io_error')
  assert.deepEqual(await readObject(vault, root), { version: expected, data: 'old-head' })
  assert.equal(await vault.get(firstBlock), null)
  assert.equal(await vault.get(secondBlock), null)
  assert.deepEqual(await readdir(staging), [])
  assert.equal((await readdir(join(disk.directory, 'blobs'))).length, 1)
  assert.equal((await storage.quota(user('alice'), namespace)).reservedBytes, 0)

  await disk.close()
  const recovered = await openFor((await disk.open()).provider, 'alice')
  assert.deepEqual(await readObject(recovered, root), { version: expected, data: 'old-head' })
  assert.equal(await recovered.get(firstBlock), null)
})

test('checks operation permissions and both user and delegated plugin grants', async (t) => {
  const { provider } = await (await fixture(t)).open()
  const admin = await openFor(provider, 'alice')
  const initial = await admin.begin()
  await admin.stage({ transaction: initial, id: previousBlock, data: bytes('old') })
  const expected = await admin.commit({ transaction: initial, id: root, expected: null, data: bytes('root-0') })

  const reader = await openFor(provider, 'alice', user('alice', ['read']))
  assert.equal((await readObject(reader, root)).data, 'root-0')
  await rejectsCode(() => reader.begin(), 'forbidden')
  const writer = await openFor(provider, 'alice', user('alice', ['write']))
  await rejectsCode(() => writer.get(root), 'forbidden')
  const transaction = await writer.begin()
  await writer.stage({ transaction, id: firstBlock, data: bytes('new') })
  await rejectsCode(() => writer.commit({
    transaction, id: root, expected, data: bytes('root-1'), remove: [previousBlock],
  }), 'forbidden')
  assert.deepEqual(await readObject(reader, root), { version: expected, data: 'root-0' })
  assert.equal(await readObject(reader, firstBlock), null)
  assert.equal((await readObject(reader, previousBlock)).data, 'old')
  await writer.abort(transaction)

  const noPluginGrant = { ...user('alice'), plugin: { id: 'private-vault', permissions: [] } }
  const delegated = await openFor(provider, 'alice', noPluginGrant)
  await rejectsCode(() => delegated.get(root), 'forbidden')
})

test('vault staging and ordinary uploads share a quota and abort releases the staged reservation', async (t) => {
  const disk = await fixture(t, { namespaces: { [namespace]: 14 }, users: { alice: 8 } })
  const { storage, provider } = await disk.open()
  const alice = user('alice')
  const account = { kind: 'user', id: 'alice', permissions: ['storage:write', 'storage:quota'] }
  const vault = await openFor(provider, 'alice', alice)
  await storage.write(alice, namespace, { name: 'ordinary', size: 5, body: Readable.from(bytes('plain')) })
  const transaction = await vault.begin()
  await vault.stage({ transaction, id: firstBlock, data: bytes('staged') })
  assert.deepEqual(await storage.quota(alice, namespace), { usedBytes: 5, reservedBytes: 6, limitBytes: 14 })
  assert.deepEqual(await storage.quota(account, 'user:alice'), { usedBytes: 0, reservedBytes: 6, limitBytes: 8 })
  await rejectsCode(() => storage.write(account, 'user:alice', {
    name: 'personal', size: 3, body: Readable.from(bytes('end')),
  }), 'quota_exceeded')
  const ordinaryUpload = () => storage.write(alice, namespace, {
    name: 'retry', size: 4, body: Readable.from(bytes('data')),
  })
  await rejectsCode(ordinaryUpload, 'quota_exceeded')
  await rejectsCode(() => vault.commit({
    transaction, id: root, expected: null, data: bytes('root'),
  }), 'capacity')
  assert.equal(await vault.get(root), null)
  assert.equal(await vault.get(firstBlock), null)
  await vault.abort(transaction)
  await vault.abort(transaction)
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  assert.deepEqual(await storage.quota(alice, namespace), { usedBytes: 5, reservedBytes: 0, limitBytes: 14 })
  assert.deepEqual(await storage.quota(account, 'user:alice'), { usedBytes: 0, reservedBytes: 0, limitBytes: 8 })
  await ordinaryUpload()
})

test('recovers one catalog containing both ordinary v1 objects and committed vault data', async (t) => {
  const disk = await fixture(t)
  const objectId = randomUUID()
  const blobId = randomUUID()
  const saved = 'from original v1'
  const createdAt = new Date().toISOString()
  const initial = {
    version: 1,
    entries: [{
      id: objectId, scope: 'user:alice', parentId: null, kind: 'file', name: 'old.txt',
      size: bytes(saved).length, blobId, createdAt, updatedAt: createdAt,
    }],
  }
  const blobs = join(disk.directory, 'blobs')
  await mkdir(blobs, { mode: 0o700 })
  await writeFile(join(blobs, blobId), saved, { mode: 0o600 })
  await writeFile(join(disk.directory, 'inventory.json'), JSON.stringify(initial), { mode: 0o600 })

  const opened = await disk.open()
  const vault = await openFor(opened.provider, 'alice')
  const transaction = await vault.begin()
  await vault.stage({ transaction, id: firstBlock, data: bytes('cipher-block') })
  const version = await vault.commit({
    transaction, id: root, expected: null, data: bytes('cipher-root'),
  })
  const uncommitted = await vault.begin()
  await vault.stage({ transaction: uncommitted, id: secondBlock, data: bytes('pending-block') })
  await disk.close()

  const { provider, storage } = await disk.open()
  const recovered = await openFor(provider, 'alice')
  assert.deepEqual(await readObject(recovered, root), { version, data: 'cipher-root' })
  assert.equal((await readObject(recovered, firstBlock)).data, 'cipher-block')
  assert.equal(await recovered.get(secondBlock), null)
  assert.deepEqual(await readdir(join(disk.directory, 'staging')), [])
  const ordinary = { kind: 'user', id: 'alice', permissions: ['storage:read'] }
  assert.equal(await text((await storage.read(ordinary, 'user:alice', objectId)).stream), saved)
  assert.deepEqual(await storage.quota(user('alice'), namespace), {
    usedBytes: bytes('cipher-rootcipher-block').length, reservedBytes: 0, limitBytes: null,
  })
})
