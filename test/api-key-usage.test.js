import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough, Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import identity, { identityPermissions, openIdentityStore } from '@personal-platform/identity-plugin'
import { createHost } from '../src/host.js'

const password = 'temporary integration test password'
const identityRoot = '/v1/plugins/identity/'
const filesRoute = '/v1/plugins/probe/files/'

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-key-usage-'))
  const databasePath = join(directory, 'identity.sqlite')
  let host
  t.after(async () => {
    try { await host?.close() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  const store = openIdentityStore({ databasePath })
  await store.bootstrapAdministrator({ username: 'admin', password, permissions: ['probe:read', 'probe:write', 'actions:discover'] })
  const owner = await store.login({ username: 'admin', password })
  const group = store.createGroup(owner.principal, {
    name: 'Other account', permissions: [identityPermissions.ownKeys, 'probe:read', 'actions:discover'],
  })
  await store.createSubject(owner.principal, { username: 'other', kind: 'user', password, groupIds: [group.id] })
  const other = await store.login({ username: 'other', password })
  const key = store.createKey(owner.principal, { name: 'Owned key', permissions: ['probe:read', 'actions:discover'] })
  const otherKey = store.createKey(other.principal, { name: 'Other key', permissions: ['probe:read'] })
  store.close()

  host = await createHost()
  const address = await host.listen(0)
  const origin = `http://${address.address}:${address.port}`
  host.installActionRoutes({ browserOrigin: origin })
  await host.mountPlugin('identity', identity, { databasePath, origin, respond: host.respond,
    resolveRequestOrigin: host.resolveRequestOrigin })
  await host.mountPlugin('probe', {
    inject: ['platformRoutes', 'platformActions'],
    apply(ctx) {
      ctx.platformRoutes.register('files/:id', { permission: 'probe:read' }, () => ({ ok: true }))
      ctx.platformRoutes.register('denied/:id', { permission: 'probe:write' }, () => ({ ok: true }))
      ctx.platformRoutes.register('error', { permission: 'probe:read' }, () => { throw new Error('private error marker') })
      ctx.platformRoutes.register('stream/:id', { permission: 'probe:read' }, () => {
        const stream = new PassThrough()
        stream.write('stream chunk')
        return host.respond(200, stream)
      })
      ctx.platformRoutes.register('complete-stream', { permission: 'probe:read' }, () => host.respond(200, Readable.from(['done'])))
      ctx.platformRoutes.register('json', { method: 'POST', body: 'json', permission: 'probe:read' }, () => ({ value: 'private-response-marker' }))
      ctx.platformActions.register('inspect', {
        exposeToAi: true, permission: 'probe:read', title: 'Inspect', description: 'Synthetic action',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', additionalProperties: false }, readOnly: true,
      }, () => ({}))
      ctx.platformActions.register('restricted', {
        exposeToAi: true, permission: 'probe:write', title: 'Restricted', description: 'Synthetic denied action',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', additionalProperties: false }, readOnly: true,
      }, () => ({}))
    },
  })
  const request = (path, options = {}) => fetch(origin + path, { signal: AbortSignal.timeout(5000), ...options })
  const signIn = async username => {
    const response = await request(identityRoot + 'login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const cookie = await signIn('admin')
  const otherCookie = await signIn('other')
  const bearer = `Bearer ${key.token}`
  const usage = (id = key.key.id, session = cookie, query = '') => request(identityRoot + `me/keys/${id}/usage${query}`,
    { headers: { Cookie: session } })
  const mutate = (operation, id, session = cookie, requestOrigin = origin) => request(identityRoot + `me/keys/${operation}`, {
    method: 'POST', headers: { Cookie: session, Origin: requestOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  })
  return { databasePath, host, key, otherKey, cookie, otherCookie, bearer, request, usage, mutate }
}

test('audits authenticated HTTP attempts using safe route templates and registered action names', async t => {
  const f = await setup(t)
  const headers = { Authorization: f.bearer, Cookie: 'fixture-cookie-marker=secret' }
  const synthetic = 'personal-file-and-query-marker'
  const call = (path, options = {}) => f.request(path, { ...options, headers: { ...headers, ...options.headers } })
  assert.equal((await call(filesRoute + synthetic + '?query=secret-query-marker')).status, 200)
  assert.equal((await call('/v1/plugins/probe/denied/' + synthetic)).status, 403)
  assert.equal((await call('/v1/plugins/probe/error')).status, 500)
  assert.equal(await (await call('/v1/plugins/probe/complete-stream')).text(), 'done')
  assert.equal((await call('/v1/actions')).status, 200)
  const actionOptions = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"input":{}}' }
  assert.equal((await call('/v1/actions/probe.inspect?token=secret-query-marker', actionOptions)).status, 200)
  assert.equal((await call('/v1/actions/probe.inspect', { ...actionOptions, body: '{' })).status, 400)
  assert.equal((await call('/v1/actions/probe.restricted', actionOptions)).status, 403)
  assert.equal((await call('/v1/actions/' + synthetic, actionOptions)).status, 404)
  assert.equal((await call('/v1/plugins/probe/json', { method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' } })).status, 400)
  assert.equal((await call('/v1/plugins/probe/json', { method: 'POST', body: '{"private":"secret-body-marker"}', headers: { 'Content-Type': 'application/json' } })).status, 200)
  assert.equal((await call(identityRoot + 'me')).status, 200)
  assert.equal((await f.request(filesRoute + 'x', { headers: { Authorization: 'Bearer invalid' } })).status, 401)

  const firstResponse = await f.usage(f.key.key.id, f.cookie, '?limit=2')
  assert.equal(firstResponse.status, 200)
  assert.equal(firstResponse.headers.get('cache-control'), 'no-store')
  const first = await firstResponse.json()
  assert.equal(first.key.id, f.key.key.id)
  assert.equal(first.summary.total, 12)
  assert.ok(Number.isSafeInteger(first.summary.lastUsedAt))
  let page = first
  const events = []
  do {
    events.push(...page.events)
    if (!page.nextCursor) break
    page = await (await f.usage(f.key.key.id, f.cookie, `?limit=2&cursor=${page.nextCursor}`)).json()
  } while (true)
  assert.equal(events.length, first.summary.total)
  assert.equal(new Set(events.map(event => event.id)).size, events.length)
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['durationMs', 'id', 'method', 'route', 'status', 'time'])
    assert.ok(Number.isSafeInteger(event.time) && Number.isSafeInteger(event.durationMs))
  }
  for (const [route, status] of [
    ['/v1/plugins/probe/files/:id', 200], ['/v1/plugins/probe/denied/:id', 403],
    ['/v1/plugins/probe/error', 500], ['/v1/plugins/probe/complete-stream', 200],
    ['/v1/actions', 200], ['action:probe.inspect', 200], ['action:probe.inspect', 400],
    ['action:probe.restricted', 403],
    ['/v1/actions/:id', 404], ['/v1/plugins/probe/json', 400], ['/v1/plugins/probe/json', 200], ['/v1/plugins/identity/me', 200],
  ]) assert.ok(events.some(event => event.route === route && event.status === status), `${route} ${status}`)
  const shown = JSON.stringify({ first, events })
  for (const sensitive of [f.key.token, f.bearer, synthetic, 'secret-query-marker', 'fixture-cookie-marker', 'private error marker', 'secret-body-marker', 'private-response-marker']) {
    assert.equal(shown.includes(sensitive), false)
  }
  const db = new DatabaseSync(f.databasePath)
  const stored = JSON.stringify(db.prepare('SELECT id, key_id, occurred_at, method, route, status, duration_ms FROM api_key_usage').all())
  db.close()
  for (const sensitive of [f.key.token, f.bearer, synthetic, 'secret-query-marker', 'fixture-cookie-marker', 'private error marker', 'secret-body-marker', 'private-response-marker']) {
    assert.equal(stored.includes(sensitive), false)
  }
  assert.equal((await f.usage(f.key.key.id, f.cookie, '?limit=101')).status, 400)
  assert.equal((await f.usage(f.key.key.id, f.cookie, '?cursor=' + randomUUID())).status, 400)
})

test('enforces owner sessions, lifecycle changes, streaming interruption and deletion during an in-flight request', async t => {
  const f = await setup(t)
  assert.equal((await f.usage(f.otherKey.key.id)).status, 404, 'even an administrator cannot inspect another owner')
  assert.equal((await f.usage(f.key.key.id, f.otherCookie)).status, 404)
  assert.equal((await f.mutate('disable', f.otherKey.key.id)).status, 404)
  assert.equal((await f.mutate('delete', f.key.key.id, f.otherCookie)).status, 404)
  assert.equal((await f.request(identityRoot + `me/keys/${f.key.key.id}/usage`, { headers: { Authorization: f.bearer } })).status, 403)
  assert.equal((await f.mutate('disable', f.key.key.id, f.cookie, 'https://example.test')).status, 403)
  assert.equal((await (await f.mutate('disable', f.key.key.id)).json()).disabled, true)
  assert.equal((await f.request(filesRoute + 'disabled', { headers: { Authorization: f.bearer } })).status, 401)
  assert.equal((await (await f.mutate('enable', f.key.key.id)).json()).disabled, false)
  assert.equal((await f.request(filesRoute + 'enabled', { headers: { Authorization: f.bearer } })).status, 200)
  const rotated = await (await f.mutate('rotate', f.key.key.id)).json()
  assert.equal((await f.request(filesRoute + 'old-secret', { headers: { Authorization: f.bearer } })).status, 401)
  f.bearer = `Bearer ${rotated.token}`
  assert.equal((await f.request(filesRoute + 'rotated', { headers: { Authorization: f.bearer } })).status, 200)
  assert.ok((await (await f.usage()).json()).summary.total >= 2)

  const aborted = await f.request('/v1/plugins/probe/stream/secret-filename', { headers: { Authorization: f.bearer } })
  const reader = aborted.body.getReader()
  await reader.read()
  await reader.cancel()
  let incomplete
  for (let attempt = 0; attempt < 100; attempt++) {
    const payload = await (await f.usage()).json()
    incomplete = payload.events.find(event => event.route === '/v1/plugins/probe/stream/:id')
    if (incomplete) break
    await delay(10)
  }
  assert.ok(incomplete)
  assert.equal(incomplete.status, null)

  const secondStream = await f.request('/v1/plugins/probe/stream/still-open', { headers: { Authorization: f.bearer } })
  const secondReader = secondStream.body.getReader()
  await secondReader.read()
  assert.deepEqual(await (await f.mutate('delete', f.key.key.id)).json(), { ok: true })
  await secondReader.cancel()
  assert.equal((await f.mutate('delete', f.key.key.id)).status, 404)
  assert.equal((await f.mutate('enable', f.key.key.id)).status, 404)
  assert.equal((await f.usage()).status, 404)
  assert.equal((await f.request(filesRoute + 'deleted', { headers: { Authorization: f.bearer } })).status, 401)
  await delay(30)
  const db = new DatabaseSync(f.databasePath)
  assert.equal(db.prepare('SELECT count(*) AS count FROM api_key_usage WHERE key_id = ?').get(f.key.key.id).count, 0)
  db.close()
  const revoked = await f.mutate('revoke', f.otherKey.key.id, f.otherCookie)
  assert.equal(revoked.status, 200)
  assert.equal((await f.mutate('enable', f.otherKey.key.id, f.otherCookie)).status, 409)
  const revokedUsage = await (await f.usage(f.otherKey.key.id, f.otherCookie)).json()
  assert.deepEqual(revokedUsage.summary, { total: 0, lastUsedAt: null })
})

test('audit database errors do not change normal API responses', async t => {
  const f = await setup(t)
  const db = new DatabaseSync(f.databasePath)
  db.exec("CREATE TRIGGER fail_test_usage BEFORE INSERT ON api_key_usage BEGIN SELECT RAISE(FAIL, 'private database error'); END")
  assert.equal((await f.request(filesRoute + 'first', { headers: { Authorization: f.bearer } })).status, 200)
  const before = await (await f.usage()).json()
  assert.equal(before.summary.total, 0)
  db.exec('DROP TRIGGER fail_test_usage')
  assert.equal((await f.request(filesRoute + 'second', { headers: { Authorization: f.bearer } })).status, 200)
  const after = await (await f.usage()).json()
  assert.equal(after.summary.total, 1)
  db.exec('BEGIN IMMEDIATE')
  const start = Date.now()
  try {
    assert.equal((await f.request(filesRoute + 'locked', { headers: { Authorization: f.bearer } })).status, 200)
    await delay(30)
  } finally {
    db.exec('ROLLBACK')
  }
  assert.ok(Date.now() - start < 2000, 'audit must not wait for the SQLite writer lock')
  db.close()
})
