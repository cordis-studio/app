import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as httpServer, request as httpRequest } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createFishMcpProxyFetch, createGoogleProxyFetch } from '../plugins/external-storage/google-proxy-fetch.js'
import { probeFishMcp, routeFishMcpFetch } from '../plugins/model-services/fish-mcp-egress.js'
import { createFishMcpAuth } from '../plugins/model-services/fish-mcp-auth.js'
import { openFishClient } from '../plugins/model-services/fish-mcp-jobs.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { requireGoogleProxyBackend, requireGoogleProxyTlsContract } from '../src/google-proxy-contract.js'
import { startPrivateEgressGuard } from '../scripts/google-private-egress-guard.mjs'

const { createModelServicesPlugin } = await import(process.env.CORDISS_TEST_MODEL_BUNDLE === '1'
  ? '../plugins/model-services/dist/backend.mjs' : '../plugins/model-services/backend.mjs')

async function listen(t, server) {
  const sockets = new Set()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { for (const socket of sockets) socket.destroy(); if (server.listening) await new Promise(resolve => server.close(resolve)) })
  return server.address().port
}

test('Fish OAuth and MCP use the pinned, authenticated proxy with TLS; other destinations are rejected', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-fish-egress-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certFile = join(directory, 'cert.pem'), keyFile = join(directory, 'key.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=api.fish.audio', '-addext', 'subjectAltName=DNS:api.fish.audio', '-out', certFile, '-keyout', keyFile], { stdio: 'ignore' })
  const certificate = await readFile(certFile), origins = [], tunnels = []
  const origin = httpsServer({ cert: certificate, key: await readFile(keyFile) }, async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    origins.push({ path: request.url, method: request.method, authorization: request.headers.authorization,
      proxyAuthorization: request.headers['proxy-authorization'], pin: request.headers['x-cordiss-expected-ip'] })
    if (request.url === '/oauth/register') return response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"client_id":"fixture"}')
    if (request.url !== '/mcp') return response.writeHead(404).end()
    if (request.method === 'DELETE') return response.writeHead(204).end()
    if (request.method === 'GET') return response.writeHead(405).end()
    const rpc = JSON.parse(body)
    if (rpc.method === 'notifications/initialized') return response.writeHead(202).end()
    const result = rpc.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { tools: [] }
    response.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'fixture-session' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
  })
  const originPort = await listen(t, origin)
  const proxy = httpServer()
  proxy.on('connect', (request, client, head) => {
    tunnels.push({ target: request.url, authorization: request.headers.authorization,
      proxyAuthorization: request.headers['proxy-authorization'], pin: request.headers['x-cordiss-expected-ip'] })
    const upstream = connect(originPort, '127.0.0.1')
    upstream.once('error', () => client.destroy()); client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    upstream.once('connect', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head); client.pipe(upstream).pipe(client) })
  })
  const proxyPort = await listen(t, proxy)
  const username = 'internal-' + randomBytes(12).toString('hex'), password = randomBytes(32).toString('base64url')
  const transport = createFishMcpProxyFetch({ version: 1, host: '127.0.0.1', port: proxyPort, username, password },
    { resolve: async () => [{ address: '1.1.1.1', family: 4 }], tlsCa: certificate })
  t.after(() => transport.close())
  const google = createGoogleProxyFetch({ version: 1, host: '127.0.0.1', port: proxyPort, username, password })
  t.after(() => google.close())
  await assert.rejects(google('https://api.fish.audio/mcp'), /invalid_google_target/)
  const registered = await transport('https://api.fish.audio/oauth/register', { method: 'POST', redirect: 'error', body: '{}' })
  assert.equal((await registered.json()).client_id, 'fixture')
  const client = await openFishClient('fixture-access', transport, AbortSignal.timeout(5000))
  assert.deepEqual((await client.listTools()).tools, [])
  await client.close()
  assert(tunnels.length >= 3)
  assert(tunnels.every(tunnel => tunnel.target === 'api.fish.audio:443' && tunnel.pin === '1.1.1.1' &&
    tunnel.proxyAuthorization === 'Basic ' + Buffer.from(username + ':' + password).toString('base64') && tunnel.authorization === undefined))
  assert(origins.some(item => item.path === '/mcp' && item.authorization === 'Bearer fixture-access'))
  assert(origins.every(item => item.proxyAuthorization === undefined && item.pin === undefined))
  for (const url of ['https://api.fish.audio.example/mcp', 'http://api.fish.audio/mcp',
    'https://api.fish.audio/mcp?access_token=fixture', 'https://api.fish.audio/v1/audio', 'https://user@api.fish.audio/mcp']) {
    await assert.rejects(transport(url, { redirect: 'error' }), /invalid_fish_target/)
  }
  await assert.rejects(transport('https://api.fish.audio/oauth/token', { method: 'GET', redirect: 'error' }), /invalid_google_request/)
  await assert.rejects(transport('https://api.fish.audio/mcp', { method: 'GET', redirect: 'follow' }), /invalid_google_request/)
  await assert.rejects(transport('https://api.fish.audio/mcp', { headers: { 'x-cordiss-gateway-download': '1' } }), /invalid_google_request/)
})

test('only Fish MCP traffic uses the optional egress; non-Fish traffic keeps its original transport', async () => {
  const calls = [], normal = async () => calls.push('normal'), fish = async () => calls.push('fish')
  assert.equal(routeFishMcpFetch(normal), normal)
  const routed = routeFishMcpFetch(normal, fish)
  for (const url of ['https://api.fish.audio/mcp', 'https://api.fish.audio/oauth/register',
    'https://api.fish.audio/oauth/token', 'http://api.fish.audio/mcp?query=invalid']) await routed(url)
  for (const url of ['https://api.fish.audio/v1/audio', 'https://example.com/mcp']) await routed(url)
  assert.deepEqual(calls, ['fish', 'fish', 'fish', 'fish', 'normal', 'normal'])
})

test('an outage before refresh keeps the token for a safe later retry', async () => {
  let state = { fishMcpAuth: { flows: [], connections: [{ id: 'fixture', status: 'ready',
    clientId: 'client', accessToken: 'expired', refreshToken: 'fixture-refresh', expiresAt: 1 }] } }
  const read = () => structuredClone(state)
  const update = apply => { const next = structuredClone(state); const result = apply(next); state = next; return result }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  let available = false, tokenCalls = 0, probes = 0
  const check = async (url, options) => {
    probes++
    assert.equal(url, 'https://api.fish.audio/mcp'); assert.equal(options.method, 'GET')
    assert.equal(new Headers(options.headers).has('authorization'), false)
    return new Response(null, { status: available ? 401 : 503 })
  }
  const auth = createFishMcpAuth({ read, update, fail, now: () => 5000, probe: signal => probeFishMcp(check, signal),
    fetcher: async () => { tokenCalls++; return Response.json({ access_token: 'renewed', refresh_token: 'next', token_type: 'Bearer', expires_in: 3600 }) } })
  await assert.rejects(auth.token('fixture'), { code: 'oauth_unavailable' })
  assert.equal(state.fishMcpAuth.connections[0].status, 'ready')
  assert.equal(tokenCalls, 0)
  available = true
  assert.equal(await auth.token('fixture'), 'renewed')
  assert.equal(state.fishMcpAuth.connections[0].refreshToken, 'next')
  assert.equal(tokenCalls, 1); assert.equal(probes, 2)
})

test('a grant replaced during the connectivity check is not refreshed with the old client', async () => {
  let state = { fishMcpAuth: { flows: [], connections: [{ id: 'fixture', grantId: 'old', status: 'ready',
    clientId: 'old-client', accessToken: 'expired', refreshToken: 'same-refresh', expiresAt: 1 }] } }
  const read = () => structuredClone(state)
  const update = apply => { const next = structuredClone(state); const result = apply(next); state = next; return result }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  let release, tokenCalls = 0
  const auth = createFishMcpAuth({ read, update, fail, now: () => 5000,
    probe: () => new Promise(resolve => { release = resolve }),
    fetcher: async () => { tokenCalls++; throw new Error('must not exchange') } })
  const pending = auth.token('fixture')
  state.fishMcpAuth.connections[0].grantId = 'new'
  state.fishMcpAuth.connections[0].clientId = 'new-client'
  release()
  await assert.rejects(pending, { code: 'oauth_reauthorization_required' })
  assert.equal(tokenCalls, 0)
  assert.equal(state.fishMcpAuth.connections[0].status, 'ready')
})

test('a failed old exchange cannot invalidate a replacement grant', async () => {
  let state = { fishMcpAuth: { flows: [], connections: [{ id: 'fixture', grantId: 'old', status: 'ready',
    clientId: 'old-client', accessToken: 'expired', refreshToken: 'old-refresh', expiresAt: 1 }] } }
  const read = () => structuredClone(state)
  const update = apply => { const next = structuredClone(state); const result = apply(next); state = next; return result }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  let rejectExchange
  const auth = createFishMcpAuth({ read, update, fail, now: () => 5000,
    fetcher: () => new Promise((_, reject) => { rejectExchange = reject }) })
  const pending = auth.token('fixture')
  state.fishMcpAuth.connections[0] = { id: 'fixture', grantId: 'new', status: 'refreshing',
    clientId: 'new-client', accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 1 }
  rejectExchange(new Error('uncertain'))
  await assert.rejects(pending, { code: 'oauth_outcome_uncertain' })
  assert.equal(state.fishMcpAuth.connections[0].status, 'refreshing')
})

test('Fish egress is an explicit trusted launch setting and requires the internal proxy', async () => {
  await assert.rejects(startApplication({ dataDirectory: '/tmp/cordiss-unused-fish-egress', fishMcpEgress: true }),
    /Invalid internal egress configuration/)
  await assert.rejects(startApplication({ dataDirectory: '/tmp/cordiss-unused-fish-egress' }, { fishMcpEgress: true }),
    /Invalid Fish MCP egress configuration/)
  await assert.rejects(startApplication({ dataDirectory: '/tmp/cordiss-unused-fish-egress' }, { fishMcpEgress: '1' }),
    /Invalid Fish MCP egress configuration/)
})

test('the internal gateway and plugin must explicitly support Fish egress', () => {
  assert.throws(() => requireGoogleProxyTlsContract('proxy-services', { internalProxyTlsContractVersion: 1 }, true,
    undefined, false, undefined, true), /Fish MCP gateway resolution contract/)
  assert.throws(() => requireGoogleProxyTlsContract('model-services', {}, true, undefined, false, undefined, true), /Fish MCP egress contract/)
  assert.throws(() => requireGoogleProxyBackend({ id: 'model-services', entries: {} }, true, true), /Fish MCP egress backend/)
  assert.doesNotThrow(() => requireGoogleProxyTlsContract('model-services', { fishMcpEgressContractVersion: 1 }, true,
    undefined, false, undefined, true))
})

test('the pinned gateway guard permits Fish DNS resolution only when explicitly enabled', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-fish-guard-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const certFile = join(directory, 'cert.pem'), keyFile = join(directory, 'key.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-out', certFile, '-keyout', keyFile], { stdio: 'ignore' })
  const certificate = await readFile(certFile), calls = []
  const gateway = httpsServer({ cert: certificate, key: await readFile(keyFile) }, (_request, response) => {
    response.writeHead(204, { 'X-CordisS-Pinned-IP': '1', 'X-CordisS-Gateway-Resolve': '1', 'Content-Length': '0',
      Connection: 'keep-alive' }).end()
  })
  gateway.on('connect', (request, socket) => {
    calls.push(request.url)
    socket.write('HTTP/1.1 200 Connection Established\r\nX-CordisS-Resolved-IP: 1.1.1.1\r\n\r\n')
  })
  const gatewayPort = await listen(t, gateway), credentials = { username: 'fixture', password: randomBytes(32).toString('base64url') }
  const disabled = await startPrivateEgressGuard({ port: gatewayPort, certificate, ...credentials, gatewayResolveEnabled: true })
  const enabled = await startPrivateEgressGuard({ port: gatewayPort, certificate, ...credentials, gatewayResolveEnabled: true, fishMcpResolveEnabled: true })
  t.after(async () => { await disabled.close(); await enabled.close() })
  async function requestTarget(guard, host) {
    const { port, username, password } = guard.endpoint
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, method: 'CONNECT', path: host + ':443', signal: AbortSignal.timeout(5000),
        headers: { host: host + ':443', 'proxy-authorization': 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
          'x-cordiss-gateway-resolve': '1' } })
      request.once('error', reject)
      request.once('connect', (result, socket) => { socket.destroy(); resolve(result.statusCode) })
      request.end()
    })
    return response
  }
  assert.equal(await requestTarget(disabled, 'api.fish.audio'), 502)
  assert.equal(await requestTarget(enabled, 'unrelated.example'), 502)
  assert.equal(await requestTarget(enabled, 'api.fish.audio'), 200)
  assert.equal(await requestTarget(enabled, 'www.googleapis.com'), 200)
  assert.deepEqual(calls, ['api.fish.audio:443', 'www.googleapis.com:443'])
})

test('the model plugin uses the provided Fish egress for a complete synthetic authorization', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-fish-host-egress-'))
  const credentials = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  const { principal } = await identity.login(credentials)
  identity.close()
  const calls = []
  const fishMcpFetcher = async (url, options) => {
    calls.push({ path: new URL(url).pathname, method: options.method })
    if (new URL(url).pathname === '/oauth/register') return Response.json({ client_id: 'fixture-client' })
    return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer', expires_in: 3600 })
  }
  const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
  let app, dispose
  t.after(async () => { await dispose?.(); await app?.close(); await rm(directory, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({ isActiveUser: id => id === principal.id, fishMcpFetcher }),
    { grants: ['device:read'], credentials: 1, config: {} })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  async function action(path, body) {
    return fetch(origin + '/v1/plugins/model-services/gateway/fish-mcp/authorize/' + path, { method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  }
  const started = await action('manual', { mode: 'manual' })
  assert.equal(started.status, 200)
  const flow = await started.json(), state = new URL(flow.authorizationUrl).searchParams.get('state')
  const finished = await action('finish-manual', { flowId: flow.flowId, callbackUrl: flow.redirectUri + '?state=' + state + '&code=fixture' })
  assert.equal(finished.status, 200)
  assert.equal((await finished.json()).status, 'connected')
  assert.deepEqual(calls, [{ path: '/oauth/register', method: 'POST' }, { path: '/oauth/token', method: 'POST' }])
})
