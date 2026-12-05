import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openPluginState } from '../src/plugin-state.js'

const worker = fileURLToPath(new URL('./fixtures/plugin-state-key-safety-worker.mjs', import.meta.url))

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-state-key-safety-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, stateDir: join(directory, 'plugin-state'),
    key: join(directory, 'plugin-state/master.key'), db: join(directory, 'plugin-state/state.sqlite') }
}

async function snapshot(directory) {
  const out = []
  async function walk(path, relative) {
    const item = await lstat(path, { bigint: true })
    out.push([relative, item.mode.toString(), item.mtimeNs.toString(), item.size.toString(),
      item.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : null])
    if (item.isDirectory()) for (const name of (await readdir(path)).sort()) await walk(join(path, name), join(relative, name))
  }
  await walk(directory, '.')
  return out
}

async function fresh(directory, data = true) {
  const store = await openPluginState(directory)
  if (data) store.forPlugin('existing').update(value => { value.answer = 42 })
  store.close()
}

function legacyDatabase(path, key, { rows = true, mixed = false } = {}) {
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE plugin_state (id TEXT PRIMARY KEY, nonce BLOB NOT NULL, tag BLOB NOT NULL, value BLOB NOT NULL)')
    const add = (id, rowKey) => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', rowKey, nonce)
      cipher.setAAD(Buffer.from(id))
      const bytes = Buffer.concat([cipher.update(JSON.stringify({ answer: 42 })), cipher.final()])
      db.prepare('INSERT INTO plugin_state VALUES (?, ?, ?, ?)').run(id, nonce, cipher.getAuthTag(), bytes)
    }
    if (rows) add('first', key)
    if (mixed) add('second', randomBytes(32))
  } finally { db.close() }
}

test('fresh empty store is bound, survives restart, and rejects replacement key', async t => {
  const f = await fixture(t)
  await fresh(f.directory, false)
  const db = new DatabaseSync(f.db, { readOnly: true })
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM plugin_state_key_binding').get().count, 1) } finally { db.close() }
  const store = await openPluginState(f.directory)
  assert.deepEqual(store.forPlugin('new-plugin').read(), {})
  store.close()
  const realKey = await readFile(f.key)
  await writeFile(f.key, randomBytes(32))
  const before = await snapshot(f.stateDir)
  await assert.rejects(openPluginState(f.directory), /mismatched|cannot be verified/)
  assert.deepEqual(await snapshot(f.stateDir), before)
  await writeFile(f.key, realKey)
  const restored = await openPluginState(f.directory)
  restored.close()
})

for (const hasRows of [false, true]) {
  test(`missing key for existing ${hasRows ? 'nonempty' : 'empty'} database makes no filesystem writes`, async t => {
    const f = await fixture(t)
    await fresh(f.directory, hasRows)
    const key = await readFile(f.key)
    await unlink(f.key)
    const before = await snapshot(f.stateDir)
    await assert.rejects(openPluginState(f.directory), /key or database is missing/)
    assert.deepEqual(await snapshot(f.stateDir), before)
    await writeFile(f.key, key, { mode: 0o600 })
    const restored = await openPluginState(f.directory)
    assert.deepEqual(restored.forPlugin('existing').read(), hasRows ? { answer: 42 } : {})
    restored.close()
  })

  test(`wrong key for existing ${hasRows ? 'nonempty' : 'empty'} database leaves the state directory unchanged`, async t => {
    const f = await fixture(t)
    await fresh(f.directory, hasRows)
    const key = await readFile(f.key)
    await writeFile(f.key, randomBytes(32))
    const before = await snapshot(f.stateDir)
    await assert.rejects(openPluginState(f.directory), /mismatched|cannot be verified/)
    assert.deepEqual(await snapshot(f.stateDir), before)
    await writeFile(f.key, key)
    const restored = await openPluginState(f.directory)
    restored.close()
  })
}

test('unbound legacy database requires every encrypted row to authenticate before migration', async t => {
  for (const mode of ['valid', 'wrong', 'mixed', 'empty']) {
    const f = await fixture(t)
    await mkdir(f.stateDir)
    const key = randomBytes(32)
    await writeFile(f.key, key, { mode: 0o600 })
    legacyDatabase(f.db, mode === 'wrong' ? randomBytes(32) : key, { rows: mode !== 'empty', mixed: mode === 'mixed' })
    const before = await readFile(f.db)
    if (mode === 'valid') {
      const store = await openPluginState(f.directory)
      assert.equal(store.forPlugin('first').read().answer, 42)
      store.close()
      const check = new DatabaseSync(f.db, { readOnly: true })
      try { assert.equal(check.prepare('SELECT COUNT(*) AS count FROM plugin_state_key_binding').get().count, 1) } finally { check.close() }
    } else {
      await assert.rejects(openPluginState(f.directory), /mismatched|cannot be verified/)
      assert.deepEqual(await readFile(f.db), before)
      const check = new DatabaseSync(f.db, { readOnly: true })
      try { assert.equal(check.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'plugin_state_key_binding'").get().count, 0) } finally { check.close() }
    }
  }
})

test('wrong key after process crash preserves database, WAL, SHM and all directory metadata', async t => {
  const f = await fixture(t)
  const candidate = pathToFileURL(fileURLToPath(new URL('../src/plugin-state.js', import.meta.url))).href
  const program = `import { openPluginState } from ${JSON.stringify(candidate)};
    const store = await openPluginState(process.argv[1]);
    store.forPlugin('fixture').update(value => { value.synthetic = true });
    console.log('ready'); setInterval(() => {}, 10000)`
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', program, f.directory],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve)
    child.once('error', reject)
    child.once('exit', code => reject(new Error('synthetic worker exited early ' + code)))
  })
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  const names = await readdir(f.stateDir)
  assert.ok(names.includes('state.sqlite-wal') && names.includes('state.sqlite-shm'))
  const originalKey = await readFile(f.key)
  await writeFile(f.key, randomBytes(32))
  const before = await snapshot(f.stateDir)
  await assert.rejects(openPluginState(f.directory), /mismatched|cannot be verified/)
  assert.deepEqual(await snapshot(f.stateDir), before)
  await writeFile(f.key, originalKey)
  const restored = await openPluginState(f.directory)
  try { assert.deepEqual(restored.forPlugin('fixture').read(), { synthetic: true }) } finally { restored.close() }
})

test('preflight refuses a temporary directory inside plugin state without modifying it', async t => {
  const f = await fixture(t)
  await fresh(f.directory)
  await writeFile(f.key, randomBytes(32))
  const before = await snapshot(f.stateDir)
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', worker, f.directory, 'fixture-nested-temp'],
      { env: { ...process.env, TMPDIR: f.stateDir } })
    let error = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', part => { error += part })
    child.on('error', reject)
    child.on('exit', code => code !== 0 && /temporary directory outside/.test(error) ? resolve() : reject(new Error('unsafe temp directory was not rejected')))
  })
  assert.deepEqual(await snapshot(f.stateDir), before)
})

test('hot rollback journal is recovered only in the private preflight; wrong key preserves source', async t => {
  const f = await fixture(t)
  await mkdir(f.stateDir)
  await writeFile(f.key, randomBytes(32), { mode: 0o600 })
  legacyDatabase(f.db, await readFile(f.key))
  const initial = new DatabaseSync(f.db)
  try {
    initial.exec('PRAGMA journal_mode=DELETE; CREATE TABLE scratch(value BLOB); BEGIN')
    const insert = initial.prepare('INSERT INTO scratch VALUES (zeroblob(32768))')
    for (let i = 0; i < 100; i++) insert.run()
    initial.exec('COMMIT')
  } finally { initial.close() }
  const program = `import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA cache_size=10; BEGIN IMMEDIATE; UPDATE scratch SET value=randomblob(32768)');
    console.log('ready'); setInterval(() => {}, 10000)`
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', program, f.db],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve)
    child.once('error', reject)
    child.once('exit', code => reject(new Error('synthetic worker exited early ' + code)))
  })
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  assert.ok((await lstat(f.db + '-journal')).size > 512)

  const originalKey = await readFile(f.key)
  await writeFile(f.key, randomBytes(32))
  const wrongKeyBefore = await snapshot(f.stateDir)
  await assert.rejects(openPluginState(f.directory), /mismatched|cannot be verified/)
  assert.deepEqual(await snapshot(f.stateDir), wrongKeyBefore)

  // The pre-existing lock stops us immediately after correct-key preflight,
  // so the original hot-journal pair must still be completely untouched.
  await writeFile(f.key, originalKey)
  const lock = join(f.stateDir, '.startup-lock')
  await mkdir(lock)
  const correctKeyBefore = await snapshot(f.stateDir)
  await assert.rejects(openPluginState(f.directory), /startup is locked/)
  assert.deepEqual(await snapshot(f.stateDir), correctKeyBefore)
  await rmdir(lock)
  const restored = await openPluginState(f.directory)
  try { assert.deepEqual(restored.forPlugin('first').read(), { answer: 42 }) } finally { restored.close() }
})

test('simultaneous first starts across processes share one initialized pair', { timeout: 30000 }, async t => {
  for (let round = 0; round < 3; round++) {
    const f = await fixture(t)
    await Promise.all(Array.from({ length: 8 }, (_, index) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', worker, f.directory, `fixture-${index}`])
      let error = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', part => { error += part })
      child.on('error', reject)
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`round ${round}, worker ${index} failed: ${error}`)))
    })))
    const store = await openPluginState(f.directory)
    try {
      for (let index = 0; index < 8; index++) assert.deepEqual(store.forPlugin(`fixture-${index}`).read(), { ready: true })
    } finally { store.close() }
  }
})

test('orphan key and surviving SQLite sidecar fail closed until matching files are restored', async t => {
  const f = await fixture(t)
  await fresh(f.directory)
  const backup = join(f.directory, 'synthetic-database-backup')
  await copyFile(f.db, backup)
  await unlink(f.db)
  const originalKey = await readFile(f.key)
  await assert.rejects(openPluginState(f.directory), /key or database is missing/)
  assert.deepEqual(await readFile(f.key), originalKey)
  await copyFile(backup, f.db)
  const restored = await openPluginState(f.directory)
  assert.equal(restored.forPlugin('existing').read().answer, 42)
  restored.close()

  const second = await fixture(t)
  await mkdir(second.stateDir)
  await writeFile(second.db + '-wal', 'synthetic leftover')
  await assert.rejects(openPluginState(second.directory), /sidecars remain/)
  assert.equal((await readdir(second.stateDir)).join(','), 'state.sqlite-wal')
})

test('startup lock is not guessed stale; manual recovery after stopping processes preserves state', async t => {
  const f = await fixture(t)
  await fresh(f.directory)
  const lock = join(f.stateDir, '.startup-lock')
  await mkdir(lock)
  const before = await readFile(f.db)
  await assert.rejects(openPluginState(f.directory), /startup is locked/)
  assert.deepEqual(await readFile(f.db), before)
  assert.equal((await stat(lock)).isDirectory(), true)
  await rmdir(lock)
  const restored = await openPluginState(f.directory)
  assert.equal(restored.forPlugin('existing').read().answer, 42)
  restored.close()
})
