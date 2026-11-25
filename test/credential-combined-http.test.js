import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import identity, { openIdentityStore } from '../plugins/identity/src/index.js'
import { restoreLegacyPlatformKeys } from '../plugins/identity/test/fixtures/legacy-platform-db.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'
import { registerProxySubscriptions } from '../plugins/proxy-services/subscriptions.js'
import { createHost, httpResponse } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const identityPath = '/v1/plugins/identity/'
const modelPath = '/v1/plugins/model-services/v1/'
const proxyPath = '/v1/plugins/proxy-services/subscription/'
const password = 'synthetic credential fixture password'
const sha = value => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')

async function manifest(id) {
  return JSON.parse(await readFile(new URL(`../plugins/${id}/cordiss.plugin.json`, import.meta.url), 'utf8'))
}

async function seedIdentity(databasePath) {
  const store = openIdentityStore({ databasePath })
  let owner
  let platformKey
  try {
    const permissions = ['device:read', 'plugins:develop', 'fixture:read']
    await store.bootstrapAdministrator({ username: 'fixture-admin', password, permissions })
    const { principal: admin } = await store.login({ username: 'fixture-admin', password })
    const group = store.createGroup(admin, { name: 'Fixture readers', permissions: [
      'device:read', 'fixture:read', 'identity:keys:self',
    ] })
    owner = await store.createSubject(admin, { kind: 'user', username: 'fixture-owner', password, groupIds: [group.id] })
    const { principal } = await store.login({ username: owner.username, password })
    platformKey = store.createKey(principal, { name: 'Fixture platform', permissions: ['fixture:read'] }, { selfOnly: true })
  } finally {
    store.close()
  }
  const legacy = new DatabaseSync(databasePath)
  try {
    restoreLegacyPlatformKeys(legacy)
    legacy.exec('ALTER TABLE sessions DROP COLUMN origin; PRAGMA user_version = 10')
  } finally {
    legacy.close()
  }
  return { owner, platformKey }
}

function seedResourceState(state, ownerId) {
  const modelKey = { id: randomUUID(), token: 'cgk_' + secret() }
  const model = 'fixture-model'
  const source = { id: 'fixture-source', name: 'Fixture upstream', baseUrl: 'http://127.0.0.1:1/v1/',
    provider: 'openai-compatible', models: [model], enabled: true, capabilities: ['chat'] }
  state.forPlugin('model-services').update(root => Object.assign(root, {
    version: 1, upstreams: [source], records: [], totals: { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 },
    keys: [{ id: modelKey.id, digest: sha(modelKey.token), name: 'Fixture model', quotaTokens: null,
      ownerId, models: [model], usedTokens: 0, reservedTokens: 0, createdAt: new Date().toISOString(), enabled: true }],
    accounts: [{ userId: ownerId, enabled: true, models: null, period: 'lifetime', timeZone: 'UTC', scopeIds: ['fixture-scope'],
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    modelScopes: [{ id: 'fixture-scope', name: 'Fixture scope', items: [{ sourceId: source.id, model }] }],
  }))
  const proxy = { id: 'g-' + 'a'.repeat(24), token: 'p-' + secret(), password: secret() }
  const nodeId = 'n-' + 'b'.repeat(32)
  state.forPlugin('proxy-services').update(root => {
    root.proxySubscriptions = {
      sources: [{ id: 's-' + 'c'.repeat(24), label: 'Fixture source', kind: 'inline', nodes: [
        { id: nodeId, label: 'Fixture node', type: 'http', proxy: { type: 'http', server: 'fixture.invalid', port: 8080 } },
      ] }],
      grants: [{ ...proxy, accountId: ownerId, label: 'Fixture proxy', routeSeed: secret(), nodeIds: [nodeId] }],
      imported: [],
    }
  })
  return { modelKey, proxy, nodeId, model }
}

test('one loopback host routes migrated platform, model and proxy credentials to their own audiences', { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-combined-credentials-'))
  let state
  let host
  t.after(async () => {
    try { await host?.close() } finally {
      state?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
  const databasePath = join(directory, 'identity.sqlite')
  const { owner, platformKey } = await seedIdentity(databasePath)
  state = await openPluginState(directory)
  const { modelKey, proxy, nodeId, model } = seedResourceState(state, owner.id)

  host = await createHost({ pluginState: state, allowLoopbackSecureContext: true })
  const { port } = await host.listen(0)
  const origin = `http://127.0.0.1:${port}`
  host.installActionRoutes({ browserOrigin: origin })
  await host.mountPlugin('identity', identity, { origin, databasePath, respond: httpResponse,
    resolveRequestOrigin: host.resolveRequestOrigin })
  await host.mountPlugin('fixture-service', {
    inject: ['platformRoutes'],
    apply(ctx) { ctx.platformRoutes.register('sample', { permission: 'fixture:read' }, () => ({ ok: true })) },
  })

  let upstreamCalls = 0
  const fetcher = async url => {
    if (new URL(url).pathname.endsWith('/models')) return Response.json({ data: [] })
    if (url.href !== 'http://127.0.0.1:1/v1/chat/completions') throw new Error('Unexpected fixture upstream route')
    upstreamCalls++
    return Response.json({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })
  }
  await mountServerPlugin(host, await manifest('model-services'), {
    id: 'model-services',
    setup(ctx) { registerModelGateway(ctx, { fetcher, isActiveUser: id => id === owner.id }) },
  }, { grants: ['device:read'], credentials: 1 })

  let proxyReady = true
  let proxyRuntime
  const gateway = {
    ready: () => proxyReady,
    describe: ({ label, username, password }) => ({ name: label, type: 'http', server: '127.0.0.1', port: 1, username, password }),
  }
  await mountServerPlugin(host, await manifest('proxy-services'), {
    id: 'proxy-services', actions: true,
    async setup(ctx) {
      proxyRuntime = await registerProxySubscriptions(ctx, {
        gateway, publicOrigin: origin, canAssign: principal => principal.kind === 'user',
        fetcher: async () => { throw new Error('Unexpected fixture subscription fetch') },
      })
    },
  }, { grants: ['device:read', 'plugins:develop'], credentials: 1 })

  function request(path, { cookie, token, input, headers } = {}) {
    return fetch(origin + path, {
      method: input === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { ...(cookie && { Cookie: cookie }), ...(token && { Authorization: 'Bearer ' + token }),
        ...(input !== undefined && { Origin: origin, 'Content-Type': 'application/json' }), ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    })
  }
  async function json(path, options, expected = 200) {
    const response = await request(path, options)
    assert.equal(response.status, expected, path.split('?')[0].startsWith(proxyPath) ? 'subscription download' : path.split('?')[0])
    return response.json()
  }
  async function login(username) {
    const response = await request(identityPath + 'login', { input: { username, password } })
    assert.equal(response.status, 200)
    await response.json()
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const ownerCookie = await login(owner.username)
  const adminCookie = await login('fixture-admin')
  const platformEndpoint = '/v1/plugins/fixture-service/sample'
  const profileEndpoint = proxyPath + proxy.token
  const platformId = platformKey.key.id

  assert.deepEqual(await json(platformEndpoint + '?private=fixture-query', { token: platformKey.token }), { ok: true })
  assert.equal((await json(modelPath + 'models', { token: modelKey.token })).data[0].id, model)
  const chat = { model, messages: [{ role: 'user', content: 'fixture-message' }], max_tokens: 20 }
  assert.equal((await json(modelPath + 'chat/completions', { token: modelKey.token, input: chat })).usage.total_tokens, 7)
  await json(modelPath + 'chat/completions', { token: modelKey.token, input: { ...chat, model: 'outside-scope' } }, 403)
  assert.equal(upstreamCalls, 1)
  const profile = await json(profileEndpoint, { headers: { Accept: 'application/yaml' } })
  assert.equal(profile.proxies.length, 1)
  assert.ok(profile.proxies[0].password === proxy.password)
  assert.deepEqual(proxyRuntime.authorize(profile.proxies[0].username, proxy.password)?.routes, [nodeId])
  proxyReady = false
  const unavailable = await request(profileEndpoint)
  assert.equal(unavailable.status, 503)
  await unavailable.arrayBuffer()
  proxyReady = true

  for (const token of [modelKey.token, proxy.token, proxy.password]) await json(platformEndpoint, { token }, 401)
  for (const token of [platformKey.token, proxy.token, proxy.password]) await json(modelPath + 'models', { token }, 401)
  for (const token of [platformKey.token, modelKey.token, proxy.password]) {
    const outside = await request(proxyPath + token)
    assert.equal(outside.status, 404)
    await outside.arrayBuffer()
  }
  assert.equal(proxyRuntime.authorize(profile.proxies[0].username, proxy.token), null)

  const center = host.context.get('platformCredentials', false)
  const modelScope = center.forPlugin('model-services')
  const proxyScope = center.forPlugin('proxy-services')
  const auditStatuses = (scope, type, id) => scope.usage(type, id).events.map(row => row.status).sort((a, b) => a - b)
  assert.deepEqual(auditStatuses(modelScope, 'model-api', modelKey.id), [200, 200, 403])
  assert.deepEqual(auditStatuses(proxyScope, 'proxy-subscription', proxy.id), [200, 503])
  const list = await json(identityPath + 'me/credentials', { cookie: ownerCookie })
  assert.deepEqual(list.credentials.map(key => key.type).sort(), ['model-api', 'platform-api', 'proxy-subscription'])
  const outsider = await json(identityPath + 'me/credentials', { cookie: adminCookie })
  assert.deepEqual(outsider.credentials, [])
  const credentialPath = `${identityPath}me/credentials/`
  for (const [type, id] of [['platform-api', platformId], ['model-api', modelKey.id], ['proxy-subscription', proxy.id]]) {
    const path = `${credentialPath}${type}/${id}/usage`
    const usage = await json(path, { cookie: ownerCookie })
    assert.equal(usage.credential.id, id)
    assert.ok(![platformKey.token, modelKey.token, proxy.token, proxy.password, 'fixture-message', 'fixture-query']
      .some(value => JSON.stringify(usage).includes(value)))
    await json(path, { cookie: adminCookie }, 404)
  }
  let platformAudit
  for (let attempt = 0; attempt < 10; attempt++) {
    await setImmediate()
    platformAudit = await json(`${credentialPath}platform-api/${platformId}/usage`, { cookie: ownerCookie })
    if (platformAudit.events.length) break
  }
  assert.ok(platformAudit.events.some(event => event.status === 200 && event.route === platformEndpoint))

  const manage = identityPath + 'me/credentials/manage'
  await json(manage, { cookie: ownerCookie, input: { type: 'platform-api', id: platformId, operation: 'revoke' } })
  await json(manage, { cookie: ownerCookie, input: { type: 'model-api', id: modelKey.id, operation: 'revoke' } })
  await json('/v1/actions/proxy-services.share-revoke', { cookie: adminCookie, input: { input: { id: proxy.id } } })
  await json(platformEndpoint, { token: platformKey.token }, 401)
  await json(modelPath + 'models', { token: modelKey.token }, 401)
  const revoked = await request(profileEndpoint)
  assert.equal(revoked.status, 404)
  await revoked.arrayBuffer()
  assert.equal(proxyRuntime.authorize(profile.proxies[0].username, proxy.password), null)
})
