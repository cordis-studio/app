import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('real host protects manual OAuth state and preserves grants on reconnect', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-fish-mcp-http-'))
  const password = randomBytes(24).toString('base64url'), admin = { username: 'fish-admin', password }, viewer = { username: 'fish-viewer', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const group = await identity.createGroup(principal, { name: 'Fish readers', permissions: ['device:read'] })
  const subject = await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })
  identity.close()
  const original = globalThis.fetch
  let registration = 0, generationCalls = 0
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input)
    if (url.hostname !== 'api.fish.audio') return original(input, options)
    assert.equal(options.redirect, 'error')
    if (url.pathname === '/oauth/register') return Response.json({ client_id: 'fixture-client-' + (++registration) })
    if (url.pathname === '/oauth/token') return Response.json({ access_token: 'fixture-private-access-' + registration,
      refresh_token: 'fixture-private-refresh-' + registration, token_type: 'Bearer', expires_in: 3600, scope: 'mcp' })
    if (url.pathname === '/mcp') {
      const method = options.method ?? 'GET'
      if (method === 'DELETE') return new Response(null, { status: 204 })
      if (method === 'GET') return new Response(null, { status: 405 })
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-private-access-' + registration)
      const rpc = JSON.parse(options.body)
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
      let result
      if (rpc.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      else if (rpc.method === 'tools/list') result = { tools: [{ name: 'text_to_speech', inputSchema: {
        type: 'object', properties: { text: { type: 'string' }, voice_id: { type: 'string' } }, required: ['text'] } }] }
      else if (rpc.method === 'tools/call' && rpc.params.name === 'text_to_speech') {
        generationCalls++
        assert.deepEqual(rpc.params.arguments, { text: 'hello', voice_id: 'voice-id' })
        result = { content: [{ type: 'text', text: '{"task_id":"remote-task","status":"running"}' }] }
      } else if (rpc.method === 'tools/call' && rpc.params.name === 'get_speech') {
        assert.equal(rpc.params.arguments.task_id, 'remote-task')
        result = { content: [{ type: 'text', text: '{"task_id":"remote-task","clips":[{"audio_url":"https://media.example/a"},{"audio_url":"https://media.example/b"}]}' }] }
      } else throw new Error('unexpected MCP method')
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result }, { headers: { 'mcp-session-id': 'fixture-session' } })
    }
    throw new Error('unexpected fixture endpoint')
  }
  let app
  t.after(async () => { globalThis.fetch = original; await app?.close(); await rm(directory, { recursive: true, force: true }) })
  async function boot() {
    app = await startApplication({ port: 0, dataDirectory: directory })
    return 'http://127.0.0.1:' + app.address.port
  }
  let origin = await boot()
  async function login(credentials) {
    const response = await original(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  let cookie = await login(admin), viewerCookie = await login(viewer)
  async function manage(path, method = 'GET', body, session = cookie, withOrigin = true) {
    return original(origin + '/v1/plugins/model-services/gateway/' + path, { method,
      headers: { Cookie: session, ...(withOrigin && { Origin: origin }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) })
  }
  const install = await original(origin + '/v1/plugins/plugin-manager/install', { method: 'POST',
    headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'model-services' }) })
  assert.equal(install.status, 200)
  assert.equal((await manage('fish-mcp/authorize/manual', 'POST', { mode: 'manual' }, viewerCookie)).status, 403)
  assert.equal((await manage('fish-mcp/authorize/manual', 'POST', { mode: 'manual' }, cookie, false)).status, 403)
  async function connect(sourceId) {
    const response = await manage('fish-mcp/authorize/manual', 'POST', { mode: 'manual', ...(sourceId && { sourceId }) })
    assert.equal(response.status, 200)
    const started = await response.json(), state = new URL(started.authorizationUrl).searchParams.get('state')
    const callbackUrl = started.redirectUri + '?state=' + state + '&code=fixture-code'
    const finish = await manage('fish-mcp/authorize/finish-manual', 'POST', { flowId: started.flowId, callbackUrl })
    assert.equal(finish.status, 200)
    return finish.json()
  }
  const first = await connect()
  const before = (await (await manage('upstreams')).json()).upstreams[0]
  assert.equal(before.id, first.sourceId); assert.equal(before.authStatus, 'connected')
  assert(!JSON.stringify(before).includes('fixture-private'))
  const account = { userId: subject.id, enabled: true, models: ['fish-mcp-tts'], period: 'monthly',
    timeZone: 'UTC', quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: 3 }
  assert.equal((await manage('accounts', 'POST', account)).status, 200)
  assert.equal((await manage('scopes', 'POST', { name: 'Fish fixture access', userIds: [subject.id], groupIds: [],
    items: [{ sourceId: before.id, model: 'fish-mcp-tts' }] })).status, 200)
  const keyResult = await manage('my/keys', 'POST', { name: 'Fixture' }, viewerCookie)
  assert.equal(keyResult.status, 200)
  const gatewayKey = (await keyResult.json()).token
  const taskPath = origin + '/v1/plugins/model-services/v1/audio/speech/tasks'
  const taskInput = { model: 'fish-mcp-tts', input: 'hello', voice: 'voice-id', idempotency_key: 'fixture-request-0001' }
  const modelHeaders = { Authorization: 'Bearer ' + gatewayKey }
  const asyncModels = await original(origin + '/v1/plugins/model-services/v1/audio/speech/models', { headers: modelHeaders })
  assert.deepEqual((await asyncModels.json()).data.map(item => item.id), ['fish-mcp-tts', `cordiss:${before.id}:fish-mcp-tts`])
  const synchronousModels = await original(origin + '/v1/plugins/model-services/v1/models', { headers: modelHeaders })
  assert(!(await synchronousModels.json()).data.some(item => item.id === 'fish-mcp-tts'))
  const submit = () => original(taskPath, { method: 'POST',
    headers: { Authorization: 'Bearer ' + gatewayKey, 'Content-Type': 'application/json' }, body: JSON.stringify(taskInput) })
  const created = await submit()
  assert.equal(created.status, 202)
  const task = await created.json()
  let progress
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setTimeout(resolve, 25))
    const response = await original(taskPath + '/' + task.id, { headers: { Authorization: 'Bearer ' + gatewayKey } })
    if (response.status !== 200) continue
    progress = await response.json()
    if (progress.status === 'completed' || progress.status === 'failed' || progress.status === 'outcome_uncertain') break
  }
  assert.equal(progress?.status, 'completed')
  assert.equal(progress.clips, 2)
  assert(!JSON.stringify(progress).includes('media.example') && !JSON.stringify(progress).includes('remote-task'))
  assert.equal((await (await submit()).json()).id, task.id)
  assert.equal(generationCalls, 1)
  const usage = (await (await manage('accounts')).json()).accounts[0].usage
  assert.equal(usage.audioRequests, 1); assert.equal(usage.reservedAudioRequests, 0)
  assert.equal((await manage('upstreams/' + first.sourceId, 'DELETE')).status, 409)
  app.host.pluginState.forPlugin('model-services').update(root => { root.fishMcpAuth.connections[0].status = 'refreshing' })
  await app.close(); app = null
  origin = await boot(); cookie = await login(admin); viewerCookie = await login(viewer)
  const expired = (await (await manage('upstreams')).json()).upstreams[0]
  assert.equal(expired.authStatus, 'reauthorization_required'); assert.equal(expired.hasLocalAuthorization, true)
  const again = await connect(first.sourceId)
  assert.equal(again.sourceId, first.sourceId)
  const after = (await (await manage('upstreams')).json()).upstreams[0]
  assert.deepEqual(after.models, before.models); assert.equal(after.authStatus, 'connected')
  assert.deepEqual((await (await manage('accounts')).json()).accounts[0].models, ['fish-mcp-tts'])
  const db = await readFile(join(directory, 'plugin-state/state.sqlite'))
  assert(!db.includes(Buffer.from('fixture-private-access')) && !db.includes(Buffer.from('fixture-private-refresh')))
  assert.equal((await manage('fish-mcp/' + first.sourceId + '/disconnect', 'POST', {})).status, 200)
  const disconnected = (await (await manage('upstreams')).json()).upstreams[0]
  assert.equal(disconnected.id, first.sourceId); assert.equal(disconnected.authStatus, 'reauthorization_required')
  assert.equal(disconnected.hasLocalAuthorization, false)
  assert.deepEqual((await (await manage('accounts')).json()).accounts[0].models, ['fish-mcp-tts'])
  const unavailable = await original(origin + '/v1/plugins/model-services/v1/audio/speech/models', { headers: modelHeaders })
  assert.deepEqual((await unavailable.json()).data, [])
})
