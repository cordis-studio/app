import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import identity, { openIdentityStore } from '@personal-platform/identity-plugin'
import { createHost, httpResponse } from '../src/host.js'

const permission = 'fixtures:access'
const providerGrant = 'credentials:provider'
const provider = 'fixture-credentials'
const type = `${provider}.access`
const password = 'isolated synthetic test password'
const manifest = id => ({ id, version: '1.0.0', sdkVersion: '1.0.0', entries: { backend: 'backend.mjs' }, permissions: [providerGrant] })

function definition(id, credentials, onIssued) {
  return { id, setup(ctx) {
    const qualified = ctx.credentials.registerType('access', {
      label: { 'zh-CN': '测试接口', en: 'Fixture API access' }, personal: true,
    })
    assert.equal(qualified, `${id}.access`)
    ctx.credentials.registerPersonal(qualified, {
      actions: ['disable', 'enable', 'revoke'],
      canIssue: ({ principal }) => principal.permissions.includes(permission),
      issue({ principal, input }) {
        const issued = ctx.credentials.issue({ type: qualified, subjectId: principal.id, resourceId: 'fixture-resource', name: input.name, permissions: [permission] })
        return onIssued ? onIssued(issued) : issued
      },
      manage({ credential, input }) {
        assert.equal(credential.type, qualified)
        if (input.operation === 'revoke') return { credential: ctx.credentials.revoke(qualified, credential.id) }
        return { credential: ctx.credentials.setDisabled(qualified, credential.id, input.operation === 'disable') }
      },
    })
    credentials?.(ctx.credentials)
    ctx.route('verify', { public: true, bearer: true }, (request, context) => {
      const credential = ctx.credentials.resolve(qualified, request.bearerToken, { resourceId: 'fixture-resource' })
      if (!credential || !credential.subject.permissions.includes(permission)) return ctx.respond(401, { error: 'invalid_key' })
      assert.equal(context.auditCredential(qualified, credential.id, 'fixture.verify'), true)
      return { matched: true }
    })
  } }
}

test('a host-approved new plugin defines and reuses a scoped credential type across the real HTTP, identity and SDK layers', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cordiss-credential-extension-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const databasePath = join(folder, 'identity.sqlite')
  const store = openIdentityStore({ databasePath })
  try {
    await store.bootstrapAdministrator({ username: 'fixture-owner', password, permissions: [permission] })
    const { principal } = await store.login({ username: 'fixture-owner', password })
    await store.createSubject(principal, { username: 'fixture-other', kind: 'user', password })
  } finally { store.close() }
  const host = await createHost()
  t.after(() => host.close())
  const { port } = await host.listen(0)
  const origin = `http://127.0.0.1:${port}`
  await host.mountPlugin('identity', identity, { databasePath, origin, respond: httpResponse,
    resolveRequestOrigin: host.resolveRequestOrigin })
  const request = (path, { cookie, bearer, input } = {}) => fetch(origin + path, {
    ...(input !== undefined && { method: 'POST', body: JSON.stringify(input) }),
    headers: {
      ...(cookie && { Cookie: cookie }), ...(bearer && { Authorization: `Bearer ${bearer}` }),
      ...(input !== undefined && { Origin: origin, 'Content-Type': 'application/json' }),
    },
  })
  const api = '/v1/plugins/identity/me/credentials'
  const login = async username => {
    const response = await request('/v1/plugins/identity/login', { input: { username, password } })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const cookie = await login('fixture-owner')
  const other = await login('fixture-other')
  assert.throws(() => host.context.get('platformCredentials').forPlugin(provider))
  await assert.rejects(mountServerPlugin(host, manifest(provider), definition(provider), { grants: [] }))

  let own, foreign
  let unload = await mountServerPlugin(host, manifest(provider), definition(provider, scope => { own = scope }), { grants: [providerGrant] })
  const secondProvider = 'fixture-other-issuer'
  await mountServerPlugin(host, manifest(secondProvider), definition(secondProvider, scope => { foreign = scope }), { grants: [providerGrant] })
  const listing = await request(api, { cookie }).then(response => response.json())
  assert.deepEqual(listing.types.find(item => item.type === type)?.label, { 'zh-CN': '测试接口', en: 'Fixture API access' })
  assert.equal((await request(api, { cookie: other, input: { type, name: 'test credential' } })).status, 403)
  const issuance = await request(api, { cookie, input: { type, name: 'test credential' } })
  assert.equal(issuance.status, 200)
  const { credential, token } = await issuance.json()
  assert.equal(credential.type, type)
  assert.equal(credential.issuer, provider)
  assert.equal(/^ccv1_[A-Za-z0-9_-]{43}$/.test(token), true)
  const usagePath = `${api}/${type}/${credential.id}/usage`
  assert.equal((await request(usagePath, { cookie: other })).status, 404)
  assert.throws(() => foreign.get(type, credential.id))
  assert.throws(() => foreign.setDisabled(type, credential.id, true))
  assert.equal(own.resolve(type, token, { resourceId: 'wrong-resource' }), null)
  assert.equal((await request(`/v1/plugins/${secondProvider}/verify`, { bearer: token })).status, 401)
  assert.equal((await request(`/v1/plugins/${provider}/verify`, { bearer: token })).status, 200)
  const usage = await request(usagePath, { cookie }).then(response => response.json())
  assert.ok(usage.events.some(event => event.operation === 'fixture.verify' && event.status === 200))
  assert.equal(JSON.stringify(usage).includes(token), false)
  assert.equal(JSON.stringify(await request(api, { cookie }).then(response => response.json())).includes(token), false)

  await unload()
  assert.equal((await request(`/v1/plugins/${provider}/verify`, { bearer: token })).status, 404)
  const suspended = await request(api, { cookie }).then(response => response.json())
  assert.ok(suspended.credentials.some(item => item.id === credential.id))
  assert.equal(suspended.types.find(item => item.type === type)?.available, false)
  const authority = host.context.get('platformCredentials').forPlugin(provider, { approved: true })
  assert.equal(authority.resolve(type, token), null)
  unload = await mountServerPlugin(host, manifest(provider), definition(provider), { grants: [providerGrant] })
  assert.equal((await request(`/v1/plugins/${provider}/verify`, { bearer: token })).status, 200)
  const revoke = await request(`${api}/manage`, { cookie, input: { type, id: credential.id, operation: 'revoke' } })
  assert.equal(revoke.status, 200)
  assert.equal((await request(`/v1/plugins/${provider}/verify`, { bearer: token })).status, 401)

  // Credential issuance has already committed when these failures occur, but
  // the holder has never seen the response. Record a precise revocation.
  let sessionCookie = cookie
  for (const reason of ['logout', 'unload']) {
    await unload()
    const created = Promise.withResolvers()
    const allowResponse = Promise.withResolvers()
    unload = await mountServerPlugin(host, manifest(provider), definition(provider, undefined, async issued => {
      created.resolve(issued)
      await allowResponse.promise
      return issued
    }), { grants: [providerGrant] })
    const response = request(api, { cookie: sessionCookie, input: { type, name: `fixture ${reason}` } })
    const issued = await created.promise
    if (reason === 'logout') {
      const loggedOut = await request('/v1/plugins/identity/logout', { cookie: sessionCookie, input: {} })
      assert.equal(loggedOut.status, 200)
    } else await unload()
    allowResponse.resolve()
    assert.equal((await response).status, reason === 'logout' ? 401 : 503)
    assert.ok(authority.get(type, issued.credential.id).revokedAt)
    assert.equal(authority.resolve(type, issued.token), null)
    if (reason === 'logout') sessionCookie = await login('fixture-owner')
  }
})
