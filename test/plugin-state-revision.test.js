import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openPluginState } from '../src/plugin-state.js'

const id = 'revision-fixture'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-state-revision-'))
  const databasePath = join(directory, 'plugin-state', 'state.sqlite')
  const stores = new Set()
  t.after(async () => {
    for (const store of stores) store.close()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    directory, databasePath,
    async open() {
      const store = await openPluginState(directory)
      stores.add(store)
      return store
    },
  }
}

function legacyWrite(db, key, value) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(id))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  db.prepare(`INSERT INTO plugin_state (id, nonce, tag, value) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce, tag=excluded.tag, value=excluded.value`)
    .run(id, nonce, cipher.getAuthTag(), ciphertext)
}

test('migrates legacy encrypted state and observes writes from a compatible legacy process', async t => {
  const { directory, databasePath, open } = await fixture(t)
  await mkdir(join(directory, 'plugin-state'), { mode: 0o700 })
  const key = randomBytes(32)
  t.after(() => key.fill(0))
  await writeFile(join(directory, 'plugin-state', 'master.key'), key, { flag: 'wx', mode: 0o600 })
  const legacy = new DatabaseSync(databasePath)
  t.after(() => legacy.close())
  legacy.exec('CREATE TABLE plugin_state (id TEXT PRIMARY KEY, nonce BLOB NOT NULL, tag BLOB NOT NULL, value BLOB NOT NULL)')
  legacyWrite(legacy, key, { value: 'original' })

  const [first, second] = (await Promise.all([open(), open()])).map(store => store.forPlugin(id))
  const migrated = first.readWithRevision()
  assert.deepEqual(migrated.state, { value: 'original' })
  assert.equal(typeof migrated.revision, 'string')
  assert.deepEqual(second.readWithRevision(), migrated)
  const counter = legacy.prepare('SELECT revision FROM plugin_state WHERE id = ?')
  assert.equal(counter.get(id).revision, 1)
  const plan = legacy.prepare('EXPLAIN QUERY PLAN SELECT revision, nonce FROM plugin_state INDEXED BY plugin_state_revision_cover WHERE id = ?').get(id)
  assert.match(plan.detail, /COVERING INDEX plugin_state_revision_cover/)

  legacyWrite(legacy, key, { value: 'legacy update' })
  assert.equal(counter.get(id).revision, 1)
  const after = first.readWithRevision()
  assert.deepEqual(after.state, { value: 'legacy update' })
  assert.notEqual(after.revision, migrated.revision)
  assert.equal(after.revision, second.revision())
  first.update(value => { value.value = 'original' })
  assert.equal(counter.get(id).revision, 2)
  assert.notEqual(second.revision(), migrated.revision)
})

test('a state change and its revision commit and reopen together, while failed changes roll back', async t => {
  const { open } = await fixture(t)
  const store = await open()
  const first = store.forPlugin(id)
  const second = (await open()).forPlugin(id)
  const empty = first.readWithRevision()
  assert.deepEqual(empty.state, {})
  assert.equal(empty.revision, second.revision())
  assert.equal(first.update(value => {
    value.count = 1
    return 'callback result'
  }), 'callback result')
  const created = first.readWithRevision()
  assert.deepEqual(created.state, { count: 1 })
  assert.notEqual(created.revision, empty.revision)
  assert.deepEqual(second.readWithRevision(), created)
  assert.deepEqual(store.forPlugin('other-fixture').readWithRevision(), empty)

  assert.throws(() => first.update(value => {
    value.count = 2
    throw new Error('synthetic failure')
  }), /synthetic failure/)
  assert.throws(() => first.update(async value => {
    value.count = 3
    throw new Error('unobserved result')
  }), /must be synchronous/)
  assert.deepEqual(second.readWithRevision(), created)
  second.update(value => { value.count = 2 })
  const committed = first.readWithRevision()
  assert.deepEqual(committed.state, { count: 2 })
  assert.notEqual(committed.revision, created.revision)

  store.close()
  assert.throws(() => first.revision(), /Plugin state closed/)
  assert.throws(() => first.readWithRevision(), /Plugin state closed/)
  assert.throws(() => first.update(() => {}), /Invalid plugin state update/)
  assert.deepEqual((await open()).forPlugin(id).readWithRevision(), committed)
})

test('reading a revision does not decrypt the authenticated contents', async t => {
  const { databasePath, open } = await fixture(t)
  const scoped = (await open()).forPlugin(id)
  scoped.update(state => { state.value = 'synthetic value' })
  const revision = scoped.revision()
  const tampering = new DatabaseSync(databasePath)
  try {
    const { tag } = tampering.prepare('SELECT tag FROM plugin_state WHERE id = ?').get(id)
    const wrongTag = Buffer.from(tag)
    wrongTag[0] ^= 1
    tampering.prepare('UPDATE plugin_state SET tag = ? WHERE id = ?').run(wrongTag, id)
  } finally {
    tampering.close()
  }
  assert.equal(scoped.revision(), revision)
  assert.throws(() => scoped.read())
  assert.throws(() => scoped.readWithRevision())
  assert.throws(() => scoped.update(() => {}))
  assert.equal(scoped.revision(), revision)
})
