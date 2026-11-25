import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createModelServicesPlugin } from '../plugins/model-services/dist/backend.mjs'

const exec = promisify(execFile), modelKey = 'cgk_' + 'q'.repeat(43), upstreamKey = 'synthetic-upstream-key'
const manifest = JSON.parse(await readFile(new URL('../plugins/model-services/cordiss.plugin.json', import.meta.url), 'utf8'))
function call(base, path, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(path, base), request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const out = request(url, { method, headers, ...(url.protocol === 'https:' && { rejectUnauthorized: false }) }, response => {
      const chunks = []; response.on('data', value => chunks.push(value)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }))
    })
    out.on('error', reject); out.end(body)
  })
}

test('model Bearer authorization and scope are independent of Host/Origin/forwarded headers on LAN HTTP and HTTPS', { timeout: 20000 }, async t => {
  const lan = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address
  if (!lan) return t.skip('A non-loopback IPv4 interface is required')
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-dual-bearer-'))
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ username: 'synthetic-admin', password: randomBytes(24).toString('base64url'), permissions: administratorPermissions })
  identity.close()
  let upstreamCalls = 0, substituted = true
  const upstream = createHttpServer(async (req, res) => {
    for await (const _chunk of req) { /* synthetic data */ }
    upstreamCalls++; substituted &&= req.headers.authorization === 'Bearer ' + upstreamKey
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}')
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const app = await startApplication({ port: 0, bindHost: lan, dataDirectory: dir, pluginStore: [] })
  app.host.pluginState.forPlugin('model-services').update(root => Object.assign(root, {
    version: 1, upstreams: [{ id: 'source', name: 'source', provider: 'openai-compatible', enabled: true,
      baseUrl: `http://127.0.0.1:${upstream.address().port}/v1/`, credential: upstreamKey,
      models: ['allowed', 'excluded'], capabilities: ['chat', 'messages', 'gemini'] }],
    keys: [{ id: 'old', ownerId: null, name: 'old', enabled: true, models: ['allowed'], quotaTokens: null,
      digest: createHash('sha256').update(modelKey).digest('hex'), usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00.000Z' }],
    records: [], jobs: [], oauthSessions: [], modelScopes: [], accounts: [], legacyModelSnapshot: { source: ['allowed', 'excluded'] },
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }))
  const dispose = await mountServerPlugin(app.host, manifest, createModelServicesPlugin(), { grants: ['device:read'], credentials: 1, config: {} })
  const keyPath = join(dir, 'test-key.pem'), certPath = join(dir, 'test-cert.pem')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', keyPath, '-out', certPath])
  const tls = createHttpsServer({ key: await readFile(keyPath), cert: await readFile(certPath) }, (req, res) => {
    const proxy = httpRequest({ hostname: lan, port: app.address.port, method: req.method, path: req.url, headers: req.rawHeaders }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res)
    })
    proxy.on('error', () => res.writeHead(502).end()); req.pipe(proxy)
  })
  tls.listen(0, '127.0.0.1'); await once(tls, 'listening')
  t.after(async () => {
    tls.closeAllConnections(); await new Promise(resolve => tls.close(resolve)); await dispose(); await app.close()
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); await rm(dir, { recursive: true, force: true })
  })
  const prefixes = [`http://${lan}:${app.address.port}`, `https://127.0.0.1:${tls.address().port}`]
  const modelPath = '/v1/plugins/model-services/v1/models', chatPath = '/v1/plugins/model-services/v1/chat/completions'
  const body = model => JSON.stringify({ model, messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1 })
  const spoof = { host: 'forged.invalid', origin: 'https://forged.invalid', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'forged.invalid', 'x-forwarded-for': '203.0.113.7' }
  for (const base of prefixes) {
    assert.equal((await call(base, modelPath, { headers: spoof })).status, 401)
    assert.equal((await call(base, modelPath, { headers: { ...spoof, authorization: 'Bearer invalid' } })).status, 401)
    const listed = await call(base, modelPath, { headers: { ...spoof, authorization: 'Bearer ' + modelKey } })
    assert.equal(listed.status, 200); assert.deepEqual(JSON.parse(listed.body).data.map(row => row.id), ['allowed'])
    assert.equal((await call(base, modelPath, { headers: ['Host', 'forged.invalid', 'Authorization', 'Bearer ' + modelKey, 'Authorization', 'Bearer other'] })).status, 401, new URL(base).protocol + ' duplicate authorization')
    const n = upstreamCalls
    assert.equal((await call(base, chatPath, { method: 'POST', headers: { ...spoof, authorization: 'Bearer ' + modelKey, 'content-type': 'application/json' }, body: body('excluded') })).status, 403)
    assert.equal(upstreamCalls, n)
    assert.equal((await call(base, chatPath, { method: 'POST', headers: { ...spoof, authorization: 'Bearer ' + modelKey, 'content-type': 'application/json' }, body: body('allowed') })).status, 200)
    assert.equal(upstreamCalls, n + 1)
    assert.equal((await call(base, '/v1/plugins/model-services/v1/messages', { method: 'POST', headers: {
      ...spoof, authorization: 'Bearer ' + modelKey, 'x-api-key': modelKey, 'content-type': 'application/json' }, body: body('allowed') })).status, 401)
    assert.equal((await call(base, '/v1/plugins/model-services/v1beta/models', { headers: {
      ...spoof, authorization: 'Bearer ' + modelKey, 'x-goog-api-key': modelKey } })).status, 401)
    assert.equal((await call(base, '/v1/plugins/model-services/v1beta/models', { headers: { ...spoof, 'x-goog-api-key': modelKey } })).status, 200)
  }
  assert.equal(substituted, true)
  app.host.context.get('platformCredentials').forPlugin('model-services').revoke('model-api', 'old')
  for (const base of prefixes) assert.equal((await call(base, modelPath, { headers: { ...spoof, authorization: 'Bearer ' + modelKey } })).status, 401)
})
