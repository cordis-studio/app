import test from 'node:test'
import assert from 'node:assert/strict'
import { registerFishMcp } from './fish-mcp-jobs.js'

function fixture() {
  const state = { credential: true, group: true, calls: [] }
  const source = { id: 'src', provider: 'fish-mcp', enabled: true, fishMcpConnectionId: 'connection', models: ['fish-mcp-tts'] }
  const root = { upstreams: [source], fishMcpAuth: { connections: [{ id: 'connection', status: 'ready', grantId: 'grant' }] },
    jobs: [{ id: 'legacy-job', kind: 'fish_mcp_speech', keyId: 'key', ownerId: 'user', model: 'fish-mcp-tts', sourceId: 'src',
      connectionId: 'connection', grantId: 'grant', status: 'running', upstreamId: 'upstream', recordId: 'record', lastPolledAt: 0, clips: [] }],
    records: [{ id: 'record', status: 'completed' }] }
  const routes = new Map(), ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler) }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  const client = { callTool: async ({ name }) => { state.calls.push(name); return { structuredContent: { task_id: 'upstream', status: 'running' } } }, close: async () => {} }
  const h = { read: () => root, update: fn => fn(root), send: (status, body) => ({ status, body }), fail,
    publicError: error => ({ status: error.status ?? 500, code: error.code }),
    requireKey: () => state.credential ? { id: 'key', ownerId: 'user' } : fail(401, 'invalid_api_key'),
    modelAllowed: () => state.group, sourceAllowed: () => state.group, sourceSupports: () => true,
    resolveModel: () => ({ model: 'fish-mcp-tts' }), routingKey: () => '', fishMcpAuth: { token: async () => 'synthetic' },
    active: new AbortController(), openFishClient: async () => client }
  function register() { registerFishMcp(ctx, h) }
  function status() { return routes.get('GET v1/audio/speech/tasks/:id')({ bearerToken: 'synthetic' },
    { params: { id: 'legacy-job' }, signal: new AbortController().signal }) }
  return { state, root, h, client, register, status }
}

for (const revoked of ['credential', 'group']) {
  test(`Fish speech does not poll upstream if ${revoked} was revoked while opening client`, async () => {
    const f = fixture()
    f.h.openFishClient = async () => { f.state[revoked] = false; return f.client }
    f.register()
    const result = await f.status()
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.deepEqual(f.state.calls, [])
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.root.jobs[0].status, 'running')
  })
}

test('legacy Fish speech job still polls while credential and group remain valid', async () => {
  const f = fixture()
  f.register()
  const result = await f.status()
  assert.equal(result.id, 'legacy-job')
  assert.equal(result.status, 'running')
  assert.deepEqual(f.state.calls, ['get_speech'])
  assert.equal(f.root.records[0].status, 'completed')
})
