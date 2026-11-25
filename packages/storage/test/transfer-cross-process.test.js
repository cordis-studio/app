import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { originCookieName } from '../../../plugins/identity/src/origins.js'

const workerFile = new URL('./fixtures/transfer-process.mjs', import.meta.url)
const permissions = ['storage:access', 'storage:read', 'storage:write', 'storage:delete',
  'example:transfer-one', 'example:transfer-two']
const password = 'temporary independent process test password'

function childProcess(config) {
  const child = fork(workerFile, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, NODE_NO_WARNINGS: '1' } })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString().slice(0, 4096) })
  const queue = []
  const listeners = new Set()
  child.on('message', message => {
    queue.push(message)
    for (const listener of listeners) listener()
  })
  child.send(config)
  function take(event, timeout = 12000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check)
        reject(new Error(`Timed out waiting for ${event}; messages=${JSON.stringify(queue)} stderr=${stderr}`))
      }, timeout)
      function check() {
        const error = queue.findIndex(message => message.event === 'error')
        const found = queue.findIndex(message => message.event === event)
        if (error < 0 && found < 0) return
        clearTimeout(timer)
        listeners.delete(check)
        if (error >= 0) reject(new Error(queue.splice(error, 1)[0].message))
        else resolve(queue.splice(found, 1)[0])
      }
      listeners.add(check)
      check()
    })
  }
  return { child, take, has: event => queue.some(message => message.event === event),
    drain(event) { for (let i = queue.length - 1; i >= 0; i--) if (queue[i].event === event) queue.splice(i, 1) } }
}

async function exitChild(child, signal = 'SIGKILL') {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill(signal)
  await exited
}

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-transfer-process-'))
  const databasePath = join(directory, 'identity.sqlite')
  const workers = []
  t.after(async () => {
    for (const { child } of workers) await exitChild(child).catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  const manager = openIdentityStore({ databasePath })
  let account, key, group, fixturePrincipal, boundOrigin, boundPort
  const first = {}, second = {}, bob = {}
  try {
    account = await manager.bootstrapAdministrator({ username: 'transfer-admin', password, permissions })
    const initial = await manager.login({ username: 'transfer-admin', password })
    fixturePrincipal = initial.principal
    await manager.createSubject(initial.principal, { kind: 'user', username: 'transfer-bob', password,
      groupIds: account.groupIds })
    key = manager.createKey(initial.principal, { name: 'preserved key', permissions: ['storage:read'] })
    group = manager.listGroups(initial.principal).find(value => value.id === account.groupIds[0])
    manager.logout(initial.principal)
  } finally { manager.close() }

  function start(config) {
    const worker = childProcess({ directory, databasePath, ...config })
    workers.push(worker)
    return worker
  }
  async function host(options = {}) {
    const worker = start({ role: 'host', principal: fixturePrincipal, ...(boundPort && { port: boundPort }), ...options })
    const ready = await worker.take('ready')
    if (!boundOrigin) {
      boundOrigin = ready.origin
      boundPort = Number(new URL(boundOrigin).port)
      const current = openIdentityStore({ databasePath })
      try {
        Object.assign(first, await current.login({ username: 'transfer-admin', password, sessionOrigin: boundOrigin }))
        Object.assign(second, await current.login({ username: 'transfer-admin', password, sessionOrigin: boundOrigin }))
        Object.assign(bob, await current.login({ username: 'transfer-bob', password, sessionOrigin: boundOrigin }))
      } finally { current.close() }
    } else assert.equal(ready.origin, boundOrigin, 'Restarted host keeps the original session origin')
    return { ...worker, ...ready }
  }
  function writer(options = {}) { return start({ role: 'writer', groupId: group.id, ...options }) }
  function identityWriter(options = {}) {
    return start({ role: 'identity-writer', groupId: group.id, token: first.token, ...options })
  }
  return { directory, databasePath, account, first, second, bob, key, group, host, writer, identityWriter }
}

function sessionCookie(origin, token) { return originCookieName(origin, 'session') + '=' + token }

function request(host, account, token, id, suffix, body) {
  return fetch(`${host.origin}/v1/plugins/storage/user/${account.id}/entries/${id}/${suffix}`, {
    method: 'POST', headers: { Origin: host.origin, Cookie: sessionCookie(host.origin, token),
      'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

async function prepare(host, fixture, token = fixture.first.token) {
  const response = await request(host, fixture.account, token, host.source.id, 'transfer-snapshot', {
    requiredPermissions: ['example:transfer-one', 'example:transfer-two'],
  })
  assert.equal(response.status, 201)
  return (await response.json()).snapshot
}

function submit(host, fixture, snapshot, token = fixture.first.token, account = fixture.account) {
  return request(host, account, token, host.source.id, 'transfer-trash', { snapshot })
}

async function inventory(fixture) {
  return JSON.parse(await readFile(join(fixture.directory, 'storage', 'inventory.json'), 'utf8'))
}

async function assertSourcePresent(fixture, id) {
  const state = await inventory(fixture)
  assert.equal(state.entries.some(entry => entry.id === id), true)
  assert.equal((state.trash ?? []).some(entry => entry.id === id), false)
}

function identityRows(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all().map(row => row.name).filter(name => name !== 'groups')
    const rows = Object.fromEntries(tables.map(table => [table,
      db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}" ORDER BY 1`).all()]))
    rows.groups = db.prepare('SELECT id, name FROM groups ORDER BY id').all()
    return rows
  } finally { db.close() }
}

test('trash purge cannot publish after another process revokes deletion while the identity lock is held',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host()
    const trashUrl = `${h.origin}/v1/plugins/storage/user/${f.account.id}/trash`
    const headers = { Origin: h.origin, Cookie: sessionCookie(h.origin, f.first.token) }
    const moved = await fetch(trashUrl, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: h.source.id }) })
    assert.equal(moved.status, 201)
    const marker = join(f.directory, 'release-purge-revocation')
    const writer = f.writer({ removePermissions: ['storage:delete'], marker })
    await writer.take('writer-prepared')
    const pending = fetch(trashUrl + '/' + h.source.id, { method: 'DELETE', headers })
    await h.take('guard-attempt')
    assert.equal((await inventory(f)).trash.some(entry => entry.id === h.source.id), true)
    await writeFile(marker, '')
    await writer.take('writer-committed')
    const denied = await pending
    assert.equal(denied.status, 403)
    assert.equal((await inventory(f)).trash.some(entry => entry.id === h.source.id), true)
    const restore = f.writer({ setPermissions: f.group.permissions })
    await restore.take('writer-committed')
    assert.equal((await fetch(trashUrl + '/' + h.source.id, { method: 'DELETE', headers })).status, 204)
    assert.equal(((await inventory(f)).trash ?? []).some(entry => entry.id === h.source.id), false)
  })

test('a different process revokes first; pending authorization requires every permission and the same user',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host()
    const snapshot = await prepare(h, f)
    const originalRows = identityRows(f.databasePath)
    const marker = join(f.directory, 'release-revocation')
    const writer = f.writer({ removePermissions: ['example:transfer-two'], marker })
    await writer.take('writer-prepared')
    const pending = submit(h, f, snapshot)
    await h.take('guard-attempt')
    const stillResponsive = await fetch(`${h.origin}/v1/plugins/identity/me`, {
      headers: { Cookie: sessionCookie(h.origin, f.first.token) }, signal: AbortSignal.timeout(1500),
    })
    assert.equal(stillResponsive.status, 200)
    await assertSourcePresent(f, h.source.id)
    await writeFile(marker, '')
    await writer.take('writer-committed')
    const denied = await pending
    assert.equal(denied.status, 403)
    assert.deepEqual(await denied.json(), { error: 'forbidden' })
    await assertSourcePresent(f, h.source.id)
    assert.deepEqual(identityRows(f.databasePath), originalRows)

    // The token is owner-bound, not tied to the session that prepared it.
    // Restoring authority permits another still-valid session of that owner.
    const restore = f.writer({ setPermissions: f.group.permissions })
    await restore.take('writer-committed')
    const foreign = await submit(h, f, snapshot, f.bob.token, { id: f.bob.principal.id })
    assert.equal(foreign.status, 409)
    const committed = await submit(h, f, snapshot, f.second.token)
    assert.equal(committed.status, 201)
    const receipt = await committed.json()
    const revokeAgain = f.writer({ removePermissions: ['example:transfer-one'] })
    await revokeAgain.take('writer-committed')
    const replay = await submit(h, f, snapshot, f.second.token)
    assert.equal(replay.status, 201)
    assert.deepEqual(await replay.json(), receipt)
    assert.deepEqual(identityRows(f.databasePath), originalRows)
  })

test('publication holds the cross-process write lock until the inventory rename completes',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const marker = join(f.directory, 'release-publication')
    const h = await f.host({ mode: 'before', marker })
    const snapshot = await prepare(h, f)
    const writerMarker = join(f.directory, 'begin-identity-write')
    const writer = f.identityWriter({ marker: writerMarker,
      permissions: f.group.permissions.filter(value => value !== 'example:transfer-one') })
    await writer.take('writer-ready')
    const pending = submit(h, f, snapshot)
    await h.take('locked-before')
    await writeFile(writerMarker, '')
    await writer.take('writer-attempt')
    await delay(250)
    assert.equal(writer.has('writer-committed'), false)
    await assertSourcePresent(f, h.source.id)
    await writeFile(marker, '')
    const committed = await pending
    assert.equal(committed.status, 201)
    const receipt = await committed.json()
    await writer.take('writer-committed')
    const replay = await submit(h, f, snapshot)
    assert.equal(replay.status, 201)
    assert.deepEqual(await replay.json(), receipt)
  })

test('the precise request session is rechecked inside the lock after another process revokes it',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host()
    const snapshot = await prepare(h, f)
    const marker = join(f.directory, 'release-session-revocation')
    const sessionDigest = createHash('sha256').update(f.first.token).digest('hex')
    const writer = f.writer({ sessionDigest, marker })
    await writer.take('writer-prepared')
    const pending = submit(h, f, snapshot)
    await h.take('guard-attempt')
    await writeFile(marker, '')
    await writer.take('writer-committed')
    const denied = await pending
    assert.equal(denied.status, 401)
    await assertSourcePresent(f, h.source.id)
    assert.equal((await submit(h, f, snapshot, f.second.token)).status, 201)
  })

test('a killed identity writer rolls back and releases its lock without revoking the session',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host()
    const snapshot = await prepare(h, f)
    const originalRows = identityRows(f.databasePath)
    const writer = f.writer({ removePermissions: ['example:transfer-one'], marker: join(f.directory, 'never') })
    await writer.take('writer-prepared')
    const pending = submit(h, f, snapshot)
    await h.take('guard-attempt')
    await exitChild(writer.child)
    assert.equal((await pending).status, 201)
    assert.deepEqual(identityRows(f.databasePath), originalRows)
  })

test('a process killed before publication leaves the source and releases the SQLite lock',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host({ mode: 'before', marker: join(f.directory, 'never') })
    const snapshot = await prepare(h, f)
    const pending = submit(h, f, snapshot).then(() => null, () => null)
    await h.take('locked-before')
    await exitChild(h.child)
    await pending
    const writer = f.writer()
    await writer.take('writer-committed')
    await assertSourcePresent(f, h.source.id)
    const restarted = await f.host({ source: h.source })
    assert.equal((await submit(restarted, f, snapshot)).status, 409)
    await assertSourcePresent(f, h.source.id)
  })

test('a killed process after the rename leaves a replayable committed receipt',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host({ mode: 'after', marker: join(f.directory, 'never') })
    const snapshot = await prepare(h, f)
    const pending = submit(h, f, snapshot).then(() => null, () => null)
    await h.take('locked-after')
    const state = await inventory(f)
    assert.equal(state.entries.some(entry => entry.id === h.source.id), false)
    assert.equal(state.trash.some(entry => entry.id === h.source.id), true)
    await exitChild(h.child)
    await pending
    const writer = f.writer({ removePermissions: ['example:transfer-one'] })
    await writer.take('writer-committed')
    const restarted = await f.host({ source: h.source })
    const replay = await submit(restarted, f, snapshot)
    assert.equal(replay.status, 201)
    assert.equal((await replay.json()).id, h.source.id)
  })

test('an asynchronous identity provider cannot publish and its real SQLite lease is released',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host({ mode: 'async-provider' })
    const snapshot = await prepare(h, f)
    assert.equal((await submit(h, f, snapshot)).status, 503)
    await assertSourcePresent(f, h.source.id)
    const writer = f.writer()
    await writer.take('writer-committed')
    assert.equal((await submit(h, f, snapshot)).status, 201)
  })

test('busy locks and failed inventory publication return unavailable and preserve the source',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host({ mode: 'rename-failure' })
    const snapshot = await prepare(h, f)
    const writerMarker = join(f.directory, 'release-busy')
    const writer = f.writer({ marker: writerMarker })
    await writer.take('writer-prepared')
    const pending = submit(h, f, snapshot)
    await h.take('guard-attempt')
    assert.equal((await pending).status, 503)
    await assertSourcePresent(f, h.source.id)
    h.drain('guard-attempt')
    const abort = new AbortController()
    const cancelled = fetch(`${h.origin}/v1/plugins/storage/user/${f.account.id}/entries/${h.source.id}/transfer-trash`, {
      method: 'POST', headers: { Origin: h.origin, Cookie: sessionCookie(h.origin, f.first.token),
        'Content-Type': 'application/json' }, body: JSON.stringify({ snapshot }), signal: abort.signal,
    }).then(() => null, error => error)
    await h.take('guard-attempt')
    abort.abort()
    assert.equal((await cancelled).name, 'AbortError')
    await delay(100)
    await writeFile(writerMarker, '')
    await writer.take('writer-committed')
    await delay(100)
    await assertSourcePresent(f, h.source.id)

    // A real rename failure happens after the lock and permission check.
    assert.equal((await submit(h, f, snapshot)).status, 503)
    await assertSourcePresent(f, h.source.id)
    assert.equal((await submit(h, f, snapshot)).status, 201)
  })

async function prepareEmptyTrash(host, fixture) {
  const base = `${host.origin}/v1/plugins/storage/user/${fixture.account.id}/trash`
  const headers = { Origin: host.origin, Cookie: sessionCookie(host.origin, fixture.first.token), 'Content-Type': 'application/json' }
  const moved = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ id: host.source.id }) })
  assert.equal(moved.status, 201)
  const prepared = await fetch(base + '/empty/prepare', { method: 'POST', headers, body: '{}' })
  assert.equal(prepared.status, 200)
  const result = await prepared.json()
  assert.equal(result.count, 1)
  return result.snapshot
}

function submitEmptyTrash(host, fixture, snapshot, token = fixture.first.token) {
  return fetch(`${host.origin}/v1/plugins/storage/user/${fixture.account.id}/trash/empty/commit`, {
    method: 'POST', headers: { Origin: host.origin, Cookie: sessionCookie(host.origin, token),
      'Content-Type': 'application/json' }, body: JSON.stringify({ snapshot }),
  })
}

for (const permission of ['storage:read', 'storage:delete']) {
  test(`empty trash fails closed when another process revokes ${permission} before publication`,
    { timeout: 30000 }, async t => {
      const f = await setup(t), h = await f.host()
      const snapshot = await prepareEmptyTrash(h, f)
      const marker = join(f.directory, 'empty-release-revocation')
      const writer = f.writer({ removePermissions: [permission], marker })
      await writer.take('writer-prepared')
      const pending = submitEmptyTrash(h, f, snapshot)
      await h.take('guard-attempt')
      await writeFile(marker, '')
      await writer.take('writer-committed')
      const denied = await pending
      assert.equal(denied.status, 403)
      assert.deepEqual(await denied.json(), { error: 'forbidden' })
      const state = await inventory(f)
      assert.equal(state.trash.some(entry => entry.id === h.source.id), true)
    })
}

test('empty trash holds the identity lock through the atomic inventory publication',
  { timeout: 30000 }, async t => {
    const f = await setup(t), marker = join(f.directory, 'empty-release-publication')
    const h = await f.host({ mode: 'before', marker })
    const snapshot = await prepareEmptyTrash(h, f)
    const writerMarker = join(f.directory, 'empty-begin-identity-write')
    const writer = f.identityWriter({ marker: writerMarker,
      permissions: f.group.permissions.filter(value => value !== 'storage:delete') })
    await writer.take('writer-ready')
    const pending = submitEmptyTrash(h, f, snapshot)
    await h.take('locked-before')
    await writeFile(writerMarker, '')
    await writer.take('writer-attempt')
    await delay(250)
    assert.equal(writer.has('writer-committed'), false)
    assert.equal((await inventory(f)).trash.some(entry => entry.id === h.source.id), true)
    await writeFile(marker, '')
    const committed = await pending
    assert.equal(committed.status, 200)
    assert.deepEqual(await committed.json(), { deleted: 1 })
    await writer.take('writer-committed')
  })

test('empty trash rejects the original session when another process revokes it before publication',
  { timeout: 30000 }, async t => {
    const f = await setup(t), h = await f.host()
    const snapshot = await prepareEmptyTrash(h, f)
    const marker = join(f.directory, 'empty-release-session')
    const sessionDigest = createHash('sha256').update(f.first.token).digest('hex')
    const writer = f.writer({ sessionDigest, marker })
    await writer.take('writer-prepared')
    const pending = submitEmptyTrash(h, f, snapshot)
    await h.take('guard-attempt')
    await writeFile(marker, '')
    await writer.take('writer-committed')
    assert.equal((await pending).status, 401)
    assert.equal((await inventory(f)).trash.some(entry => entry.id === h.source.id), true)
    const sameOwner = await submitEmptyTrash(h, f, snapshot, f.second.token)
    assert.equal(sameOwner.status, 200)
    assert.deepEqual(await sameOwner.json(), { deleted: 1 })
  })

test('empty trash response loss after publication is not replayed and recovery removes leftover blobs',
  { timeout: 30000 }, async t => {
    const f = await setup(t)
    const h = await f.host({ mode: 'after', marker: join(f.directory, 'empty-never') })
    const snapshot = await prepareEmptyTrash(h, f)
    const pending = submitEmptyTrash(h, f, snapshot).then(() => null, () => null)
    await h.take('locked-after')
    const state = await inventory(f)
    assert.equal((state.trash ?? []).some(entry => entry.id === h.source.id), false)
    await exitChild(h.child)
    await pending
    const restarted = await f.host({ source: h.source })
    assert.equal((await submitEmptyTrash(restarted, f, snapshot)).status, 409)
    assert.equal((await inventory(f)).trash?.length ?? 0, 0)
    assert.equal((await readdir(join(f.directory, 'storage', 'blobs'))).length, 0)
  })
