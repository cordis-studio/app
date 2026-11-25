import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' :
  value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value)

test('group removal between two resolves in one media reservation is not bypassed by cached policy', async () => {
  const quote = 'q'.repeat(43), spec = { model: 'img', operation: 't2i', prompt: 'x', parameters: {}, inputs: [] }
  let resolves = 0, upstreamCalls = 0
  let root = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
    keys: [{ id: 'key', ownerId: 'alice', name: 'key', models: null, quotaTokens: null,
      usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: false }],
    accounts: [{ userId: 'alice', enabled: true, models: null, scopeIds: [], quotaOverrides: {},
      period: 'lifetime', timeZone: 'UTC', periods: {} }],
    upstreams: [{ id: 'fish', name: 'Fish', provider: 'fish-mcp', enabled: true, models: ['img'], capabilities: ['images'],
      fishMcpConnectionId: 'conn', fishWorkspaceId: 'ws', fishMediaModels: [{ id: 'img', kind: 'image', capabilities: ['t2i'] }] }],
    modelScopes: [{ id: 'scope', groupIds: ['g'], items: [{ sourceId: 'fish', model: 'img' }] }],
    modelGroupPolicies: [{ groupId: 'g', enabled: true, priority: 1, period: 'lifetime', timeZone: 'UTC', quotaTokens: null,
      quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }],
    fishMcpAuth: { connections: [{ id: 'conn', grantId: 'grant', status: 'ready' }] },
    fishMediaQuotes: [{ hash: hash(quote), keyId: 'key', sourceId: 'fish', grantId: 'grant', model: 'img', kind: 'image',
      specHash: hash(canonical(spec)), credits: 1, pricingVersion: 'v', images: 1, videoSeconds: 0, expiresAt: Date.now() + 60000 }],
    jobs: [], records: [], oauthSessions: [], totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const central = { resolve() {
    resolves++
    return { type: 'model-api', issuer: 'model-services', id: 'key', resourceId: 'key', subjectId: 'alice',
      name: 'key', disabled: false, revokedAt: null, expiresAt: null,
      subject: { id: 'alice', kind: 'user', permissions: [], groupIds: resolves <= 2 ? ['g'] : [] } }
  }, get() { return null }, recordUsage() {} }
  const state = { read: () => structuredClone(root), update: fn => {
    const next = structuredClone(root), result = fn(next); root = next; return result
  } }
  const routes = new Map(), ctx = { credentials: central, pluginState: state,
    route: (name, _options, handler) => routes.set(name, handler), effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { isActiveUser: () => true, fetcher: async () => { upstreamCalls++; throw Error('synthetic offline') } })
  const result = await routes.get('v1/fish-mcp/media/tasks')({ bearerToken: 'synthetic' },
    { input: { model: 'img', operation: 't2i', prompt: 'x', quote_id: quote, idempotency_key: 'client-request-0001' } })
  assert.equal(result.status, 403)
  assert.equal(root.records.length, 0)
  assert.equal(upstreamCalls, 0)
})
