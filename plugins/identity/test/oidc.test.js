import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { transaction } from '../src/database.js'
import { oidcSchema } from '../src/oidc-schema.js'
import { createOidcService } from '../src/oidc.js'
import { originCookieName } from '../src/origins.js'
import { startTestProvider, testClientId, testClientSecret } from './fixtures/oidc-provider.js'

const origin = 'http://localhost:3100'
const providerId = 'fixture'
const browserUser = { subjectId: 'primary-user', sessionDigest: 'a'.repeat(64) }
const otherUser = { subjectId: 'other-user', sessionDigest: 'b'.repeat(64) }
const verificationId = 'fixture-verification-id'

async function fixture(t, authentication = {}) {
  const provider = await startTestProvider()
  t.after(() => provider.close())
  const db = new DatabaseSync(':memory:')
  const clock = { shift: 0, now: () => Date.now() + clock.shift }
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE subjects (id TEXT PRIMARY KEY, kind TEXT NOT NULL, disabled INTEGER NOT NULL);
    CREATE TABLE sessions (digest TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id), expires_at INTEGER NOT NULL, origin TEXT);
    ${oidcSchema}
  `)
  for (const user of [browserUser, otherUser]) {
    db.prepare("INSERT INTO subjects VALUES (?, 'user', 0)").run(user.subjectId)
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(user.sessionDigest, user.subjectId, clock.now() + 86_400_000, origin)
  }
  const linkedProvider = {
    id: providerId, label: { en: 'Test identity', 'zh-CN': '测试身份' },
    issuer: provider.issuer, clientId: testClientId, allowLoopbackHttp: true, ...authentication,
  }
  const environment = { TEST_OIDC_SECRET: testClientSecret }
  const create = (browserOrigin = origin) => createOidcService({
    origin: browserOrigin, providers: [linkedProvider], environment,
    sql: source => db.prepare(source), transaction: operation => transaction(db, operation), now: clock.now,
  })
  const service = create()
  t.after(() => { service.close(); db.close() })

  async function authorize(purpose = 'login', session = {}, instance = service) {
    const { url, setCookie } = await instance.start({ providerId, purpose, ...session })
    const response = await fetch(url, { redirect: 'manual' })
    assert.equal(response.status, 303)
    return { authorization: new URL(url), url: response.headers.get('location'), cookie: setCookie.split(';', 1)[0], setCookie }
  }

  return { service, authorize, provider, create, db, clock }
}

test('OIDC defends against login CSRF, requires an explicit local link and preserves it across service restart', async t => {
  const { service, authorize, provider, create } = await fixture(t, {
    clientAuth: 'client_secret_basic', clientSecretEnv: 'TEST_OIDC_SECRET',
  })
  assert.deepEqual(service.providers(), [{ id: 'fixture', label: { en: 'Test identity', 'zh-CN': '测试身份' } }])
  const unlinked = await authorize()
  assert.match(unlinked.setCookie, /^cordiss-oidc-[\w-]{22}=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=300$/)
  assert.match(service.clearCookie(), /^cordiss-oidc-[\w-]{22}=; .* Max-Age=0$/)
  const wrongCookie = await authorize()
  assert.notEqual(unlinked.cookie, wrongCookie.cookie)
  const exchanges = provider.exchanges()
  for (const cookie of [undefined, wrongCookie.cookie, unlinked.cookie + '; ' + unlinked.cookie]) {
    assert.deepEqual(await service.finish({ ...unlinked, cookie }), { purpose: 'login', error: 'sso_failed' })
  }
  const malformed = new URL(unlinked.url)
  malformed.searchParams.append('state', malformed.searchParams.get('state'))
  assert.deepEqual(await service.finish({ ...unlinked, url: malformed.href }), { purpose: 'login', error: 'sso_failed' })
  assert.equal(provider.exchanges(), exchanges)
  assert.deepEqual(await service.finish(unlinked), { purpose: 'login', error: 'sso_not_linked' })
  assert.deepEqual(await service.finish(unlinked), { purpose: 'login', error: 'sso_failed' })
  await assert.rejects(service.start({ providerId, purpose: 'link' }), { code: 'unauthenticated' })
  await assert.rejects(service.start({ providerId, purpose: 'link', ...otherUser, sessionDigest: browserUser.sessionDigest }),
    { code: 'unauthenticated' })

  const link = await authorize('link', browserUser)
  assert.equal(link.authorization.searchParams.get('prompt'), 'select_account')
  assert.deepEqual(await service.finish(link), { purpose: 'link', subjectId: browserUser.subjectId })
  assert.deepEqual(service.list(otherUser.subjectId), [])
  assert.deepEqual(service.list(browserUser.subjectId).map(({ providerId }) => providerId), ['fixture'])
  const duplicate = await authorize('link', otherUser)
  assert.deepEqual(await service.finish(duplicate), { purpose: 'link', error: 'sso_link_conflict' })
  await assert.rejects(service.start({ providerId, purpose: 'link', ...browserUser }), { code: 'sso_link_conflict' })
  service.close()

  const restarted = create()
  t.after(() => restarted.close())
  const login = await authorize('login', {}, restarted)
  assert.deepEqual(await restarted.finish(login), { purpose: 'login', subjectId: browserUser.subjectId })
  assert.throws(() => restarted.unlink({ ...browserUser, sessionDigest: otherUser.sessionDigest, providerId }), { code: 'unauthenticated' })
  assert.deepEqual(restarted.unlink({ ...browserUser, providerId }), { ok: true })
  assert.deepEqual(restarted.list(browserUser.subjectId), [])
  assert.deepEqual(await restarted.finish(await authorize('login', {}, restarted)), { purpose: 'login', error: 'sso_not_linked' })
})

test('OIDC state, callback, binding cookie, and linked session remain on the starting origin', async t => {
  const { service, authorize, create, provider } = await fixture(t)
  const otherOrigin = 'https://localhost:3443'
  const other = create(otherOrigin)
  t.after(() => other.close())
  const link = await authorize('link', browserUser)
  assert.deepEqual(await service.finish(link), { purpose: 'link', subjectId: browserUser.subjectId })
  const flow = await authorize('login')
  assert.equal(new URL(flow.authorization.searchParams.get('redirect_uri')).origin, origin)
  const redirected = new URL(flow.url)
  const crossOriginUrl = otherOrigin + redirected.pathname + redirected.search
  const copiedBinding = `${originCookieName(otherOrigin, 'oidc')}=${flow.cookie.split('=')[1]}`
  const before = provider.exchanges()
  assert.deepEqual(await other.finish({ url: crossOriginUrl, cookie: copiedBinding }), { purpose: 'login', error: 'sso_failed' })
  assert.equal(provider.exchanges(), before)
  assert.deepEqual(await service.finish(flow), { purpose: 'login', subjectId: browserUser.subjectId })
  await assert.rejects(other.start({ providerId, purpose: 'link', ...otherUser }), { code: 'unauthenticated' })
  const otherFlow = await authorize('login', {}, other)
  assert.equal(new URL(otherFlow.authorization.searchParams.get('redirect_uri')).origin, otherOrigin)
  assert.deepEqual(await other.finish(otherFlow), { purpose: 'login', subjectId: browserUser.subjectId })
})

test('OIDC uses actual signed token validation and consumes rejected callbacks', async t => {
  const { service, authorize, provider, clock } = await fixture(t)
  const { subjectId } = browserUser
  for (const change of [
    claims => { claims.iss = 'https://wrong.example' },
    claims => { claims.aud = 'a-different-client' },
    claims => { claims.azp = 'a-different-client' },
    claims => { claims.nonce = 'a-different-nonce' },
    claims => { claims.exp = Math.floor(Date.now() / 1000) - 1 },
  ]) {
    provider.changeClaims(change)
    const link = await authorize('link', browserUser)
    assert.deepEqual(await service.finish(link), { purpose: 'link', error: 'sso_failed' })
    assert.deepEqual(await service.finish(link), { purpose: 'login', error: 'sso_failed' })
  }
  provider.changeClaims(undefined)
  provider.useWrongSignature(true)
  assert.deepEqual(await service.finish(await authorize('link', browserUser)), { purpose: 'link', error: 'sso_failed' })
  provider.useWrongSignature(false)
  const expired = await authorize('link', browserUser)
  const exchanged = provider.exchanges()
  clock.shift = 5 * 60 * 1000
  assert.deepEqual(await service.finish(expired), { purpose: 'link', error: 'sso_failed' })
  assert.equal(provider.exchanges(), exchanged)
  clock.shift = 0
  assert.deepEqual(service.list(subjectId), [])
  assert.deepEqual(await service.finish(await authorize('link', browserUser)), { purpose: 'link', subjectId })
})

test('OIDC remembers the device only when selected on the bound login flow', async t => {
  const { service, authorize } = await fixture(t)
  assert.deepEqual(await service.finish(await authorize('link', browserUser)), {
    purpose: 'link', subjectId: browserUser.subjectId,
  })
  await assert.rejects(service.start({ providerId, purpose: 'login', rememberDevice: 'true' }), { code: 'invalid_input' })
  await assert.rejects(service.start({ providerId, purpose: 'link', ...browserUser, rememberDevice: true }), { code: 'invalid_input' })
  const standard = await authorize('login', { rememberDevice: false })
  const remembered = await authorize('login', { rememberDevice: true })
  assert.deepEqual(await service.finish(standard), { purpose: 'login', subjectId: browserUser.subjectId })
  assert.deepEqual(await service.finish(remembered), {
    purpose: 'login', subjectId: browserUser.subjectId, rememberDevice: true,
  })
  assert.deepEqual(await service.finish(remembered), { purpose: 'login', error: 'sso_failed' })
})

test('OIDC reauthentication requires recent proof for the same account and live starting session', async t => {
  const { service, authorize, provider, db } = await fixture(t)
  const verify = () => authorize('verify', { ...browserUser, verificationId })
  const failure = { purpose: 'verify', error: 'sso_failed', ...browserUser, verificationId }
  await assert.rejects(verify, { code: 'sso_link_unavailable' })
  assert.deepEqual(await service.finish(await authorize('link', browserUser)), { purpose: 'link', subjectId: browserUser.subjectId })

  const fresh = await verify()
  assert.equal(fresh.authorization.searchParams.get('max_age'), '0')
  assert.equal(fresh.authorization.searchParams.get('prompt'), 'login')
  assert.deepEqual(await service.finish(fresh), { purpose: 'verify', ...browserUser, verificationId })
  for (const change of [
    claims => { delete claims.auth_time },
    claims => { claims.auth_time = Math.floor(Date.now() / 1000) - 10 },
    claims => { claims.auth_time = Math.floor(Date.now() / 1000) + 31 },
    claims => { claims.sub = 'different-provider-subject' },
  ]) {
    provider.changeClaims(change)
    assert.deepEqual(await service.finish(await verify()), failure)
  }
  provider.changeClaims(undefined)
  const loggedOut = await verify()
  db.prepare('DELETE FROM sessions WHERE digest = ?').run(browserUser.sessionDigest)
  assert.deepEqual(await service.finish(loggedOut), failure)
  db.prepare('UPDATE subjects SET disabled = 1 WHERE id = ?').run(browserUser.subjectId)
  assert.deepEqual(await service.finish(await authorize()), { purpose: 'login', error: 'sso_not_linked' })
})

test('OIDC only accepts explicitly enabled loopback HTTP and configured confidential client secrets', () => {
  const issuer = 'http://127.0.0.1:8080'
  const provider = { id: providerId, label: 'Test identity', issuer, clientId: testClientId }
  const adapters = { sql() {}, transaction() {} }
  assert.throws(() => createOidcService({ ...adapters, origin, providers: [provider] }), /HTTPS/)
  assert.throws(() => createOidcService({
    ...adapters, origin: 'https://app.example', providers: [{ ...provider, allowLoopbackHttp: true }],
  }), /loopback app origin/)
  assert.throws(() => createOidcService({
    ...adapters, origin, environment: {}, providers: [{ ...provider, allowLoopbackHttp: true, clientAuth: 'client_secret_post' }],
  }), /configured secret/)
  const unnamed = createOidcService({ origin: 'https://app.example' })
  assert.match(unnamed.clearCookie(), /^__Host-cordiss-oidc-[\w-]{22}=; .* Max-Age=0; Secure$/)
  assert.deepEqual(unnamed.providers(), [])
  unnamed.close()
})
