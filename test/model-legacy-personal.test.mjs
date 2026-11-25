import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const project = process.env.CORDISS_PROJECT_ROOT ?? process.cwd()
const fromProject = file => import(pathToFileURL(join(project, file)).href)
const { openIdentityStore } = await fromProject('plugins/identity/src/store.js')
const { administratorPermissions } = await fromProject('src/configuration.js')
const { registerModelGateway } = await fromProject('plugins/model-services/gateway.js')

test('legacy-only personal model credentials stay usable but cannot silently issue new keys', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-legacy-personal-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(directory, { recursive: true, force: true }) })
  const password = randomBytes(24).toString('base64url')
  await identity.bootstrapAdministrator({ username: 'synthetic-admin', password, permissions: administratorPermissions })
  const admin = (await identity.login({ username: 'synthetic-admin', password })).principal
  const group = identity.createGroup(admin, { name: 'Legacy readers', permissions: ['device:read'] })
  const user = await identity.createSubject(admin, { username: 'synthetic-legacy-owner', password, kind: 'user', groupIds: [group.id] })
  const noKey = await identity.createSubject(admin, { username: 'synthetic-legacy-no-key', password, kind: 'user', groupIds: [group.id] })
  const actor = (await identity.login({ username: user.username, password })).principal
  const noKeyActor = (await identity.login({ username: noKey.username, password })).principal
  const oldToken = 'cgk_' + 'a'.repeat(43)
  const oldKey = { id: 'legacy-key', name: 'Legacy key', ownerId: user.id,
    digest: createHash('sha256').update(oldToken).digest('hex'), enabled: true, models: null,
    quotaTokens: null, usedTokens: 7, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }
  const account = userId => ({ userId, enabled: true, models: null, scopeIds: null, period: 'lifetime', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} })
  let root = { version: 1, upstreams: [{ id: 'source', name: 'Synthetic', routingKey: 'source', enabled: true,
    provider: 'openai-compatible', baseUrl: 'https://example.invalid/v1/', credential: 'synthetic-upstream',
    models: ['legacy-model', 'new-model'], capabilities: ['chat'] }], keys: [oldKey], accounts: [account(user.id), account(noKey.id)],
    legacyModelSnapshot: { source: ['legacy-model'] }, modelScopes: [], modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const draft = structuredClone(root), result = fn(draft); root = draft; return result } }
  const routes = new Map(), ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState: state,
    route: (path, options, handler) => routes.set((options.method ?? 'GET') + ' ' + path, handler), effect: () => {},
    respond: (status, body) => ({ httpStatus: status, body }) }
  registerModelGateway(ctx, { isActiveUser: id => [user.id, noKey.id].includes(id), fetcher: async () => { throw new Error('No network') } })
  const models = token => routes.get('GET v1/models')({ bearerToken: token }, {})
  assert.deepEqual((await models(oldToken)).data.map(item => item.id), ['legacy-model'])
  assert.equal(root.keys[0].id, 'legacy-key'); assert.equal(root.keys[0].usedTokens, 7)
  const list = identity.personalCredentials.list(actor)
  assert(list.credentials.some(item => item.type === 'model-api' && item.id === 'legacy-key'))
  assert.equal(list.types.find(item => item.type === 'model-api')?.canIssue, false)
  assert.equal(identity.credentialCenter.personal('model-api').canIssue({ principal: actor }), false)
  await assert.rejects(identity.personalCredentials.issue(actor, { type: 'model-api', name: 'New key' }), { status: 403 })
  const rotated = await identity.personalCredentials.manage(actor, { type: 'model-api', id: 'legacy-key', operation: 'rotate' })
  assert.equal(rotated.credential.id, 'legacy-key')
  assert.equal((await models(oldToken)).httpStatus, 401)
  assert.deepEqual((await models(rotated.token)).data.map(item => item.id), ['legacy-model'])
  const without = identity.personalCredentials.list(noKeyActor)
  assert(!without.types.some(item => item.type === 'model-api'))
  assert.equal(identity.credentialCenter.personal('model-api').canIssue({ principal: noKeyActor }), false)
  const grant = await routes.get('POST gateway/scopes')({}, { principal: admin, reauthorize: async () => true,
    input: { name: 'Explicit scope', items: [{ sourceId: 'source', model: 'legacy-model' }], userIds: [user.id], groupIds: [] } })
  assert(grant.scope)
  assert.equal(identity.credentialCenter.personal('model-api').canIssue({ principal: actor }), true)
  const fresh = await identity.personalCredentials.issue(actor, { type: 'model-api', name: 'Authorized key' })
  assert(fresh.token.startsWith('cgk_'))
  assert.deepEqual((await models(fresh.token)).data.map(item => item.id), ['legacy-model'])
  assert.equal(root.keys.find(item => item.id === 'legacy-key').usedTokens, 7)
})
