import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import identityPlugin, { openIdentityStore } from '@personal-platform/identity-plugin'
import { sessionCookieName } from '../../../plugins/identity/src/http.js'
import { createHost, httpResponse } from '../../../src/host.js'
import { createStorageRoutesPlugin } from '../src/routes.js'
import { createStorageService } from '../src/storage.js'

const required = 'private-vault:use'
const second = 'example:finish-transfer'
const storagePermissions = ['storage:access', 'storage:read', 'storage:write', 'storage:delete']
const alice = { kind: 'user', id: 'alice', credential: { kind: 'session' },
  permissions: [...storagePermissions, required, second] }
const bob = { ...alice, id: 'bob' }
const scope = 'user:alice'

function rejectsCode(action, code) {
  return assert.rejects(async () => action(), { code })
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-transfer-auth-'))
  let service
  t.after(async () => {
    try { await service?.close() } finally { await rm(directory, { force: true, recursive: true }) }
  })
  return {
    directory,
    async open() { service = await createStorageService({ directory }); return service },
    async close() { await service.close(); service = undefined },
  }
}

function upload(name = 'original.txt') {
  const bytes = Buffer.from('private original')
  return { name, size: bytes.length, body: Readable.from(bytes) }
}

function options(principal = alice, extra = {}) {
  return { refreshPrincipal: () => principal, withCurrentPrincipal: use => use(principal), ...extra }
}

async function assertOriginal(service, id) {
  assert.equal(await text((await service.read(alice, scope, id)).stream), 'private original')
  assert.deepEqual(await service.listTrash(alice, scope), [])
}

test('additional requirements are bounded, exact, copied and checked at snapshot creation', async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const source = await service.write(alice, scope, upload())
  const prepare = (permissions, actor = alice, current = actor) => service.createTransferSnapshot(
    actor, scope, source.id, options(current, { requiredPermissions: permissions }),
  )
  for (const invalid of [null, 'private-vault:use', [required, required], ['storage:*'], ['a:b\n'],
    ['A:b'], ['a'], [`a:${'b'.repeat(127)}`], ['example:use', 3], Array(17).fill(required)]) {
    await rejectsCode(() => prepare(invalid), 'invalid_input')
  }
  await rejectsCode(() => prepare(['unknown:permission']), 'forbidden')
  await rejectsCode(() => prepare([required], { ...alice, permissions: storagePermissions }, alice), 'forbidden')
  await rejectsCode(() => prepare([required], alice, { ...alice, permissions: storagePermissions }), 'forbidden')
  const limit = Array.from({ length: 16 }, (_, index) => 'test:permission' + index)
  const withSet = { ...alice, permissions: new Set([...storagePermissions, ...limit]) }
  assert.equal(typeof (await prepare(limit, withSet)).snapshot, 'string')
  await rejectsCode(() => prepare([...limit, 'test:overflow'], withSet), 'invalid_input')

  const requested = [required, second]
  const preparing = prepare(requested)
  requested.length = 0
  const { snapshot } = await preparing
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, snapshot,
    options({ ...alice, permissions: [...storagePermissions, required] })), 'forbidden')
  await assertOriginal(service, source.id)
  const inventory = await readFile(join(disk.directory, 'inventory.json'), 'utf8')
  assert.equal(inventory.includes(snapshot), false)
  assert.equal(inventory.includes(required), false)
  assert.equal(inventory.includes(second), false)
})

test('a live background transfer holds its source snapshot until it finishes or is cancelled', async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const source = await service.write(alice, scope, upload())
  const cancelledSource = await service.write(alice, scope, upload('cancelled.txt'))
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const ordinary = await service.createTransferSnapshot(alice, scope, source.id, options())
  const lifetime = new AbortController()
  const leased = await service.createTransferSnapshot(alice, scope, source.id,
    options(alice, { requiredPermissions: [required], leaseSignal: lifetime.signal }))
  const cancelled = new AbortController()
  const abandoned = await service.createTransferSnapshot(alice, scope, cancelledSource.id,
    options(alice, { leaseSignal: cancelled.signal }))
  cancelled.abort()
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, cancelledSource.id, abandoned.snapshot, options()), 'conflict')
  now += 60 * 60 * 1000 + 1
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, ordinary.snapshot, options()), 'conflict')
  const receipt = await service.trashTransferSnapshot(alice, scope, source.id, leased.snapshot, options())
  assert.equal(receipt.id, source.id)
  assert.equal(await text((await service.read(alice, scope, cancelledSource.id)).stream), 'private original')
  lifetime.abort()
})

test('guarded trash preserves the original if the verified vault index changed', async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const principal = { ...alice, permissions: [...alice.permissions, 'storage:read:plugin:private-vault',
    'storage:write:plugin:private-vault'] }
  const source = await service.write(principal, scope, upload())
  const objects = service.openObjects(principal, 'plugin:private-vault')
  const indexId = '1'.repeat(64)
  async function publish(expected, content) {
    const transaction = await objects.begin()
    return objects.commit({ transaction, id: indexId, expected, data: Buffer.from(content) })
  }
  const firstVersion = await publish(null, 'encrypted-index-v1')
  const { snapshot } = await service.createTransferSnapshot(principal, scope, source.id, options(principal, {
    requiredPermissions: ['storage:read:plugin:private-vault'],
  }))
  const requiredObject = { namespace: 'plugin:private-vault', id: indexId, version: firstVersion }
  await publish(firstVersion, 'encrypted-index-v2')
  await rejectsCode(() => service.trashTransferSnapshot(principal, scope, source.id, snapshot,
    options(principal, { requiredObject })), 'conflict')
  assert.equal(await text((await service.read(principal, scope, source.id)).stream), 'private original')
  assert.deepEqual(await service.listTrash(principal, scope), [])
})

test('revocation in the serialized queue and immediately before publication preserves the original', { timeout: 5000 }, async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const source = await service.write(alice, scope, upload())
  const blocker = await service.mkdir(alice, scope, { name: 'Blocker' })
  const { snapshot } = await service.createTransferSnapshot(alice, scope, source.id,
    options(alice, { requiredPermissions: [required] }))
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const blocking = service.moveToTrash(alice, scope, blocker.id, {
    refreshPrincipal() { entered.resolve(); return release.promise },
  })
  await entered.promise
  let current = alice
  const moving = service.trashTransferSnapshot(alice, scope, source.id, snapshot, {
    refreshPrincipal: () => current,
  })
  const denied = rejectsCode(() => moving, 'forbidden')
  current = { ...alice, permissions: storagePermissions }
  release.resolve(alice)
  await Promise.all([blocking, denied])
  assert.equal(await text((await service.read(alice, scope, source.id)).stream), 'private original')

  current = alice
  const finalEntered = Promise.withResolvers()
  const finalRelease = Promise.withResolvers()
  const finalCommit = service.trashTransferSnapshot(alice, scope, source.id, snapshot, {
    refreshPrincipal: () => current,
    async withCurrentPrincipal(useCurrent) {
      finalEntered.resolve()
      await finalRelease.promise
      return useCurrent(current)
    },
  })
  await finalEntered.promise
  const finalDenied = rejectsCode(() => finalCommit, 'forbidden')
  current = { ...alice, permissions: storagePermissions }
  finalRelease.resolve()
  await finalDenied
  assert.equal(await text((await service.read(alice, scope, source.id)).stream), 'private original')
  assert.equal((await service.listTrash(alice, scope)).length, 1)
  assert.equal((await readdir(disk.directory)).some(name => name.startsWith('snapshot-')), false)
  const receipt = await service.trashTransferSnapshot(alice, scope, source.id, snapshot, options())
  assert.equal(receipt.id, source.id)
})

test('guarded commit fails closed for async identity, wrong identity, cancellation and expired snapshots', { timeout: 5000 }, async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const source = await service.write(alice, scope, upload())
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const prepare = () => service.createTransferSnapshot(alice, scope, source.id,
    options(alice, { requiredPermissions: [required] }))
  const first = await prepare()
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, first.snapshot, {
    refreshPrincipal: () => alice,
  }), 'unavailable')
  await assertOriginal(service, source.id)
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, first.snapshot, {
    refreshPrincipal: async () => alice,
  }), 'unavailable')
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, first.snapshot, {
    refreshPrincipal: () => alice,
    withCurrentPrincipal: use => use(bob),
  }), 'forbidden')
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, first.snapshot, {
    refreshPrincipal: () => alice,
    withCurrentPrincipal: () => {},
  }), 'unavailable')
  await assertOriginal(service, source.id)

  const waiting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const abort = new AbortController()
  const commit = service.trashTransferSnapshot(alice, scope, source.id, first.snapshot, {
    signal: abort.signal,
    refreshPrincipal: () => alice,
    async withCurrentPrincipal(use) { waiting.resolve(); await resume.promise; return use(alice) },
  })
  await waiting.promise
  const cancelled = rejectsCode(() => commit, 'aborted')
  abort.abort()
  await cancelled
  resume.resolve()
  await delay(0)
  await assertOriginal(service, source.id)
  assert.equal((await readdir(disk.directory)).some(name => name.startsWith('snapshot-')), false)

  const expiring = await prepare()
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, source.id, expiring.snapshot, {
    refreshPrincipal: () => alice,
    withCurrentPrincipal(use) { now = 60 * 60 * 1000; return use(alice) },
  }), 'conflict')
  await assertOriginal(service, source.id)
})

test('guarded receipts are idempotent, owner-bound and survive reopen; pending snapshots fail closed', async t => {
  const disk = await fixture(t)
  let service = await disk.open()
  const source = await service.write(alice, scope, upload())
  const pending = await service.write(alice, scope, upload('pending.txt'))
  const { snapshot } = await service.createTransferSnapshot(alice, scope, source.id,
    options(alice, { requiredPermissions: [required] }))
  const uncommitted = await service.createTransferSnapshot(alice, scope, pending.id,
    options(alice, { requiredPermissions: [required] }))
  await rejectsCode(() => service.trashTransferSnapshot(bob, 'user:bob', source.id, snapshot, options(bob)), 'conflict')
  let current = alice
  const commit = () => service.trashTransferSnapshot(alice, scope, source.id, snapshot, {
    refreshPrincipal: () => current,
    withCurrentPrincipal(use) {
      const atCommit = current
      queueMicrotask(() => { current = { ...alice, permissions: storagePermissions } })
      return use(atCommit)
    },
  })
  const receipt = await commit()
  assert.equal(receipt.id, source.id)
  assert.deepEqual(await commit(), receipt)
  await disk.close()
  service = await disk.open()
  assert.deepEqual(await commit(), receipt)
  await rejectsCode(() => service.trashTransferSnapshot(alice, scope, pending.id, uncommitted.snapshot,
    options(alice)), 'conflict')
  assert.equal(await text((await service.read(alice, scope, pending.id)).stream), 'private original')
  await service.restoreTrash(alice, scope, source.id)
  await rejectsCode(commit, 'conflict')
})

test('parallel guarded submissions produce a single matching receipt', async t => {
  const service = await (await fixture(t)).open()
  const source = await service.write(alice, scope, upload())
  const { snapshot } = await service.createTransferSnapshot(alice, scope, source.id,
    options(alice, { requiredPermissions: [required, second] }))
  const commit = () => service.trashTransferSnapshot(alice, scope, source.id, snapshot, options())
  const [first, secondReceipt] = await Promise.all([commit(), commit()])
  assert.deepEqual(first, secondReceipt)
  assert.deepEqual(await service.listTrash(alice, scope), [first])
})

test('host HTTP accepts legacy and bounded JSON requests and enforces snapshot-bound permissions', { timeout: 10000 }, async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const source = await service.write(alice, scope, upload())
  const legacy = await service.write(alice, scope, upload('legacy.txt'))
  const host = await createHost()
  t.after(() => host.close())
  let current = alice
  let asynchronousVerifier = false
  let guard
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => current)
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
  })
  const address = await host.listen(0)
  const origin = `http://${address.address}:${address.port}`
  await host.mountPlugin('storage', createStorageRoutesPlugin({
    storage: service, origin, respond: httpResponse,
    verifyPrincipal: () => asynchronousVerifier ? Promise.resolve(current) : current,
    acquireLockedSession: principal => guard?.(principal),
  }))
  const path = id => `${origin}/v1/plugins/storage/user/alice/entries/${id}`
  const post = (url, body, headers = {}) => fetch(url, {
    method: 'POST', headers: { Origin: origin, ...headers }, ...(body === undefined ? {} : { body }),
  })
  const json = { 'Content-Type': 'application/json' }
  for (const [body, headers, status] of [
    ['{}', {}, 415], ['{', json, 400], ['null', json, 400],
    [JSON.stringify({ requiredPermissions: ['private-vault:*'] }), json, 400],
    [JSON.stringify({ requiredPermissions: [required], execute: 'no' }), json, 400],
    [JSON.stringify({ requiredPermissions: ['missing:permission'] }), json, 403],
    [JSON.stringify({ ignored: 'x'.repeat(17 * 1024) }), json, 413],
  ]) {
    assert.equal((await post(path(source.id) + '/transfer-snapshot', body, headers)).status, status)
  }
  assert.equal((await post(path(source.id) + '/transfer-snapshot', Buffer.from([0xff]), json)).status, 400)
  const chunked = await fetch(path(source.id) + '/transfer-snapshot', {
    method: 'POST', headers: { Origin: origin, ...json }, duplex: 'half',
    body: Readable.from([Buffer.alloc(9 * 1024, 'a'), Buffer.alloc(9 * 1024, 'b')]),
  })
  assert.equal(chunked.status, 413)
  const prepared = await post(path(source.id) + '/transfer-snapshot', JSON.stringify({ requiredPermissions: [required] }), json)
  assert.equal(prepared.status, 201)
  const { snapshot, entry } = await prepared.json()
  assert.deepEqual(entry, source)
  const commit = body => post(path(source.id) + '/transfer-trash', JSON.stringify(body), json)
  assert.equal((await commit({ snapshot, requiredPermissions: [] })).status, 400)
  current = { ...alice, permissions: storagePermissions }
  assert.equal((await commit({ snapshot })).status, 403)
  await assertOriginal(service, source.id)
  current = alice
  assert.equal((await commit({ snapshot })).status, 503)
  await assertOriginal(service, source.id)
  let lateLeaseReleased = false
  guard = () => Promise.resolve({ principal: current, release() { lateLeaseReleased = true } })
  assert.equal((await commit({ snapshot })).status, 503)
  await delay(0)
  assert.equal(lateLeaseReleased, true)
  await assertOriginal(service, source.id)
  guard = () => ({ principal: bob, release() {} })
  assert.equal((await commit({ snapshot })).status, 403)
  guard = () => ({ principal: { ...current, permissions: current.permissions.filter(p => p !== 'storage:access') }, release() {} })
  assert.equal((await commit({ snapshot })).status, 403)
  await assertOriginal(service, source.id)
  guard = () => ({ principal: current, release() {} })
  asynchronousVerifier = true
  const committed = await commit({ snapshot })
  assert.equal(committed.status, 201)
  const receipt = await committed.json()
  current = { ...alice, permissions: storagePermissions }
  assert.deepEqual(await (await commit({ snapshot })).json(), receipt)

  const oldPrepare = await post(path(legacy.id) + '/transfer-snapshot')
  assert.equal(oldPrepare.status, 201)
  const oldSnapshot = (await oldPrepare.json()).snapshot
  const oldCommit = await post(path(legacy.id) + '/transfer-trash', JSON.stringify({ snapshot: oldSnapshot }), json)
  assert.equal(oldCommit.status, 201)
})

test('real identity provider commits synchronously and honors a later permission revocation', { timeout: 10000 }, async t => {
  const disk = await fixture(t)
  const service = await disk.open()
  const databasePath = join(disk.directory, 'identity', 'identity.sqlite')
  const manager = openIdentityStore({ databasePath })
  t.after(() => manager.close())
  const password = 'synthetic transfer test password'
  const account = await manager.bootstrapAdministrator({ username: 'transfer-test', password,
    permissions: [...storagePermissions, required] })
  const host = await createHost()
  t.after(() => host.close())
  const address = await host.listen(0)
  const origin = `http://${address.address}:${address.port}`
  const session = await manager.login({ username: 'transfer-test', password })
  const userScope = 'user:' + account.id
  const first = await service.write(session.principal, userScope, upload('first.txt'))
  const secondFile = await service.write(session.principal, userScope, upload('second.txt'))

  let lockedSession
  await host.mountPlugin('identity', identityPlugin, { databasePath, origin, respond: httpResponse,
    onLockedSession: guard => { lockedSession = guard } })
  await host.mountPlugin('storage', createStorageRoutesPlugin({ storage: service, origin, respond: httpResponse,
    verifyPrincipal: principal => host.context.get('platformRefreshPrincipal', false)?.(principal) ?? null,
    acquireLockedSession: principal => lockedSession(principal) }))
  const path = id => `${origin}/v1/plugins/storage/user/${account.id}/entries/${id}`
  const post = (url, body) => fetch(url, { method: 'POST', body: JSON.stringify(body), headers: {
    Origin: origin, Cookie: sessionCookieName(origin) + '=' + session.token, 'Content-Type': 'application/json',
  } })
  const prepare = async id => {
    const result = await post(path(id) + '/transfer-snapshot', { requiredPermissions: [required] })
    assert.equal(result.status, 201)
    return (await result.json()).snapshot
  }
  const firstSnapshot = await prepare(first.id)
  const secondSnapshot = await prepare(secondFile.id)
  assert.equal((await post(path(first.id) + '/transfer-trash', { snapshot: firstSnapshot })).status, 201)

  const group = manager.listGroups(session.principal).find(item => item.id === account.groupIds[0])
  manager.updateGroup(session.principal, { id: group.id, permissions: group.permissions.filter(item => item !== required) })
  const denied = await post(path(secondFile.id) + '/transfer-trash', { snapshot: secondSnapshot })
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { error: 'forbidden' })
  assert.equal(await text((await service.read(session.principal, userScope, secondFile.id)).stream), 'private original')
})
