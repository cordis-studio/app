import assert from 'node:assert/strict'
import test from 'node:test'
import { CHUNK_BYTES, createVaultClient } from '../client.js'
import { createEnvelope, decodeJson, encodeJson, fileKey, indexKey, nextHead, randomId, recoverEnvelope, seal, unseal } from '../crypto.js'
import { createMemoryVaultStorage } from '../demo-storage.js'
import { ROOT_ID, decodeBytes, encodeBytes } from '../protocol.js'
import { createVaultActionHandler } from '../server.js'

const outerPassword = 'synthetic outer 🍀 passphrase'
const innerPassword = 'synthetic inner passphrase'
const newOuterPassword = 'synthetic replacement outer'
const newInnerPassword = 'synthetic replacement inner'

function fixture(t, opts) {
  const storage = createMemoryVaultStorage(opts)
  const run = createVaultActionHandler(storage)
  t.after(() => storage.close())

  function user(id, hooks = {}) {
    const principal = {
      id, kind: 'user', credential: { kind: 'session' }, permissions: ['private-vault:use'],
    }
    return {
      exec: input => run({ input, principal }),
      client: createVaultClient({
        async request(input, { signal }) {
          signal?.throwIfAborted()
          await hooks.before?.(input, signal)
          signal?.throwIfAborted()
          const result = await run({ input, principal })
          return hooks.after ? hooks.after(input, result) : result
        },
      }),
    }
  }
  return user
}

function file(name, data) {
  return new File([data], name, { type: 'text/plain', lastModified: 1_711_122_233_344 })
}

function hasCode(code) {
  return { name: 'VaultError', code }
}

async function downloadText(layer, id) {
  return new Response(await layer.download(id)).text()
}

async function seedLegacyFiles(exec, filenames, head = ROOT_ID, password = outerPassword) {
  const { envelope, master, indexId } = await createEnvelope(head, password)
  const { transaction } = await exec({ op: 'begin' })
  async function stage(id, bytes) {
    assert.deepEqual(await exec({ op: 'stage', transaction, id, data: encodeBytes(bytes) }), {})
  }
  const files = []
  for (const [index, name] of filenames.entries()) {
    const id = randomId()
    const chunkId = randomId()
    const bytes = new TextEncoder().encode(`legacy fixture ${index}`)
    const key = await fileKey(master, id)
    await stage(chunkId, await seal(key, bytes, 'chunk', id, chunkId, 0, bytes.length, bytes.length))
    files.push({ id, name, type: 'text/plain', size: bytes.length, modifiedAt: 0, chunks: [chunkId] })
  }
  const key = await indexKey(master, indexId)
  await stage(indexId, await seal(key, encodeJson({ version: 1, files }), 'index', indexId))
  const result = await exec({
    op: 'commit', transaction, id: head, expected: null, data: encodeBytes(envelope),
  })
  assert.equal(typeof result.version, 'string')
  async function storedIndex() {
    const { data } = await exec({ op: 'get', id: indexId })
    return decodeJson(await unseal(key, decodeBytes(data), 'index', indexId))
  }
  return { files, storedIndex, master }
}

function treeFile(name, content = name) {
  return { kind: 'file', name, openFile: async () => file(name, content) }
}

test('outer unlock and file listing do not query the inner layer; account and layer data stay separate', async t => {
  const user = fixture(t)
  const requests = []
  const alice = user('account-a', { before(input) { requests.push(input) } })
  const bob = user('account-b')
  assert.equal(await alice.client.inspect(), false)
  const outer = await alice.client.createOuter(outerPassword)
  const publicFile = await outer.layer.upload(file('decoy.txt', 'ordinary synthetic content'))
  const inner = await outer.layer.createNext(innerPassword)
  const privateFile = await inner.layer.upload(file('hidden-example.txt', 'private synthetic content'))
  assert.equal(typeof inner.layer.inspectNext, 'undefined')
  assert.notEqual(inner.recoveryCode, outer.recoveryCode)
  outer.layer.lock()
  await assert.rejects(inner.layer.list(), hasCode('locked'))

  requests.length = 0
  const reopened = await alice.client.unlockOuter(outerPassword)
  assert.deepEqual(await reopened.list(), [publicFile])
  assert.deepEqual(requests.map(input => input.op), ['get', 'get', 'get', 'get'])
  assert.equal(requests[0].id, 'root')
  assert.equal(requests[1].id, requests[2].id)
  const mailbox = requests[3].id
  assert.notEqual(mailbox, requests[1].id)
  assert.equal(await reopened.inspectNext(), true)
  assert.notEqual(requests[4].id, requests[1].id)
  assert.notEqual(requests[4].id, mailbox)
  await assert.rejects(reopened.unlockNext(outerPassword), hasCode('credentials'))
  await assert.rejects(reopened.download(privateFile.id), hasCode('missing'))
  const openedInner = await reopened.unlockNext(innerPassword)
  assert.deepEqual(await openedInner.list(), [privateFile])

  assert.equal(await bob.client.inspect(), false)
  for (const id of new Set(requests.filter(input => input.op === 'get').map(input => input.id))) {
    assert.deepEqual(await bob.exec({ op: 'get', id }), { object: null })
  }
})

test('wrong credentials and reused outer password fail; each recovery code rewraps its own layer', async t => {
  const user = fixture(t)
  const { client } = user('account')
  const outer = await client.createOuter(outerPassword)
  await assert.rejects(outer.layer.createNext(outerPassword), hasCode('password_reused'))
  const inner = await outer.layer.createNext(innerPassword)
  const saved = await inner.layer.upload(file('check.txt', 'after recovery'))
  outer.layer.lock()

  await assert.rejects(client.unlockOuter(innerPassword), hasCode('credentials'))
  await assert.rejects(client.recoverOuter(inner.recoveryCode, newOuterPassword), hasCode('credentials'))
  const recovered = await client.recoverOuter(outer.recoveryCode, newOuterPassword)
  await assert.rejects(client.unlockOuter(outerPassword), hasCode('credentials'))
  await assert.rejects(recovered.recoverNext(outer.recoveryCode, newInnerPassword), hasCode('credentials'))
  const recoveredInner = await recovered.recoverNext(inner.recoveryCode, newInnerPassword)
  await assert.rejects(recovered.unlockNext(innerPassword), hasCode('credentials'))
  assert.equal(await downloadText(recoveredInner, saved.id), 'after recovery')
  assert.equal(await downloadText(await recovered.unlockNext(newInnerPassword), saved.id), 'after recovery')
  recovered.lock()
})

test('uploads reveal no file metadata or keys in the wire inputs or stored readable bytes', async t => {
  const user = fixture(t)
  const writes = []
  const { client } = user('account', { before(input) { if (input.data) writes.push(input) } })
  const { layer, recoveryCode } = await client.createOuter(outerPassword)
  const text = 'identifiable synthetic plaintext in final chunk'
  const name = 'synthetic-sensitive-name.txt'
  const large = file(name, new Uint8Array(CHUNK_BYTES + 19).fill(65))
  const item = await layer.upload(large)
  const tiny = await layer.upload(file('tiny.txt', text))
  for (const input of writes) {
    const readable = new TextDecoder().decode(decodeBytes(input.data))
    for (const privateValue of [outerPassword, recoveryCode, text, name, 'text/plain', large.lastModified.toString()]) {
      assert.ok(!readable.includes(privateValue) && !JSON.stringify(input).includes(privateValue))
    }
  }
  const bytes = new Uint8Array(await new Response(await layer.download(item.id)).arrayBuffer())
  assert.equal(bytes.length, CHUNK_BYTES + 19)
  assert.ok(bytes.every(value => value === 65))
  assert.equal(await downloadText(layer, tiny.id), text)

  const empty = await layer.upload(file('empty.txt', ''))
  assert.equal(await downloadText(layer, empty.id), '')
  layer.lock()
})

test('index tampering, chunk replacement, wrong order, truncation and missing objects fail verification', async t => {
  const user = fixture(t)
  const chunks = []
  let indexId
  let mutation
  const { client, exec } = user('account', {
    before(input) {
      if (input.op === 'stage') chunks.push(input.id)
      if (input.op === 'commit' && input.id !== 'root') indexId = input.id
    },
    after(input, result) {
      return input.op === 'get' && mutation ? mutation(input.id, result) : result
    },
  })
  const { layer } = await client.createOuter(outerPassword)
  chunks.length = 0
  const large = await layer.upload(file('multi.txt', new Uint8Array(CHUNK_BYTES * 2 + 3).fill(42)))
  assert.equal(chunks.length, 3)

  mutation = (id, result) => {
    if (id !== indexId) return result
    const altered = decodeBytes(result.data)
    altered[altered.length - 1] ^= 1
    return { ...result, data: encodeBytes(altered) }
  }
  await assert.rejects(layer.list(), hasCode('integrity'))

  const snapshot = await Promise.all(chunks.map(id => exec({ op: 'get', id })))
  const mutations = [
    (id, result) => id === chunks[0] ? snapshot[1] : result,
    (id, result) => id === chunks[2] ? { ...result, data: result.data.slice(0, -4) } : result,
    (id, result) => id === chunks[2] ? { object: null } : result,
    (id, result) => {
      if (id !== chunks[1]) return result
      const altered = decodeBytes(result.data)
      altered[12] ^= 1
      return { ...result, data: encodeBytes(altered) }
    },
  ]
  for (const change of mutations) {
    mutation = change
    await assert.rejects(downloadText(layer, large.id), hasCode('integrity'))
  }
  mutation = undefined
  await layer.remove(large.id)
  assert.deepEqual(await layer.list(), [])
  for (const id of chunks) assert.deepEqual(await exec({ op: 'get', id }), { object: null })
  layer.lock()
})

test('transport failure, concurrent upload conflicts and locking leave no published partial files', async t => {
  const user = fixture(t)
  const staged = []
  let fail = false
  let blockCommit = false
  let enteredCommit
  let releaseCommit
  const entered = new Promise(resolve => { enteredCommit = resolve })
  const gate = new Promise(resolve => { releaseCommit = resolve })
  const first = user('account', {
    async before(input) {
      if (input.op === 'stage') staged.push(input.id)
      if (input.op === 'commit' && blockCommit) {
        enteredCommit()
        await gate
      }
    },
    after(input, result) {
      if (input.op === 'stage' && fail) throw new Error('synthetic transport loss after staging')
      return result
    },
  })
  const second = user('account')
  const { layer } = await first.client.createOuter(outerPassword)
  const parallel = await second.client.unlockOuter(outerPassword)

  staged.length = 0
  fail = true
  await assert.rejects(layer.upload(file('dropped.txt', 'dropped')), hasCode('unavailable'))
  assert.deepEqual(await layer.list(), [])
  assert.deepEqual(await first.exec({ op: 'get', id: staged[0] }), { object: null })
  fail = false

  blockCommit = true
  const attempted = layer.upload(file('stale.txt', 'stale'))
  const rejected = assert.rejects(attempted, hasCode('conflict'))
  await entered
  try {
    const winning = await parallel.upload(file('wins.txt', 'wins'))
    releaseCommit()
    await rejected
    assert.deepEqual(await layer.list(), [winning])
    assert.deepEqual(await first.exec({ op: 'get', id: staged[1] }), { object: null })
    const stream = await layer.download(winning.id)
    layer.lock()
    await assert.rejects(stream.getReader().read(), hasCode('locked'))
  } finally {
    releaseCommit()
    await rejected
  }
})

test('lost commit responses confirm the same initialization, file and recovery revisions', async t => {
  const user = fixture(t)
  const { client } = user('account', {
    after(input, result) {
      if (input.op === 'commit' && result.version) {
        throw new Error('synthetic transport loss after committing')
      }
      return result
    },
  })
  const { recoveryCode, layer } = await client.createOuter(outerPassword)
  const saved = await layer.upload(file('committed.txt', 'committed'))
  assert.deepEqual(await layer.list(), [saved])
  layer.lock()
  const recovered = await client.recoverOuter(recoveryCode, newOuterPassword)
  assert.deepEqual(await recovered.list(), [saved])
  await recovered.remove(saved.id)
  assert.deepEqual(await recovered.list(), [])
  recovered.lock()
})

test('legacy encrypted files keep their identities, bytes and root names after persisting a folder', async t => {
  const { client, exec } = fixture(t)('account')
  const { files: legacy, storedIndex } = await seedLegacyFiles(exec, ['same.txt', 'same.txt', 'legacy/path.txt'])
  const expected = legacy.map(({ chunks, ...item }) => ({ ...item, kind: 'file', parentId: null }))
  const layer = await client.unlockOuter(outerPassword)
  assert.deepEqual(await layer.list(), expected)

  const directory = await layer.mkdir('new directory')
  assert.equal((await storedIndex()).version, 2)
  layer.lock()
  const reopened = await client.unlockOuter(outerPassword)
  const root = await reopened.list(null)
  assert.deepEqual(root.filter(item => item.kind === 'file'), expected)
  assert.deepEqual(root.filter(item => item.kind === 'directory'), [directory])
  assert.deepEqual(await reopened.list(directory.id), [])
  for (const [index, item] of legacy.entries()) {
    assert.equal(await downloadText(reopened, item.id), `legacy fixture ${index}`)
  }
  await assert.rejects(reopened.upload(file('same.txt', 'strict'), { parentId: null }), hasCode('duplicate'))
  const rootUpload = await reopened.upload(file('same.txt', 'legacy API still allows file duplicates'))
  assert.equal(rootUpload.parentId, null)
  assert.equal((await reopened.list()).filter(item => item.name === 'same.txt').length, 3)
  await reopened.remove(directory.id)
  // A v3 index can contain both old random chunk IDs and a newly derived file.
  const mixed = await storedIndex()
  assert.equal(mixed.version, 3)
  assert.deepEqual(mixed.entries.slice(0, legacy.length), legacy.map(item => ({ ...item, kind: 'file', parentId: null })))
  assert.equal(await downloadText(reopened, rootUpload.id), 'legacy API still allows file duplicates')
  await reopened.remove(rootUpload.id)
  const flatIndex = await storedIndex()
  assert.equal(flatIndex.version, 1)
  assert.deepEqual(flatIndex.files.slice(0, legacy.length), legacy)
  reopened.lock()
})

test('encrypted directory trees can be listed, moved and removed without writing the hierarchy to transport', async t => {
  const requests = []
  const { client, exec } = fixture(t)('account', { before(input) { requests.push(input) } })
  const { layer } = await client.createOuter(outerPassword)
  requests.length = 0
  const [tree] = await layer.uploadTree([{
    kind: 'directory',
    name: 'synthetic-private-tree',
    children: [
      { kind: 'directory', name: 'synthetic-private-empty', children: [] },
      {
        kind: 'directory',
        name: 'synthetic-private-branch',
        children: [treeFile('synthetic-private-child.txt', 'synthetic-private-content')],
      },
    ],
  }])
  const chunks = requests.filter(request => request.op === 'stage').map(request => request.id)
  assert.equal(chunks.length, 1)
  assert.equal(requests.filter(request => request.op === 'commit').length, 1)
  const children = await layer.list(tree.id)
  const empty = children.find(item => item.name === 'synthetic-private-empty')
  const branch = children.find(item => item.name === 'synthetic-private-branch')
  const [document] = await layer.list(branch.id)
  assert.equal(tree.kind, 'directory')
  assert.equal(tree.parentId, null)
  assert.equal(empty.kind, 'directory')
  assert.equal(empty.parentId, tree.id)
  assert.equal(document.parentId, branch.id)
  assert.deepEqual(await layer.list(empty.id), [])
  const destination = await layer.mkdir('synthetic-private-destination')
  await layer.move(tree.id, destination.id)
  assert.deepEqual(await layer.list(), [destination])
  layer.lock()

  const reopened = await client.unlockOuter(outerPassword)
  const [moved] = await reopened.list(destination.id)
  assert.equal(moved.id, tree.id)
  assert.equal(moved.kind, 'directory')
  assert.equal(moved.name, tree.name)
  assert.equal(moved.parentId, destination.id)
  assert.deepEqual(await reopened.list(tree.id), children)
  assert.deepEqual(await reopened.list(branch.id), [document])
  assert.equal(await downloadText(reopened, document.id), 'synthetic-private-content')
  await assert.rejects(reopened.download(empty.id), hasCode('missing'))
  await reopened.remove(destination.id)
  assert.deepEqual(await reopened.list(), [])
  for (const id of chunks) assert.deepEqual(await exec({ op: 'get', id }), { object: null })

  const secrets = [
    tree.id, empty.id, branch.id, document.id, destination.id, tree.name, empty.name, branch.name, document.name,
    destination.name, 'synthetic-private-content',
  ]
  for (const input of requests) {
    const serialized = JSON.stringify(input)
    const bytes = input.data && Buffer.from(decodeBytes(input.data))
    for (const secret of secrets) {
      assert.ok(!serialized.includes(secret) && (!bytes || !bytes.includes(secret)))
    }
    assert.ok(!Object.hasOwn(input, 'parentId'))
  }
  reopened.lock()
})

test('invalid parents, sibling collisions and cyclic moves leave the complete encrypted tree intact', async t => {
  const { client } = fixture(t)('account')
  const { layer } = await client.createOuter(outerPassword)
  const left = await layer.mkdir('left')
  const right = await layer.mkdir('right')
  const descendant = await layer.mkdir('descendant', left.id)
  const source = await layer.upload(file('source.txt', 'source'), { parentId: left.id })
  const conflict = await layer.upload(file('same.txt', 'left'), { parentId: left.id })
  const existing = await layer.upload(file('same.txt', 'right'), { parentId: right.id })
  const rootFolder = await layer.mkdir('root folder')
  await layer.mkdir('café', rootFolder.id)
  await assert.rejects(layer.mkdir('cafe\u0301', rootFolder.id), hasCode('duplicate'))

  await assert.rejects(layer.mkdir('same.txt', right.id), hasCode('duplicate'))
  await assert.rejects(layer.upload(file('root folder', 'colliding file')), hasCode('duplicate'))
  await assert.rejects(layer.mkdir('..', right.id), hasCode('invalid_name'))
  await assert.rejects(layer.list(source.id), hasCode('invalid_parent'))
  await assert.rejects(layer.upload(file('orphan.txt', 'orphan'), { parentId: randomId() }), hasCode('invalid_parent'))
  await assert.rejects(layer.move(left.id, left.id), hasCode('cycle'))
  await assert.rejects(layer.move(left.id, descendant.id), hasCode('cycle'))
  await assert.rejects(layer.moveMany([source.id, conflict.id], right.id), hasCode('duplicate'))
  assert.deepEqual(await layer.list(left.id), [descendant, source, conflict])
  assert.deepEqual(await layer.list(right.id), [existing])

  await layer.moveMany([source.id, descendant.id], right.id)
  assert.deepEqual(await layer.list(left.id), [conflict])
  assert.deepEqual((await layer.list(right.id)).map(item => item.id).sort(), [source.id, descendant.id, existing.id].sort())
  await layer.moveMany([conflict.id, left.id], rootFolder.id)
  assert.deepEqual((await layer.list(rootFolder.id)).map(item => item.name).sort(), ['café', 'left'])
  assert.deepEqual(await layer.list(left.id), [conflict])
  layer.lock()
})

test('interrupted or stale whole-tree imports leave no partial directories or committed file chunks', { timeout: 15_000 }, async t => {
  const user = fixture(t)
  const staged = []
  const aborted = []
  let failStage = false
  let blockCommit = false
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const first = user('account', {
    async before(input) {
      if (input.op === 'stage') staged.push(input)
      if (input.op === 'abort') aborted.push(input.transaction)
      if (input.op === 'commit' && blockCommit) {
        entered.resolve()
        await release.promise
      }
    },
    after(input, result) {
      if (input.op === 'stage' && failStage && staged.length === 2) throw new Error('lost second stage response')
      return result
    },
  })
  const { layer } = await first.client.createOuter(outerPassword)
  const parent = await layer.mkdir('import parent')
  const second = await user('account').client.unlockOuter(outerPassword)
  const tree = [{
    kind: 'directory',
    name: 'import root',
    children: [
      treeFile('first.txt'), treeFile('second.txt'), { kind: 'directory', name: 'empty', children: [] },
    ],
  }]

  staged.length = 0
  failStage = true
  await assert.rejects(layer.uploadTree(tree, { parentId: parent.id }), hasCode('unavailable'))
  assert.equal(staged.length, 2)
  assert.ok(aborted.includes(staged[0].transaction))
  assert.deepEqual(await layer.list(parent.id), [])
  for (const { id } of staged) assert.deepEqual(await first.exec({ op: 'get', id }), { object: null })

  failStage = false
  staged.length = 0
  const cancellation = new AbortController()
  const readingSource = Promise.withResolvers()
  const blockedSource = {
    kind: 'file',
    name: 'blocked.txt',
    openFile({ signal }) {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        readingSource.resolve(signal)
      })
    },
  }
  const cancelled = assert.rejects(
    layer.uploadTree([treeFile('readable.txt'), blockedSource], { parentId: parent.id, signal: cancellation.signal }),
    hasCode('locked'),
  )
  try {
    const sourceSignal = await Promise.race([readingSource.promise, cancelled.then(() => assert.fail('Import ended before reading source'))])
    assert.equal(staged.length, 1)
    cancellation.abort()
    await cancelled
    assert.ok(sourceSignal.aborted)
    assert.ok(aborted.includes(staged[0].transaction))
    assert.deepEqual(await layer.list(parent.id), [])
    assert.deepEqual(await first.exec({ op: 'get', id: staged[0].id }), { object: null })
  } finally {
    cancellation.abort()
    await cancelled
  }

  staged.length = 0
  blockCommit = true
  const pending = assert.rejects(layer.uploadTree(tree, { parentId: parent.id }), hasCode('conflict'))
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Import ended before commit'))])
    assert.equal(staged.length, 2)
    assert.deepEqual(await second.list(parent.id), [])
    for (const { id } of staged) assert.deepEqual(await first.exec({ op: 'get', id }), { object: null })
    const winner = await second.mkdir('concurrent directory', parent.id)
    release.resolve()
    await pending
    assert.deepEqual(await layer.list(parent.id), [winner])
    assert.ok(aborted.includes(staged[0].transaction))
    for (const { id } of staged) assert.deepEqual(await first.exec({ op: 'get', id }), { object: null })
  } finally {
    release.resolve()
    await pending
    second.lock()
    layer.lock()
  }
})

test('locking the outer session revokes a pending inner directory import and both layers stay separate', { timeout: 15_000 }, async t => {
  const user = fixture(t)
  let holdCommit = false
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { client } = user('account', {
    async before(input) {
      if (input.op === 'commit' && holdCommit) {
        entered.resolve()
        await release.promise
      }
    },
  })
  const { layer: outer } = await client.createOuter(outerPassword)
  const { layer: inner } = await outer.createNext(innerPassword)
  const visible = await outer.mkdir('visible folder')
  const secret = await inner.mkdir('secret folder')
  await assert.rejects(outer.list(secret.id), hasCode('invalid_parent'))
  await assert.rejects(inner.mkdir('cross-layer', visible.id), hasCode('invalid_parent'))

  holdCommit = true
  const pending = assert.rejects(inner.uploadTree([treeFile('interrupted.txt')], { parentId: secret.id }), hasCode('locked'))
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Import ended before commit'))])
    outer.lock()
    release.resolve()
    await pending
    await assert.rejects(inner.list(secret.id), hasCode('locked'))
    await assert.rejects(outer.list(visible.id), hasCode('locked'))

    const reopenedOuter = await client.unlockOuter(outerPassword)
    assert.deepEqual(await reopenedOuter.list(), [visible])
    const reopenedInner = await reopenedOuter.unlockNext(innerPassword)
    assert.deepEqual(await reopenedInner.list(), [secret])
    assert.deepEqual(await reopenedInner.list(secret.id), [])
    reopenedOuter.lock()
  } finally {
    release.resolve()
    await pending
    outer.lock()
  }
})

test('passwords select independent spaces across clients and rotation keeps each file with its original space', async t => {
  const account = fixture(t)
  const { client } = account('owner')
  const first = await client.createOuter(outerPassword)
  const second = await first.layer.createNext(innerPassword)
  const thirdPassword = 'synthetic third space password'
  const third = await first.layer.createNext(thirdPassword)
  const entries = []
  for (const [i, { layer }] of [first, second, third].entries()) {
    entries.push(await layer.upload(file('same.txt', String(i)), { parentId: null }))
  }
  await assert.rejects(first.layer.createNext(innerPassword), hasCode('password_reused'))
  await assert.rejects(first.layer.recoverNext(third.recoveryCode, innerPassword), hasCode('password_reused'))
  first.layer.lock()

  for (const [i, password] of [outerPassword, innerPassword, thirdPassword].entries()) {
    const cold = await account('owner').client.unlockSpace(password)
    assert.deepEqual(await cold.list(), [entries[i]])
    assert.equal(await downloadText(cold, entries[i].id), String(i))
    cold.lock()
  }
  const outsider = account('other').client
  const otherFirst = await outsider.createOuter('another account independent password')
  await assert.rejects(outsider.unlockSpace(thirdPassword), hasCode('credentials'))
  otherFirst.layer.lock()

  const recovered = await client.recoverOuter(first.recoveryCode, newOuterPassword)
  await assert.rejects(client.unlockSpace(outerPassword), hasCode('credentials'))
  const changed = await recovered.recoverNext(third.recoveryCode, newInnerPassword)
  assert.equal(await downloadText(changed, entries[2].id), '2')
  await assert.rejects(client.unlockSpace(thirdPassword), hasCode('credentials'))
  assert.deepEqual(await (await client.unlockSpace(newInnerPassword)).list(), [entries[2]])
  // The retired password slot is available and cannot point back to the old space.
  const another = await recovered.createNext(thirdPassword)
  assert.deepEqual(await (await client.unlockSpace(thirdPassword)).list(), [])
  another.layer.lock()
  recovered.lock()
})

test('an original second space enrolls on verified web unlock without rewriting its existing files', async t => {
  const account = fixture(t)
  const { exec } = account('old')
  const primary = await seedLegacyFiles(exec, ['original first'])
  const legacyHead = await nextHead(primary.master)
  const older = await seedLegacyFiles(exec, ['original second'], legacyHead, innerPassword)
  const beforeHead = await exec({op:'get', id:legacyHead})
  const beforeChunk = await exec({op:'get', id:older.files[0].chunks[0]})
  let lost = false
  const { client } = account('old', { after(input, result) {
    if (input.op === 'commit' && input.id === legacyHead && result.version && !lost) {
      lost = true
      return { error: 'unavailable' }
    }
    return result
  } })
  await assert.rejects(client.unlockSpace(innerPassword), hasCode('credentials'))
  const first = await client.unlockOuter(outerPassword)
  await assert.rejects(first.createNext(innerPassword), hasCode('password_reused'))
  const second = await first.unlockNext(innerPassword)
  assert.equal(lost, true)
  assert.equal(await downloadText(second, older.files[0].id), 'legacy fixture 0')
  first.lock()
  const cold = await account('old').client.unlockSpace(innerPassword)
  assert.equal((await cold.list())[0].id, older.files[0].id)
  assert.equal((await exec({op:'get', id:legacyHead})).data, beforeHead.data)
  assert.deepEqual(await exec({op:'get', id:older.files[0].chunks[0]}), beforeChunk)
  cold.lock()
})

test('concurrent peer creations cannot publish two spaces with the same password', async t => {
  const { client } = fixture(t)('concurrent')
  const first = await client.createOuter(outerPassword)
  await first.layer.createNext(innerPassword)
  const password = 'concurrent space password'
  const results = await Promise.allSettled([first.layer.createNext(password), first.layer.createNext(password)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const loser = results.find(result => result.status === 'rejected')
  assert.ok(['conflict', 'password_reused'].includes(loser.reason.code))
  const winner = results.find(result => result.status === 'fulfilled').value.layer
  const saved = await winner.upload(file('only.txt', 'one space'))
  assert.deepEqual(await (await client.unlockSpace(password)).list(), [saved])
  first.layer.lock()
})

test('legacy clients assigning two spaces the same password cannot cause a misdirected upload', async t => {
  const { client, exec } = fixture(t)('ambiguous')
  const first = await client.createOuter(outerPassword)
  const second = await first.layer.createNext(innerPassword)
  // Simulate the old password reset, which did not reserve peer passwords.
  const root = await exec({ op: 'get', id: ROOT_ID })
  const { envelope } = await recoverEnvelope(ROOT_ID, decodeBytes(root.data), first.recoveryCode, innerPassword)
  const { transaction } = await exec({ op: 'begin' })
  assert.ok((await exec({ op: 'commit', transaction, id: ROOT_ID, expected: root.version, data: encodeBytes(envelope) })).version)
  await assert.rejects(client.unlockSpace(innerPassword), hasCode('password_reused'))
  assert.deepEqual(await second.layer.list(), [])
  first.layer.lock()
})
