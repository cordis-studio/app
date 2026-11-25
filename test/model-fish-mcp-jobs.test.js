import assert from 'node:assert/strict'
import test from 'node:test'
import { parseFishSpeech, registerFishMcp } from '../plugins/model-services/fish-mcp-jobs.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
function fixture(openClient, fetchAudio = async () => Buffer.from('ID3test')) {
  let state = {
    upstreams: [{ id: 'source', provider: 'fish-mcp', enabled: true, models: ['fish-mcp-tts'],
      fishMcpConnectionId: 'connection', capabilities: ['audio'] }],
    fishMcpAuth: { connections: [{ id: 'connection', grantId: 'grant-one', status: 'ready' }] },
    jobs: [], records: [], accounts: [{ userId: 'user', enabled: true, models: null, periods: { lifetime: {
      audioRequests: 0, reservedAudioRequests: 0 } } }],
    keys: [{ id: 'key', ownerId: 'user', enabled: true, models: null }], totals: { requests: 0 },
  }
  const routes = new Map(), active = new AbortController()
  const read = () => structuredClone(state)
  const update = fn => { const next = structuredClone(state), result = fn(next); state = next; return structuredClone(result) }
  const requireKey = (root, token) => {
    if (token !== 'user-token') fail(401, 'invalid_api_key')
    const key = root.keys[0]
    if (!key.enabled || !root.accounts[0].enabled) fail(403, 'account_disabled')
    return key
  }
  const sourceSupports = (source, model) => source.enabled && source.models.includes(model)
  const h = {
    read, update, fail, active, sourceSupports, requireKey, sourceAllowed: () => true,
    resolveModel: (_root, model) => ({ model }), routingKey: source => source.id,
    isActiveUser: () => true, maxRequestBytes: 4096,
    send: (status, body, headers) => ({ status, body, headers }),
    errorPayload: code => ({ error: { code } }),
    publicError: error => ({ status: error.status ?? 502, body: { error: { code: error.code ?? 'upstream_unavailable' } } }),
    modelAllowed: (root, key, model) => !key.models || key.models.includes(model),
    fishMcpAuth: { token: async () => 'private-fish-token' },
    openFishClient: openClient, fetchFishAudio: fetchAudio,
    reserveRequest(root, token, options) {
      const key = requireKey(root, token), source = root.upstreams[0]
      options.prepareSource(source, root, key)
      const totals = root.accounts[0].periods.lifetime
      if (totals.audioRequests + totals.reservedAudioRequests >= 1) fail(429, 'quota_exceeded')
      totals.reservedAudioRequests++
      const row = { id: 'record-' + (root.records.length + 1), status: 'pending', ownerId: key.ownerId, accountPeriod: 'lifetime',
        reservedAudioRequests: 1, jobReserved: true }
      root.records.push(row)
      return { source, upstreamModel: options.model, keyId: key.id, ownerId: key.ownerId, recordId: row.id }
    },
    settleMedia(root, row) {
      const totals = root.accounts[0].periods.lifetime
      totals.reservedAudioRequests -= row.reservedAudioRequests
      totals.audioRequests += row.reservedAudioRequests
      row.audioRequests = row.reservedAudioRequests; row.reservedAudioRequests = 0
    },
    ledger: (account, period) => account.periods[period],
    asUnknown(root, id) { root.records.find(row => row.id === id).status = 'unknown' },
  }
  registerFishMcp({ route(path, options, handler) { routes.set(path, handler) } }, h)
  const post = input => routes.get('v1/audio/speech/tasks')({ bearerToken: 'user-token' }, { input })
  const get = (id, token = 'user-token') => routes.get('v1/audio/speech/tasks/:id')({ bearerToken: token }, { params: { id } })
  const clip = (id, index, token = 'user-token') => routes.get('v1/audio/speech/tasks/:id/clips/:index')(
    { bearerToken: token }, { params: { id, index } })
  return { read, update, post, get, clip }
}
const input = { model: 'fish-mcp-tts', input: 'hello', voice: 'voice-id', idempotency_key: 'client-request-0001' }
const tools = async () => ({ tools: [{ name: 'text_to_speech', inputSchema: {
  properties: { text: { type: 'string' }, voice_id: { type: 'string' } }, required: ['text'] } }] })

test('idempotency, audio quota, permission checks and multiple ordered clips', async () => {
  let resolveTts, calls = 0, fetched
  const gate = new Promise(resolve => { resolveTts = resolve })
  const f = fixture(async token => {
    assert.equal(token, 'private-fish-token')
    return { listTools: tools, async callTool(params) { calls++; assert.deepEqual(params.arguments, { text: 'hello', voice_id: 'voice-id' }); return gate },
      async close() {} }
  }, async url => { fetched = url; return Buffer.from('ID3audio') })
  const first = await f.post(input); assert.equal(first.status, 202)
  await tick()
  const repeated = await f.post(input); assert.equal(repeated.status, 200); assert.equal(repeated.body.id, first.body.id)
  assert.equal((await f.post({ ...input, input: 'different' })).body.error.code, 'idempotency_conflict')
  assert.equal((await f.post({ ...input, idempotency_key: 'client-request-0002' })).body.error.code, 'quota_exceeded')
  assert.equal(calls, 1)
  resolveTts({ structuredContent: { clips: [{ audio_url: 'https://media.example/a' }, { audio_url: 'https://media.example/a' },
    { audio_url: 'https://media.example/b' }] } })
  await tick(); await tick()
  const result = await f.get(first.body.id)
  assert.deepEqual({ status: result.status, clips: result.clips }, { status: 'completed', clips: 3 })
  assert(!JSON.stringify(result).includes('media.example'))
  const data = await f.clip(first.body.id, '2')
  assert.equal(data.status, 200); assert.equal(data.body.toString(), 'ID3audio'); assert.equal(fetched, 'https://media.example/b')
  assert.equal((await f.clip(first.body.id, '3')).status, 404)
  f.update(root => { root.fishMcpAuth.connections[0].grantId = 'grant-two' })
  assert.equal((await f.get(first.body.id)).body.error.code, 'upstream_changed')
  assert.equal((await f.clip(first.body.id, '0')).body.error.code, 'upstream_changed')
  f.update(root => { root.fishMcpAuth.connections[0].grantId = 'grant-one' })
  f.update(root => { root.keys[0].models = [] })
  assert.equal((await f.get(first.body.id)).status, 404)
  assert.equal((await f.clip(first.body.id, '0')).status, 404)
  const account = f.read().accounts[0].periods.lifetime
  assert.equal(account.audioRequests, 1); assert.equal(account.reservedAudioRequests, 0)
})

test('uncertain submission is never replayed or released; known preflight failure releases quota', async () => {
  let calls = 0
  const failed = fixture(async () => ({ listTools: tools, async callTool() { calls++; throw Error('network lost') }, async close() {} }))
  const created = await failed.post(input)
  await tick(); await tick()
  assert.equal((await failed.get(created.body.id)).status, 'outcome_uncertain')
  assert.equal((await failed.post(input)).body.id, created.body.id)
  assert.equal(calls, 1)
  assert.equal(failed.read().records[0].status, 'unknown')
  assert.equal(failed.read().accounts[0].periods.lifetime.reservedAudioRequests, 1)
  const preflight = fixture(async () => { throw Error('connection failed') })
  const second = await preflight.post(input)
  await tick()
  assert.equal((await preflight.get(second.body.id)).status, 'failed')
  assert.equal(preflight.read().accounts[0].periods.lifetime.reservedAudioRequests, 0)
})

test('a long task polls once without exposing the provider task or URLs', async () => {
  let polls = 0
  const f = fixture(async () => ({
    listTools: tools,
    async callTool(params) {
      if (params.name === 'text_to_speech') return { structuredContent: { task_id: 'remote-task', status: 'running' } }
      polls++
      return { structuredContent: { task_id: 'remote-task', audio_url: 'https://media.example/done' } }
    },
    async close() {},
  }))
  const created = await f.post(input); await tick(); await tick()
  const result = await f.get(created.body.id)
  assert.equal(result.status, 'completed'); assert.equal(result.clips, 1); assert.equal(polls, 1)
  assert(!JSON.stringify(result).includes('remote-task')); assert(!JSON.stringify(result).includes('media.example'))
})

test('response parser rejects unstructured prose and invalid URL schemes', () => {
  assert.throws(() => parseFishSpeech({ content: [{ type: 'text', text: 'Your file: https://media.example/a' }] }))
  assert.throws(() => parseFishSpeech({ structuredContent: { audio_url: 'http://media.example/a' } }))
  assert.deepEqual(parseFishSpeech({ content: [{ type: 'text', text: '{"task_id":"task","status":"running"}' }] }),
    { status: 'running', taskId: 'task', clips: [] })
  const observedShape = { task_id: '0123456789abcdef0123456789abcdef', voice: { id: 'fixture', title: 'Voice' },
    model: 's2.1-pro', credits_charged: 2, audio_url: 'https://media.example/output.mp3', next_action: 'fixture' }
  assert.deepEqual(parseFishSpeech({ content: [{ type: 'text', text: JSON.stringify(observedShape) }], structuredContent: observedShape }),
    { status: 'completed', taskId: observedShape.task_id, clips: [observedShape.audio_url] })
})
