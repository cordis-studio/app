import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { Context, FiberState } from 'cordis'
import test from 'node:test'
import { createStorageRuntime, createStorageService, createTaskService } from '@personal-platform/storage'
import { storagePlugin } from '@personal-platform/storage/cordis'
import { storageProtocolVersion, taskProtocolVersion } from '@personal-platform/storage/protocol'

const userScope = 'user:alice'
const vaultScope = 'plugin:private-vault'
const basePermissions = [
  'storage:read', 'storage:write', 'storage:quota', 'tasks:start', 'tasks:read',
  'storage:read:' + vaultScope, 'storage:write:' + vaultScope,
]
const grants = [
  ...basePermissions.slice(0, 5).map(permission => permission + ':' + userScope),
  ...basePermissions.slice(5),
]

async function runtime(t) {
  const context = new Context()
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-storage-cordis-'))
  t.after(async () => {
    try {
      await context.fiber.dispose()
    } finally {
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })

  const receipts = new WeakMap()
  const scopes = new WeakMap()
  const alice = { id: 'alice', kind: 'user', permissions: basePermissions }
  const receipt = Object.freeze({
    ...alice,
    plugin: { id: 'forged', permissions: grants },
  })
  receipts.set(receipt, alice)
  const verifyPrincipal = candidate => receipts.get(candidate) ?? null
  const getPluginScope = caller => scopes.get(caller.fiber) ?? null
  const config = { dataDirectory, quotas: { defaultBytes: 16 }, verifyPrincipal, getPluginScope }

  async function mount(permissions) {
    const services = {}
    const plugin = {
      inject: ['platformStorage', 'platformTasks', 'platformVaultStorage'],
      apply(ctx) {
        const record = { id: 'consumer', permissions }
        scopes.set(ctx.fiber, record)
        ctx.effect(() => () => { scopes.delete(ctx.fiber) })
        services.scope = record
        services.storage = ctx.platformStorage
        services.tasks = ctx.platformTasks
        services.vault = ctx.platformVaultStorage
      },
    }
    const fiber = await context.use(plugin)
    assert.equal(fiber.state, FiberState.ACTIVE)
    return { ...services, dispose: () => fiber.dispose() }
  }

  return { context, dataDirectory, config, receipt, receipts, alice, mount }
}

test('Cordis provides versioned scoped surfaces and drains workers on reload', async t => {
  const { context, config, receipt, mount } = await runtime(t)
  let provider = await context.use(storagePlugin, config)
  assert.equal(provider.state, FiberState.ACTIVE)

  const { storage, tasks, vault, dispose } = await mount(grants)
  assert.equal(storage.version, storageProtocolVersion)
  assert.equal(tasks.version, taskProtocolVersion)
  assert.equal(vault.version, 1)
  assert.equal(storage.close, undefined)
  assert.equal(storage.openObjects, undefined)
  assert.equal(tasks.close, undefined)

  const entry = await storage.write(receipt, userScope, {
    body: Readable.from('sample'), size: 6, name: 'example.txt',
  })
  const running = Promise.withResolvers()
  const id = await tasks.start(receipt, {
    kind: 'docker.pull',
    async run({ signal, reportProgress }) {
      await reportProgress({ phase: 'pulling' })
      running.resolve()
      if (!signal.aborted) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      }
      signal.throwIfAborted()
    },
  })
  await running.promise
  assert.equal((await tasks.get(receipt, id)).status, 'running')
  await dispose()
  await provider.dispose()
  assert.equal(context.get('platformStorage', false), undefined)
  assert.equal(context.get('platformTasks', false), undefined)
  await assert.rejects(storage.list(receipt, userScope), { code: 'unavailable' })
  await assert.rejects(tasks.get(receipt, id), { code: 'unavailable' })

  provider = await context.use(storagePlugin, config)
  assert.equal(provider.state, FiberState.ACTIVE)
  const next = await mount(grants)
  const opened = await next.storage.read(receipt, userScope, entry.id)
  assert.equal(await text(opened.stream), 'sample')
  const reloaded = await next.tasks.get(receipt, id)
  assert.equal(reloaded.status, 'cancelled')
  assert.deepEqual(reloaded.progress, { phase: 'pulling' })
})

test('Cordis rejects forged credentials and missing plugin grants', async t => {
  const { context, config, receipt, receipts, alice, mount } = await runtime(t)
  await context.use(storagePlugin, config)
  const denied = await mount([])
  const allowed = await mount(grants)

  await assert.rejects(context.get('platformStorage').list(receipt, userScope), { code: 'forbidden' })
  await assert.rejects(context.get('platformTasks').start(receipt, {
    kind: 'no-scope', run() { assert.fail('unscoped worker must not run') },
  }), { code: 'forbidden' })
  await assert.rejects(allowed.storage.list({ ...receipt }, userScope), { code: 'unauthenticated' })
  await assert.rejects(denied.storage.list(receipt, userScope), { code: 'forbidden' })
  await assert.rejects(denied.tasks.start(receipt, {
    kind: 'no-grant', run() { assert.fail('unauthorized worker must not run') },
  }), { code: 'forbidden' })
  assert.deepEqual(await allowed.storage.list(receipt, userScope), [])
  receipts.set(receipt, { ...alice, permissions: [] })
  await assert.rejects(allowed.storage.list(receipt, userScope), { code: 'forbidden' })
})

test('Cordis streaming writes revalidate scoped grants after staging', async t => {
  const { context, config, receipt, mount } = await runtime(t)
  await context.use(storagePlugin, config)
  const { storage, scope } = await mount(grants)
  const body = new PassThrough()
  const pending = assert.rejects(storage.write(receipt, userScope, {
    name: 'revoked.txt', size: 4, body,
    refreshPrincipal() { assert.fail('caller refresh callback must be ignored') },
  }), { code: 'forbidden' })
  const wait = AbortSignal.timeout(1000)
  while ((await storage.quota(receipt, userScope)).reservedBytes !== 4) {
    wait.throwIfAborted()
    await new Promise(resolve => setImmediate(resolve))
  }
  scope.permissions = grants.filter(permission => permission !== 'storage:write:' + userScope)
  body.end('data')
  await pending
  assert.deepEqual(await storage.list(receipt, userScope), [])
  assert.equal((await storage.quota(receipt, userScope)).reservedBytes, 0)
})

test('Vault handle revalidates the live receipt and plugin scope on every operation', async t => {
  const { context, config, receipt, mount } = await runtime(t)
  let requestReceipt = receipt
  await context.use(storagePlugin, {
    ...config,
    vault: { getPrincipal: () => requestReceipt },
  })
  const { vault, scope } = await mount(grants)
  const vaultHandle = await vault.open({ ownerId: 'alice' })
  const transaction = await vaultHandle.begin()
  const id = 'b'.repeat(64)
  await vaultHandle.stage({ transaction, id, data: new Uint8Array([2]) })

  const commit = { transaction, id: 'root', expected: null, data: new Uint8Array([1]) }
  requestReceipt = null
  await assert.rejects(vaultHandle.commit(commit), { code: 'unauthenticated' })
  await assert.rejects(vault.open({ ownerId: 'alice', principal: receipt }), { code: 'unauthenticated' })
  requestReceipt = receipt
  scope.permissions = grants.filter(permission => permission !== 'storage:write:' + vaultScope)
  await assert.rejects(vaultHandle.commit(commit), { code: 'forbidden' })
  assert.equal(await vaultHandle.get('root'), null)
  assert.equal(await vaultHandle.get(id), null)

  scope.permissions = grants
  await vaultHandle.commit(commit)
  assert.deepEqual((await vaultHandle.get('root')).data, new Uint8Array([1]))
  await assert.rejects(vault.open({ ownerId: 'bob' }), { code: 'forbidden' })
})

test('Vault refreshes authorization again immediately before its atomic catalog commit', async t => {
  const { context, config, receipt, mount } = await runtime(t)
  let remainingChecks = Infinity
  await context.use(storagePlugin, {
    ...config,
    vault: { getPrincipal: () => remainingChecks-- > 0 ? receipt : null },
  })
  const { storage, vault } = await mount(grants)
  const handle = await vault.open({ ownerId: 'alice' })
  const transaction = await handle.begin()
  const id = 'c'.repeat(64)
  await handle.stage({ transaction, id, data: new Uint8Array([5]) })
  // The first check admits the call. The second check rejects catalog publication.
  remainingChecks = 1
  await assert.rejects(handle.commit({
    transaction, id: 'root', expected: null, data: new Uint8Array([1]),
  }), { code: 'unauthenticated' })
  remainingChecks = Infinity
  assert.equal(await handle.get('root'), null)
  assert.equal(await handle.get(id), null)
  assert.equal((await storage.quota(receipt, userScope)).reservedBytes, 0)
})

test('Cordis validates authorization wiring and cleans up partial owned startup', async t => {
  const { context, dataDirectory, config } = await runtime(t)
  await assert.rejects(async () => await context.use(storagePlugin, { dataDirectory }), { code: 'invalid_input' })
  const tasks = await createTaskService({ directory: join(dataDirectory, 'tasks') })
  try {
    await assert.rejects(async () => await context.use(storagePlugin, config), { code: 'unavailable' })
    assert.equal(context.get('platformStorage', false), undefined)
    assert.equal(context.get('platformTasks', false), undefined)
    const local = await createStorageService({ directory: join(dataDirectory, 'storage') })
    await local.close()
  } finally {
    await tasks.close()
  }
})

test('host retains ownership of a runtime it supplies to the scoped plugin', async t => {
  const { context, config, receipt, alice, mount } = await runtime(t)
  const local = await createStorageRuntime(config)
  try {
    const provider = await context.use(storagePlugin, { ...config, runtime: local })
    const { dispose, storage } = await mount(grants)
    assert.deepEqual(await storage.list(receipt, userScope), [])
    await dispose()
    await provider.dispose()
    await assert.rejects(storage.list(receipt, userScope), { code: 'unavailable' })
    assert.deepEqual(await local.storage.list(alice, userScope), [])
  } finally {
    await local.close()
  }
})
