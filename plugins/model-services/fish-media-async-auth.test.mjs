import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerFishMcpMedia } from './fish-mcp-media.js'

function fixture() {
  const state = { credential: true, group: true, calls: [] }
  const source = { id: 'src', provider: 'fish-mcp', fishMcpConnectionId: 'conn', fishWorkspaceId: 'workspace',
    fishMediaModels: [{ id: 'model', kind: 'image', capabilities: ['t2i', 'i2i'] }] }
  const root = { upstreams: [source], fishMcpAuth: { connections: [{ id: 'conn', status: 'ready', grantId: 'grant' }] },
    jobs: [{ id: 'job', kind: 'fish_mcp_media', keyId: 'key', ownerId: 'user', model: 'model', mediaKind: 'image',
      sourceId: 'src', grantId: 'grant', status: 'running', upstreamIds: ['upstream'], lastPolledAt: 0 }], records: [] }
  const routes = new Map(), ctx = { route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler) }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  const client = { callTool: async ({ name }) => { state.calls.push(name); return name === 'get_generation_status' ?
    { structuredContent: { status: 'completed' } } : { structuredContent: { url: 'https://example.invalid/private' } } }, close: async () => {} }
  const h = { read: () => root, update: fn => fn(root), send: (status, body) => ({ status, body }), fail,
    publicError: error => ({ status: error.status ?? 500, code: error.code }),
    requireKey: () => state.credential ? { id: 'key', ownerId: 'user' } : fail(401, 'invalid_api_key'),
    modelAllowed: () => state.group, sourceAllowed: () => state.group, sourceSupports: () => true,
    resolveModel: () => ({ model: 'model' }), routingKey: () => '', fishMcpAuth: { token: async () => 'synthetic' },
    active: new AbortController(), openFishClient: async () => client }
  function register() { registerFishMcpMedia(ctx, h) }
  function status() { return routes.get('GET v1/fish-mcp/media/tasks/:id')({ bearerToken: 'synthetic' },
    { params: { id: 'job' }, signal: new AbortController().signal }) }
  function file() { return routes.get('GET v1/fish-mcp/media/tasks/:id/files/:index')({ bearerToken: 'synthetic' },
    { params: { id: 'job', index: '0' }, signal: new AbortController().signal }) }
  return { state, root, h, client, routes, register, status, file }
}

for (const revoked of ['credential', 'group']) {
  test(`Fish media sends no status request if ${revoked} is revoked while opening the client`, async () => {
    const f = fixture()
    f.h.openFishClient = async () => { f.state[revoked] = false; return f.client }
    f.register()
    const result = await f.status()
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.deepEqual(f.state.calls, [])
  })
  test(`Fish media never asks for generation result if ${revoked} is revoked during status`, async () => {
    const f = fixture()
    f.client.callTool = async ({ name }) => { f.state.calls.push(name); f.state[revoked] = false; return { structuredContent: { status: 'completed' } } }
    f.register()
    const result = await f.status()
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.deepEqual(f.state.calls, ['get_generation_status'])
  })
  test(`Fish media file stream is destroyed if ${revoked} is revoked during open`, async () => {
    const f = fixture()
    Object.assign(f.root.jobs[0], { status: 'completed', outputs: [{ url: 'https://example.invalid/file' }] })
    const upstream = new Readable({ read() {} })
    f.h.openFishMedia = async () => { f.state[revoked] = false; return { stream: upstream, contentType: 'image/png', length: 10 } }
    f.register()
    const result = await f.file()
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.equal(upstream.destroyed, true)
  })
}

test('Fish media file ends before the next chunk after group revocation', async () => {
  const f = fixture()
  Object.assign(f.root.jobs[0], { status: 'completed', outputs: [{ url: 'https://example.invalid/file' }] })
  const upstream = new Readable({ read() {} })
  upstream.push(Buffer.from('FIRST'))
  f.h.openFishMedia = async () => ({ stream: upstream, contentType: 'image/png', length: 12 })
  f.register()
  const result = await f.file(), seen = []
  assert.equal(result.status, 200)
  let denied
  try {
    for await (const chunk of result.body) {
      seen.push(chunk.toString())
      f.state.group = false
      upstream.push(Buffer.from('SECRET'))
      upstream.push(null)
    }
  } catch (error) { denied = error }
  assert.ok(denied)
  assert.deepEqual(seen, ['FIRST'])
  assert.equal(upstream.destroyed, true)
})

test('active Fish media status fetches its result and stores completion', async () => {
  const f = fixture()
  f.register()
  const result = await f.status()
  assert.equal(result.status, 'completed')
  assert.deepEqual(f.state.calls, ['get_generation_status', 'get_generation_result'])
  assert.equal(f.root.jobs[0].outputs[0].url, 'https://example.invalid/private')
})

const estimateInput = { model: 'model', operation: 't2i', prompt: 'PRIVATE PROMPT' }
function estimateCall(f) {
  return f.routes.get('POST v1/fish-mcp/media/estimates')({ bearerToken: 'synthetic' },
    { input: estimateInput, signal: new AbortController().signal })
}
function allowEstimate(f) {
  f.client.callTool = async ({ name }) => {
    f.state.calls.push(name)
    return { structuredContent: { credits: 1, pricing_version: 'v1', can_generate: true,
      summary: { model_id: 'model', workspace_id: 'workspace' } } }
  }
}

for (const revoked of ['credential', 'group']) {
  test(`Fish media estimate does not send prompt if ${revoked} is revoked while opening`, async () => {
    const f = fixture()
    allowEstimate(f)
    f.h.openFishClient = async () => { f.state[revoked] = false; return f.client }
    f.register()
    const result = await estimateCall(f)
    assert.ok([401, 403, 404].includes(result.status), JSON.stringify(result))
    assert.deepEqual(f.state.calls, [])
  })
}

test('Fish media estimate does not send prompt after the workspace changes during opening', async () => {
  const f = fixture()
  allowEstimate(f)
  f.h.openFishClient = async () => { f.root.upstreams[0].fishWorkspaceId = 'other'; return f.client }
  f.register()
  const result = await estimateCall(f)
  assert.equal(result.status, 409)
  assert.deepEqual(f.state.calls, [])
})

for (const scenario of ['changed workspace']) {
  test(`Fish media rejects ${scenario} when submitting an estimate`, async () => {
    const f = fixture()
    allowEstimate(f)
    f.register()
    const estimate = await estimateCall(f)
    assert.equal(estimate.can_generate, true)
    assert.equal(f.root.fishMediaQuotes[0].workspaceId, 'workspace')
    f.root.upstreams[0].fishWorkspaceId = 'other'
    const result = await f.routes.get('POST v1/fish-mcp/media/tasks')({ bearerToken: 'synthetic' },
      { input: { ...estimateInput, quote_id: estimate.quote_id, idempotency_key: 'abcdefghijklmnop' } })
    assert.equal(result.status, 409)
    assert.equal(f.state.calls.filter(name => name.startsWith('generate_')).length, 0)
  })
}

test('Fish media can estimate with an old input upload using its original source and grant', async () => {
  const f = fixture()
  allowEstimate(f)
  const uploadId = 'cmi_00000000-0000-0000-0000-000000000000'
  f.root.fishMediaUploads = [{ id: uploadId, sourceId: 'src', grantId: 'grant', keyId: 'key', createdAt: Date.now(), objectKey: 'input' }]
  f.register()
  const result = await f.routes.get('POST v1/fish-mcp/media/estimates')({ bearerToken: 'synthetic' },
    { input: { model: 'model', operation: 'i2i', inputs: [{ id: uploadId, role: 'ref' }] }, signal: new AbortController().signal })
  assert.equal(result.can_generate, true)
  assert.deepEqual(f.state.calls, ['estimate_image_edit'])
})

test('Fish media rejects a newly bound input from a different workspace', async () => {
  const f = fixture()
  allowEstimate(f)
  const uploadId = 'cmi_00000000-0000-0000-0000-000000000000'
  f.root.fishMediaUploads = [{ id: uploadId, sourceId: 'src', grantId: 'grant', workspaceId: 'other',
    keyId: 'key', createdAt: Date.now(), objectKey: 'input' }]
  f.register()
  const result = await f.routes.get('POST v1/fish-mcp/media/estimates')({ bearerToken: 'synthetic' },
    { input: { model: 'model', operation: 'i2i', inputs: [{ id: uploadId, role: 'ref' }] }, signal: new AbortController().signal })
  assert.equal(result.status, 404)
  assert.deepEqual(f.state.calls, [])
})

test('an old quote and old input can submit once and the new job binds its current workspace', async () => {
  const f = fixture()
  f.root.jobs = []
  allowEstimate(f)
  const uploadId = 'cmi_00000000-0000-0000-0000-000000000000'
  f.root.fishMediaUploads = [{ id: uploadId, sourceId: 'src', grantId: 'grant', keyId: 'key', createdAt: Date.now(), objectKey: 'input' }]
  const input = { model: 'model', operation: 'i2i', inputs: [{ id: uploadId, role: 'ref' }] }
  f.h.reserveRequest = (root, _token, spec) => {
    root.records.push({ id: 'record', status: 'pending', reservedImages: spec.images, reservedVideoSeconds: 0 })
    return { source: { ...root.upstreams[0] }, recordId: 'record', keyId: 'key', ownerId: 'user' }
  }
  f.h.settleMedia = () => {}
  f.h.ledger = () => ({})
  f.register()
  const estimate = await f.routes.get('POST v1/fish-mcp/media/estimates')({ bearerToken: 'synthetic' },
    { input, signal: new AbortController().signal })
  delete f.root.fishMediaQuotes[0].workspaceId
  f.root.upstreams[0].fishWorkspaceId = 'other'
  f.client.callTool = async ({ name }) => { f.state.calls.push(name); return { structuredContent: { generation_id: 'generated' } } }
  const request = { ...input, quote_id: estimate.quote_id, idempotency_key: 'abcdefghijklmnop' }
  const result = await f.routes.get('POST v1/fish-mcp/media/tasks')({ bearerToken: 'synthetic' }, { input: request })
  assert.equal(result.status, 202)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const newJob = f.root.jobs.find(job => job.id === result.body.id)
  assert.equal(newJob.workspaceId, 'other')
  assert.equal(newJob.status, 'running')
  assert.equal(f.state.calls.filter(name => name === 'generate_image_edit').length, 1)
  const repeated = await f.routes.get('POST v1/fish-mcp/media/tasks')({ bearerToken: 'synthetic' }, { input: request })
  assert.equal(repeated.status, 200)
  assert.equal(repeated.body.id, result.body.id)
  assert.equal(f.state.calls.filter(name => name === 'generate_image_edit').length, 1)
})

test('an old completed job without workspace remains readable under the original source and grant', async () => {
  const f = fixture()
  Object.assign(f.root.jobs[0], { status: 'completed', outputs: [{ url: 'https://example.invalid/file' }] })
  f.root.upstreams[0].fishWorkspaceId = 'other'
  f.register()
  const result = await f.status()
  assert.equal(result.status, 'completed')
  assert.equal(result.id, 'job')
})

test('Fish media can estimate with an input bound to the current workspace', async () => {
  const f = fixture()
  allowEstimate(f)
  const uploadId = 'cmi_00000000-0000-0000-0000-000000000000'
  f.root.fishMediaUploads = [{ id: uploadId, sourceId: 'src', grantId: 'grant', workspaceId: 'workspace',
    keyId: 'key', createdAt: Date.now(), objectKey: 'input' }]
  f.register()
  const result = await f.routes.get('POST v1/fish-mcp/media/estimates')({ bearerToken: 'synthetic' },
    { input: { model: 'model', operation: 'i2i', inputs: [{ id: uploadId, role: 'ref' }] }, signal: new AbortController().signal })
  assert.equal(result.can_generate, true)
  assert.deepEqual(f.state.calls, ['estimate_image_edit'])
})

test('Fish media does not expose a new job after its bound workspace changes', async () => {
  const f = fixture()
  f.root.jobs[0].workspaceId = 'workspace'
  f.root.upstreams[0].fishWorkspaceId = 'other'
  f.register()
  const result = await f.status()
  assert.equal(result.status, 404)
  assert.deepEqual(f.state.calls, [])
})
