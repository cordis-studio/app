import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createStorageRoutesPlugin } from '../../../packages/storage/src/routes.js'
import { createStorageService } from '../../../packages/storage/src/storage.js'
import { createVaultStorageProvider } from '../../../packages/storage/src/vault-storage.js'
import { createVaultClient } from '../client.js'
import { moveIntoVault, transferSupported } from '../file-transfer.js'
import { createVaultActionHandler } from '../server.js'
import { decodeBytes } from '../protocol.js'

const password = 'synthetic transfer password'
const scope = 'user:alice'
const origin = 'http://localhost:3123'
const grants = ['storage:read:plugin:private-vault', 'storage:write:plugin:private-vault',
  'storage:delete:plugin:private-vault']
const permissions = ['storage:access', 'storage:read', 'storage:write', 'storage:delete', 'private-vault:use', ...grants]
const principal = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions }

function context(entry, changes = {}) {
  return { target: 'entry', locationId: null, parentId: entry.parentId, principalId: 'alice',
    entry: { ...entry, capabilities: { download: true, delete: true } }, ...changes }
}

function syntheticStream(size, chunkSize = 512 * 1024) {
  return Readable.from((async function* () {
    for (let offset = 0; offset < size; offset += chunkSize) {
      const chunk = Buffer.alloc(Math.min(size - offset, chunkSize))
      for (let i = 0; i < chunk.length; i++) chunk[i] = (offset + i) % 251
      yield chunk
    }
  })())
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-transfer-integration-'))
  const storage = await createStorageService({ directory })
  const routes = new Map()
  const cleanups = []
  let current = principal
  let onVerifyPrincipal
  let setupComplete = false
  const sent = []
  const stageSizes = []
  const events = []
  const provider = createVaultStorageProvider(storage)
  const handleVault = createVaultActionHandler(provider)
  const plugin = createStorageRoutesPlugin({
    storage, origin, respond: (status, body, headers) => ({ status, body, headers }),
    verifyPrincipal: () => onVerifyPrincipal ? onVerifyPrincipal() : current,
    acquireLockedSession: () => ({ principal: onVerifyPrincipal ? onVerifyPrincipal() : current, release() {} }),
  })
  plugin.apply({
    effect(effect) { cleanups.push(effect()) },
    platformRoutes: { register(path, settings, handler) { routes.set(settings.method + ' ' + path, { settings, handler }) } },
  })
  t.after(async () => {
    for (const cleanup of cleanups) cleanup()
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  })

  const client = createVaultClient({
    request(input, { signal }) {
      signal?.throwIfAborted()
      if (input.op === 'stage') stageSizes.push(input.data.length)
      if (!options.onlyStageStats || input.op !== 'stage') sent.push(input)
      if (setupComplete && options.failStage && input.op === 'stage') return { error: 'unavailable' }
      const vaultPrincipal = { ...current, permissions: [...new Set([...current.permissions, ...grants])],
        plugin: { id: 'private-vault', permissions: grants } }
      return handleVault({ input, principal: vaultPrincipal, signal })
    },
  })
  const initial = await client.createOuter(password)
  initial.layer.lock()
  const controller = new AbortController()
  const layer = await client.unlockOuter(password, { signal: controller.signal })
  setupComplete = true
  t.after(() => layer.lock())

  async function invoke(method, path, { id, parentId, input, signal = controller.signal } = {}) {
    const route = routes.get(method + ' ' + path)
    assert.ok(route, `Missing route ${method} ${path}`)
    const query = parentId == null ? '' : '?' + new URLSearchParams({ parentId })
    const body = input && path.endsWith('/transfer-snapshot') ? Buffer.from(JSON.stringify(input)) : null
    const request = { url: '/test' + query, headers: { origin, ...(body && { 'content-type': 'application/json' }) },
      headersDistinct: { origin: [origin] }, signal,
      async *[Symbol.asyncIterator]() { if (body) yield body } }
    const response = await route.handler(request, { principal: current, params: { kind: 'user', namespaceId: 'alice', id },
      input, trustedOrigin: origin, reauthorize: async () => true })
    if (response?.status >= 400) throw Object.assign(new Error(response.body.error), {
      status: response.status, code: response.body.error,
    })
    return response?.status ? response.body : response
  }

  const snapshotRoute = 'user/:namespaceId/entries/:id/transfer-snapshot'
  const trashRoute = 'user/:namespaceId/entries/:id/transfer-trash'
  assert.equal(routes.get('POST ' + snapshotRoute).settings.body, undefined)
  assert.equal(routes.get('POST ' + trashRoute).settings.body, 'json')
  const transfer = {
    layer, signal: controller.signal,
    async checkAuthorization() {
      if (current.kind !== 'user' || current.id !== 'alice' || current.credential?.kind !== 'session' ||
          !permissions.every(permission => current.permissions.includes(permission))) throw new Error('revoked')
      return JSON.stringify([...current.permissions].sort())
    },
    async createSnapshot(id, signal) {
      events.push('snapshot')
      return invoke('POST', snapshotRoute, { id, signal, input: { requiredPermissions: permissions } })
    },
    async list(parentId, signal) {
      events.push('list')
      return invoke('GET', ':kind/:namespaceId/entries', { parentId, signal })
    },
    async download(id, signal) {
      events.push('download')
      return Readable.toWeb(await invoke('GET', ':kind/:namespaceId/entries/:id/content', { id, signal }))
    },
    async trashSnapshot(id, snapshot, signal) {
      events.push(['trash', snapshot])
      return invoke('POST', trashRoute, { id, input: { snapshot }, signal })
    },
  }
  return {
    storage, layer, transfer, controller, events, sent, stageSizes,
    setPrincipal(value) { current = value },
    setVerifier(value) { onVerifyPrincipal = value },
    async write(name, body, parentId = null, size = Buffer.byteLength(body)) {
      return storage.write(principal, scope, { name, parentId, size,
        body: typeof body === 'string' ? Readable.from([Buffer.from(body)]) : body })
    },
    async mkdir(name, parentId = null) { return storage.mkdir(principal, scope, { name, parentId }) },
    async roots() { return storage.list(principal, scope, {}) },
    async trash() { return storage.listTrash(principal, scope) },
  }
}

test('moves a native directory tree, including empty files and folders, through real routes and encrypted storage', async t => {
  const f = await fixture(t)
  const folder = await f.mkdir('选中文件夹')
  const nested = await f.mkdir('嵌套', folder.id)
  await f.mkdir('空目录', folder.id)
  await f.write('空文件.txt', '', nested.id)
  await f.write('文档.txt', 'synthetic private payload', nested.id)
  const result = await moveIntoVault({ ...f.transfer, context: context(folder) })
  assert.equal(result.saved.name, folder.name)
  assert.equal(result.saved.kind, 'directory')
  assert.equal(result.receipt.id, folder.id)
  assert.deepEqual(await f.roots(), [])
  assert.equal((await f.trash())[0].id, folder.id)
  const children = await f.layer.list(result.saved.id)
  assert.deepEqual(new Set(children.map(item => item.name)), new Set(['嵌套', '空目录']))
  assert.deepEqual(await f.layer.list(children.find(item => item.name === '空目录').id), [])
  const files = await f.layer.list(children.find(item => item.name === '嵌套').id)
  const textFile = files.find(item => item.name === '文档.txt')
  assert.equal(await new Response(await f.layer.download(textFile.id)).text(), 'synthetic private payload')
  assert.equal(await new Response(await f.layer.download(files.find(item => item.name === '空文件.txt').id)).text(), '')
  assert.equal(f.events[0], 'snapshot')
  assert.equal(f.events.at(-1)[0], 'trash')
  for (const request of f.sent) {
    if (request.data) assert.doesNotMatch(Buffer.from(decodeBytes(request.data)).toString(),
      /synthetic private payload|选中文件夹|文档\.txt/u)
  }
})

test('rejects an older host that does not confirm a permission-bound snapshot', async t => {
  const f = await fixture(t)
  const entry = await f.write('legacy.txt', 'keep the original')
  let trashCalled = false
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry),
    createSnapshot: async () => ({ snapshot: 'a'.repeat(43), entry }),
    trashSnapshot: async () => { trashCalled = true },
  }), { code: 'unsupported' })
  assert.equal(trashCalled, false)
  assert.deepEqual(await f.layer.list(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

test('moves a selected file and rejects external locations or missing deletion capability', async t => {
  const f = await fixture(t)
  const entry = await f.write('video.mp4', 'file payload')
  assert.equal(transferSupported(context(entry, { locationId: 'webdav' })), false)
  assert.equal(transferSupported(context(entry, { entry: { ...entry, capabilities: { download: true } } })), false)
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry, { locationId: 'external' }) }), { code: 'unsupported' })
  const result = await moveIntoVault({ ...f.transfer, context: context(entry) })
  assert.equal(result.saved.kind, 'file')
  assert.equal(await new Response(await f.layer.download(result.saved.id)).text(), 'file payload')
  assert.equal((await f.trash())[0].id, entry.id)
})

test('moves a selected empty directory without attempting any file download', async t => {
  const f = await fixture(t)
  const entry = await f.mkdir('空目录')
  const result = await moveIntoVault({ ...f.transfer, context: context(entry),
    download() { assert.fail('An empty directory has no file streams') } })
  assert.deepEqual(await f.layer.list(result.saved.id), [])
  assert.equal((await f.trash())[0].id, entry.id)
})

test('rejects an unrepresentable file size before opening its stream or submitting trash', async t => {
  const f = await fixture(t)
  const entry = await f.write('oversized.bin', '')
  const oversized = { ...entry, size: Number.MAX_SAFE_INTEGER + 1 }
  let opened = false
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(oversized),
    createSnapshot: async () => ({ authorization: 'locked-v1', snapshot: 'a'.repeat(43), entry: oversized }),
    download() { opened = true; throw new Error('unexpected read') },
  }), { code: 'unsupported' })
  assert.equal(opened, false)
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

test('starts reading files above 4 GiB and retains the source when the stream ends early', async t => {
  const f = await fixture(t)
  const entry = await f.write('large-video.mp4', '')
  const large = { ...entry, size: 4 * 1024 ** 3 + 1 }
  let opened = false
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(large),
    createSnapshot: async () => ({ authorization: 'locked-v1', snapshot: 'a'.repeat(43), entry: large }),
    download() { opened = true; return new Response(new Uint8Array(3)).body },
  }), { code: 'changed' })
  assert.equal(opened, true)
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

test('a source changed while it is being read is copied but rejected by the conditional trash route', async t => {
  const f = await fixture(t)
  const folder = await f.mkdir('source')
  const entry = await f.write('file.txt', 'before', folder.id)
  const download = f.transfer.download
  let changed = false
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(folder), async download(id, signal) {
    const stream = await download(id, signal)
    const reader = stream.getReader()
    return new ReadableStream({
      async pull(controller) {
        const value = await reader.read()
        if (!value.done && !changed) {
          changed = true
          await f.storage.replace(principal, scope, entry.id, { size: 5, body: Readable.from(['after']) })
        }
        if (value.done) controller.close()
        else controller.enqueue(value.value)
      },
      cancel: () => reader.cancel(),
    }, { highWaterMark: 0 })
  } }), { code: 'changed' })
  assert.equal((await f.roots())[0].id, folder.id)
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.layer.list())[0].name, folder.name)
})

test('a failed encryption stage or failed readback never submits trash', async t => {
  const f = await fixture(t, { failStage: true })
  const entry = await f.write('private.txt', 'plaintext')
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry) }), { code: 'unverified' })
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
  assert.equal(f.events.some(event => Array.isArray(event) && event[0] === 'trash'), false)
})

test('a corrupt destination readback retains the source', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const layer = { ...f.layer, download: async () => new Response('not match').body }
  await assert.rejects(moveIntoVault({ ...f.transfer, layer, context: context(entry) }), { code: 'unverified' })
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

test('revocation after upload prevents the conditional trash request', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const layer = { ...f.layer, async uploadTree(...args) {
    const result = await f.layer.uploadTree(...args)
    f.setPrincipal({ ...principal, permissions: permissions.filter(item => item !== 'private-vault:use') })
    return result
  } }
  await assert.rejects(moveIntoVault({ ...f.transfer, layer, context: context(entry) }), { code: 'retained' })
  assert.equal((await f.layer.list())[0].name, entry.name)
  assert.deepEqual(await f.trash(), [])
  assert.equal(f.events.some(event => Array.isArray(event) && event[0] === 'trash'), false)
})

test('crypto becoming unavailable before the trash commit retains the original', async t => {
  const f = await fixture(t)
  const entry = await f.write('crypto-loss.txt', 'synthetic content')
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'isSecureContext', previous)
    else delete globalThis.isSecureContext
  })
  let checks = 0
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry),
    async checkAuthorization(signal) {
      const result = await f.transfer.checkAuthorization(signal)
      if (++checks === 2) Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false })
      return result
    },
  }), { code: 'retained' })
  assert.equal(checks, 2)
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
  assert.equal(f.events.some(event => Array.isArray(event) && event[0] === 'trash'), false)
})

test('the storage route rejects deletion permission revoked after the client authorization check', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const trash = f.transfer.trashSnapshot
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry), async trashSnapshot(...args) {
    f.setPrincipal({ ...principal, permissions: permissions.filter(item => item !== 'storage:delete') })
    return trash(...args)
  } }), { code: 'retained' })
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

// Opt in to this known-failing safety regression until the storage commit reauthorizes vault use.
const vaultCommitAuthorizationTest = test
vaultCommitAuthorizationTest('the storage route must reject vault permission revoked after the client authorization check', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const trash = f.transfer.trashSnapshot
  let checks = 0
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry), async trashSnapshot(...args) {
    f.setVerifier(() => {
      if (++checks === 1) return principal
      const revoked = { ...principal, permissions: permissions.filter(item => item !== 'private-vault:use') }
      f.setPrincipal(revoked)
      return revoked
    })
    return trash(...args)
  } }), { code: 'retained' })
  assert.ok(checks >= 2, 'The vault permission is revoked during the commit recheck')
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

vaultCommitAuthorizationTest('the storage route must reject a vault storage grant revoked during commit', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const authorized = principal
  f.setPrincipal(authorized)
  const trash = f.transfer.trashSnapshot
  let checks = 0
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry), async trashSnapshot(...args) {
    f.setVerifier(() => {
      if (++checks === 1) return authorized
      const revoked = { ...authorized, permissions: authorized.permissions.filter(item =>
        item !== 'storage:read:plugin:private-vault') }
      f.setPrincipal(revoked)
      return revoked
    })
    return trash(...args)
  } }), { code: 'retained' })
  assert.ok(checks >= 2, 'The vault storage grant is revoked during the commit recheck')
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

test('a lost trash response retries only with the original snapshot and confirms the result', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  let calls = 0
  const trash = f.transfer.trashSnapshot
  const result = await moveIntoVault({ ...f.transfer, context: context(entry), async trashSnapshot(...args) {
    const receipt = await trash(...args)
    if (++calls === 1) throw new Error('synthetic lost response')
    return receipt
  } })
  const tokens = f.events.filter(event => Array.isArray(event) && event[0] === 'trash').map(event => event[1])
  assert.equal(calls, 2)
  assert.equal(tokens.length, 2)
  assert.equal(tokens[0], tokens[1])
  assert.equal(result.receipt.id, entry.id)
  assert.equal((await f.trash()).length, 1)
})

test('repeated lost responses report an unknown outcome instead of success or retained source', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const trash = f.transfer.trashSnapshot
  await assert.rejects(moveIntoVault({ ...f.transfer, context: context(entry), async trashSnapshot(...args) {
    await trash(...args)
    throw new Error('synthetic lost response')
  } }), { code: 'unknown' })
  assert.equal((await f.trash()).length, 1)
})

test('cancellation closes an in-flight source stream and never submits trash', async t => {
  const f = await fixture(t)
  const entry = await f.write('private.txt', 'plaintext')
  const reading = Promise.withResolvers()
  let cancelled = false
  const moving = moveIntoVault({ ...f.transfer, context: context(entry), async download() {
    return new ReadableStream({
      pull() { reading.resolve() },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
  } })
  await reading.promise
  f.controller.abort()
  await assert.rejects(moving, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.deepEqual(await f.trash(), [])
  assert.equal((await f.roots())[0].id, entry.id)
})

test('moves a file larger than 64 MiB using encrypted chunks', { timeout: 180_000 }, async t => {
  const f = await fixture(t, { onlyStageStats: true })
  const size = 65 * 1024 * 1024 + 123
  const entry = await f.write('large-video.mp4', syntheticStream(size), null, size)
  const result = await moveIntoVault({ ...f.transfer, context: context(entry) })
  assert.equal(result.saved.size, size)
  assert.equal((await f.trash())[0].id, entry.id)
  assert.ok(f.stageSizes.length >= 66)
  assert.ok(f.stageSizes.every(length => length <= Math.ceil((1024 * 1024 + 28) * 4 / 3)))
})
