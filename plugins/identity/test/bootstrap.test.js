import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openIdentityStore } from '../src/store.js'

const cli = fileURLToPath(new URL('../bin/init.js', import.meta.url))
const password = 'synthetic CLI passphrase'

async function initialize(databasePath) {
  const process = spawn(processExec, [cli, '--database', databasePath, '--username', 'admin', '--permission', 'example:read'])
  process.stdin.end(`${password}\n`)
  const [[code], stdout, stderr] = await Promise.all([once(process, 'close'), text(process.stdout), text(process.stderr)])
  return { code, stdout, stderr }
}

const processExec = process.execPath

test('local CLI initializes from stdin once without echoing credentials', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-bootstrap-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'identities.sqlite')
  const first = await initialize(databasePath)
  assert.equal(first.code, 0)
  assert.match(first.stdout, /Initialized identity administrator admin/)
  assert.ok(!`${first.stdout}${first.stderr}`.includes(password))
  const second = await initialize(databasePath)
  assert.equal(second.code, 1)
  assert.match(second.stderr, /already_initialized/)
  const store = openIdentityStore({ databasePath })
  t.after(() => store.close())
  const session = await store.login({ username: 'admin', password })
  assert.ok(session.principal.permissions.includes('example:read'))
})

test('future schema versions fail closed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-version-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'identities.sqlite')
  openIdentityStore({ databasePath }).close()
  const future = new DatabaseSync(databasePath)
  future.exec('PRAGMA user_version = 999')
  future.close()
  assert.throws(() => openIdentityStore({ databasePath }), /Unsupported identity database schema/)
})


test('an unrelated SQLite database sharing the same version fails closed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-database-marker-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'identities.sqlite')
  openIdentityStore({ databasePath }).close()
  const unrelated = new DatabaseSync(databasePath)
  unrelated.exec('PRAGMA application_id = 123')
  unrelated.close()
  assert.throws(() => openIdentityStore({ databasePath }), /Unsupported identity database schema/)
})
