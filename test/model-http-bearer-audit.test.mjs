import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { execFile } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createModelServicesPlugin } from '../plugins/model-services/backend.mjs'

const oldToken = 'cgk_' + 'q'.repeat(43)
const exec = promisify(execFile)
const isPrivate = ip => /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip)
const lanAddress = Object.values(networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal && isPrivate(item.address))?.address
const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))

test('forged origin and forwarding headers cannot widen synthetic model Bearer permissions', { timeout: 30000 }, async t => {
  if (!lanAddress) return t.skip('No non-loopback private IPv4 available')
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-http-audit-'))
  let identity, fakeUpstream, app, tlsProxy, dispose
  t.after(async () => {
    identity?.close()
    await dispose?.()
    if (tlsProxy?.listening) { tlsProxy.closeAllConnections(); await new Promise(done => tlsProxy.close(done)) }
    await app?.close()
    if (fakeUpstream?.listening) { fakeUpstream.closeAllConnections(); await new Promise(done => fakeUpstream.close(done)) }
    await rm(directory, { recursive: true, force: true })
  })
  identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  const admin = { username: 'synthetic-http-audit', password: randomBytes(24).toString('base64url') }
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const principal = (await identity.login(admin)).principal
  const proxy = identity.credentialCenter.forPlugin('proxy-services').issue({ type: 'proxy-subscription', id: 'synthetic-subscription',
    resourceId: 'synthetic-subscription', subjectId: principal.id, name: 'synthetic-subscription' })
  identity.close(); identity = null
  let forwarded = 0
  fakeUpstream = createServer((request, response) => {
    if (request.method === 'POST') forwarded++
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, data: [] }))
  })
  fakeUpstream.listen(0, '127.0.0.1'); await once(fakeUpstream, 'listening')
  app = await startApplication({ port: 0, bindHost: lanAddress, dataDirectory: directory, pluginStore: [] })
  const keyFile = join(directory, 'synthetic-tls-key.pem'), certFile = join(directory, 'synthetic-tls-cert.pem')
  await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
    '-days', '1', '-subj', '/CN=synthetic-lan-audit', '-addext', `subjectAltName=IP:${lanAddress}`])
  const certificate = await readFile(certFile), privateKey = await readFile(keyFile)
  tlsProxy = createHttpsServer({ key: privateKey, cert: certificate }, (incoming, outgoing) => {
    const upstream = httpRequest({ hostname: lanAddress, port: app.address.port, method: incoming.method, path: incoming.url, headers: incoming.headers }, result => {
      outgoing.writeHead(result.statusCode, result.headers); result.pipe(outgoing)
    })
    upstream.on('error', () => { outgoing.writeHead(502); outgoing.end() }); incoming.pipe(upstream)
  })
  tlsProxy.listen(0, lanAddress); await once(tlsProxy, 'listening')
  app.host.pluginState.forPlugin('model-services').update(root => Object.assign(root, {
    version: 1, upstreams: [{ id: 'fixture', name: 'fixture', provider: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${fakeUpstream.address().port}/v1/`, credential: 'synthetic-upstream-only',
      models: ['allowed', 'denied'], enabled: true, capabilities: ['chat', 'messages', 'gemini'] }],
    keys: [{ id: 'old-restricted-key', name: 'old', ownerId: null, enabled: true,
      digest: createHash('sha256').update(oldToken).digest('hex'), models: ['allowed'], quotaTokens: null,
      usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
    accounts: [], modelScopes: [], modelGroupPolicies: [], records: [], jobs: [], oauthSessions: [],
    legacyModelSnapshot: { fixture: ['allowed'] }, totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }))
  dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin({}), { grants: ['device:read'], credentials: 1, config: {} })
  const base = `http://${lanAddress}:${app.address.port}/v1/plugins/model-services/`
  const tlsList = headers => new Promise((resolve, reject) => {
    const req = httpsRequest({ hostname: lanAddress, port: tlsProxy.address().port, path: '/v1/plugins/model-services/v1/models',
      method: 'GET', headers, ca: certificate }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode,
        payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    }); req.on('error', reject); req.end()
  })
  const forged = { Host: 'secure.fixture.invalid', Origin: 'https://secure.fixture.invalid',
    Forwarded: 'for=127.0.0.1;proto=https;host=secure.fixture.invalid', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'secure.fixture.invalid' }
  const modelList = async headers => {
    const response = await fetch(base + 'v1/models', { headers }); return { status: response.status, payload: await response.json() }
  }
  const plain = await modelList({ Authorization: `Bearer ${oldToken}` })
  const spoofed = await modelList({ ...forged, Authorization: `Bearer ${oldToken}` })
  assert.equal(plain.status, 200); assert.equal(spoofed.status, 200)
  assert.deepEqual(spoofed.payload, plain.payload)
  assert.deepEqual(plain.payload.data.map(row => row.id), ['allowed'])
  const { Host: _ignoredHost, ...forgedTls } = forged
  const overTls = await tlsList({ Authorization: `Bearer ${oldToken}` })
  const overTlsSpoofed = await tlsList({ ...forgedTls, Authorization: `Bearer ${oldToken}` })
  assert.equal(overTls.status, 200); assert.deepEqual(overTls.payload, plain.payload)
  assert.deepEqual(overTlsSpoofed, overTls)
  await assert.rejects(tlsList({ ...forged, Authorization: `Bearer ${oldToken}` }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  assert.equal((await tlsList(forgedTls)).status, 401)
  assert.equal((await tlsList({ ...forgedTls, Authorization: `Bearer ${proxy.token}` })).status, 401)
  assert.equal((await modelList(forged)).status, 401)
  assert.equal((await modelList({ ...forged, Authorization: 'Bearer invalid' })).status, 401)
  assert.equal((await modelList({ ...forged, Authorization: `Bearer ${proxy.token}` })).status, 401)
  const chat = async model => fetch(base + 'v1/chat/completions', { method: 'POST',
    headers: { ...forged, Authorization: `Bearer ${oldToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1 }) })
  assert.equal((await chat('denied')).status, 403); assert.equal(forwarded, 0)
  assert.equal((await chat('allowed')).status, 200); assert.equal(forwarded, 1)
  const ambiguous = await fetch(base + 'v1/messages', { method: 'POST', headers: { ...forged,
    Authorization: `Bearer ${oldToken}`, 'x-api-key': oldToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'allowed', messages: [{ role: 'user', content: 'synthetic' }] }) })
  assert.equal(ambiguous.status, 401)
  const modelCredentials = app.host.context.get('platformCredentials', false).forPlugin('model-services')
  modelCredentials.setDisabled('model-api', 'old-restricted-key', true)
  assert.equal((await modelList({ ...forged, Authorization: `Bearer ${oldToken}` })).status, 401)
  assert.equal((await tlsList({ ...forgedTls, Authorization: `Bearer ${oldToken}` })).status, 401)
  modelCredentials.setDisabled('model-api', 'old-restricted-key', false)
  modelCredentials.revoke('model-api', 'old-restricted-key')
  assert.equal((await modelList({ ...forged, Authorization: `Bearer ${oldToken}` })).status, 401)
  assert.equal((await tlsList({ ...forgedTls, Authorization: `Bearer ${oldToken}` })).status, 401)
})
