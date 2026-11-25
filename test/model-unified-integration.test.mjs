import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { administratorPermissions } from '../src/configuration.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

test('real credential center and group policies enforce model access and shared quotas', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-unified-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(directory, { recursive: true, force: true }) })
  const password = randomBytes(24).toString('base64url')
  await identity.bootstrapAdministrator({ username: 'admin-fixture', password, permissions: administratorPermissions })
  const admin = (await identity.login({ username: 'admin-fixture', password })).principal
  const first = await identity.createGroup(admin, { name: 'Fixture A', permissions: [] })
  const second = await identity.createGroup(admin, { name: 'Fixture B', permissions: [] })
  const user = await identity.createSubject(admin, { kind: 'user', username: 'fixture-user', password, groupIds: [first.id, second.id] })
  const legacyUser = await identity.createSubject(admin, { kind: 'user', username: 'fixture-legacy', password, groupIds: [] })
  const outsider = await identity.createSubject(admin, { kind: 'user', username: 'fixture-outsider', password, groupIds: [] })
  const bot = await identity.createSubject(admin, { kind: 'service', username: 'fixture-service', groupIds: [first.id] })
  const userPrincipal = (await identity.login({ username: 'fixture-user', password })).principal
  const outsiderPrincipal = (await identity.login({ username: 'fixture-outsider', password })).principal
  assert(!userPrincipal.permissions.includes('device:read'))
  const old = 'cgk_' + 'a'.repeat(43), unbound = 'cgk_' + 'b'.repeat(43)
  const key = (id, token, ownerId) => ({ id, ownerId, name: id, enabled: true, models: null, quotaTokens: null,
    digest: createHash('sha256').update(token).digest('hex'), usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' })
  let root = { version: 1, upstreams: ['a', 'b'].map(id => ({ id, name: id, routingKey: id, provider: 'openai-compatible', enabled: true,
    baseUrl: 'https://' + id + '.example.invalid/v1/', credential: 'synthetic-upstream', models: ['shared'], capabilities: ['chat'] })),
  keys: [key('old-owned', old, legacyUser.id), key('old-unbound', unbound, null)], records: [], jobs: [], oauthSessions: [],
  modelScopes: [], accounts: [{ userId: legacyUser.id, enabled: true, models: null, scopeIds: null, period: 'monthly', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
  legacyModelSnapshot: { a: ['shared'] }, totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), result = fn(next); root = next; return result } }
  const routes = new Map(), central = identity.credentialCenter.forPlugin('model-services')
  let fetches = 0, release
  const pixaiCalls = []
  let hold = false
  const ctx = { credentials: central, pluginState: state, effect: () => {},
    route: (path, options, handler) => routes.set((options.method ?? 'GET') + ' ' + path, handler),
    respond: (status, body) => ({ httpStatus: status, body }) }
  registerModelGateway(ctx, { isActiveUser: id => id === admin.id, fetcher: async (url, options) => {
    const target = new URL(url)
    if (target.hostname === 'api.pixai.art' && target.pathname === '/v2/generation-model-version/999') {
      return Response.json({ id: '999', modelId: '888', name: 'Fixture LoRA', modelType: 'SDXL_LORA', status: 'available' })
    }
    if (target.hostname === 'api.pixai.art' && target.pathname === '/v2/image/create') {
      pixaiCalls.push(options.headers.Authorization)
      return Response.json({ id: 'fixture-task', status: 'waiting' })
    }
    fetches++
    if (hold) await new Promise(resolve => { release = resolve })
    return Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
  } })
  const manage = (method, path, input, params = {}) => routes.get(method + ' ' + path)({ url: '/' + path }, {
    principal: admin, input, params, reauthorize: async () => true, signal: new AbortController().signal,
  })
  const quota = groupId => ({ groupId, enabled: true, priority: 5, period: 'monthly', timeZone: 'UTC',
    quotaTokens: 5000, quotaImages: 1, quotaVideoSeconds: 4, quotaAudioRequests: 2, quotaToolRequests: 1 })
  assert.equal((await manage('POST', 'gateway/group-policies', quota(first.id))).policy.groupId, first.id)
  assert.equal((await manage('POST', 'gateway/group-policies', { ...quota(second.id), quotaTokens: 4500 })).policy.groupId, second.id)
  const scopeA = (await manage('POST', 'gateway/scopes', { name: 'A', items: [{ sourceId: 'a', model: 'shared' }],
    userIds: [], groupIds: [first.id] })).scope
  const scopeB = (await manage('POST', 'gateway/scopes', { name: 'B', items: [{ sourceId: 'b', model: 'shared' }],
    userIds: [], groupIds: [second.id] })).scope
  assert(scopeA && scopeB)
  // Older clients do not send groupIds; their save must retain the group grant.
  const saved = await manage('PUT', 'gateway/scopes/:id', { name: 'A updated', items: scopeA.items, userIds: [] }, { id: scopeA.id })
  assert.deepEqual(saved.scope.groupIds, [first.id])
  const provider = identity.credentialCenter.personal('model-api')
  assert(provider); assert.equal(provider.canIssue({ principal: userPrincipal, input: {} }), true)
  assert.equal(provider.canIssue({ principal: outsiderPrincipal, input: {} }), false)
  assert.throws(() => provider.issue({ principal: outsiderPrincipal, input: { name: 'No grant' } }), { status: 403 })
  assert(identity.personalCredentials.list(userPrincipal).types.some(item => item.type === 'model-api' && item.canIssue))
  const issued = await identity.personalCredentials.issue(userPrincipal, { type: 'model-api', name: 'Personal' })
  const issued2 = await identity.personalCredentials.issue(userPrincipal, { type: 'model-api', name: 'Personal 2' })
  assert(issued.token.startsWith('cgk_')); assert.equal(root.accounts.filter(account => account.userId === user.id).length, 1)
  const account = (await manage('GET', 'gateway/accounts')).accounts.find(item => item.userId === user.id)
  assert.equal(account.effectiveQuotas.quotaTokens, 4500)
  const oldEditorSave = { userId: user.id, enabled: true, models: null, period: 'monthly', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }
  assert.deepEqual((await manage('PUT', 'gateway/accounts/:id', oldEditorSave, { id: user.id })).account.quotaOverrides, {})
  assert.equal((await manage('PUT', 'gateway/accounts/:id', { ...oldEditorSave, quotaTokens: 9000 }, { id: user.id })).httpStatus, 409)
  assert.equal(root.keys.find(item => item.id === issued.credential.id).legacyDeviceReadRequired, false)
  assert.equal(root.keys.find(item => item.id === 'old-owned').legacyDeviceReadRequired, true)
  assert(root.keys.every(item => !Object.hasOwn(item, 'digest')))
  const serviceKey = await manage('POST', 'gateway/keys', { name: 'Service', ownerId: bot.id, quotaTokens: null, models: null })
  assert(serviceKey.token); assert.equal(root.accounts.filter(account => account.userId === bot.id).length, 1)
  assert.equal((await manage('POST', 'gateway/keys', { name: 'No permitted models', ownerId: bot.id,
    quotaTokens: null, models: ['other'] })).httpStatus, 403)
  const models = token => routes.get('GET v1/models')({ bearerToken: token }, {})
  const listed = await models(issued.token)
  assert(listed.data.some(item => item.id === 'cordiss:a:shared'))
  assert(listed.data.some(item => item.id === 'cordiss:b:shared'))
  const oldList = await models(unbound)
  assert(oldList.data.some(item => item.id === 'cordiss:a:shared'))
  assert(!oldList.data.some(item => item.id === 'cordiss:b:shared'))
  assert.equal((await models(old)).httpStatus, 403)
  const directAccount = { userId: outsider.id, enabled: true, models: null, period: 'monthly', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }
  assert((await manage('POST', 'gateway/accounts', directAccount)).account)
  assert((await manage('POST', 'gateway/scopes', { name: 'Direct', userIds: [outsider.id], groupIds: [],
    items: [{ sourceId: 'a', model: 'shared' }] })).scope)
  assert.equal(provider.canIssue({ principal: outsiderPrincipal }), true)
  const directKey = await identity.personalCredentials.issue(outsiderPrincipal, { type: 'model-api', name: 'Direct key' })
  assert((await models(directKey.token)).data.some(item => item.id === 'cordiss:a:shared'))
  assert(!(await models(directKey.token)).data.some(item => item.id === 'cordiss:b:shared'))
  const chat = token => routes.get('POST v1/chat/completions')({ bearerToken: token }, {
    input: { model: 'shared', messages: [{ role: 'user', content: 'test' }], max_tokens: 1 },
    signal: new AbortController().signal,
  })
  hold = true
  const pending = chat(issued.token)
  assert.equal(fetches, 1)
  const denied = await chat(issued2.token)
  assert.equal(denied.httpStatus, 429)
  release(); hold = false
  assert.deepEqual((await pending).usage, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })
  const usage = await identity.personalCredentials.usage(userPrincipal, 'model-api', issued.credential.id, {})
  assert.equal(usage.summary.totalTokens, 2)
  assert.equal(usage.events.length, 1)
  state.update(current => { current.accounts.find(item => item.userId === user.id).enabled = false })
  assert.equal((await identity.personalCredentials.usage(userPrincipal, 'model-api', issued.credential.id, {})).summary.totalTokens, 2)
  assert.equal((await chat(issued2.token)).httpStatus, 403)
  assert.equal(provider.canIssue({ principal: userPrincipal }), false)
  state.update(current => { current.accounts.find(item => item.userId === user.id).enabled = true })
  await identity.updateSubject(admin, { id: user.id, groupIds: [] })
  const afterRemoval = await chat(issued.token)
  assert.equal(afterRemoval.httpStatus, 403); assert.equal(fetches, 1)
  const prior = structuredClone(root.accounts.find(account => account.userId === user.id).periods)
  await identity.updateSubject(admin, { id: user.id, groupIds: [first.id, second.id] })
  assert.deepEqual(root.accounts.find(account => account.userId === user.id).periods, prior)
  assert.equal((await chat(issued.token)).usage.total_tokens, 2)
  const makePixai = name => manage('POST', 'gateway/upstreams', { name, provider: 'pixai', baseUrl: 'https://api.pixai.art/v2',
    credential: 'synthetic-' + name, models: ['12345'], enabled: true, capabilities: ['images'], modelCapabilities: { '12345': ['images'] } })
  const pixA = (await makePixai('pix-a')).upstream, pixB = (await makePixai('pix-b')).upstream
  const pixScope = (await manage('POST', 'gateway/scopes', { name: 'PixAI', userIds: [], groupIds: [first.id],
    items: [{ sourceId: pixA.id, model: '12345' }, { sourceId: pixB.id, model: '12345' }] })).scope
  const early = await manage('PUT', 'gateway/scopes/:id', { name: 'PixAI', userIds: [], groupIds: [first.id],
    items: [...pixScope.items, { sourceId: pixB.id, model: '999' }] }, { id: pixScope.id })
  assert.equal(early.httpStatus, 400)
  assert.equal((await manage('POST', 'gateway/upstreams/:id/lora-versions', { versionId: '999' }, { id: pixB.id })).lora.id, '999')
  assert(!root.upstreams.find(item => item.id === pixB.id).models.includes('999'))
  const pixai = () => routes.get('POST v1/pixai/image/create')({ bearerToken: issued2.token }, {
    input: { modelVersionId: '12345', prompt: 'fixture', loras: [{ modelId: '999', weight: 1 }] },
    signal: new AbortController().signal,
  })
  assert.equal((await pixai()).httpStatus, 403)
  assert.equal(pixaiCalls.length, 0)
  const granted = await manage('PUT', 'gateway/scopes/:id', { name: 'PixAI', userIds: [], groupIds: [first.id],
    items: [...pixScope.items, { sourceId: pixB.id, model: '999' }] }, { id: pixScope.id })
  assert(granted.scope)
  const generated = await pixai()
  assert.equal(generated.httpStatus, 201)
  assert.deepEqual(pixaiCalls, ['Bearer synthetic-pix-b'])
  assert.equal(root.jobs.find(job => job.kind === 'pixai_image').pixaiLoraAccess, 'scoped-v1')
  await identity.personalCredentials.manage(userPrincipal, { type: 'model-api', id: issued.credential.id, operation: 'revoke' })
  assert.equal((await models(issued.token)).httpStatus, 401)
  assert.equal((await identity.personalCredentials.usage(userPrincipal, 'model-api', issued.credential.id, {})).summary.totalTokens, 4)
  assert(!JSON.stringify(root).includes(old)); assert(!JSON.stringify(root).includes(issued.token))
})
