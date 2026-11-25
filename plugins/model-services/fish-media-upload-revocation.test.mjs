import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { registerFishMcpMedia } from './fish-mcp-media.js'

function deferred() {
  let resolve
  return { promise: new Promise(done => { resolve = done }), resolve: value => resolve(value) }
}
function fail(status, code) { throw Object.assign(new Error(code), { status, code }) }

function fixture(stage) {
  let revoked = false, modelGranted = true, state = {
    upstreams: [{ id: 'fish', provider: 'fish-mcp', enabled: true, fishMcpConnectionId: 'connection',
      fishWorkspaceId: 'workspace', models: ['fixture-image'],
      fishMediaModels: [{ id: 'fixture-image', kind: 'image', capabilities: ['t2i'] }] }],
    keys: [{ id: 'key', ownerId: 'alice' }], fishMcpAuth: { connections: [{ id: 'connection', grantId: 'grant', status: 'ready' }] },
    jobs: [], records: [], fishMediaUploads: [],
  }
  const reached = deferred(), gate = deferred(), controller = new AbortController(), routes = new Map()
  const calls = { slot: 0, uploads: 0, completed: 0, aborted: 0, generation: 0, reads: 0 }
  const read = () => { calls.reads++; return structuredClone(state) }
  const update = fn => { const next = structuredClone(state), result = fn(next); state = next; return result }
  const h = { read, update, fail, send: (status, body) => ({ status, body }), errorPayload: code => ({ error: code }),
    publicError: error => ({ status: error.status ?? 502, code: error.code ?? 'upstream_error' }),
    requireKey(root) { if (revoked) fail(401, 'invalid_api_key'); return root.keys[0] },
    modelAllowed: () => modelGranted, sourceAllowed: () => true, sourceSupports: () => true,
    resolveModel: (_root, model) => ({ model }), routingKey: source => source.id, isActiveUser: () => true,
    fishMcpAuth: { token: async () => 'synthetic-fish-token' }, active: new AbortController(), fetcher: null,
    openFishClient: async () => ({
      async callTool(input) {
        if (input.name === 'create_media_upload') {
          calls.slot++
          if (stage === 'slot') { reached.resolve(); await gate.promise }
          return { structuredContent: { object_key: 'synthetic-object', method: 'PUT',
            headers: { 'Content-Type': 'image/png' }, upload_url: 'https://fixture.r2.cloudflarestorage.com/upload' } }
        }
        calls.generation++
        throw Error('unexpected tool')
      },
      async close() {},
    }),
    async uploadFishInput(_url, _bytes, _type, { signal, authorize }) {
      calls.uploads++
      if (stage === 'upload') {
        reached.resolve()
        await Promise.race([gate.promise, new Promise(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', resolve, { once: true })
        })])
        if (signal.aborted) { calls.aborted++; throw Error('synthetic upload aborted') }
      }
      authorize?.(); calls.completed++
    },
  }
  registerFishMcpMedia({ route: (path, _options, handler) => routes.set(path, handler) }, h)
  const run = () => routes.get('v1/fish-mcp/uploads')({ bearerToken: 'synthetic-model-key',
    headers: { 'content-type': 'image/png', 'content-length': '4', 'x-model': 'fixture-image', 'x-media-kind': 'image' },
    body: Readable.from([Buffer.from('data')]) }, { signal: controller.signal })
  return { run, reached: reached.promise, continue: gate.resolve, revoke() { revoked = true },
    revokeModel() { modelGranted = false }, changeWorkspace() { state.upstreams[0].fishWorkspaceId = 'other-workspace' },
    cancel() { controller.abort() }, calls, state: () => structuredClone(state) }
}

test('media slot withdrawal stops before sending bytes', async () => {
  const f = fixture('slot'), task = f.run()
  await f.reached; f.revoke(); f.continue()
  const result = await task
  assert.equal(result.status, 401); assert.equal(f.calls.slot, 1); assert.equal(f.calls.uploads, 0)
  assert.equal(f.calls.generation, 0); assert.equal(f.state().fishMediaUploads.length, 0)
})

for (const reason of ['credential', 'model', 'workspace', 'caller']) {
  test('media upload aborts when ' + reason + ' changes', async () => {
    const f = fixture('upload'), task = f.run()
    await f.reached
    if (reason === 'credential') f.revoke()
    else if (reason === 'model') f.revokeModel()
    else if (reason === 'workspace') f.changeWorkspace()
    else f.cancel()
    const outcome = await Promise.race([task.then(result => ({ result })), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1000))])
    if (outcome.timeout) { f.continue(); await task }
    assert.equal(outcome.timeout, undefined)
    assert.equal(outcome.result.status, ({ credential: 401, model: 403, workspace: 409, caller: 502 })[reason])
    assert.equal(f.calls.aborted, 1); assert.equal(f.calls.completed, 0); assert.equal(f.calls.generation, 0)
    assert.equal(f.state().fishMediaUploads.length, 0)
    const reads = f.calls.reads
    await new Promise(resolve => setTimeout(resolve, 220))
    assert.equal(f.calls.reads, reads, 'upload monitor must be cleaned up')
  })
}

test('successful media upload preserves workspace binding and does not submit generation', async () => {
  const f = fixture('normal'), result = await f.run()
  assert.equal(result.status, 201); assert.match(result.body.id, /^cmi_/)
  assert.equal(f.calls.uploads, 1); assert.equal(f.calls.completed, 1); assert.equal(f.calls.generation, 0)
  const row = f.state().fishMediaUploads[0]
  assert.equal(row.workspaceId, 'workspace'); assert.equal(row.grantId, 'grant')
  assert.equal(row.ownerId, 'alice'); assert.equal(row.keyId, 'key')
})
