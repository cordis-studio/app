import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projectGoogleAbout, projectWebDavQuota, registerExternalQuota } from '../plugins/external-storage/quota.js'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'
import { encodeGoogleSegment } from '../plugins/external-storage/google-drive.js'
import { openPluginState } from '../src/plugin-state.js'

const googleUnknown = { provider: 'google-drive', kind: 'unknown' }
const webdavUnknown = { provider: 'webdav', kind: 'unknown' }
const tick = () => new Promise(resolve => setImmediate(resolve))
const principal = id => ({ id, kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] })
const context = user => ({ principal: user, signal: new AbortController().signal, reauthorize: async () => true })
const quotaPath = id => `/v1/plugins/external-storage/quota?source=${id}`
function envelope(rows) { return `<d:multistatus xmlns:d="DAV:">${rows}</d:multistatus>` }
function davRow(href, properties, status = '200 OK') {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat></d:response>`
}
const davProps = (used, available) => `<d:quota-used-bytes>${used}</d:quota-used-bytes><d:quota-available-bytes>${available}</d:quota-available-bytes>`

test('Google projects independent account and signed int64 quota fields without precision loss', () => {
  const projection = projectGoogleAbout({ storageQuota: { usage: '9007199254740993', limit: '9223372036854775807', usageInDrive: '7' },
    user: { displayName: 'Example User', emailAddress: 'fixture@example.invalid', photoLink: 'secret-url', permissionId: 'secret-id' } })
  assert.deepEqual(projection, { quota: { provider: 'google-drive', kind: 'limited', used: '9007199254740993', limit: '9223372036854775807' },
    account: { displayName: 'Example User', emailAddress: 'fixture@example.invalid' } })
  assert.deepEqual(projectGoogleAbout({ storageQuota: { usage: '0' } }).quota, { provider: 'google-drive', kind: 'unlimited', used: '0' })
  for (const value of [undefined, null, {}, { storageQuota: {} }, { storageQuota: { limit: '4' } },
    { storageQuota: { usage: 0 } }, { storageQuota: { usage: '-1' } }, { storageQuota: { usage: '9223372036854775808' } },
    { storageQuota: { usage: '1', limit: null } }, { storageQuota: { usage: '1', limit: '1.2' } }]) {
    assert.deepEqual(projectGoogleAbout(value).quota, googleUnknown)
  }
  assert.deepEqual(projectGoogleAbout({ user: { displayName: 'Only account' } }), { quota: googleUnknown, account: { displayName: 'Only account' } })
  assert.deepEqual(projectGoogleAbout({ storageQuota: { usage: '1', limit: '2' }, user: { displayName: 123, emailAddress: 'x'.repeat(321) } }),
    { quota: { provider: 'google-drive', kind: 'limited', used: '1', limit: '2' }, account: null })
  assert.equal(projectGoogleAbout({ user: { displayName: 'Bad\nName', emailAddress: '  ' } }).account, null)
})

test('WebDAV uses only successful matching root properties and does not infer a total', () => {
  const root = new URL('https://dav.invalid/vault/')
  const huge = '9999999999999999999999999999999999999'
  assert.deepEqual(projectWebDavQuota(envelope(davRow('/vault/', davProps(huge, '0'))), root),
    { provider: 'webdav', kind: 'reported', used: huge, available: '0' })
  for (const [properties, used, available] of [
    ['<d:quota-used-bytes>1</d:quota-used-bytes>', '1', null],
    ['<d:quota-available-bytes>2</d:quota-available-bytes>', null, '2'],
    [davProps('1', 'oops'), '1', null],
    ['<d:quota-used-bytes><d:x>1</d:x></d:quota-used-bytes><d:quota-available-bytes>2</d:quota-available-bytes>', null, '2'],
    [davProps('1', '2') + '<d:quota-used-bytes>1</d:quota-used-bytes>', null, '2'],
  ]) assert.deepEqual(projectWebDavQuota(envelope(davRow('/vault/', properties)), root),
    { provider: 'webdav', kind: 'reported', used, available })
  for (const xml of [envelope(davRow('/vault/child', davProps('1', '2'))),
    envelope(davRow('/vault//', davProps('1', '2'))),
    envelope(davRow('https://other.invalid/vault/', davProps('1', '2'))),
    envelope(davRow('/vault/', davProps('1', '2'), '404 Not Found')),
    envelope(davRow('/vault/', davProps('broken', 'oops'))),
    envelope(davRow('/vault/', davProps('1', '2')) + davRow('/vault/', davProps('3', '4'))),
    '<!DOCTYPE evil>' + envelope(davRow('/vault/', davProps('1', '2'))), '<not-xml>',
  ]) assert.deepEqual(projectWebDavQuota(xml, root), webdavUnknown)
})

function fixture(fetcher, sharedRoot) {
  const source = (id, subjects, token, grant) => ({ id, type: 'google-drive', label: 'Fixture', subjects, revision: 1,
    google: { grantId: grant, refreshToken: `refresh-${grant}`, accessToken: token, expiresAt: Date.now() + 3_600_000 } })
  const root = sharedRoot ?? { version: 1, removed: [], overrides: [source('gdrive-one', ['alice', 'bob'], 'one', 'grant-one'),
    source('gdrive-two', ['alice'], 'two', 'grant-two')] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  const routes = new Map(), disposers = []
  const plugin = createExternalStoragePlugin({ sources: [
    { id: 'dav-one', label: 'DAV fixture', url: 'https://dav.invalid/vault/', subjects: ['alice'] },
  ], state, origin: 'http://localhost:3000', fetcher,
  respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  return { root, routes, dispose() { disposers.forEach(fn => fn()) }, request(id, user, overrides = {}) {
    return routes.get('quota')({ url: quotaPath(id) }, { ...context(user), ...overrides })
  } }
}
async function completeRead(f, id, user) {
  let result = await f.request(id, user)
  for (let attempt = 0; attempt < 100 && result.body?.refreshing; attempt++) { await tick(); result = await f.request(id, user) }
  return result
}

test('authorized quota and account reads isolate users, source IDs, grants and actual upstream requests', async t => {
  const calls = [], fetcher = async (input, options) => {
    const url = new URL(input.href ?? input); calls.push([url.href, options])
    assert.equal(url.origin, 'https://www.googleapis.com')
    assert.equal(url.pathname, '/drive/v3/about')
    assert.equal(url.searchParams.get('fields'), 'storageQuota,user(displayName,emailAddress)')
    const token = options.headers.Authorization.slice('Bearer '.length)
    return Response.json({ storageQuota: { usage: token === 'one' ? '10' : '20', limit: '100', usageInDrive: '1' },
      user: { displayName: `User ${token}`, emailAddress: `${token}@example.invalid`, photoLink: 'not-returned' } })
  }
  const f = fixture(fetcher); t.after(() => f.dispose())
  const alice = principal('alice'), bob = principal('bob')
  const first = await completeRead(f, 'gdrive-one', alice)
  assert.equal(first.status, 200); assert.equal(first.headers['Cache-Control'], 'no-store')
  assert.equal(first.body.quota.used, '10'); assert.equal(first.body.account.emailAddress, 'one@example.invalid')
  assert.equal(calls.length, 1)
  assert.equal((await f.request('gdrive-two', bob)).status, 404)
  assert.equal((await f.request('gdrive-one', { ...alice, permissions: ['storage:access'] })).status, 404)
  assert.equal((await f.request('gdrive-one', { ...alice, credential: { kind: 'api-key' } })).status, 404)
  assert.equal((await f.request('gdrive-one', alice, { reauthorize: async () => false })).status, 403)
  assert.equal((await f.request('gdrive-one', alice, { reauthorize: undefined })).status, 403)
  const sameSourceOtherUser = await f.request('gdrive-one', bob)
  assert.equal(sameSourceOtherUser.body.quota, null)
  assert.equal((await completeRead(f, 'gdrive-one', bob)).body.quota.used, '10')
  assert.equal(calls.length, 2)
  assert.equal((await f.request('gdrive-two', alice)).body.quota, null)
  assert.equal((await completeRead(f, 'gdrive-two', alice)).body.quota.used, '20')
  assert.equal(calls.length, 3)
  const grant = f.root.overrides.find(item => item.id === 'gdrive-one')
  grant.google.grantId = 'grant-replaced'; grant.google.refreshToken = 'refresh-replaced'; grant.google.accessToken = 'replacement'
  const changed = await f.request('gdrive-one', alice)
  assert.equal(changed.body.quota, null); assert.equal(changed.body.account, null)
  const after = await completeRead(f, 'gdrive-one', alice)
  assert.equal(after.body.quota.used, '20'); assert.equal(after.body.account.emailAddress, 'replacement@example.invalid')
  assert.doesNotMatch(JSON.stringify(after.body), /refresh-|grant-|not-returned/)
})

test('cache survives a plugin restart only for the verified session and unchanged grant; transient and explicit failures differ', async t => {
  let mode = 'success', resolveHeld
  const fetcher = async () => {
    if (mode === 'hold') await new Promise(resolve => { resolveHeld = resolve })
    if (mode === 'fail' || mode === 'hold') throw new Error('synthetic_offline')
    if (mode === 'denied') return new Response(null, { status: 403 })
    return Response.json({ storageQuota: { usage: '12', limit: '50' }, user: { displayName: 'Saved account' } })
  }
  const alice = principal('alice'), original = fixture(fetcher); t.after(() => original.dispose())
  assert.equal((await completeRead(original, 'gdrive-one', alice)).body.quota.used, '12')
  original.dispose()
  mode = 'hold'
  const restored = fixture(fetcher, original.root); t.after(() => restored.dispose())
  const cached = await restored.request('gdrive-one', alice)
  assert.equal(cached.body.quota.used, '12'); assert.equal(cached.body.account.displayName, 'Saved account')
  assert.equal(cached.body.cached, true); assert.equal(cached.body.refreshing, true)
  assert.equal((await restored.request('gdrive-one', alice, { reauthorize: async () => false })).status, 403)
  await tick(); resolveHeld(); await tick()
  const stale = await restored.request('gdrive-one', alice)
  assert.equal(stale.body.stale, true); assert.equal(stale.body.cached, true); assert.equal(stale.body.quota.used, '12')
  restored.dispose()
  mode = 'denied'
  const denied = fixture(fetcher, original.root); t.after(() => denied.dispose())
  await denied.request('gdrive-one', alice); await tick(); await tick()
  const refused = await denied.request('gdrive-one', alice)
  assert.equal(refused.status, 403); assert.deepEqual(refused.body, { error: 'forbidden' })
  denied.dispose()
  mode = 'hold'
  const again = fixture(fetcher, original.root); t.after(() => again.dispose())
  const cleared = await again.request('gdrive-one', alice)
  assert.equal(cleared.status, 403); assert.deepEqual(cleared.body, { error: 'forbidden' })
  await tick(); resolveHeld(); await tick()
})

test('explicit provider refusal clears snapshots for all users of the same grant', async t => {
  let denied = false
  const f = fixture(async () => denied ? new Response(null, { status: 403 }) :
    Response.json({ storageQuota: { usage: '10', limit: '20' }, user: { displayName: 'Shared' } }))
  t.after(() => f.dispose())
  await completeRead(f, 'gdrive-one', principal('alice'))
  await completeRead(f, 'gdrive-one', principal('bob'))
  assert.equal(Object.values(f.root.quotaCache).filter(record => record.sourceId === 'gdrive-one').length, 2)
  f.dispose(); denied = true
  const restarted = fixture(async () => new Response(null, { status: 403 }), f.root); t.after(() => restarted.dispose())
  await restarted.request('gdrive-one', principal('alice')); await tick(); await tick()
  assert.equal((await restarted.request('gdrive-one', principal('alice'))).status, 403)
  const bob = await restarted.request('gdrive-one', principal('bob'))
  assert.equal(bob.status, 403); assert.deepEqual(bob.body, { error: 'forbidden' })
  assert.equal(Object.values(f.root.quotaCache ?? {}).filter(record => record.sourceId === 'gdrive-one').length, 0)
})

test('expired or future-dated persisted snapshots are never returned', async t => {
  const f = fixture(async () => Response.json({ storageQuota: { usage: '22' }, user: { displayName: 'Old account' } }))
  t.after(() => f.dispose())
  await completeRead(f, 'gdrive-one', principal('alice')); f.dispose()
  const saved = structuredClone(f.root.quotaCache)
  for (const readAt of [Date.now() - 8 * 24 * 60 * 60 * 1000, Date.now() + 60_000]) {
    f.root.quotaCache = structuredClone(saved)
    Object.values(f.root.quotaCache)[0].readAt = readAt
    let release
    const restarted = fixture(async () => { await new Promise(resolve => { release = resolve }); throw new Error('offline') }, f.root)
    const response = await restarted.request('gdrive-one', principal('alice'))
    assert.equal(response.body.quota, null); assert.equal(response.body.account, null); assert.equal(response.body.stale, true)
    assert.equal(Object.keys(f.root.quotaCache ?? {}).length, 0)
    await tick(); release(); await tick(); restarted.dispose()
  }
})

test('a grant or local authorization changing during a pending fetch cannot publish the result', async t => {
  let release, started
  const fetcher = async () => { started?.(); await new Promise(resolve => { release = resolve })
    return Response.json({ storageQuota: { usage: '123', limit: '456' }, user: { emailAddress: 'old@example.invalid' } }) }
  const f = fixture(fetcher); t.after(() => f.dispose())
  const alice = principal('alice')
  const seen = new Promise(resolve => { started = resolve })
  await f.request('gdrive-one', alice); await seen
  const source = f.root.overrides.find(item => item.id === 'gdrive-one')
  source.google.grantId = 'changed'; source.google.refreshToken = 'changed-refresh'; source.google.accessToken = 'changed-token'
  release(); await tick(); await tick()
  assert.ok(!JSON.stringify(f.root.quotaCache ?? {}).includes('old@example.invalid'))
  const changed = await f.request('gdrive-one', alice)
  assert.equal(changed.body.quota, null); assert.equal(changed.body.account, null)
  await tick(); release(); await tick()
  let allowed = true; const twoSeen = new Promise(resolve => { started = resolve })
  await f.request('gdrive-two', alice, { reauthorize: async () => allowed }); await twoSeen
  allowed = false; release(); await tick(); await tick()
  assert.ok(!Object.values(f.root.quotaCache ?? {}).some(record => record.sourceId === 'gdrive-two'))
})

test('cached responses are reauthorized after loading and recheck the current binding', async t => {
  const f = fixture(async () => Response.json({ storageQuota: { usage: '7' }, user: { displayName: 'Private' } }))
  t.after(() => f.dispose())
  const user = principal('alice')
  await completeRead(f, 'gdrive-one', user)
  let calls = 0
  const revoked = await f.request('gdrive-one', user, { reauthorize: async () => ++calls === 1 })
  assert.equal(calls, 2); assert.equal(revoked.status, 403); assert.doesNotMatch(JSON.stringify(revoked.body), /Private|"7"/)
  calls = 0
  const changed = await f.request('gdrive-one', user, { reauthorize: async () => {
    if (++calls === 2) f.root.overrides.find(source => source.id === 'gdrive-one').google.grantId = 'different-grant'
    return true
  } })
  assert.equal(changed.status, 403); assert.doesNotMatch(JSON.stringify(changed.body), /Private|"7"/)
})

test('a second instance rotating the generation during final authorization fences the cached response', async t => {
  const f = fixture(async () => Response.json({ storageQuota: { usage: '7' }, user: { displayName: 'Old' } }))
  t.after(() => f.dispose())
  const user = principal('alice')
  await completeRead(f, 'gdrive-one', user)
  let calls = 0, entered, release
  const finalCheck = new Promise(resolve => { entered = resolve })
  const pending = f.request('gdrive-one', user, { reauthorize: async () => {
    if (++calls === 2) { entered(); await new Promise(resolve => { release = resolve }) }
    return true
  } })
  await finalCheck
  const second = fixture(async () => { throw new Error('offline') }, f.root); t.after(() => second.dispose())
  release()
  const result = await pending
  assert.ok([403, 503].includes(result.status)); assert.doesNotMatch(JSON.stringify(result.body), /"Old"|"7"/)
})

test('a snapshot that expires during the final authorization check is not returned', async t => {
  const routes = new Map(), lifecycle = new AbortController(), user = principal('alice')
  const source = { id: 'gdrive-one', type: 'google-drive', subjects: ['alice'] }
  let now = 1_000_000
  registerExternalQuota({ platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } } }, {
    locations: () => [source], visible: () => true, bindingFor: () => 'binding', lifecycle,
    leaseSource: (_id, signal) => ({ signal, release() {} }), respond: (status, body) => ({ status, body }),
    now: () => now, refreshMs: 1_000_000_000,
    readQuota: async () => ({ quota: { provider: 'google-drive', kind: 'unlimited', used: '3' }, account: { displayName: 'Old' } }),
  })
  t.after(() => lifecycle.abort())
  const get = overrides => routes.get('quota')({ url: quotaPath(source.id) }, { ...context(user), ...overrides })
  await get({}); await tick(); await tick()
  assert.equal((await get({})).body.validForMs, 604_800_000)
  now += 604_800_000 - 1
  let calls = 0
  const result = await get({ reauthorize: async () => { if (++calls === 2) now++; return true } })
  assert.equal(result.body.quota, null); assert.equal(result.body.account, null); assert.equal(result.body.stale, true)
  assert.equal(result.body.validForMs, 0)
})

test('source credential refusal removes capacity for all users even if the next provider request is offline', async t => {
  let provider = 'online'
  const f = fixture(async input => {
    const url = new URL(input.href ?? input)
    if (url.hostname === 'oauth2.googleapis.com') return new Response(null, { status: 400 })
    if (url.pathname === '/drive/v3/about') {
      if (provider !== 'online') throw new Error('synthetic_offline')
      return Response.json({ storageQuota: { usage: '55' }, user: { displayName: 'Prior account' } })
    }
    if (url.pathname === '/drive/v3/files') return new Response(null, { status: provider === 'denied' ? 401 : 403 })
    throw new Error('unexpected_synthetic_request')
  })
  t.after(() => f.dispose())
  const user = principal('alice')
  await completeRead(f, 'gdrive-one', user)
  provider = 'denied'
  const folder = encodeGoogleSegment({ id: 'folder', name: 'Subfolder' })
  const denied = await f.routes.get('listing')({ url: `/v1/plugins/external-storage/listing?source=gdrive-one&path=${encodeURIComponent(folder)}` }, context(user))
  assert.equal(denied.status, 403)
  assert.equal(Object.values(f.root.quotaCache ?? {}).some(record => record.sourceId === 'gdrive-one'), false)
  provider = 'offline'
  const next = await f.request('gdrive-one', user)
  assert.equal(next.status, 403); assert.deepEqual(next.body, { error: 'forbidden' })
  await tick(); await tick()
  const unavailable = await f.request('gdrive-one', user)
  assert.equal(unavailable.status, 403); assert.deepEqual(unavailable.body, { error: 'forbidden' })

  // An invalid refresh token also maps to credentials_unavailable before any file operation.
  const g = fixture(async input => {
    const url = new URL(input.href ?? input)
    if (url.hostname === 'oauth2.googleapis.com') return new Response(null, { status: 401 })
    return Response.json({ storageQuota: { usage: '8' }, user: { displayName: 'Before token expiry' } })
  }); t.after(() => g.dispose())
  await completeRead(g, 'gdrive-one', user)
  g.root.overrides.find(source => source.id === 'gdrive-one').google.expiresAt = 0
  const expiredToken = await g.routes.get('listing')({ url: `/v1/plugins/external-storage/listing?source=gdrive-one&path=${encodeURIComponent(folder)}` }, context(user))
  assert.equal(expiredToken.body.error, 'credentials_unavailable')
  assert.equal(Object.values(g.root.quotaCache ?? {}).some(record => record.sourceId === 'gdrive-one'), false)
})

test('a file-only 403 preserves the authorized location quota snapshot', async t => {
  const f = fixture(async (input, options) => {
    const url = new URL(input.href ?? input)
    if (url.hostname !== 'dav.invalid') throw new Error('unexpected_synthetic_request')
    if (options.method === 'PROPFIND') return new Response(envelope(davRow('/vault/', davProps('1', '2'))), { status: 207 })
    return new Response(null, { status: 403 })
  }); t.after(() => f.dispose())
  const user = principal('alice')
  await completeRead(f, 'dav-one', user)
  const denied = await f.routes.get('content')({ url: '/v1/plugins/external-storage/content?source=dav-one&path=file.txt' }, context(user))
  assert.equal(denied.status, 403)
  const saved = await f.request('dav-one', user)
  assert.equal(saved.body.quota.used, '1'); assert.equal(saved.body.quota.available, '2')
})

test('WebDAV thumbnail Range 401 invalidates the source while file-only 403 does not', async t => {
  for (const status of [401, 403]) {
    const f = fixture(async (input, options) => {
      const url = new URL(input.href ?? input)
      if (url.hostname !== 'dav.invalid') throw new Error('unexpected_synthetic_request')
      if (options.method === 'PROPFIND' && options.headers.Depth === '0') {
        return new Response(envelope(davRow('/vault/', davProps('1', '2'))), { status: 207 })
      }
      if (options.method === 'PROPFIND') return new Response(envelope(davRow('/vault/pic.png',
        '<d:resourcetype/><d:getcontentlength>1</d:getcontentlength><d:getetag>&quot;tag&quot;</d:getetag>')), { status: 207 })
      return new Response(null, { status })
    }); t.after(() => f.dispose())
    const user = principal('alice'), version = createHash('sha256').update('"tag"').digest('hex')
    await completeRead(f, 'dav-one', user)
    const result = await f.routes.get('thumbnail-check')({ url: `/v1/plugins/external-storage/thumbnail-check?source=dav-one&path=pic.png&version=${version}` }, context(user))
    assert.equal(result.status, 403)
    assert.equal(Object.values(f.root.quotaCache ?? {}).some(record => record.sourceId === 'dav-one'), status === 403)
  }
})

test('WebDAV sends an explicit depth-zero quota PROPFIND and unsupported servers report unknown', async t => {
  const seen = [], fetcher = async (url, options) => {
    seen.push([url.href, options]); assert.equal(options.method, 'PROPFIND'); assert.equal(options.headers.Depth, '0')
    assert.match(options.body, /quota-used-bytes/); assert.match(options.body, /quota-available-bytes/)
    return new Response(envelope(davRow('/vault/', davProps('19', '23'))), { status: 207 })
  }
  const f = fixture(fetcher); t.after(() => f.dispose())
  assert.deepEqual((await completeRead(f, 'dav-one', principal('alice'))).body.quota,
    { provider: 'webdav', kind: 'reported', used: '19', available: '23' })
  assert.equal((await f.request('dav-one', principal('bob'))).status, 404)
  assert.equal(seen[0][0], 'https://dav.invalid/vault/')
  const unsupported = fixture(async () => new Response(null, { status: 405 })); t.after(() => unsupported.dispose())
  assert.deepEqual((await completeRead(unsupported, 'dav-one', principal('alice'))).body.quota, webdavUnknown)
})

test('two tabs coalesce a forced refresh and ordinary polling receives the fresh result', async t => {
  const routes = new Map(), lifecycle = new AbortController(), user = principal('alice')
  const source = { id: 'gdrive-one', type: 'google-drive', subjects: ['alice'] }
  let reads = 0, release
  registerExternalQuota({ platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } } }, {
    locations: () => [source], visible: () => true, bindingFor: p => p.id, lifecycle,
    leaseSource: (_id, signal) => ({ signal, release() {} }), respond: (status, body) => ({ status, body }),
    readQuota: async () => { reads++; if (reads === 2) await new Promise(resolve => { release = resolve })
      return { quota: { provider: 'google-drive', kind: 'limited', used: String(reads), limit: '10' },
        account: { displayName: 'Example' } } },
  })
  t.after(() => lifecycle.abort())
  const get = suffix => routes.get('quota')({ url: quotaPath(source.id) + suffix }, context(user))
  const initial = await get('&refresh=1')
  assert.equal(initial.body.refreshing, true); assert.equal(initial.body.quota, null)
  await tick(); await tick()
  const fresh = await get('')
  assert.equal(fresh.body.quota.used, '1'); assert.equal(fresh.body.cached, false); assert.equal(fresh.body.refreshing, false)
  const [tabA, tabB] = await Promise.all([get('&refresh=1'), get('&refresh=1')])
  for (const tab of [tabA, tabB]) { assert.equal(tab.body.quota.used, '1'); assert.equal(tab.body.cached, true); assert.equal(tab.body.refreshing, true) }
  assert.equal(reads, 1)
  await new Promise(resolve => setTimeout(resolve, 2_100))
  assert.equal(reads, 2)
  const pending = await get('')
  assert.equal(pending.body.quota.used, '1'); assert.equal(pending.body.refreshing, true)
  release(); await tick(); await tick()
  for (let attempt = 0; attempt < 10; attempt++) {
    const next = await get('')
    assert.equal(next.body.quota.used, '2'); assert.equal(next.body.refreshing, false); assert.equal(next.body.cached, false)
  }
  assert.equal(reads, 2)
})

test('the quota queue never exceeds four concurrent upstream requests', async t => {
  const routes = new Map(), lifecycle = new AbortController(), user = principal('alice'), releases = []
  const sources = Array.from({ length: 6 }, (_, index) => ({ id: `drive-${index}`, type: 'google-drive', subjects: ['alice'] }))
  let active = 0, highest = 0
  registerExternalQuota({ platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } } }, {
    locations: () => sources, visible: () => true, bindingFor: (_p, s) => s.id, lifecycle,
    leaseSource: (_id, signal) => ({ signal, release() {} }), respond: (status, body) => ({ status, body }),
    readQuota: async () => { active++; highest = Math.max(highest, active); await new Promise(resolve => releases.push(resolve)); active--
      return { quota: { provider: 'google-drive', kind: 'unknown' }, account: null } },
  })
  t.after(() => lifecycle.abort())
  await Promise.all(sources.map(source => routes.get('quota')({ url: quotaPath(source.id) }, context(user))))
  await tick(); assert.equal(active, 4); assert.equal(highest, 4)
  releases.splice(0).forEach(release => release()); await tick(); await tick()
  assert.equal(active, 2); assert.equal(highest, 4)
  releases.splice(0).forEach(release => release()); await tick()
})

test('an upstream that ignores cancellation cannot publish after timeout or lifecycle shutdown', async () => {
  for (const reason of ['timeout', 'lifecycle']) {
    const routes = new Map(), lifecycle = new AbortController(), cancelled = new AbortController(), user = principal('alice')
    const source = { id: 'gdrive-one', type: 'google-drive', subjects: ['alice'] }, writes = []
    let release, started
    const seen = new Promise(resolve => { started = resolve })
    registerExternalQuota({ platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } } }, {
      locations: () => [source], visible: () => true, bindingFor: () => 'binding', lifecycle,
      leaseSource: (_id, signal) => ({ signal: AbortSignal.any([signal, cancelled.signal]), release() {} }),
      respond: (status, body) => ({ status, body }),
      load: () => ({ sourceId: source.id, readAt: Date.now(), stale: false,
        data: { quota: { provider: 'google-drive', kind: 'unlimited', used: '1' }, account: { displayName: 'Last valid' } } }),
      save: (...args) => writes.push(args),
      readQuota: async () => { started(); await new Promise(resolve => { release = resolve })
        return { quota: { provider: 'google-drive', kind: 'unlimited', used: '999' }, account: { displayName: 'Late' } } },
    })
    const get = () => routes.get('quota')({ url: quotaPath(source.id) }, context(user))
    const first = await get(); assert.equal(first.body.quota.used, '1'); await seen
    if (reason === 'timeout') cancelled.abort(new DOMException('Synthetic timeout', 'TimeoutError'))
    else lifecycle.abort()
    release(); await tick(); await tick()
    assert.equal(writes.length, 0)
    if (reason === 'timeout') {
      const next = await get()
      assert.equal(next.body.quota.used, '1'); assert.equal(next.body.account.displayName, 'Last valid'); assert.equal(next.body.stale, true)
    }
    lifecycle.abort()
  }
})

test('Google reconnect atomically updates its grant and cache generation in real SQLite', async t => {
  for (const failCommit of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), 'cordiss-reconnect-atomic-'))
    const database = await openPluginState(directory), base = database.forPlugin('external-storage')
    const flowId = 'synthetic-flow', oldGrant = 'synthetic-old-grant'
    base.update(root => Object.assign(root, { version: 1, removed: [], overrides: [{ id: 'gdrive-one', type: 'google-drive', label: 'Old',
      subjects: ['alice'], revision: 1, google: { clientId: 'fixture.apps.googleusercontent.com', grantId: oldGrant,
        refreshToken: 'old-refresh', accessToken: 'old-access', expiresAt: Date.now() + 60_000 } }],
      googleFlows: [{ flowHash: createHash('sha256').update(flowId).digest('hex'), ownerId: 'alice', status: 'received',
        code: 'synthetic-code', verifier: 'synthetic-verifier', clientId: 'fixture.apps.googleusercontent.com', clientSecret: '', label: 'New',
        previousId: 'gdrive-one', previousRevision: 1, expiresAt: Date.now() + 60_000 }],
      quotaCache: { synthetic: { sourceId: 'gdrive-one', data: { quota: { provider: 'google-drive', kind: 'unknown' }, account: null }, readAt: Date.now() } },
    }))
    let injectFailure = false
    const state = { read: () => base.read(), update(fn) {
      if (!injectFailure) return base.update(fn)
      injectFailure = false
      return base.update(root => { fn(root); throw new Error('synthetic_commit_failure') })
    } }
    const actions = new Map(), routes = new Map(), disposers = []
    const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'https://fixture.example', googleCallbackOrigin: 'https://fixture.example',
      respond: (status, body) => ({ status, body }), fetcher: async () => {
        injectFailure = failCommit
        return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file' })
      } })
    plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _meta, handler) { routes.set(name, handler) } },
      platformActions: { register(name, _meta, handler) { actions.set(name, handler) } }, platformStorage: {}, platformTasks: {} })
    const user = { ...principal('alice'), permissions: [...principal('alice').permissions, 'plugins:develop'] }
    const before = base.read().externalCacheSafety.sources['gdrive-one']
    const run = () => actions.get('google-finish')({ input: { flowId }, ...context(user), trustedOrigin: 'https://fixture.example', trustedTransport: 'https' })
    if (failCommit) {
      await assert.rejects(run(), /synthetic_commit_failure/)
      const root = base.read()
      assert.equal(root.overrides[0].google.grantId, oldGrant)
      assert.deepEqual(root.externalCacheSafety.sources['gdrive-one'], before)
      assert.ok(root.quotaCache.synthetic)
      assert.equal((await routes.get('quota')({ url: quotaPath('gdrive-one') }, context(user))).status, 503)
    } else {
      const result = await run(), root = base.read()
      assert.equal(result.status, 'connected'); assert.equal(result.source.id, 'gdrive-one')
      assert.notEqual(root.overrides[0].google.grantId, oldGrant)
      assert.notDeepEqual(root.externalCacheSafety.sources['gdrive-one'], before)
      assert.equal(root.quotaCache.synthetic, undefined)
      assert.equal((await routes.get('quota')({ url: quotaPath('gdrive-one') }, context(user))).status, 200)
    }
    disposers.forEach(fn => fn()); database.close(); await rm(directory, { recursive: true, force: true })
  }
})
