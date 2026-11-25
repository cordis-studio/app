import assert from 'node:assert/strict'
import test from 'node:test'
import { installPlatformInboxRoutes } from '../src/platform-inbox-routes.js'
import { installUserPreferenceRoutes } from '../src/user-preferences.js'
import { installDashboardRoutes } from '../src/platform-dashboard.js'
import { installPlatformHealthRoutes } from '../src/platform-health-routes.js'

const http = 'http://192.0.2.10:3000'
const https = 'https://fixture.example:3443'
const principal = { id: 'fixture-user', kind: 'user', credential: { kind: 'session' },
  permissions: ['identity:subjects:manage', 'plugins:develop', 'dashboard:manage'] }

function fixture() {
  const routes = new Map()
  const root = {}
  let current = principal, allow = true, mutations = 0, releases = 0
  const host = {
    context: { get: () => async () => current },
    registerSystemRoute(path, options, handler) {
      routes.set(`${options.method ?? 'GET'} ${path}`, handler)
      return () => routes.delete(`${options.method ?? 'GET'} ${path}`)
    },
  }
  const inbox = { list: () => ({ messages: [] }), markRead: () => { mutations++; return true } }
  const preferences = { read: () => ({ theme: 'blue' }), update: () => { mutations++; return { theme: 'blue' } } }
  const state = { read: () => root, update: callback => { mutations++; callback(root) } }
  const health = { status: () => ({ ok: true }), settings: () => ({ ok: true }), update: () => { mutations++; return { ok: true } } }
  installPlatformInboxRoutes(host, inbox, http)
  installUserPreferenceRoutes(host, preferences, http)
  installDashboardRoutes(host, state, http, () => ({ principal: current, release() { releases++ } }))
  installPlatformHealthRoutes(host, health, http)
  return {
    mutations: () => mutations, releases: () => releases, setCurrent(value) { current = value }, setAllow(value) { allow = value },
    async invoke(path, { method = 'POST', trustedOrigin = http, origins = [trustedOrigin], body, who = principal, headers = {} } = {}) {
      const request = { headers: { ...headers, ...(origins.length && { origin: origins[0] }) },
        headersDistinct: origins.length ? { origin: origins } : {} }
      const handler = routes.get(`${method} ${path}`)
      assert.ok(handler, `Missing route ${method} ${path}`)
      const result = await handler(request, { principal: who, input: body, trustedOrigin, reauthorize: async () => allow })
      return result?.status ?? 200
    },
  }
}

test('system writes require the single origin of the validated target on both listeners', async () => {
  const f = fixture()
  const routes = [
    ['/v1/system/inbox/read', { id: 'fixture-message' }],
    ['/v1/system/preferences', { subjectId: principal.id, patch: { theme: 'blue' } }],
    ['/v1/system/dashboard/layout', { layout: null }],
    ['/v1/system/health/config', { value: {}, revision: 1 }],
  ]
  for (const [path, body] of routes) {
    for (const target of [http, https]) {
      const other = target === http ? https : http
      assert.equal(await f.invoke(path, { trustedOrigin: target, origins: [target], body }), 200, `${path} ${target}`)
      const before = f.mutations()
      for (const values of [[other], [target, other], [], [target, target]]) {
        assert.equal(await f.invoke(path, { trustedOrigin: target, origins: values, body,
          headers: { host: 'fixture.example:3443', 'x-forwarded-host': 'fixture.example:3443', 'x-forwarded-proto': 'https' } }), 403)
      }
      assert.equal(await f.invoke(path, { trustedOrigin: null, origins: [target], body }), 403)
      assert.equal(f.mutations(), before, `${path} rejected requests must not mutate state`)
    }
  }
  assert.ok(f.releases() > 0, 'Dashboard releases its session lease')
})

test('system reads retain origin-less access and identity/reauthorization checks', async () => {
  const f = fixture()
  for (const path of ['/v1/system/inbox', '/v1/system/preferences', '/v1/system/dashboard/layout', '/v1/system/health']) {
    for (const target of [http, https]) assert.equal(await f.invoke(path, { method: 'GET', trustedOrigin: target, origins: [] }), 200)
    assert.equal(await f.invoke(path, { method: 'GET', who: { ...principal, credential: { kind: 'api-key' } }, origins: [] }), 403)
  }
  assert.equal(await f.invoke('/v1/system/preferences', { body: { subjectId: 'another-user', patch: {} } }), 403)
  f.setCurrent({ ...principal, permissions: [] })
  assert.equal(await f.invoke('/v1/system/dashboard/layout', { body: { layout: null } }), 403)
  f.setCurrent(principal)
  f.setAllow(false)
  assert.equal(await f.invoke('/v1/system/health/config', { body: { value: {}, revision: 1 } }), 403)
})
