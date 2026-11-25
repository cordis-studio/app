import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openIdentityStore } from '../plugins/identity/src/store.js'

const script = fileURLToPath(new URL('../scripts/reset-account.mjs', import.meta.url))
const originalPassword = 'original synthetic password'
const replacementPassword = 'replacement synthetic password'
const otherPassword = 'another synthetic account password'

async function reset(directory, username, password, configuration) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1' }
  delete env.CORDISS_DATA_DIR
  delete env.CORDISS_SERVER_CONFIG
  if (directory) env.CORDISS_DATA_DIR = directory
  if (configuration) env.CORDISS_SERVER_CONFIG = configuration
  const child = spawn(process.execPath, [script, '--username', username], { env })
  child.stdin.on('error', () => {})
  child.stdin.end(password + '\n')
  const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  assert.equal(`${stdout}${stderr}`.includes(password), false, 'The command never echoes the supplied password')
  return { code, stdout, stderr }
}

async function identityFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-reset-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'identity', 'identity.sqlite')
  const store = openIdentityStore({ databasePath: path })
  const user = await store.bootstrapAdministrator({ username: 'admin', password: originalPassword, permissions: ['example:read'] })
  const first = await store.login({ username: 'admin', password: originalPassword })
  const second = await store.login({ username: 'admin', password: originalPassword })
  const key = store.createKey(first.principal, { name: 'fixture key', permissions: ['example:read'] })
  store.updateProfile(first.principal, { displayName: 'Fixture account', bio: 'Temporary profile.' })
  await store.createSubject(first.principal, { kind: 'user', username: 'other', password: otherPassword })
  const other = await store.login({ username: 'other', password: otherPassword })
  store.close()

  const database = new DatabaseSync(path)
  database.prepare(`INSERT INTO passkey_credentials
    (id, subject_id, rp_id, credential_id, name, public_key, counter, transports, device_type, backed_up, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), user.id, 'localhost', 'fixture-credential', 'Fixture key',
    Buffer.from([1, 2, 3]), 0, '[]', 'singleDevice', 0, Date.now())
  database.prepare('INSERT INTO oidc_links (issuer, client_id, external_subject, subject_id, linked_at) VALUES (?, ?, ?, ?, ?)')
    .run('https://fixture.invalid', 'fixture-client', 'fixture-external', user.id, Date.now())
  database.close()
  return { directory, path, user, first, second, other, key }
}

function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Object.fromEntries([
      ['subjects', 'SELECT id, kind, username, disabled FROM subjects ORDER BY id'],
      ['groups', 'SELECT id, name, permissions FROM groups ORDER BY id'],
      ['memberships', 'SELECT subject_id, group_id FROM memberships ORDER BY subject_id, group_id'],
      ['profiles', 'SELECT subject_id, display_name, bio FROM profiles ORDER BY subject_id'],
      ['passkeys', 'SELECT id, subject_id, name FROM passkey_credentials ORDER BY id'],
      ['oidc', 'SELECT subject_id, issuer, client_id FROM oidc_links ORDER BY subject_id'],
      ['keys', 'SELECT id, subject_id, name FROM api_keys ORDER BY id'],
    ].map(([name, query]) => [name, db.prepare(query).all().map(row => ({ ...row }))]))
  } finally {
    db.close()
  }
}

test('resetting an existing account changes only its password and sessions', async t => {
  const fixture = await identityFixture(t)
  const before = inspect(fixture.path)
  const result = await reset(fixture.directory, ' ADMIN ', replacementPassword)
  assert.equal(result.code, 0)
  assert.match(result.stdout, /reset completed/)
  assert.deepEqual(inspect(fixture.path), before)

  const store = openIdentityStore({ databasePath: fixture.path })
  try {
    assert.equal(store.resolveSession(fixture.first.token), null)
    assert.equal(store.resolveSession(fixture.second.token), null)
    assert.ok(store.resolveSession(fixture.other.token))
    assert.ok(store.resolveApiKey(fixture.key.token))
    assert.equal(await store.login({ username: 'admin', password: originalPassword }), null)
    const next = await store.login({ username: 'admin', password: replacementPassword })
    assert.equal(next.principal.id, fixture.user.id)
    assert.ok(next.principal.permissions.includes('example:read'))
  } finally {
    store.close()
  }
})

test('configuration dataDirectory works and failed input leaves accounts untouched', async t => {
  const fixture = await identityFixture(t)
  const config = join(fixture.directory, 'config.json')
  await writeFile(config, JSON.stringify({ dataDirectory: fixture.directory }), { mode: 0o600 })
  const before = inspect(fixture.path)
  const short = await reset(undefined, 'admin', 'short', config)
  assert.equal(short.code, 1)
  assert.match(short.stderr, /invalid_password/)
  const missing = await reset(undefined, 'not-found', replacementPassword, config)
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /subject_not_found/)
  assert.deepEqual(inspect(fixture.path), before)
  const store = openIdentityStore({ databasePath: fixture.path })
  try {
    assert.ok(store.resolveSession(fixture.first.token))
    assert.ok(await store.login({ username: 'admin', password: originalPassword }))
  } finally {
    store.close()
  }
})

test('a database failure rolls back the verifier and does not create absent databases', async t => {
  const fixture = await identityFixture(t)
  const db = new DatabaseSync(fixture.path)
  db.exec("CREATE TRIGGER refuse_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
  db.close()
  const result = await reset(fixture.directory, 'admin', replacementPassword)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /check_arguments_or_database/)
  const store = openIdentityStore({ databasePath: fixture.path })
  try {
    assert.ok(store.resolveSession(fixture.first.token))
    assert.ok(await store.login({ username: 'admin', password: originalPassword }))
    assert.equal(await store.login({ username: 'admin', password: replacementPassword }), null)
  } finally {
    store.close()
  }

  const empty = join(fixture.directory, 'missing')
  await mkdir(empty)
  const missing = await reset(empty, 'admin', replacementPassword)
  assert.equal(missing.code, 1)
  assert.equal(existsSync(join(empty, 'identity')), false)
})

test('interactive reset confirms the password without echoing it',
  { skip: process.platform === 'win32' || !existsSync('/usr/bin/python3') }, async t => {
  const fixture = await identityFixture(t)
  const env = { ...process.env, NODE_NO_WARNINGS: '1', CORDISS_DATA_DIR: fixture.directory }
  delete env.CORDISS_SERVER_CONFIG
  const runner = `
import json, os, pty, select, signal, sys, time

password = sys.stdin.buffer.readline().rstrip(b'\\r\\n')
confirmation = sys.stdin.buffer.readline().rstrip(b'\\r\\n')
pid, master = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])

data = b''
sent = 0
deadline = time.monotonic() + 15
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.5)
        if not ready:
            continue
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        data += chunk
        if sent == 0 and b'New password:' in data:
            sent = 1
            os.write(master, password + b'\\n')
        if sent == 1 and b'Confirm password:' in data:
            sent = 2
            os.write(master, confirmation + b'\\n')
    else:
        os.kill(pid, signal.SIGTERM)
    _, status = os.waitpid(pid, 0)
    print(json.dumps({'status': os.waitstatus_to_exitcode(status), 'sent': sent,
                      'echoed': password in data or confirmation in data,
                      'completed': b'reset completed' in data,
                      'mismatch': b'password_mismatch' in data}))
finally:
    os.close(master)
`
  async function interact(confirmation) {
    const child = spawn('/usr/bin/python3', ['-c', runner, process.execPath, script, '--username', 'admin'], { env })
    child.stdin.on('error', () => {})
    child.stdin.end(replacementPassword + '\n' + confirmation + '\n')
    const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
    assert.equal(code, 0, stderr.replaceAll(replacementPassword, '[redacted]').replaceAll(confirmation, '[redacted]'))
    return JSON.parse(stdout)
  }

  assert.deepEqual(await interact('different synthetic confirmation'),
    { status: 1, sent: 2, echoed: false, completed: false, mismatch: true })
  const before = openIdentityStore({ databasePath: fixture.path })
  try {
    assert.ok(before.resolveSession(fixture.first.token))
    assert.ok(await before.login({ username: 'admin', password: originalPassword }))
  } finally {
    before.close()
  }
  assert.deepEqual(await interact(replacementPassword),
    { status: 0, sent: 2, echoed: false, completed: true, mismatch: false })
  const after = openIdentityStore({ databasePath: fixture.path })
  try {
    assert.equal(after.resolveSession(fixture.first.token), null)
    assert.ok(await after.login({ username: 'admin', password: replacementPassword }))
  } finally {
    after.close()
  }
})
