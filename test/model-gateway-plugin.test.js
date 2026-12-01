import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { startApplication } from '../src/application.js'
import { createHost } from '../src/host.js'
import { administratorPermissions } from '../src/configuration.js'

const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
const backendModule = await import(process.env.CORDISS_TEST_MODEL_BUNDLE === '1'
  ? '../plugins/model-services/dist/backend.mjs' : '../plugins/model-services/backend.mjs')
const backend = backendModule.default
const safeUsage = { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }

test('hosts without optional plugin state retain the existing model services', async t => {
  const host = await createHost()
  t.after(() => host.close())
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => ({ id: 'admin', kind: 'user', credential: { kind: 'session' },
      permissions: ['device:read', 'plugins:develop'] }))
    ctx.provide('platformAuthorize', () => true)
  })
  await mountServerPlugin(host, manifest, backend, { grants: ['device:read'], config: {} })
  const { port } = await host.listen(0)
  const base = `http://127.0.0.1:${port}/v1/plugins/model-services/`
  assert.deepEqual((await (await fetch(base + 'services')).json()).services, [])
  assert.equal((await (await fetch(base + 'gateway/overview')).json()).available, false)
  assert.equal((await fetch(base + 'v1/models')).status, 404)
})

test('gateway keeps secrets and quotas in scoped encrypted state and proxies actual JSON and SSE usage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-gateway-'))
  const admin = { username: 'gateway-fixture-admin', password: randomBytes(24).toString('base64url') }
  const viewer = { username: 'gateway-fixture-viewer', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const readers = await identity.createGroup(principal, { name: 'Gateway readers', permissions: ['device:read'] })
  await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [readers.id] })
  identity.close()

  const upstreamSecret = 'fixture-secret-' + randomBytes(24).toString('hex')
  const requests = []
  let release
  let arrived
  let waitForArrival
  function gate() {
    waitForArrival = new Promise(resolve => { arrived = resolve })
    return new Promise(resolve => { release = resolve })
  }
  let pending
  const upstream = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(request.url, body.model === 'root-model' ? '/chat/completions' : '/v1/chat/completions')
    requests.push({ authorization: request.headers.authorization, body })
    assert.equal(request.headers.authorization, 'Bearer ' + upstreamSecret)
    if (body.model === 'slow') { arrived(); await pending }
    if (body.model === 'failed') { response.writeHead(401); response.end('private upstream detail'); return }
    if (body.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"id":"sample","choices":[{"delta":{"content":"hello"}}]}\n\n')
      await new Promise(resolve => setTimeout(resolve, 15))
      response.end('data: ' + JSON.stringify({ choices: [], usage: safeUsage }) + '\n\ndata: [DONE]\n\n')
      return
    }
    const usage = body.model === 'no-usage' ? {} : { usage: body.model === 'over' ?
      { prompt_tokens: 9000, completion_tokens: 999, total_tokens: 9999 } : safeUsage }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ id: 'sample', object: 'chat.completion', choices: [], ...usage }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamRootUrl = `http://127.0.0.1:${upstream.address().port}`
  const upstreamUrl = upstreamRootUrl + '/v1'
  let app
  let dispose
  t.after(async () => {
    release?.()
    await dispose?.()
    await app?.close()
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() })
    await rm(directory, { recursive: true, force: true })
  })
  async function boot() {
    app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
    dispose = await mountServerPlugin(app.host, manifest, backendModule.createModelServicesPlugin({ isActiveUser: id => id === principal.id }),
      { grants: ['device:read'], credentials: 1, config: {} })
    return `http://127.0.0.1:${app.address.port}`
  }
  async function login(origin, credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  let origin = await boot()
  let cookie = await login(origin, admin)
  const viewerCookie = await login(origin, viewer)
  const prefix = '/v1/plugins/model-services/'
  const manage = (path, { method = 'GET', input, session = cookie, originHeader = true } = {}) => fetch(origin + prefix + path, {
    method, headers: { Cookie: session, ...(originHeader && { Origin: origin }), ...(input && { 'Content-Type': 'application/json' }) },
    ...(input && { body: JSON.stringify(input) }),
  })
  let response = await manage('gateway/overview')
  assert.equal(response.status, 200)
  assert.deepEqual({ available: (await response.clone().json()).available, canManage: (await response.json()).canManage },
    { available: true, canManage: true })
  assert.equal((await manage('gateway/upstreams', { session: viewerCookie })).status, 403)
  assert.equal((await manage('gateway/upstreams', { method: 'POST', originHeader: false,
    input: { name: 'Denied', baseUrl: upstreamUrl, credential: upstreamSecret, models: [], enabled: true } })).status, 403)
  response = await manage('gateway/upstreams', { method: 'POST', input: {
    name: 'Fixture', baseUrl: upstreamUrl, credential: upstreamSecret,
    models: ['fixture', 'slow', 'no-usage', 'failed'], enabled: true,
  } })
  assert.equal(response.status, 200)
  const addedSource = (await response.json()).upstream
  assert.equal(addedSource.hasCredential, true)
  assert(!JSON.stringify(addedSource).includes(upstreamSecret))
  response = await manage('gateway/upstreams', { method: 'POST', input: {
    name: 'No credential', baseUrl: upstreamUrl, credential: '', models: [], enabled: false,
  } })
  const noCredential = (await response.json()).upstream
  const summaryResponse = await manage('gateway/upstreams-summary')
  assert.equal(summaryResponse.status, 200)
  const summary = await summaryResponse.json()
  assert.equal(summary.upstreams.length, 2)
  assert.equal(Object.hasOwn(summary.upstreams.find(item => item.id === addedSource.id), 'models'), false)
  assert.equal(JSON.stringify(summary).includes(upstreamSecret), false)
  const detailResponse = await manage(`gateway/upstreams/${addedSource.id}/detail`)
  assert.equal(detailResponse.status, 200)
  assert.deepEqual((await detailResponse.json()).upstreams[0].models, addedSource.models)
  assert.equal((await manage('gateway/upstreams-summary', { session: viewerCookie })).status, 403)
  response = await manage(`gateway/upstreams/${noCredential.id}`, { method: 'PUT', input: {
    name: 'No credential updated', baseUrl: upstreamUrl, models: [], enabled: false,
  } })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).upstream.hasCredential, false)
  response = await manage('gateway/accounts', { method: 'POST', input: { userId: principal.id, enabled: true, models: null,
    quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, period: 'lifetime' } })
  assert.equal(response.status, 200)
  response = await manage('gateway/scopes', { method: 'POST', input: { name: 'Fixture models', userIds: [principal.id],
    items: ['fixture', 'slow', 'no-usage', 'failed'].map(model => ({ sourceId: addedSource.id, model })) } })
  assert.equal(response.status, 200)
  const scope = (await response.json()).scope
  response = await manage('gateway/keys', { method: 'POST', input: { name: 'Family', quotaTokens: 5000, ownerId: principal.id } })
  assert.equal(response.status, 200)
  const { key, token } = await response.json()
  assert.match(token, /^cgk_/)
  assert(!JSON.stringify(await (await manage('gateway/keys')).json()).includes(token))
  const gateway = (path, input, secret = token) => fetch(origin + prefix + 'v1/' + path, {
    method: input ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + secret,
      ...(input && { 'Content-Type': 'application/json' }) }, ...(input && { body: JSON.stringify(input) }),
  })
  assert.equal((await gateway('models', null, 'invalid')).status, 401)
  assert.deepEqual((await (await gateway('models')).json()).data.map(row => row.id), ['failed', 'fixture', 'no-usage', 'slow'])
  const body = { model: 'fixture', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 100 }
  response = await gateway('chat/completions', body)
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).usage, safeUsage)
  const sourceUsage = await manage(`gateway/upstreams/${addedSource.id}/usage`)
  assert.equal(sourceUsage.status, 200)
  const sourceRecords = await sourceUsage.json()
  assert.equal(sourceRecords.records.length, 1); assert.equal(sourceRecords.records[0].model, 'fixture')
  assert(!JSON.stringify(sourceRecords).includes(upstreamSecret)); assert(!JSON.stringify(sourceRecords).includes(token))
  assert.equal((await (await manage(`gateway/upstreams/${noCredential.id}/usage`)).json()).records.length, 0)
  assert.equal((await manage(`gateway/upstreams/${addedSource.id}/usage`, { session: viewerCookie })).status, 403)
  response = await gateway('chat/completions', { ...body, stream: true })
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  assert.match(await response.text(), /\[DONE\]/)
  assert.deepEqual(requests.at(-1).body.stream_options, { include_usage: true })
  assert.notEqual(requests.at(-1).authorization, 'Bearer ' + token)
  const newest = await (await manage(`gateway/upstreams/${addedSource.id}/usage?limit=1`)).json()
  assert.equal(newest.records.length, 1); assert.equal(newest.hasMore, true)
  const older = await (await manage(`gateway/upstreams/${addedSource.id}/usage?limit=1&before=${encodeURIComponent(newest.nextCursor)}`)).json()
  assert.equal(older.records.length, 1); assert.notEqual(newest.records[0].id, older.records[0].id); assert.equal(older.hasMore, false)
  let listed = await (await manage('gateway/keys')).json()
  assert.equal(listed.keys[0].usedTokens, 14)
  assert.equal(listed.keys[0].reservedTokens, 0)

  pending = gate()
  const first = gateway('chat/completions', { ...body, model: 'slow' })
  await waitForArrival
  response = await gateway('chat/completions', { ...body, model: 'slow' })
  assert.equal(response.status, 429)
  assert.equal((await response.json()).error.code, 'quota_exceeded')
  release()
  assert.equal((await first).status, 200)
  release = undefined
  response = await gateway('chat/completions', { ...body, model: 'no-usage' })
  assert.equal(response.status, 200)
  const records = (await (await manage('gateway/usage')).json()).records
  const unknown = records.find(row => row.model === 'no-usage')
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.totalTokens, null)
  assert(unknown.reservedTokens > 0)
  response = await manage(`gateway/usage/${unknown.id}/reconcile`, { method: 'POST',
    input: { promptTokens: 4, completionTokens: 3, totalTokens: 7 } })
  assert.equal(response.status, 200)
  listed = await (await manage('gateway/keys')).json()
  assert.equal(listed.keys[0].usedTokens, 28)
  assert.equal(listed.keys[0].reservedTokens, 0)

  response = await gateway('chat/completions', { ...body, model: 'failed' })
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /private upstream detail|fixture-secret/)
  let failed = (await (await manage('gateway/usage')).json()).records.find(row => row.model === 'failed')
  assert.equal(failed.status, 'unknown')
  assert(failed.reservedTokens > 0)
  await manage(`gateway/usage/${failed.id}/reconcile`, { method: 'POST',
    input: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } })

  // A crashed request retains its reservation and may be reconciled after the
  // maximum request lifetime. It cannot be reconciled while still live.
  app.host.pluginState.forPlugin('model-services').update(root => {
    root.records.push({ id: 'orphan-fixture', keyId: key.id, model: 'fixture', status: 'pending',
      promptTokens: null, completionTokens: null, totalTokens: null, reservedTokens: 321, createdAt: new Date().toISOString() })
    root.keys.find(row => row.id === key.id).reservedTokens += 321
    for (let index = 0; index < 201; index++) root.records.push({ id: `history-${index}`, keyId: key.id,
      model: 'fixture', status: 'completed', promptTokens: 0, completionTokens: 0, totalTokens: 0,
      reservedTokens: 0, createdAt: new Date().toISOString() })
    root.jobs.push({ id: 'legacy-task', recordId: 'history-0', sourceId: noCredential.id })
  })
  const legacy = await (await manage(`gateway/upstreams/${noCredential.id}/usage`)).json()
  assert.deepEqual(legacy.records.map(item => item.id), ['history-0'])
  assert.equal(legacy.hasUnattributedHistory, true)
  assert((await (await manage('gateway/usage')).json()).records.some(row => row.id === 'orphan-fixture'))
  response = await manage('gateway/usage/orphan-fixture/reconcile', { method: 'POST',
    input: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } })
  assert.equal(response.status, 404)
  const db = new DatabaseSync(join(directory, 'plugin-state/state.sqlite'), { readOnly: true })
  const row = db.prepare('SELECT value FROM plugin_state WHERE id = ?').get('model-services')
  const encrypted = Buffer.from(row.value)
  assert(!encrypted.includes(Buffer.from(upstreamSecret)))
  assert(!encrypted.includes(Buffer.from(token)))
  db.close()

  await dispose(); dispose = undefined
  await app.close(); app = undefined
  origin = await boot()
  cookie = await login(origin, admin)
  assert.equal((await gateway('models')).status, 200)
  listed = await (await manage('gateway/keys')).json()
  assert.equal(listed.keys[0].usedTokens, 28)
  assert.equal(listed.keys[0].reservedTokens, 321)
  assert.equal(listed.keys[0].id, key.id)
  app.host.pluginState.forPlugin('model-services').update(root => {
    root.records.find(row => row.id === 'orphan-fixture').createdAt = new Date(Date.now() - 12 * 60 * 1000).toISOString()
  })
  response = await manage('gateway/usage/orphan-fixture/reconcile', { method: 'POST',
    input: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } })
  assert.equal(response.status, 200)
  assert.equal((await (await manage('gateway/keys')).json()).keys[0].reservedTokens, 0)

  // A dishonest or unusual upstream may report more tokens than reserved;
  // expose the actual charge and fail closed on subsequent requests.
  response = await manage(`gateway/upstreams/${addedSource.id}`, { method: 'PUT', input: {
    name: 'Fixture', baseUrl: upstreamUrl, models: ['over'], enabled: true,
  } })
  assert.equal(response.status, 200)
  response = await manage(`gateway/scopes/${scope.id}`, { method: 'PUT', input: { name: 'Fixture models', userIds: [principal.id],
    items: [{ sourceId: addedSource.id, model: 'over' }] } })
  assert.equal(response.status, 200)
  assert.equal((await gateway('chat/completions', { ...body, model: 'over' })).status, 200)
  listed = await (await manage('gateway/keys')).json()
  assert.equal(listed.keys[0].usedTokens, 10027)
  assert.equal((await gateway('chat/completions', { ...body, model: 'over' })).status, 429)
  // Some providers document the origin root as their OpenAI-compatible base
  // URL. Do not inject /v1 when the administrator did not configure it.
  response = await manage('gateway/upstreams', { method: 'POST', input: {
    name: 'Root path', baseUrl: upstreamRootUrl, credential: upstreamSecret, models: ['root-model'], enabled: true,
  } })
  assert.equal(response.status, 200)
  const rootSource = (await response.json()).upstream
  assert.equal(rootSource.baseUrl, upstreamRootUrl + '/')
  response = await manage('gateway/scopes', { method: 'POST', input: { name: 'Root model', userIds: [principal.id],
    items: [{ sourceId: rootSource.id, model: 'root-model' }] } })
  assert.equal(response.status, 200)
  response = await manage('gateway/keys', { method: 'POST', input: { name: 'Root path client', quotaTokens: 5000, ownerId: principal.id } })
  const rootToken = (await response.json()).token
  assert.equal((await gateway('chat/completions', { ...body, model: 'root-model' }, rootToken)).status, 200)
  assert.equal((await manage(`gateway/keys/${key.id}`, { method: 'DELETE' })).status, 200)
  assert.equal((await gateway('models')).status, 401)
})
