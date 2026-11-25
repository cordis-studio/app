import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { openPluginState } from '../src/plugin-state.js'
import { registerModelGateway } from '../plugins/model-services/gateway.js'

const catalogSize = 30000, chunks = 80, keys = 4
const directory = await mkdtemp(join(tmpdir(), 'model-revision-bench-'))
const store = await openPluginState(directory)
const baseState = () => ({ version: 1, modelCredentialsVersion: 1, pixaiLoraPolicyVersion: 1, modelCredentialPending: [],
  upstreams: [{ id: 'source', name: 'Fixture', provider: 'openai-compatible', enabled: true, baseUrl: 'https://example.invalid/v1/',
    credential: 'synthetic', models: ['main'], capabilities: ['chat'] }],
  keys: Array.from({ length: keys }, (_, i) => ({ id: `key${i}`, ownerId: 'user', name: `Key ${i}`, enabled: true,
    models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0, legacyDeviceReadRequired: false })),
  accounts: [{ userId: 'user', enabled: true, models: null, scopeIds: [], period: 'lifetime', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null, periods: {} }],
  modelScopes: [{ id: 'scope', groupIds: ['group'], items: [ { sourceId: 'source', model: 'main' },
    ...Array.from({ length: catalogSize }, (_, i) => ({ sourceId: 'source', model: `model-${i}` }))] }],
  modelGroupPolicies: [], jobs: [], records: [], oauthSessions: [],
  totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 } })
const bytes = Buffer.byteLength(JSON.stringify(baseState()))
async function run(mode) {
  let clock = 0
  const scope = store.forPlugin(mode), counters = { reads: 0, snapshots: 0, versions: 0, resolutions: 0 }
  scope.update(root => Object.assign(root, baseState()))
  const pluginState = { read() { counters.reads++; return scope.read() }, update: fn => scope.update(fn) }
  if (mode === 'versioned') {
    pluginState.revision = () => { counters.versions++; return scope.revision() }
    pluginState.readWithRevision = () => { counters.snapshots++; return scope.readWithRevision() }
  }
  const credentials = { resolve(_type, token) {
    counters.resolutions++
    if (!/^key[0-3]$/.test(token)) return null
    return { type: 'model-api', issuer: 'model-services', id: token, resourceId: token, subjectId: 'user', name: token,
      disabled: false, revokedAt: null, expiresAt: null, subject: { id: 'user', kind: 'user', permissions: [], groupIds: ['group'] } }
  }, get: () => null, recordUsage() {} }
  const routes = new Map(), controllers = [], ctx = { credentials, pluginState,
    route: (path, _options, handler) => routes.set(path, handler), effect: () => {}, respond: (status, body) => ({ status, body }) }
  registerModelGateway(ctx, { authorizationNow: () => clock, isActiveUser: () => true, fetcher: async () => new Response(new ReadableStream({
    start(controller) { controllers.push(controller) },
  }), { status: 200 }) })
  const iterators = []
  for (let i = 0; i < keys; i++) {
    const response = await routes.get('v1/chat/completions')({ bearerToken: `key${i}` }, {
      input: { model: 'main', messages: [{ role: 'user', content: 'fixture' }], max_tokens: 1, stream: true },
      signal: new AbortController().signal })
    if (response.status !== 200) throw new Error(JSON.stringify(response))
    iterators.push(response.body[Symbol.asyncIterator]())
  }
  const emit = async i => {
    controllers[i].enqueue(new TextEncoder().encode('data: ok\n\n'))
    if ((await iterators[i].next()).done) throw new Error('unexpected end')
  }
  for (let i = 0; i < keys; i++) await emit(i)
  const before = { ...counters }, start = performance.now()
  for (let i = 0; i < chunks; i++) { clock += 20; await emit(i % keys) }
  const elapsedMs = performance.now() - start
  const delta = Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, value - before[key]]))
  for (let i = 0; i < keys; i++) { controllers[i].close(); await iterators[i].next() }
  return { mode, catalogItems: catalogSize, stateBytes: bytes, chunks, keys, elapsedMs: Math.round(elapsedMs * 10) / 10,
    fullReads: delta.reads, snapshotReads: delta.snapshots, revisionChecks: delta.versions, credentialResolves: delta.resolutions }
}
try {
  console.log(JSON.stringify(await run('legacy')))
  console.log(JSON.stringify(await run('versioned')))
} finally { store.close(); await rm(directory, { recursive: true, force: true }) }
