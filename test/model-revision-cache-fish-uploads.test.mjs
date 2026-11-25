import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelAuthorizationSnapshot } from '../plugins/model-services/model-authorization-snapshot.js'
import { registerFishMcpMedia } from '../plugins/model-services/fish-mcp-media.js'
import { createFishMcpTranscriber } from '../plugins/model-services/fish-mcp-transcription.js'

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
const byteCount = 5 * 1024 * 1024

function stateFixture(source, { versioned = true } = {}) {
  let value = { scope: true, upstreams: [source], fishMcpAuth: { connections: [{ id: 'connection', status: 'ready', grantId: 'grant' }] },
    records: [], jobs: [], accounts: [] }, revision = 0, snapshots = 0, reads = 0
  const access = { enabled: true, calls: 0, sent: 0, hook: null }
  const pluginState = { read: () => { reads++; return structuredClone(value) },
    revision: () => String(revision), readWithRevision: () => { snapshots++; return { state: structuredClone(value), revision: String(revision) } },
    update(fn) { const next = structuredClone(value), result = fn(next); value = next; revision++; return result } }
  if (!versioned) { delete pluginState.revision; delete pluginState.readWithRevision }
  const requireKey = () => { access.calls++; if (access.hook) { const run = access.hook; access.hook = null; run() }
    if (!access.enabled) fail(401, 'invalid_api_key'); return { id: 'key', ownerId: 'user' } }
  const auth = createModelAuthorizationSnapshot({ pluginState, initialize: () => {}, read: pluginState.read, normalize: value => value, fail })
  const authorize = check => auth(root => check(root, () => requireKey()))
  const h = { read: pluginState.read, update: pluginState.update, authorize, requireKey,
    modelAllowed: root => root.scope, sourceAllowed: root => root.scope, sourceSupports: () => true,
    resolveModel: (_root, model) => ({ model }), routingKey: () => '', active: new AbortController(), fail,
    send: (status, body) => ({ status, body }), errorPayload: code => ({ code }),
    publicError: error => ({ status: error.status ?? 500, code: error.code }),
    fishMcpAuth: { token: async () => 'synthetic' }, ledger: () => ({}), settleMedia: () => {}, asUnknown: () => {} }
  return { h, access, pluginState, stats: () => ({ snapshots, reads, value }), change: fn => pluginState.update(fn) }
}

for (const mode of ['success', 'legacy-host', 'credential', 'scope', 'race']) {
  test(`Fish media large upload uses snapshot, central checks and ${mode} handling`, async () => {
    const source = { id: 'src', provider: 'fish-mcp', enabled: true, fishMcpConnectionId: 'connection', fishWorkspaceId: 'workspace',
      fishMediaModels: [{ id: 'image', kind: 'image', capabilities: ['t2i'] }] }
    const f = stateFixture(source, { versioned: mode !== 'legacy-host' }), routes = new Map()
    f.h.openFishClient = async () => ({ callTool: async () => ({ structuredContent: { object_key: 'input', method: 'PUT',
      headers: { 'Content-Type': 'image/png' }, upload_url: 'https://example.invalid/upload' } }), close: async () => {} })
    f.h.uploadFishInput = async (_url, bytes, _type, { authorize }) => {
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        if (offset === 2 * 64 * 1024 && mode === 'credential') f.access.enabled = false
        if (offset === 2 * 64 * 1024 && mode === 'scope') f.change(root => { root.scope = false })
        if (offset === 2 * 64 * 1024 && mode === 'race') f.access.hook = () => f.change(root => { root.scope = false })
        authorize()
        f.access.sent += Math.min(64 * 1024, bytes.length - offset)
      }
    }
    registerFishMcpMedia({ route: (path, options, handler) => routes.set(`${options.method ?? 'GET'} ${path}`, handler) }, f.h)
    const request = { bearerToken: 'synthetic', headers: { 'content-type': 'image/png', 'content-length': String(byteCount),
      'x-model': 'image', 'x-media-kind': 'image' }, body: (async function * () { yield Buffer.alloc(byteCount) })() }
    const response = await routes.get('POST v1/fish-mcp/uploads')(request, { signal: new AbortController().signal })
    if (mode === 'success' || mode === 'legacy-host') {
      assert.equal(response.status, 201)
      assert.equal(f.access.sent, byteCount)
      if (mode === 'success') assert.equal(f.stats().snapshots, 1)
      else { assert.equal(f.stats().snapshots, 0); assert.ok(f.stats().reads >= byteCount / 65536) }
      assert.ok(f.access.calls >= byteCount / 65536)
      assert.equal(f.stats().value.fishMediaUploads.length, 1)
    } else {
      assert.ok([401, 403, 404].includes(response.status), JSON.stringify(response))
      assert.equal(f.access.sent, 2 * 64 * 1024)
      assert.equal(f.stats().value.fishMediaUploads?.length ?? 0, 0)
    }
  })
}

for (const mode of ['success', 'legacy-host', 'credential', 'scope', 'race']) {
  test(`Fish transcription large upload uses snapshot, central checks and ${mode} handling`, async () => {
    const source = { id: 'src', enabled: true, fishMcpConnectionId: 'connection', fishAsrModels: [{ id: 'asr', upstream: 'standard' }] }
    const f = stateFixture(source, { versioned: mode !== 'legacy-host' })
    f.h.reserveRequest = (root, _token, spec) => {
      spec.prepareSource(root.upstreams[0], root)
      root.records.push({ id: 'record', status: 'pending', reservedAudioRequests: 1 })
      return { source: { ...root.upstreams[0] }, recordId: 'record', upstreamModel: 'asr' }
    }
    f.h.openFishClient = async () => ({
      listTools: async () => ({ tools: [{ name: 'speech_to_text', inputSchema: { properties: { model: { enum: ['standard'] } } } }] }),
      callTool: async ({ name }) => name === 'get_upload_url' ?
        { structuredContent: { file_url: 'https://store.example.com/file', upload_url: 'https://store.example.com/upload' } } :
        { structuredContent: { text: 'transcript' } }, close: async () => {},
    })
    f.h.uploadFishInput = async (_url, bytes, _type, { authorize }) => {
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        if (offset === 2 * 64 * 1024 && mode === 'credential') f.access.enabled = false
        if (offset === 2 * 64 * 1024 && mode === 'scope') f.change(root => { root.scope = false })
        if (offset === 2 * 64 * 1024 && mode === 'race') f.access.hook = () => f.change(root => { root.scope = false })
        authorize()
        f.access.sent += Math.min(64 * 1024, bytes.length - offset)
      }
    }
    const transcribe = createFishMcpTranscriber(f.h)
    const response = await transcribe({ bearerToken: 'synthetic' }, { signal: new AbortController().signal },
      { model: 'asr', file: { blob: new Blob([Buffer.alloc(byteCount)], { type: 'audio/mpeg' }), filename: 'audio.mp3' } })
    if (mode === 'success' || mode === 'legacy-host') {
      assert.equal(response.text, 'transcript')
      assert.equal(f.access.sent, byteCount)
      if (mode === 'success') assert.ok(f.stats().snapshots <= 2)
      else { assert.equal(f.stats().snapshots, 0); assert.ok(f.stats().reads >= byteCount / 65536) }
      assert.ok(f.access.calls >= byteCount / 65536)
      assert.equal(f.stats().value.records[0].status, 'completed')
    } else {
      assert.ok([401, 403, 404].includes(response.status), JSON.stringify(response))
      assert.equal(f.access.sent, 2 * 64 * 1024)
      assert.equal(f.stats().value.records[0].status, 'failed')
    }
  })
}
