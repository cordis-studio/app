import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHost } from '../../../src/host.js'
import { createIdentityRoutes, createRequestAuthenticator, sessionCookieName } from '../src/http.js'
import { identityPermissions } from '../src/permissions.js'
import { openIdentityStore } from '../src/store.js'

const password = 'synthetic personal credentials test only'
const readPermission = 'probe:read'
const writePermission = 'probe:write'
const identityRoot = '/v1/plugins/identity/'
const center = 'me/credentials'

async function setup(t, register) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-personal-credentials-'))
  let host, store
  t.after(async () => {
    try {
      await host?.close()
    } finally {
      try {
        store?.close()
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })
  store = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  host = await createHost()
  const address = await host.listen(0)
  const origin = `http://${address.address}:${address.port}`
  await store.bootstrapAdministrator({ username: 'administrator', password, permissions: [readPermission, writePermission] })
  const administrator = await store.login({ username: 'administrator', password, sessionOrigin: origin })
  const group = store.createGroup(administrator.principal, {
    name: 'Fixture readers', permissions: [identityPermissions.ownKeys, readPermission],
  })
  for (const username of ['first-owner', 'second-owner']) {
    await store.createSubject(administrator.principal, { username, kind: 'user', password, groupIds: [group.id] })
  }
  await store.createSubject(administrator.principal, { username: 'without-key-scope', kind: 'user', password })
  const owner = await store.login({ username: 'first-owner', password, sessionOrigin: origin })
  const other = await store.login({ username: 'second-owner', password, sessionOrigin: origin })
  const unprivileged = await store.login({ username: 'without-key-scope', password, sessionOrigin: origin })
  register?.(store, { owner: owner.principal, other: other.principal, unprivileged: unprivileged.principal })

  const authenticate = createRequestAuthenticator(store, { origin, allowLegacyLoopbackOrigin: true })
  await host.mountPlugin('identity', {
    name: 'identity-credential-fixture',
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.provide('platformAuthenticate', ({ request }) => authenticate(request))
      ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
      ctx.provide('platformBeginKeyUsage', store.beginKeyUsage)
      for (const { method, path, body, access, handle, maxBodyBytes = 8192 } of createIdentityRoutes(store, { origin, allowLegacyLoopbackOrigin: true })) {
        const options = body === 'json' ? { ...access, method, body, maxBodyBytes } : { ...access, method }
        ctx.platformRoutes.register(path, options, async (request, { principal, input, params }) => {
          const result = await handle({ request, principal, input, params })
          return host.respond(result.status, result.body, result.headers)
        })
      }
    },
  })
  await host.mountPlugin('probe', {
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('files/:id', { permission: readPermission }, () => ({ ok: true }))
    },
  })
  await host.mountPlugin('meter', {
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('measure', { permission: readPermission }, () => ({ ok: true }))
    },
  })

  const cookies = {
    owner: `${sessionCookieName(origin)}=${owner.token}`,
    other: `${sessionCookieName(origin)}=${other.token}`,
    administrator: `${sessionCookieName(origin)}=${administrator.token}`,
    unprivileged: `${sessionCookieName(origin)}=${unprivileged.token}`,
  }
  async function request(path, { user = 'owner', token, input, requestOrigin = origin } = {}) {
    const headers = {}
    if (user) headers.Cookie = cookies[user]
    if (token) headers.Authorization = `Bearer ${token}`
    if (input !== undefined) {
      headers.Origin = requestOrigin
      headers['Content-Type'] = 'application/json'
    }
    const response = await fetch(origin + (path.startsWith('/') ? path : identityRoot + path), {
      headers, method: input === undefined ? 'GET' : 'POST', body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(5_000),
    })
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() }
  }

  return { store, owner: owner.principal, request }
}

function excludes(body, ...secrets) {
  const payload = JSON.stringify(body)
  for (const secret of secrets) assert.ok(!payload.includes(secret), 'A sensitive value reached the HTTP response')
}

function issued(response) {
  assert.equal(response.status, 200)
  assert.equal(response.cache, 'no-store')
  assert.equal(typeof response.body.token, 'string')
  assert.ok(response.body.token.length > 30)
  return response.body
}

function usagePath(type, id, query = '') {
  return `${center}/${type}/${id}/usage${query}`
}

test('personal platform credentials preserve owner checks, legacy Key routes and HTTP audit history', async t => {
  const { store, owner, request } = await setup(t)
  const type = 'platform-api'
  const input = { type, name: 'Fixture scoped credential', permissions: [readPermission], expiresInDays: 7 }
  assert.equal((await request(center, { input, user: 'unprivileged' })).status, 403)
  assert.equal((await request(center, { input: { ...input, permissions: [readPermission, writePermission] } })).status, 403)
  assert.equal((await request(center, { input: { ...input, permissions: [readPermission, identityPermissions.ownKeys] } })).status, 403)
  assert.equal((await request(center, { input: { ...input, subjectId: owner.id } })).status, 400)
  const { credential, token } = issued(await request(center, { input }))
  const { id } = credential
  assert.equal(credential.issuer, 'identity')
  assert.equal(credential.type, type)
  assert.equal(credential.subjectId, owner.id)
  assert.deepEqual(credential.permissions, [readPermission])
  assert.ok(credential.expiresAt > credential.createdAt)

  const legacy = await request('me/keys')
  assert.equal(legacy.status, 200)
  excludes(legacy.body, token)
  assert.deepEqual(legacy.body.keys.map(key => key.id), [id])
  const legacyIssue = await request('me/keys', { input: { name: 'Legacy credential', permissions: [] } })
  assert.equal(legacyIssue.status, 200)
  assert.equal(typeof legacyIssue.body.token, 'string')
  const listed = await request(center)
  assert.equal(listed.status, 200)
  excludes(listed.body, token, legacyIssue.body.token)
  assert.deepEqual(new Set(listed.body.credentials.map(item => item.id)), new Set([id, legacyIssue.body.key.id]))
  assert.deepEqual((await request(center, { user: 'other' })).body.credentials, [])
  assert.equal((await request(center, { user: null })).status, 401)

  const privateParameter = 'fixture-path-parameter'
  const privateQuery = 'fixture-query-value'
  const bearer = { user: null, token }
  assert.equal((await request(`/v1/plugins/probe/files/${privateParameter}?value=${privateQuery}`, bearer)).status, 200)
  assert.equal((await request('/v1/plugins/meter/measure', bearer)).status, 200)
  assert.equal((await request(`/v1/plugins/probe/files/again`, bearer)).status, 200)
  const previousDetail = await request(`me/keys/${id}/usage`)
  assert.equal(previousDetail.status, 200)
  excludes(previousDetail.body, token, privateParameter, privateQuery)
  assert.equal(previousDetail.body.key.id, id)
  assert.equal(previousDetail.body.summary.total, 3)

  const first = await request(usagePath(type, id, '?pluginId=probe&limit=1'))
  assert.equal(first.status, 200)
  assert.equal(first.cache, 'no-store')
  excludes(first.body, token, privateParameter, privateQuery)
  assert.equal(first.body.credential.id, id)
  assert.equal(first.body.summary.total, 2)
  assert.equal(first.body.events.length, 1)
  assert.equal(first.body.events[0].pluginId, 'probe')
  assert.equal(first.body.events[0].route, '/v1/plugins/probe/files/:id')
  assert.ok(first.body.nextCursor)
  const query = `&cursor=${encodeURIComponent(first.body.nextCursor)}`
  const second = await request(usagePath(type, id, '?pluginId=probe&limit=1' + query))
  assert.equal(second.status, 200)
  excludes(second.body, token, privateParameter, privateQuery)
  assert.equal(second.body.events.length, 1)
  assert.notEqual(second.body.events[0].id, first.body.events[0].id)
  assert.equal(second.body.nextCursor, null)
  assert.equal((await request(usagePath(type, id, '?pluginId=meter' + query))).status, 400)

  const operation = { type, id, operation: 'revoke' }
  for (const user of ['other', 'administrator']) {
    assert.equal((await request(usagePath(type, id), { user })).status, 404)
    assert.equal((await request(center + '/manage', { user, input: operation })).status, 404)
  }
  assert.equal((await request(center, bearer)).status, 403)
  assert.equal((await request(center, { ...bearer, input })).status, 403)
  assert.equal((await request(usagePath(type, id), bearer)).status, 403)
  assert.equal((await request(center + '/manage', { ...bearer, input: operation })).status, 403)
  assert.equal((await request(center + '/manage', {
    input: operation, requestOrigin: 'https://wrong-origin.invalid',
  })).status, 403)
  assert.ok(store.resolveApiKey(token))

  for (const permissions of [[readPermission, writePermission], [readPermission, identityPermissions.ownKeys]]) {
    assert.equal((await request(center + '/manage', { input: { ...operation, operation: 'rotate', permissions } })).status, 403)
    assert.ok(store.resolveApiKey(token))
  }
  const rotated = issued(await request(center + '/manage', { input: { ...operation, operation: 'rotate' } }))
  assert.equal(rotated.credential.id, id)
  assert.equal(store.resolveApiKey(token), null)
  assert.ok(store.resolveApiKey(rotated.token))
  assert.equal((await request(center + '/manage', { input: { ...operation, operation: 'reveal' } })).status, 403)
  const revoke = await request(center + '/manage', { input: operation })
  assert.equal(revoke.status, 200)
  excludes(revoke.body, token, rotated.token)
  assert.ok(Number.isSafeInteger(revoke.body.credential.revokedAt))
  assert.equal(store.resolveApiKey(rotated.token), null)
  const reviewed = await request(usagePath(type, id, '?pluginId=probe'))
  assert.equal(reviewed.status, 200)
  excludes(reviewed.body, token, rotated.token)
  assert.equal(reviewed.body.events.length, 2)
  assert.equal(reviewed.body.summary.total, 2)
})

test('personal model credentials work without device access and project safe usage data', async t => {
  const type = 'model-api'
  const resourceId = 'fixture-model-account'
  const privateMarker = 'synthetic-provider-private-output'
  const forbiddenUrl = 'https://provider.invalid/fixture-private-output'
  let scope, unregister, modelToken, mode
  const calls = { issue: 0, usage: 0, manage: 0 }
  const registration = {}
  const { request } = await setup(t, (store, { unprivileged }) => {
    assert.equal(unprivileged.permissions.includes('device:read'), false)
    assert.equal(unprivileged.permissions.includes(identityPermissions.ownKeys), false)
    scope = store.credentialCenter.forPlugin('model-services')
    registration.actions = ['revoke']
    registration.canIssue = ({ principal }) => principal.id === unprivileged.id
    registration.issue = ({ principal, input }) => {
      calls.issue += 1
      const result = scope.issue({ type, subjectId: principal.id, resourceId, name: input.name })
      modelToken = result.token
      return result
    }
    registration.manage = ({ credential }) => {
      calls.manage += 1
      return scope.revoke(type, credential.id)
    }
    unregister = scope.registerPersonal(type, {
      ...registration,
      usage({ credential, input }) {
        calls.usage += 1
        const usage = scope.usage(type, credential.id, input)
        // Exercise the HTTP projection with provider metadata and synthetic secrets.
        return {
          ...usage,
          nextCursor: mode === 'unsafe-cursor' ? modelToken : usage.nextCursor,
          privateToken: modelToken,
          summary: { ...usage.summary, providerSecret: privateMarker },
          events: usage.events.map(event => ({
            ...event, id: String(event.id), model: 'fixture-model', route: forbiddenUrl,
            authorization: modelToken, body: { privateMarker },
          })),
        }
      },
    })
  })

  const user = 'unprivileged'
  const input = { type, name: 'Fixture model credential' }
  const choices = await request(center, { user })
  assert.equal(choices.status, 200)
  assert.deepEqual(choices.body, { types: [{ type, issuer: 'model-services', canIssue: true, actions: ['revoke'], available: true }], credentials: [] })
  assert.equal((await request(center, { user: 'other', input })).status, 403)
  assert.equal((await request(center, { user, input, requestOrigin: 'https://wrong-origin.invalid' })).status, 403)
  assert.equal(calls.issue, 0)
  const { credential, token } = issued(await request(center, { user, input }))
  assert.equal(calls.issue, 1)
  assert.equal(credential.issuer, 'model-services')
  assert.equal(credential.resourceId, resourceId)
  assert.ok(scope.resolve(type, token, { id: credential.id }))
  const list = await request(center, { user })
  assert.equal(list.status, 200)
  excludes(list.body, token)
  assert.deepEqual(list.body.credentials.map(item => item.id), [credential.id])
  assert.deepEqual((await request('me/keys', { user })).body, { error: 'forbidden' })
  assert.equal(scope.recordUsage(type, credential.id, { operation: 'model.chat', status: 200, durationMs: 87 }), true)

  const path = usagePath(type, credential.id)
  const operation = { type, id: credential.id, operation: 'revoke' }
  assert.equal((await request(path, { user: null, token })).status, 401)
  assert.equal((await request(path, { user: 'other' })).status, 404)
  assert.equal((await request(center + '/manage', { input: operation, user: 'administrator' })).status, 404)
  assert.equal((await request(center + '/manage', {
    input: operation, user, requestOrigin: 'https://wrong-origin.invalid',
  })).status, 403)
  assert.deepEqual(calls, { issue: 1, usage: 0, manage: 0 })

  const safe = await request(path, { user })
  assert.equal(safe.status, 200)
  excludes(safe.body, token, privateMarker, forbiddenUrl)
  assert.equal(safe.body.summary.total, 1)
  assert.equal(safe.body.events.length, 1)
  const [event] = safe.body.events
  assert.deepEqual(Object.keys(event).sort(), ['durationMs', 'id', 'model', 'operation', 'pluginId', 'status', 'time'])
  assert.equal(event.pluginId, 'model-services')
  assert.equal(event.model, 'fixture-model')
  assert.equal(event.durationMs, 87)

  mode = 'unsafe-cursor'
  const unsafe = await request(path, { user })
  assert.equal(unsafe.status, 503)
  excludes(unsafe.body, token, privateMarker, forbiddenUrl)
  assert.deepEqual(unsafe.body, { error: 'credential_provider_unavailable' })

  unregister()
  scope.registerPersonal(type, registration)
  const revoke = await request(center + '/manage', { user, input: operation })
  assert.equal(revoke.status, 200)
  excludes(revoke.body, token)
  assert.ok(Number.isSafeInteger(revoke.body.credential.revokedAt))
  assert.equal(calls.manage, 1)
  assert.equal(scope.resolve(type, token), null)
  const audited = await request(path, { user })
  assert.equal(audited.status, 200)
  excludes(audited.body, token)
  assert.equal(audited.body.summary.total, 1)
  assert.equal(audited.body.events[0].id, event.id)
  assert.equal(audited.body.events[0].operation, 'model.chat')
})

test('provider outages use safe HTTP errors while storage and authorization retain their status', async t => {
  let failure, credential
  const marker = 'synthetic-provider-private-secret'
  const { request } = await setup(t, (store, { owner }) => {
    const scope = store.credentialCenter.forPlugin('proxy-services')
    credential = scope.issue({ type: 'proxy-subscription', subjectId: owner.id,
      resourceId: 'fixture-proxy', name: 'Synthetic subscription' }).credential
    scope.registerPersonal('proxy-subscription', { actions: ['reveal'], manage() {
      throw Object.assign(new Error(marker), failure)
    } })
  })
  for (failure of [{ code: 'engine_unavailable', status: 503 }, { code: 'unavailable', status: 503 },
    { code: 'credential_storage_unavailable', status: 503 }, { code: marker, status: 503 },
    { code: 'forbidden', status: 403 }]) {
    const response = await request(center + '/manage', { input: { type: 'proxy-subscription', id: credential.id, operation: 'reveal' } })
    const expected = failure.status === 403 ? 'forbidden' : failure.code === 'credential_storage_unavailable'
      ? 'credential_storage_unavailable' : 'credential_provider_unavailable'
    assert.equal(response.status, failure.status)
    assert.deepEqual(response.body, { error: expected })
    assert.equal(JSON.stringify(response.body).includes(marker), false)
  }
})
