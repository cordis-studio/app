import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const waitFor = (promise, ms = 3000) => Promise.race([promise, new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error('Timed out waiting for stream')), ms)
  timer.unref()
})])

test('bridge, OpenAI and native Fish speech share authorization, quotas and streaming', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-speech-bridge-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'speech-admin', password }
  const user = { username: 'speech-user', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = await identity.createGroup(principal, { name: 'Speech users', permissions: ['device:read'] })
  const subject = await identity.createSubject(principal, { ...user, kind: 'user', groupIds: [group.id] })
  identity.close()
  const calls = []
  let releaseStream
  let resolveCancelled
  let resolveEarlyRequest
  let resolveEarlyCancelled
  const cancelled = new Promise(resolve => { resolveCancelled = resolve })
  const earlyRequest = new Promise(resolve => { resolveEarlyRequest = resolve })
  const earlyCancelled = new Promise(resolve => { resolveEarlyCancelled = resolve })
  const upstream = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const input = JSON.parse(Buffer.concat(chunks))
      const path = new URL(request.url, 'http://localhost').pathname
      calls.push({ path, model: request.headers.model, authorization: request.headers.authorization, input })
      if (path === '/v1/tts') {
        assert.equal(request.headers.authorization, 'Bearer fish-fixture-secret')
        assert.equal(request.headers.model, input.text === 'needs-credit' ? 's2.1-pro' : 's2.1-pro-free')
        if (input.text === 'needs-credit') { response.writeHead(402, { 'content-type': 'application/json' }); response.end('{}'); return }
        if (input.text === 'fail') { response.writeHead(503, { 'content-type': 'application/json' }); response.end('{}'); return }
        response.writeHead(200, { 'content-type': 'audio/mpeg' })
        if (input.text === 'cancel-early') {
          response.once('close', resolveEarlyCancelled)
          resolveEarlyRequest()
          return
        }
        if (input.text === 'stream') {
          response.write('first-')
          await new Promise(resolve => { releaseStream = resolve })
          response.end('last')
          return
        }
        if (input.text === 'cancel') {
          response.write('first-')
          response.once('close', resolveCancelled)
          const timer = setTimeout(() => response.end('late'), 5000)
          timer.unref()
          return
        }
        response.end('fish-audio')
        return
      }
      assert.equal(path, '/v1/audio/speech')
      assert.equal(request.headers.authorization, 'Bearer openai-fixture-secret')
      if (input.input === 'bad-content') {
        response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"error":"fixture"}'); return
      }
      response.writeHead(200, { 'content-type': 'audio/mpeg' }); response.end('compatible-audio')
    } catch (error) { response.destroy(error) }
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const app = await startApplication({ port: 0, dataDirectory: directory })
  t.after(async () => {
    releaseStream?.()
    await app.close()
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() })
    await rm(directory, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = async credentials => {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const adminCookie = await login(admin)
  const userCookie = await login(user)
  const installed = await fetch(origin + '/v1/plugins/plugin-manager/install', { method: 'POST',
    headers: { Origin: origin, Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'model-services' }) })
  assert.equal(installed.status, 200)
  const manage = (path, method = 'GET', body, cookie = adminCookie) => fetch(origin + '/v1/plugins/model-services/gateway/' + path, {
    method, headers: { Origin: origin, Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  })
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`
  const source = (provider, credential, models) => ({ name: provider, provider, baseUrl, credential,
    models, enabled: true, capabilities: ['audio'] })
  assert.equal((await manage('upstreams', 'POST', source('fish-audio', 'fish-fixture-secret', ['typo-model']))).status, 400)
  assert.equal((await manage('upstreams', 'POST', { ...source('fish-audio', 'fish-fixture-secret', ['s2.1-pro-free']), capabilities: ['chat'] })).status, 400)
  const fish = await manage('upstreams', 'POST', source('fish-audio', 'fish-fixture-secret', ['s2.1-pro-free', 's2-pro', 's2.1-pro']))
  assert.equal(fish.status, 200)
  const fishSource = (await fish.json()).upstream
  const compatibleCreate = await manage('upstreams', 'POST', source('openai-compatible', 'openai-fixture-secret', ['compatible-voice', 's2.1-pro-free']))
  assert.equal(compatibleCreate.status, 200)
  const compatibleSource = (await compatibleCreate.json()).upstream
  assert.equal((await manage('accounts', 'POST', { userId: subject.id, enabled: true,
    models: ['s2.1-pro-free', 's2.1-pro', 'compatible-voice'], period: 'monthly', timeZone: 'UTC',
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: 11 })).status, 200)
  const scope = await manage('scopes', 'POST', { name: 'Speech test access', userIds: [subject.id], groupIds: [],
    items: [fishSource, compatibleSource].flatMap(source => source.models.map(model => ({ sourceId: source.id, model }))) })
  assert.equal(scope.status, 200, await scope.clone().text())
  async function key() {
    const response = await manage('my/keys', 'POST', { name: 'Fixture' }, userCookie)
    assert.equal(response.status, 200)
    return (await response.json()).token
  }
  const token = await key()
  const token2 = await key()
  const call = (path, payload, { auth = token, signal } = {}) => fetch(origin + '/v1/plugins/model-services/v1/' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal,
  })
  const bridge = (text, model = 's2.1-pro-free') => ({ capability: 'text_to_speech', model,
    input: { text }, output: { voice: 'voice-id', format: 'mp3' } })
  const error = async (promise, status, code) => { const result = await promise; assert.equal(result.status, status); assert.equal((await result.json()).error.code, code) }
  await error(call('bridge', bridge('x'), { auth: 'bad' }), 401, 'invalid_api_key')
  await error(call('bridge', bridge('x', 's2-pro')), 403, 'model_forbidden')
  await error(call('bridge', { ...bridge('x'), capability: 'image_generation' }), 400, 'unsupported_capability')
  await error(call('bridge', { ...bridge('x'), output: { voice: 'voice-id', format: 'flac' } }), 400, 'unsupported_parameter')
  await error(call('bridge', { ...bridge('x'), output: { voice: 'voice-id', speed: 3 } }), 400, 'unsupported_parameter')
  await error(call('bridge', { ...bridge('x'), adapter_options: { 'fish-audio': { sample_rate: 48000 } } }), 400, 'unsupported_parameter')
  await error(call('bridge', { ...bridge('x', 'compatible-voice'), adapter_options: { 'fish-audio': { latency: 'low' } } }), 400, 'adapter_mismatch')
  await error(call('bridge', { ...bridge('x'), adapter_options: { 'fish-audio': { format: 'wav' } } }), 400, 'parameter_conflict')
  await error(call('bridge', { ...bridge('x'), adapter_options: { 'fish-audio': { latency: 'low', mystery: true } } }), 400, 'unsupported_parameter')
  await error(call('bridge', { ...bridge('x'), adapter_options: { 'fish-audio': {}, 'openai-compatible': {} } }), 400, 'unsupported_parameter')
  await error(call('audio/speech', { model: 's2.1-pro-free', input: 'x', voice: 'voice-id', instructions: 'soft' }), 400, 'unsupported_parameter')
  await error(call('audio/speech', { model: 's2.1-pro-free', input: 'x', voice: 'voice-id', stream_format: 'sse' }), 400, 'unsupported_parameter')
  await error(call('fish/tts', { model: 's2.1-pro-free', text: 'x', references: [{ audio: 'x', text: 'x' }] }), 400, 'unsupported_parameter')
  const form = new FormData(); form.set('model', 's2.1-pro'); form.set('file', new Blob(['x']), 'sample.wav')
  const transcription = await fetch(origin + '/v1/plugins/model-services/v1/audio/transcriptions', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token }, body: form })
  assert.equal(transcription.status, 404)
  assert.equal(calls.length, 0, 'Rejected requests never reach an upstream')
  let usage = (await (await manage('accounts')).json()).accounts[0].usage
  assert.equal(usage.audioRequests, 0)
  assert.equal(usage.reservedAudioRequests, 0)

  const first = await call('bridge', { ...bridge('stream'), output: { voice: 'voice-id', format: 'mp3', speed: 1.2 },
    adapter_options: { 'fish-audio': { latency: 'balanced', sample_rate: 44100, temperature: 0.4, volume: 2 } } })
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('content-type'), 'audio/mpeg')
  const reader = first.body.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'first-')
  assert.equal(typeof releaseStream, 'function', 'First bytes arrived before the upstream finished')
  releaseStream()
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'last')
  assert.equal((await reader.read()).done, true)
  assert.deepEqual(calls[0].input, { text: 'stream', reference_id: 'voice-id', format: 'mp3',
    prosody: { speed: 1.2, volume: 2 }, latency: 'balanced', sample_rate: 44100, temperature: 0.4 })

  const compatible = await call('bridge', { ...bridge('hello', 'compatible-voice'), output: { voice: 'alloy', format: 'wav', speed: 1.1 },
    adapter_options: { 'openai-compatible': { instructions: 'speak softly' } } }, { auth: token2 })
  assert.equal(await compatible.text(), 'compatible-audio')
  assert.deepEqual(calls[1].input, { model: 'compatible-voice', input: 'hello', voice: 'alloy', response_format: 'wav', speed: 1.1, instructions: 'speak softly' })
  const selected = await call('bridge', { ...bridge('hello'), adapter_options: { 'openai-compatible': { instructions: 'soft' } } })
  assert.equal(await selected.text(), 'compatible-audio')
  assert.equal(calls[2].path, '/v1/audio/speech', 'Adapter-specific settings select the matching source for the same model')
  const legacy = await call('audio/speech', { model: 's2.1-pro-free', input: 'hello', voice: 'fish-voice', response_format: 'pcm', latency: 'low' })
  assert.equal(await legacy.text(), 'fish-audio')
  assert.deepEqual(calls[3].input, { text: 'hello', reference_id: 'fish-voice', format: 'pcm', latency: 'low' })
  const native = await call('fish/tts', { model: 's2.1-pro-free', text: '<|speaker:0|>Hi', reference_id: ['a', 'b'],
    format: 'mp3', temperature: 0.4, prosody: { volume: 2 } })
  assert.equal(await native.text(), 'fish-audio')
  assert.deepEqual(calls[4].input, { text: '<|speaker:0|>Hi', reference_id: ['a', 'b'], format: 'mp3', temperature: 0.4, prosody: { volume: 2 } })
  const unchanged = await call('audio/speech', { model: 'compatible-voice', input: 'hello', voice: 'alloy', instructions: 'soft' })
  assert.equal(await unchanged.text(), 'compatible-audio')
  assert.deepEqual(calls[5].input, { model: 'compatible-voice', input: 'hello', voice: 'alloy', instructions: 'soft' })
  const controller = new AbortController()
  const streaming = await call('bridge', bridge('cancel'), { signal: controller.signal })
  assert.equal(Buffer.from((await streaming.body.getReader().read()).value).toString(), 'first-')
  controller.abort()
  await waitFor(cancelled)
  await error(call('bridge', bridge('bad-content', 'compatible-voice')), 502, 'upstream_invalid_response')
  await error(call('bridge', bridge('fail')), 502, 'upstream_error')
  await error(call('bridge', bridge('needs-credit', 's2.1-pro')), 402, 'upstream_payment_required')
  const earlyController = new AbortController()
  const pending = call('bridge', bridge('cancel-early'), { signal: earlyController.signal })
  await waitFor(earlyRequest)
  earlyController.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await waitFor(earlyCancelled)
  for (let attempt = 0; attempt < 30; attempt++) {
    usage = (await (await manage('accounts')).json()).accounts[0].usage
    if (usage.reservedAudioRequests === 4) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await error(call('bridge', bridge('quota')), 429, 'quota_exceeded')
  usage = (await (await manage('accounts')).json()).accounts[0].usage
  assert.equal(usage.audioRequests, 7)
  assert.equal(usage.reservedAudioRequests, 4, 'Uncertain upstream outcomes remain reserved for reconciliation')
})
