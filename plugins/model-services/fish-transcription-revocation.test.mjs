import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createFishMcpTranscriber } from './fish-mcp-transcription.js'
import { uploadFishInput } from './fish-mcp-upload.js'

function deferred() {
  let resolve
  return { promise: new Promise(done => { resolve = done }), resolve: value => resolve(value) }
}
function problem(status, code) { throw Object.assign(new Error(code), { status, code }) }
const tools = { tools: [{ name: 'speech_to_text', inputSchema: { properties: { model: { enum: ['pro'] } } } }] }
const slot = { structuredContent: { file_url: 'https://fixture.r2.cloudflarestorage.com/audio.wav',
  upload_url: 'https://fixture.r2.cloudflarestorage.com/upload' } }

function fixture(stage) {
  let revoked = false, modelGranted = true, authorityAvailable = true, state = { accounts: [{ userId: 'alice', periods: { lifetime: {
    audioRequests: 0, reservedAudioRequests: 0 } } }], records: [],
  keys: [{ id: 'key', ownerId: 'alice' }], upstreams: [{ id: 'fish', fishMcpConnectionId: 'connection',
    fishAsrModels: [{ id: 'fish-mcp-asr-pro', upstream: 'pro' }], models: ['fish-mcp-asr-pro'], enabled: true }],
  fishMcpAuth: { connections: [{ id: 'connection', grantId: 'grant', status: 'ready' }] } }
  const gate = deferred(), reached = deferred(), requestController = new AbortController()
  const calls = { slots: 0, uploads: 0, completedUploads: 0, speech: 0, aborted: 0, reads: 0 }
  const read = () => { calls.reads++; return structuredClone(state) }
  const update = fn => { const next = structuredClone(state), result = fn(next); state = next; return result }
  const requireKey = root => { if (!authorityAvailable) problem(503, 'credentials_unavailable')
    if (revoked) problem(401, 'invalid_api_key'); return root.keys[0] }
  const h = {
    read, update, requireKey, modelAllowed: () => modelGranted, sourceAllowed: () => true, sourceSupports: () => true,
    resolveModel: (_root, model) => ({ model }), isActiveUser: () => true, active: new AbortController(), fetcher: null,
    fishMcpAuth: { token: async () => 'synthetic-fish-token' }, fail: problem,
    ledger: (account, period) => account.periods[period],
    reserveRequest(root, _token, input) {
      requireKey(root); input.prepareSource(root.upstreams[0], root)
      root.accounts[0].periods.lifetime.reservedAudioRequests++
      root.records.push({ id: 'record', ownerId: 'alice', accountPeriod: 'lifetime', status: 'pending', reservedAudioRequests: 1 })
      return { source: root.upstreams[0], upstreamModel: 'fish-mcp-asr-pro', recordId: 'record' }
    },
    settleMedia(root, row) {
      const totals = root.accounts[0].periods.lifetime
      totals.reservedAudioRequests -= row.reservedAudioRequests; totals.audioRequests++; row.reservedAudioRequests = 0
    },
    asUnknown(root, id) { const row = root.records.find(item => item.id === id); if (row?.status === 'pending') row.status = 'unknown' },
    send: (status, body) => ({ status, body }), errorPayload: code => ({ error: code }),
    publicError: error => ({ status: error.status ?? 502, code: error.code ?? 'upstream_error' }),
    openFishClient: async () => ({
      async listTools() { if (stage === 'list') { reached.resolve(); await gate.promise } return tools },
      async callTool(input) {
        if (input.name === 'get_upload_url') {
          calls.slots++
          if (stage === 'slot') { reached.resolve(); await gate.promise }
          return slot
        }
        if (input.name === 'speech_to_text') {
          calls.speech++
          if (stage === 'speech') { reached.resolve(); await gate.promise }
          return { structuredContent: { text: 'synthetic result' } }
        }
        throw Error('unexpected_tool')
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
      authorize?.()
      calls.completedUploads++
    },
  }
  const transcribe = createFishMcpTranscriber(h)
  const run = () => transcribe({ bearerToken: 'synthetic-model-key' }, { signal: requestController.signal },
    { model: 'fish-mcp-asr-pro', file: { blob: new Blob(['audio'], { type: 'audio/wav' }), filename: 'audio.wav' } })
  const runUrl = () => transcribe({ bearerToken: 'synthetic-model-key' }, { signal: requestController.signal },
    { model: 'fish-mcp-asr-pro', audioUrl: 'https://audio.example.invalid/fixture.wav' })
  return { run, reached: reached.promise, continue: gate.resolve, revoke() { revoked = true },
    runUrl, cancel() { requestController.abort() }, revokeModel() { modelGranted = false },
    breakAuthority() { authorityAvailable = false }, calls, state: () => structuredClone(state) }
}

function assertReleased(f) {
  const root = f.state(), totals = root.accounts[0].periods.lifetime
  assert.equal(totals.reservedAudioRequests, 0)
  assert.equal(totals.audioRequests, 0)
  assert.equal(root.records[0].status, 'failed')
  assert.equal(root.records[0].reservedAudioRequests, 0)
  assert.equal(f.calls.speech, 0)
}

for (const stage of ['list', 'slot']) test('revocation during ' + stage + ' stops before upload and releases quota', async () => {
  const f = fixture(stage), task = f.run()
  await f.reached; f.revoke(); f.continue()
  const result = await task
  assert.equal(result.status, 401); assert.equal(f.calls.uploads, 0)
  assert.equal(f.calls.slots, stage === 'list' ? 0 : 1)
  assertReleased(f)
})

test('revocation during upload aborts it and never submits speech', async () => {
  const f = fixture('upload'), task = f.run()
  await f.reached; f.revoke()
  const outcome = await Promise.race([task.then(result => ({ result })), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1000))])
  if (outcome.timeout) { f.continue(); await task }
  assert.equal(outcome.timeout, undefined, 'in-flight upload must be aborted without waiting for its completion')
  assert.equal(outcome.result.status, 401)
  assert.equal(f.calls.aborted, 1); assert.equal(f.calls.completedUploads, 0)
  assertReleased(f)
  const reads = f.calls.reads
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(f.calls.reads, reads, 'authorization timer must stop when upload settles')
})

test('central authority failure aborts upload without falling back', async () => {
  const f = fixture('upload'), task = f.run()
  await f.reached; f.breakAuthority()
  const outcome = await Promise.race([task.then(result => ({ result })), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1000))])
  if (outcome.timeout) { f.continue(); await task }
  assert.equal(outcome.timeout, undefined); assert.equal(outcome.result.status, 503)
  assert.equal(f.calls.aborted, 1); assertReleased(f)
})

test('caller cancellation during upload releases unsubmitted audio quota', async () => {
  const f = fixture('upload'), task = f.run()
  await f.reached; f.cancel()
  const result = await task
  assert.equal(result.status, 502); assert.equal(f.calls.aborted, 1)
  assertReleased(f)
})

test('model authorization withdrawal during upload also aborts and releases quota', async () => {
  const f = fixture('upload'), task = f.run()
  await f.reached; f.revokeModel()
  const outcome = await Promise.race([task.then(result => ({ result })), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 1000))])
  if (outcome.timeout) { f.continue(); await task }
  assert.equal(outcome.timeout, undefined)
  assert.equal(outcome.result.status, 403)
  assert.equal(f.calls.aborted, 1); assert.equal(f.calls.completedUploads, 0)
  assertReleased(f)
})

test('an authorized upload still submits and settles exactly one audio request', async () => {
  const f = fixture('none'), result = await f.run()
  assert.equal(result.text, 'synthetic result')
  assert.equal(f.calls.completedUploads, 1); assert.equal(f.calls.speech, 1)
  assert.equal(f.state().accounts[0].periods.lifetime.audioRequests, 1)
  assert.equal(f.state().accounts[0].periods.lifetime.reservedAudioRequests, 0)
})

test('an authorized public audio URL still transcribes without uploading', async () => {
  const f = fixture('none'), result = await f.runUrl()
  assert.equal(result.text, 'synthetic result')
  assert.equal(f.calls.uploads, 0); assert.equal(f.calls.speech, 1)
  assert.equal(f.state().accounts[0].periods.lifetime.audioRequests, 1)
})

test('revocation after speech submission preserves settlement without disclosing the result', async () => {
  const f = fixture('speech'), task = f.run()
  await f.reached; f.revoke(); f.continue()
  const result = await task, state = f.state()
  assert.equal(result.status, 401); assert.equal(f.calls.speech, 1)
  assert.equal(state.accounts[0].periods.lifetime.audioRequests, 1)
  assert.equal(state.accounts[0].periods.lifetime.reservedAudioRequests, 0)
  assert.equal(state.records[0].status, 'completed')
  assert.equal(Object.hasOwn(result, 'text'), false)
})

test('real upload writer stops queuing chunks when authorization changes', async () => {
  let revoked = false, destroyed = false, bytesWritten = 0
  class FakeRequest extends EventEmitter {
    write(chunk) { bytesWritten += chunk.length; revoked = true; queueMicrotask(() => this.emit('drain')); return false }
    end(bytes) { if (bytes) bytesWritten += bytes.length; const response = new EventEmitter(); response.statusCode = 200
      response.resume = () => {}; this.reply(response); queueMicrotask(() => response.emit('end')) }
    destroy() { destroyed = true; return this }
  }
  await assert.rejects(uploadFishInput('https://fixture.r2.cloudflarestorage.com/upload', Buffer.alloc(256 * 1024), 'audio/wav', {
    resolve: async () => [{ family: 4, address: '8.8.8.8' }],
    request: (_url, _options, reply) => { const req = new FakeRequest(); req.reply = reply; return req },
    authorize: () => { if (revoked) problem(401, 'invalid_api_key') },
  }), { status: 401 })
  assert(destroyed); assert(bytesWritten > 0 && bytesWritten < 256 * 1024)
})

test('upload validates authorization after DNS and before sending bytes', async () => {
  const gate = deferred(), reached = deferred()
  let revoked = false, requestCalls = 0
  const uploading = uploadFishInput('https://fixture.r2.cloudflarestorage.com/upload', Buffer.from('sample'), 'audio/wav', {
    resolve: async () => { reached.resolve(); await gate.promise; return [{ family: 4, address: '8.8.8.8' }] },
    request: () => { requestCalls++; throw new Error('unexpected request') },
    authorize: () => { if (revoked) problem(401, 'invalid_api_key') },
  })
  await reached.promise; revoked = true; gate.resolve()
  await assert.rejects(uploading, { status: 401 })
  assert.equal(requestCalls, 0)
})

test('authorized chunked upload sends the full body and preserves content length', async () => {
  let bytesWritten = 0, contentLength, writes = 0, destroyed = false
  class FakeRequest extends EventEmitter {
    write(chunk) { writes++; bytesWritten += chunk.length; queueMicrotask(() => this.emit('drain')); return false }
    end() { const response = new EventEmitter(); response.statusCode = 200
      response.resume = () => {}; this.reply(response); queueMicrotask(() => response.emit('end')) }
    destroy() { destroyed = true; return this }
  }
  const bytes = Buffer.alloc(150 * 1024)
  await uploadFishInput('https://fixture.r2.cloudflarestorage.com/upload', bytes, 'audio/wav', {
    resolve: async () => [{ family: 4, address: '8.8.8.8' }], authorize: () => {},
    request: (_url, options, reply) => { contentLength = options.headers['Content-Length']; const req = new FakeRequest(); req.reply = reply; return req },
  })
  assert.equal(bytesWritten, bytes.length); assert.equal(contentLength, bytes.length)
  assert.equal(writes, 3); assert.equal(destroyed, false)
})

test('caller cancellation aborts a stalled chunked upload', async () => {
  const controller = new AbortController(), reached = deferred()
  let destroyed = false, request
  class FakeRequest extends EventEmitter {
    write() { reached.resolve(); return false }
    end() { throw Error('unexpected end') }
    destroy() { destroyed = true; return this }
  }
  const uploading = uploadFishInput('https://fixture.r2.cloudflarestorage.com/upload', Buffer.alloc(128 * 1024), 'audio/wav', {
    signal: controller.signal, resolve: async () => [{ family: 4, address: '8.8.8.8' }], authorize: () => {},
    request: () => { request = new FakeRequest(); return request },
  })
  await reached.promise; controller.abort()
  await assert.rejects(uploading)
  assert.equal(destroyed, true)
  assert.equal(request.listenerCount('drain'), 0)
})

test('caller cancellation during DNS prevents an upload request', async () => {
  const controller = new AbortController(), gate = deferred(), reached = deferred()
  let requests = 0
  const uploading = uploadFishInput('https://fixture.r2.cloudflarestorage.com/upload', Buffer.from('sample'), 'audio/wav', {
    signal: controller.signal,
    resolve: async () => { reached.resolve(); await gate.promise; return [{ family: 4, address: '8.8.8.8' }] },
    request: () => { requests++; throw Error('unexpected request') }, authorize: () => {},
  })
  await reached.promise; controller.abort()
  await assert.rejects(uploading); gate.resolve()
  assert.equal(requests, 0)
})

test('unguarded upload keeps the existing one-shot request behavior', async () => {
  let uploaded
  class FakeRequest extends EventEmitter {
    end(bytes) { uploaded = bytes; const response = new EventEmitter(); response.statusCode = 200
      response.resume = () => {}; this.reply(response); queueMicrotask(() => response.emit('end')) }
    destroy() { return this }
  }
  const data = Buffer.from('unchanged')
  await uploadFishInput('https://fixture.r2.cloudflarestorage.com/upload', data, 'audio/wav', {
    resolve: async () => [{ family: 4, address: '8.8.8.8' }],
    request: (_url, _options, reply) => { const req = new FakeRequest(); req.reply = reply; return req },
  })
  assert.deepEqual(uploaded, data)
})
