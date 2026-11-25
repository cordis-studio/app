import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, FiberState, Service } from 'cordis'
import identity, { identityPermissions, openIdentityStore } from '../src/index.js'

const origin = 'http://127.0.0.1:4242'
const password = 'fixture passphrase only'
const read = 'sample:read'

class TestRoutes extends Service {
  entries = new Map()

  constructor(ctx) {
    super(ctx, 'platformRoutes')
  }

  register(path, options, handler) {
    this.ctx.effect(() => {
      const route = `${options.method} ${path}`
      this.entries.set(route, { options, handler })
      return () => this.entries.delete(route)
    })
  }
}

class TestActions extends Service {
  entries = new Map()

  constructor(ctx) {
    super(ctx, 'platformActions')
  }

  register(name, spec, handler) {
    this.ctx.effect(() => {
      this.entries.set(name, { spec, handler })
      return () => this.entries.delete(name)
    })
  }
}

test('Cordis provider propagates authenticated principal, gates session mutations, and disposes scoped contributions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-plugin-'))
  const databasePath = join(directory, 'identities.sqlite')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = openIdentityStore({ databasePath })
  await store.bootstrapAdministrator({ username: 'admin', password, permissions: [read] })
  store.close()

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.use(TestRoutes)
  await ctx.use(TestActions)
  let lockedSession, subjectEligibility
  const fiber = ctx.use(identity, { databasePath, origin, allowLegacyLoopbackOrigin: true, respond: (status, body, headers) => ({ status, body, headers }),
    onLockedSession: guard => { lockedSession = guard }, onSubjectEligibility: check => { subjectEligibility = check } })
  await fiber
  assert.equal(fiber.state, FiberState.ACTIVE)
  const authenticate = ctx.get('platformAuthenticate', false)
  const authorize = ctx.get('platformAuthorize', false)
  const routes = ctx.get('platformRoutes')
  const actions = ctx.get('platformActions')
  assert.equal(routes.entries.get('POST login').options.maxBodyBytes, 8192)
  assert.equal(routes.entries.get('GET me').options.authenticate, 'optional')
  assert.equal(routes.entries.get('POST logout').options.authenticate, 'optional')
  assert.equal(routes.entries.get('POST me/profile').options.maxBodyBytes, 1100 * 1024)
  assert.equal(routes.entries.get('POST me/password').options.maxBodyBytes, 16 * 1024)
  assert.equal(routes.entries.get('GET me/security').options.authenticate, 'optional')
  assert.equal(routes.entries.get('POST me/passkeys/finish').options.maxBodyBytes, 96 * 1024)
  assert.equal(routes.entries.get('POST verification/passkey/finish').options.authenticate, 'optional')
  assert.equal(routes.entries.get('GET sso/callback').options.public, true)
  const methods = await routes.entries.get('GET login-options').handler({}, {})
  assert.deepEqual(methods.body, { origin, passkeys: false, providers: [] })
  assert.equal(actions.entries.size, 11)
  const deleteAction = actions.entries.get('delete-subject')
  assert.equal(deleteAction.spec.permission, identityPermissions.subjects)
  assert.equal(deleteAction.spec.readOnly, false)
  assert.ok([...actions.entries.values()].every(({ spec }) => spec.exposeToAi === false && spec.outputSchema.type === 'object'))

  const login = await routes.entries.get('POST login').handler({ method: 'POST', headers: { origin } }, {
    input: { username: 'admin', password },
  })
  assert.equal(login.status, 200)
  const headers = { origin, cookie: login.headers['Set-Cookie'].split(';', 1)[0] }
  const request = { method: 'POST', headers }
  const principal = authenticate({ request })
  assert.equal(principal.kind, 'user')
  assert.equal(principal.credential.kind, 'session')
  assert.equal(subjectEligibility(principal), true)
  assert.equal(subjectEligibility(principal, principal.id, read), true)
  assert.equal(subjectEligibility(principal, principal.id, 'other:read'), false)
  assert.throws(() => subjectEligibility({ ...principal }, principal.id, read), { code: 'unauthenticated' })
  assert.ok(principal.permissions.includes(identityPermissions.ownKeys))
  assert.equal(principal.permissions.includes('identity:keys:operate'), false)
  assert.equal(authorize({ request, principal, permission: 'identity:keys:operate' }), true)
  assert.equal(authorize({ request, principal: { ...principal }, permission: 'identity:keys:operate' }), false)
  assert.equal(authorize({ request: { ...request, headers: { ...headers, origin: 'https://invalid.test' } }, principal, permission: read }), false)
  assert.equal(authorize({ request, principal, permission: 'sample:write' }), false)

  const keyAction = actions.entries.get('create-key')
  const { token, key } = await keyAction.handler({ principal, input: { name: 'fixture', permissions: [read] } })
  assert.deepEqual(await actions.entries.get('list-keys').handler({ principal, input: {} }), { keys: [key] })
  const keyRequest = { method: 'POST', headers: { authorization: `Bearer ${token}` } }
  const bearer = authenticate({ request: keyRequest })
  assert.equal(bearer.id, principal.id)
  assert.deepEqual(bearer.permissions, [read])
  assert.throws(() => subjectEligibility(bearer, principal.id, read), { code: 'forbidden' })
  assert.equal(authorize({ request: keyRequest, principal: bearer, permission: read }), true)
  assert.equal(authorize({ request: keyRequest, principal: bearer, permission: keyAction.spec.permission }), false)
  await assert.rejects(async () => keyAction.handler({ principal: bearer, input: { name: 'denied', permissions: [] } }), { code: 'forbidden' })

  const group = await actions.entries.get('create-group').handler({ principal, input: { name: 'Example readers', permissions: [read] } })
  await actions.entries.get('update-subject').handler({ principal, input: { id: principal.id, groupIds: [...principal.groupIds, group.id] } })
  assert.equal(authorize({ request, principal, permission: read }), false)
  assert.equal(authorize({ request, principal: authenticate({ request }), permission: read }), true)

  const refresh = ctx.get('platformRefreshPrincipal', false)
  assert.equal(refresh(principal).groupIds.includes(group.id), true)
  assert.equal(refresh({ ...principal }), null)
  assert.equal(ctx.get('platformLockedSession', false), undefined)
  const firstLease = lockedSession(principal)
  assert.equal(firstLease.principal.id, principal.id)
  assert.throws(() => lockedSession(principal), /transaction/)
  firstLease.release()
  assert.throws(() => firstLease.release(), /already released/)
  const unknownLease = lockedSession({ ...principal })
  assert.equal(unknownLease.principal, null)
  unknownLease.release()
  const nextLease = lockedSession(principal)
  assert.equal(nextLease.principal.id, principal.id)
  nextLease.release()

  await fiber.dispose()
  assert.equal(lockedSession, undefined)
  assert.equal(subjectEligibility, undefined)
  assert.equal(ctx.get('platformAuthenticate', false), undefined)
  assert.equal(ctx.get('platformAuthorize', false), undefined)
  assert.equal(ctx.get('platformRefreshPrincipal', false), undefined)
  assert.equal(ctx.get('platformActionVerification', false), undefined)
  assert.equal(routes.entries.size, 0)
  assert.equal(actions.entries.size, 0)
})
