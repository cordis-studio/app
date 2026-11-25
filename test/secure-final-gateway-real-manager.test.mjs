import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { request } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'
import { createManagedProxy } from '../plugins/model-services/managed-proxy.js'
import { createManagedOAuthRelay } from '../plugins/model-services/managed-oauth-relay.js'

const token = 'cgk_' + 'x'.repeat(43)
function callback(ticket) {
  const u = new URL(ticket.redirectUri)
  return new Promise((resolve, reject) => {
    const q = request({ hostname: '127.0.0.1', port: u.port, path: `${u.pathname}?state=synthetic-state&code=synthetic-code`, headers: { host: u.host }, agent: false },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    q.on('error', reject); q.end()
  })
}
test('real manager and gateway gate quota, proxy OAuth and preserve Key limits', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-real-manager-gateway-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity.sqlite') })
  const managerDir = join(dir, 'model-services', 'cli-proxy')
  await mkdir(join(managerDir, 'auth'), { recursive: true, mode: 0o700 })
  const binary = Buffer.alloc(32); binary.writeUInt32LE(0xfeedfacf, 0); binary.writeUInt32LE(0x0100000c, 4)
  const platformKey = 'darwin-arm64', binaryDigest = createHash('sha256').update(binary).digest('hex')
  await writeFile(join(managerDir, 'cli-proxy-api-8.0.67-' + platformKey), binary, { mode: 0o700 })
  await writeFile(join(managerDir, 'config.yaml'), 'server:\n  host: 127.0.0.1\n  port: 12345\nmanagement:\n  secret-key: synthetic-management\naccess:\n  api-keys: [synthetic-api]\noauth:\n  auth-dir: ./auth\nplugins:\n  dir: ./plugins\n', { mode: 0o600 })
  let root = { version: 1, managedProxy: { version: '8.0.67', binaryDigest, binaryPlatform: platformKey, sourceId: 'source', port: 12345,
    enabled: true, apiKey: 'synthetic-api', managementKey: 'synthetic-management' },
  upstreams: [{ id: 'source', name: 'source', provider: 'cli-proxy', managed: true, enabled: true, models: ['m', 'excluded'],
    capabilities: ['chat'], baseUrl: 'http://127.0.0.1:12345/v1/', managementUrl: 'http://127.0.0.1:12345/v8/management/',
    credential: 'synthetic-api', managementCredential: 'synthetic-management' }],
  keys: [{ id: 'old', ownerId: null, name: 'old', enabled: true, models: ['m'], quotaTokens: 10000,
    digest: createHash('sha256').update(token).digest('hex'), usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
  records: [], jobs: [], oauthSessions: [], modelScopes: [], accounts: [], legacyModelSnapshot: { source: ['m', 'excluded'] },
  totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  const state = { read: () => structuredClone(root), update: fn => { const draft = structuredClone(root), result = fn(draft); root = draft; return result } }
  const relayImpl = createManagedOAuthRelay({ callbackSpecs: { codex: { host: 'localhost', port: 0, path: '/auth/callback' } } })
  let ticket, manager, generic = 0, oauthBodies = [], completed = false
  const relay = { ...relayImpl, async reserve(provider, meta) { ticket = await relayImpl.reserve(provider, meta); return ticket } }
  const child = new EventEmitter(); child.exitCode = null; child.signalCode = null; child.pid = 987654
  child.stdin = new EventEmitter(); child.stdin.end = () => {}
  child.kill = signal => { child.signalCode = signal; queueMicrotask(() => child.emit('exit', null, signal)); return true }
  const factory = options => (manager = createManagedProxy({ ...options, platformKey,
    identityFactory: async () => ({ certificate: 'synthetic', certificatePath: '/fixture/cert', privateKeyPath: '/fixture/key',
      removePrivateKey: async () => {}, dispose: async () => {} }),
    spawnProcess: () => child, transportFactory: () => ({ close() {}, async fetch(input, init) {
      const req = new Request(input, init), url = new URL(req.url)
      if (url.pathname === '/v8/management/credentials') return Response.json({})
      if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'm' }] })
      if (url.pathname === '/v1/chat/completions') return Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      if (url.pathname === '/v8/management/oauth/auth-url') {
        assert.equal(url.searchParams.get('is_webui'), 'false')
        const auth = new URL('https://example.invalid/authorize'); auth.searchParams.set('state', 'synthetic-state'); auth.searchParams.set('redirect_uri', ticket.redirectUri)
        return Response.json({ url: auth.href, state: 'synthetic-state' })
      }
      if (url.pathname === '/v8/management/oauth/callback') { oauthBodies.push(await req.json()); completed = true; return Response.json({ status: 'ok' }) }
      if (url.pathname === '/v8/management/oauth/status') return Response.json({ status: completed ? 'ok' : 'wait' })
      throw new Error('unexpected synthetic transport path')
    } }) }))
  const routes = new Map(), ctx = { credentials: identity.credentialCenter.forPlugin('model-services'), pluginState: state,
    effect: () => {}, route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler), respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { dataDirectory: dir, managedProxyFactory: factory, managedOAuthRelayFactory: () => relay,
    fetcher: async () => { generic++; throw new Error('unexpected ordinary fetch') } })
  t.after(async () => { relay.close(); await manager.close(); identity.close(); await rm(dir, { recursive: true, force: true }) })
  const principal = { id: 'owner', kind: 'user', credential: { kind: 'session' }, permissions: ['plugins:develop'] }
  const call = (method, path, request = {}, context = {}) => routes.get(`${method} ${path}`)(request, { input: {}, principal, params: { id: 'source' },
    reauthorize: async () => true, signal: AbortSignal.timeout(3000), ...context })
  const chat = model => call('POST', 'v1/chat/completions', { bearerToken: token }, { input: { model, messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1 } })
  await call('GET', 'v1/models', { bearerToken: token })
  const before = structuredClone(root)
  assert.equal((await chat('m')).status, 503); assert.deepEqual(root, before)
  await manager.restore()
  assert.equal(root.upstreams[0].baseUrl, 'https://127.0.0.1:12345/v1/')
  assert.equal((await chat('m')).usage.total_tokens, 2)
  assert.equal((await chat('excluded')).status, 403); assert.deepEqual(root.keys[0].models, ['m'])
  const started = await call('POST', 'gateway/subscriptions/:id/start', {}, { input: { provider: 'codex', mode: 'automatic' } })
  assert(started.id, JSON.stringify(started)); assert.equal(await callback(ticket), 200); assert.deepEqual(oauthBodies, [])
  const polled = await call('GET', 'gateway/subscriptions/:id/status/:session', {}, { params: { id: 'source', session: started.id } })
  assert.equal(polled.status, 'ok'); assert.deepEqual(oauthBodies, [{ provider: 'codex', state: 'synthetic-state', code: 'synthetic-code' }])
  assert.equal(generic, 0)
})
