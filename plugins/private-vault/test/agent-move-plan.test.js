import assert from 'node:assert/strict'
import test from 'node:test'
import { createVaultClient } from '../client.js'
import { derivedChunkId, fileKey, importMaster, randomId, seal } from '../crypto.js'
import { createMemoryVaultStorage } from '../demo-storage.js'
import { uploadRecord } from '../agent-inbox.js'
import { moveSourceTree } from '../agent-move-plan.js'
import { decodeBytes, encodeBytes } from '../protocol.js'
import { createVaultActionHandler } from '../server.js'

const rootId = '00000000-0000-4000-8000-000000000001'
const fileId = '00000000-0000-4000-8000-000000000002'
const emptyId = '00000000-0000-4000-8000-000000000003'
const updatedAt = '2026-01-01T00:00:00.000Z'
const source = [
  { id: rootId, parentId: null, name: '待移动', kind: 'directory', size: 0, updatedAt },
  { id: fileId, parentId: rootId, name: '文档.txt', kind: 'file', size: 5, updatedAt },
  { id: emptyId, parentId: rootId, name: '空目录', kind: 'directory', size: 0, updatedAt },
]

test('a prepared move publishes an encrypted tree with readable transferred content', async t => {
  const storage = createMemoryVaultStorage()
  t.after(() => storage.close())
  const run = createVaultActionHandler(storage)
  const principal = { id: 'account', kind: 'user', credential: { kind: 'session' }, permissions: ['private-vault:use'] }
  const exec = input => run({ input, principal })
  const client = createVaultClient({ request: exec })
  const { layer } = await client.createOuter('synthetic destination password')
  const parent = await layer.mkdir('目标')
  const grant = randomId()
  const plan = await layer.prepareAgentMove(grant, '/目标', source)
  assert.equal(plan.files.length, 1)
  assert.equal(plan.files[0].sourceId, fileId)
  assert.equal(plan.files[0].size, 5)
  assert.deepEqual(await layer.list(parent.id), [])
  assert.ok(!new TextDecoder().decode(decodeBytes(plan.index)).includes('文档.txt'))

  // Exercise the same limited writer material the NAS will receive; the
  // existing private-space master key is not exposed by the plan.
  const writer = await importMaster(decodeBytes(plan.writer, 32))
  const item = plan.files[0]
  const bytes = new TextEncoder().encode('hello')
  const { transaction } = await exec({ op: 'begin' })
  const chunkId = await derivedChunkId(writer, item.id, 0)
  const encrypted = await seal(await fileKey(writer, item.id), bytes,
    'chunk', item.id, chunkId, 0, bytes.length, bytes.length)
  await exec({ op: 'stage', transaction, id: chunkId, data: encodeBytes(encrypted) })
  const record = await uploadRecord(writer, grant, plan.mailbox, plan.binding,
    { id: item.id, name: item.name, size: item.size, modifiedAt: item.modifiedAt })
  await exec({ op: 'stage', transaction, id: item.id, data: encodeBytes(record) })
  await exec({ op: 'commit', transaction, id: plan.indexId, expected: plan.expected, data: plan.index })

  const [moved] = await layer.list(parent.id)
  const children = await layer.list(moved.id)
  assert.deepEqual(children.map(e => e.name), ['文档.txt', '空目录'])
  assert.equal(await new Response(await layer.download(children[0].id)).text(), 'hello')
  assert.deepEqual(await layer.list(children[1].id), [])
  await assert.rejects(layer.prepareAgentMove(randomId(), '/目标', source), { code: 'duplicate' })
  await assert.rejects(layer.prepareAgentMove(randomId(), '/不存在', source), { code: 'folder_missing' })
})

test('source plans reject disconnected, duplicate and invalid entries', () => {
  const values = [
    [source[0], { ...source[1], parentId: emptyId }],
    [source[0], source[1], { ...source[1] }],
    [source[0], { ...source[1], name: '../invalid' }],
    [source[0], { ...source[1], size: -1 }],
    [source[0], { ...source[1], updatedAt: 'invalid' }],
  ]
  for (const entries of values) assert.throws(() => moveSourceTree(entries), { code: 'invalid_source' })
})
