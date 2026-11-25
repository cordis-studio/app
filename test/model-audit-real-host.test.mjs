import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { createHost } from '../src/host.js'
import { mountServerPlugin } from '../packages/plugin-sdk/server/runtime.mjs'
import { createModelServicesPlugin } from '../plugins/model-services/backend.mjs'

test('host audits recognized model credentials on real finish and close', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-audit-host-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  const login = { username: 'model-test', password: randomBytes(24).toString('base64url') }
  await identity.bootstrapAdministrator({ ...login, permissions: ['device:read', 'plugins:develop'] })
  const principal = (await identity.login(login)).principal
  const bearer = 'cgk_' + 'x'.repeat(43)
  let root = { version: 1, upstreams: [{ id: 'provider', name: 'Provider', provider: 'openai-compatible', enabled: true,
    baseUrl: 'https://example.invalid/v1/', credential: 'synthetic-upstream', models: ['m'], capabilities: ['chat'] }],
    keys: [{ id: 'key-id', ownerId: principal.id, name: 'Key', enabled: true, models: null, quotaTokens: null,
      digest: createHash('sha256').update(bearer).digest('hex'), usedTokens: 0, reservedTokens: 0, createdAt: new Date().toISOString() }],
    records: [], jobs: [], oauthSessions: [], modelScopes: [], legacyModelSnapshot: { provider: ['m'] },
    accounts: [{ userId: principal.id, enabled: true, models: null, period: 'lifetime', quotaTokens: null, quotaImages: null,
      quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), result = fn(next); root = next; return result } }
  const host = await createHost({ pluginState: { forPlugin: () => state } })
  await host.context.use(ctx => {
    ctx.provide('platformCredentials', identity.credentialCenter)
    ctx.provide('platformAuthenticate', () => principal)
    ctx.provide('platformAuthorize', () => true)
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, options) => {
    if (new URL(input).hostname !== 'example.invalid') return originalFetch(input, options)
    return Promise.resolve(new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'))
    } }), { headers: { 'content-type': 'text/event-stream' } }))
  }
  const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
  const stop = await mountServerPlugin(host, manifest, createModelServicesPlugin({ isActiveUser: () => true }),
    { grants: ['device:read'], credentials: 1 })
  const address = await host.listen(0)
  const origin = `http://127.0.0.1:${address.port}/v1/plugins/model-services/`
  t.after(async () => { globalThis.fetch = originalFetch; await stop(); await host.close(); identity.close(); await rm(directory, { recursive: true, force: true }) })
  const center = identity.credentialCenter.forPlugin('model-services')
  const getUsage = () => center.usage('model-api', 'key-id').events
  const good = await originalFetch(origin + 'v1/models', { headers: { Authorization: 'Bearer ' + bearer } })
  assert.equal(good.status, 200); await good.json()
  assert.equal(getUsage().length, 1); assert.equal(getUsage()[0].status, 200); assert.equal(getUsage()[0].operation, 'model.serve')
  state.update(value => { value.keys[0].models = [] })
  const denied = await originalFetch(origin + 'v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + bearer,
    'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'fixture' }] }) })
  assert.equal(denied.status, 403); await denied.json()
  assert.equal(getUsage().length, 2); assert.equal(getUsage()[0].status, 403)
  const invalid = await originalFetch(origin + 'v1/models', { headers: { Authorization: 'Bearer invalid' } })
  assert.equal(invalid.status, 401); await invalid.json(); assert.equal(getUsage().length, 2)
  state.update(value => { value.keys[0].models = null })
  const cancellation = new AbortController()
  const streaming = await originalFetch(origin + 'v1/chat/completions', { method: 'POST', signal: cancellation.signal,
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'fixture' }] }) })
  assert.equal(streaming.status, 200)
  await streaming.body.getReader().read(); cancellation.abort()
  for (let attempt = 0; attempt < 100 && getUsage().length < 3; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(getUsage().length, 3); assert.equal(getUsage()[0].status, null)
  assert(!JSON.stringify(getUsage()).includes(bearer))
})
