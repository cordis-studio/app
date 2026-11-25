import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

test('upstream usage is tied to actual routing and never guessed from a model name', async () => {
  const token = 'cgk_' + 'a'.repeat(43)
  let root = { version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [], upstreams: ['a', 'b'].map(id => ({ id, name: id, provider: 'openai-compatible',
    baseUrl: 'https://' + id + '.example/v1/', credential: 'fixture-secret-' + id,
    models: ['shared'], enabled: true, capabilities: ['chat', 'responses'] })),
  legacyModelSnapshot: { a: ['shared'], b: ['shared'] },
  keys: [{ id: 'key', ownerId: null, enabled: true,
    quotaTokens: null, usedTokens: 0, reservedTokens: 0, models: null }], accounts: [], records: [], jobs: [], oauthSessions: [],
  totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const routes = new Map()
  const ctx = { credentials: { resolve: (_type, raw) => raw !== token ? null : ({ type: 'model-api', issuer: 'model-services', id: 'key', resourceId: 'key', subjectId: null, subject: null, name: 'Fixture', disabled: false, revokedAt: null, expiresAt: null }) }, route: (path, _options, handler) => routes.set(path, handler), effect: () => {},
    respond: (status, body) => ({ status, body }),
    pluginState: { read: () => structuredClone(root), update: fn => {
      const next = structuredClone(root), result = fn(next); root = next; return result
    } } }
  const calls = []
  registerModelGateway(ctx, { fetcher: async url => {
    calls.push(new URL(url).hostname)
    return Response.json({ output: [], choices: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } })
  } })
  const context = { input: { model: 'shared', messages: [{ role: 'user', content: 'hello' }] }, signal: AbortSignal.timeout(5000) }
  await routes.get('v1/chat/completions')({ bearerToken: token }, context)
  await routes.get('v1/responses')({ bearerToken: token }, { ...context, input: { model: 'shared', input: 'hello' } })
  assert.deepEqual(calls, ['a.example', 'a.example'])
  root.records.push({ id: 'old-job', model: 'shared', keyId: 'key', status: 'completed', reservedTokens: 0 })
  root.records.push({ id: 'old-unlinked', model: 'shared', keyId: 'key', status: 'completed', reservedTokens: 0 })
  root.jobs.push({ id: 'legacy-task', recordId: 'old-job', sourceId: 'b' })
  const principal = { id: 'admin', kind: 'user', credential: { kind: 'session' }, permissions: ['device:read', 'plugins:develop'] }
  const usage = (id, query = '') => routes.get('gateway/upstreams/:id/usage')({ url: '/usage' + query }, { principal, params: { id } })
  const first = await usage('a'), second = await usage('b')
  assert.equal(first.records.length, 2); assert.deepEqual(second.records.map(row => row.id), ['old-job'])
  assert.equal(first.hasUnattributedHistory, true); assert.equal(second.hasUnattributedHistory, true)
  const pageOne = await usage('a', '?limit=1')
  assert.equal(pageOne.records.length, 1); assert.equal(pageOne.hasMore, true)
  const pageTwo = await usage('a', '?limit=1&before=' + encodeURIComponent(pageOne.nextCursor))
  assert.equal(pageTwo.records.length, 1); assert.notEqual(pageOne.records[0].id, pageTwo.records[0].id); assert.equal(pageTwo.hasMore, false)
  assert.equal((await usage('a', '?before=not-found')).status, 400)
  assert(!JSON.stringify({ first, second }).includes('fixture-secret'))
  const forbidden = await routes.get('gateway/upstreams/:id/usage')({}, { principal: { ...principal, permissions: [] }, params: { id: 'a' } })
  assert.equal(forbidden.status, 403)
  const missing = await usage('missing'); assert.equal(missing.status, 404)
})
