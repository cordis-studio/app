import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { createStorageService } from '../../../packages/storage/src/storage.js'
import { createVaultStorageProvider } from '../../../packages/storage/src/vault-storage.js'
import { createVaultActionHandler } from '../server.js'
import { createVaultClient } from '../client.js'
import { importMaster, randomId } from '../crypto.js'
import { decodeBytes } from '../protocol.js'
import { executeAgentMove } from '../agent-move.js'

const grants = ['storage:read:plugin:private-vault', 'storage:write:plugin:private-vault',
  'storage:delete:plugin:private-vault']
const permissions = ['storage:access', 'storage:read', 'storage:write', 'storage:delete', 'private-vault:use', ...grants]
const original = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions }
const scope = 'user:alice'

async function fixture(t, { emptyOnly = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-agent-move-'))
  const storage = await createStorageService({ directory: dir })
  t.after(async () => { await storage.close(); await rm(dir, { recursive: true, force: true }) })
  let current = original, onStage, onTrash
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const rawProvider = createVaultStorageProvider(storage)
  const actor = principal => ({ ...principal, plugin: { id: 'private-vault', permissions: grants } })
  const provider = { version: 1, async open({ ownerId, principal, signal }) {
    const store = await rawProvider.open({ ownerId, principal: actor(principal), signal,
      refreshPrincipal: () => actor(current) })
    return { ...store, async stage(input) {
      await store.stage(input)
      if (onStage) { const hook = onStage; onStage = undefined; await hook() }
    } }
  } }
  const handle = createVaultActionHandler(provider)
  const client = createVaultClient({ request: input => handle({ input, principal: current }) })
  const { layer } = await client.createOuter('synthetic owner password')
  t.after(() => layer.lock())
  const folder = await storage.mkdir(original, scope, { name: 'source' })
  const file = emptyOnly ? undefined : await storage.write(original, scope, { parentId: folder.id, name: 'file.txt',
    size: 5, body: Readable.from([Buffer.from('hello')]) })
  const empty = emptyOnly ? undefined : await storage.mkdir(original, scope, { parentId: folder.id, name: 'empty' })
  const entries = emptyOnly ? [folder] : [folder, file, empty]
  const grant = randomId(), plan = await layer.prepareAgentMove(grant, '/', entries)
  const writer = await importMaster(decodeBytes(plan.writer, 32))
  const guard = { signal: lifetime.signal, refreshPrincipal: () => current,
    withCurrentPrincipal: use => use(current) }
  const storageAdapter = { createTransferSnapshot: (...args) => storage.createTransferSnapshot(...args),
    list: (...args) => storage.list(...args), read: (...args) => storage.read(...args),
    async trashTransferSnapshot(...args) {
      if (onTrash) { const hook = onTrash; onTrash = undefined; await hook() }
      return storage.trashTransferSnapshot(...args)
    } }
  return { storage, layer, folder, file, entries, plan, grant, writer, provider, guard, lifetime,
    storageAdapter, setStage(hook) { onStage = hook }, setTrash(hook) { onTrash = hook },
    revoke() { current = { ...original, permissions: permissions.filter(p => p !== 'private-vault:use') } },
    run() { return executeAgentMove({ entries, plan, grant, writer, principal: original,
      storage: storageAdapter, provider, guard, signal: lifetime.signal }) } }
}

test('server moves a directory only after encrypted data can be read back', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.run(), { moved: true, source_id: f.folder.id })
  assert.deepEqual(await f.storage.list(original, scope), [])
  assert.equal((await f.storage.listTrash(original, scope))[0].id, f.folder.id)
  const [folder] = await f.layer.list()
  const children = await f.layer.list(folder.id)
  const file = children.find(entry => entry.name === 'file.txt')
  const empty = children.find(entry => entry.name === 'empty')
  assert.equal(await new Response(await f.layer.download(file.id)).text(), 'hello')
  assert.deepEqual(await f.layer.list(empty.id), [])
})

test('server moves an empty folder without creating file records', async t => {
  const f = await fixture(t, { emptyOnly: true })
  assert.deepEqual(f.plan.files, [])
  assert.deepEqual(await f.run(), { moved: true, source_id: f.folder.id })
  const [folder] = await f.layer.list()
  assert.deepEqual(await f.layer.list(folder.id), [])
  assert.equal((await f.storage.listTrash(original, scope))[0].id, f.folder.id)
})

test('a changed source is never removed, even if a copy was published', async t => {
  const f = await fixture(t)
  f.setStage(() => f.storage.move(original, scope, f.folder.id, { parentId: null, name: 'renamed' }))
  await assert.rejects(f.run(), { code: 'source_retained' })
  assert.equal((await f.storage.list(original, scope))[0].name, 'renamed')
  assert.equal(await text((await f.storage.read(original, scope, f.file.id)).stream), 'hello')
  assert.deepEqual(await f.storage.listTrash(original, scope), [])
})

test('a changed destination index prevents deleting the source', async t => {
  const f = await fixture(t)
  f.setTrash(() => f.layer.mkdir('concurrent'))
  await assert.rejects(f.run(), { code: 'source_retained' })
  assert.equal((await f.storage.list(original, scope))[0].id, f.folder.id)
  assert.deepEqual(await f.storage.listTrash(original, scope), [])
})

test('revoking the space permission stops the move and leaves the source', async t => {
  const f = await fixture(t)
  f.setStage(() => f.revoke())
  await assert.rejects(f.run(), { code: 'authorization_revoked' })
  assert.equal((await f.storage.list(original, scope))[0].id, f.folder.id)
  assert.deepEqual(await f.storage.listTrash(original, scope), [])
})
