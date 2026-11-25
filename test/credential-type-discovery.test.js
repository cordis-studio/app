import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import identity, { openIdentityStore } from '../plugins/identity/src/index.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'
import { createHost, httpResponse } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const identityPath = '/v1/plugins/identity/'
const legacyId = 'legacy-model-discovery-fixture'
// This is a digest-only legacy fixture. No corresponding bearer is generated.
const legacyDigest = 'a'.repeat(64)
const modelType = { type: 'model-api', issuer: 'model-services', canIssue: true,
  actions: ['rotate', 'disable', 'enable', 'revoke'], available: true }

async function seedIdentity(databasePath, password) {
  const store = openIdentityStore({ databasePath })
  try {
    const login = { username: 'discovery-admin', password }
    await store.bootstrapAdministrator(login)
    const { principal: administrator } = await store.login(login)
    const group = store.createGroup(administrator, { name: 'Synthetic model readers', permissions: [] })
    const create = (username, groupIds) => store.createSubject(administrator, { username, password, kind: 'user', groupIds })
    const eligible = await create('discovery-eligible', [group.id])
    const legacyOwner = await create('discovery-legacy', [group.id])
    const outsider = await create('discovery-outsider', [])
    return { group, eligible, legacyOwner, outsider }
  } finally { store.close() }
}

function seedModel(state, { group, legacyOwner }) {
  state.update(root => Object.assign(root, {
    version: 1,
    upstreams: [{ id: 'discovery-source', name: 'Synthetic upstream', routingKey: 'discovery-source',
      baseUrl: 'https://model-fixture.invalid/v1/', provider: 'openai-compatible', models: ['fixture-model'],
      capabilities: ['chat'], enabled: true }],
    modelScopes: [{ id: 'fixture-scope', name: 'Synthetic group scope', groupIds: [group.id],
      items: [{ sourceId: 'discovery-source', model: 'fixture-model' }] }],
    modelGroupPolicies: [{ groupId: group.id, enabled: true, priority: 5, period: 'lifetime', timeZone: 'UTC',
      quotaTokens: 500, quotaImages: 1, quotaVideoSeconds: 5, quotaAudioRequests: 2, quotaToolRequests: 2 }],
    accounts: [{ userId: legacyOwner.id, enabled: true, models: null, scopeIds: [], period: 'lifetime',
      timeZone: 'UTC', quotaOverrides: {}, periods: {} }],
    keys: [{ id: legacyId, ownerId: legacyOwner.id, name: 'Synthetic legacy', digest: legacyDigest, enabled: true,
      models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
    records: [], totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }))
}

test('v11 credential discovery reflects model eligibility and retains the owner’s legacy row while unavailable',
  { timeout: 15_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cordiss-type-discovery-'))
    const databasePath = join(directory, 'identity.sqlite')
    const password = randomBytes(24).toString('base64url')
    let state, host
    t.after(async () => {
      try { await host?.close() } finally {
        state?.close()
        await rm(directory, { recursive: true, force: true })
      }
    })
    const fixture = await seedIdentity(databasePath, password)
    const metadata = new DatabaseSync(databasePath, { readOnly: true })
    try { assert.equal(metadata.prepare('PRAGMA user_version').get().user_version, 12) }
    finally { metadata.close() }

    state = await openPluginState(directory)
    const model = state.forPlugin('model-services')
    seedModel(model, fixture)
    host = await createHost({ pluginState: state })
    const { port } = await host.listen(0)
    const origin = `http://127.0.0.1:${port}`
    host.installActionRoutes({ browserOrigin: origin })
    await host.mountPlugin('identity', identity, { origin, databasePath, respond: httpResponse,
      resolveRequestOrigin: host.resolveRequestOrigin })

    function request(path, options) {
      return fetch(origin + identityPath + path, { signal: AbortSignal.timeout(4000), redirect: 'error', ...options })
    }
    async function signIn({ username, id }) {
      const response = await request('login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }) })
      assert.equal(response.status, 200)
      const { principal } = await response.json()
      assert.equal(principal.id, id)
      assert.equal(principal.permissions.includes('device:read'), false)
      assert.equal(principal.permissions.includes('identity:keys:self'), false)
      return response.headers.get('set-cookie').split(';', 1)[0]
    }
    async function discover(cookie) {
      const response = await request('me/credentials', { headers: { Cookie: cookie } })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const text = await response.text()
      assert.equal(text.includes(legacyDigest), false)
      return JSON.parse(text)
    }
    const eligibleCookie = await signIn(fixture.eligible)
    const ownerCookie = await signIn(fixture.legacyOwner)
    const outsiderCookie = await signIn(fixture.outsider)
    assert.deepEqual(await discover(eligibleCookie), { types: [], credentials: [] })

    const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
    const mountModel = () => mountServerPlugin(host, manifest, {
      id: 'model-services',
      setup(ctx) {
        registerModelGateway(ctx, { isActiveUser: () => false, fetcher: () => assert.fail('Discovery must not call an upstream') })
      },
    }, { credentials: 1, grants: ['device:read'] })
    const stopModel = await mountModel()
    assert.deepEqual(await discover(eligibleCookie), { types: [modelType], credentials: [] })
    assert.deepEqual(await discover(outsiderCookie), { types: [], credentials: [] })

    const enabled = await discover(ownerCookie)
    assert.deepEqual(enabled.types, [modelType])
    assert.deepEqual(enabled.credentials.map(({ id, type, issuer, subjectId }) => ({ id, type, issuer, subjectId })),
      [{ id: legacyId, type: 'model-api', issuer: 'model-services', subjectId: fixture.legacyOwner.id }])
    assert.ok(enabled.credentials.every(row => !Object.hasOwn(row, 'digest') && !Object.hasOwn(row, 'token')))

    model.update(root => { root.accounts.find(account => account.userId === fixture.legacyOwner.id).enabled = false })
    assert.deepEqual(await discover(ownerCookie), { types: [{ ...modelType, canIssue: false }], credentials: enabled.credentials })
    assert.deepEqual(await discover(eligibleCookie), { types: [modelType], credentials: [] })

    await stopModel()
    assert.deepEqual(await discover(eligibleCookie), { types: [], credentials: [] })
    assert.deepEqual(await discover(ownerCookie), {
      types: [{ ...modelType, canIssue: false, actions: [], available: false }], credentials: enabled.credentials,
    })
  })
