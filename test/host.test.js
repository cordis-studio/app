import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import example from '@personal-platform/example-plugin'
import { createHost } from '../src/host.js'
import { cacheForTransport } from '../src/cache-transport.js'

async function startHost(t) {
  const host = await createHost()
  t.after(() => host.close())
  const { address, port } = await host.listen(0)
  assert.equal(address, '127.0.0.1')
  return { host, request: (path, options) => fetch(`http://${address}:${port}${path}`, options) }
}

test('audit hook failures do not affect an authenticated response', async t => {
  const { host, request } = await startHost(t)
  let failAtStart = true
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => ({ id: 'fixture', kind: 'user', credential: { kind: 'api-key' } }))
    ctx.provide('platformAuthorize', () => true)
    ctx.provide('platformBeginKeyUsage', () => {
      if (failAtStart) throw new Error('private audit error')
      return () => { throw new Error('private audit completion error') }
    })
  })
  await host.mountPlugin('audit-test', {
    inject: ['platformRoutes'],
    apply(ctx) { ctx.platformRoutes.register('read', { permission: 'audit:read' }, () => ({ ok: true })) },
  })
  for (const failure of [true, false]) {
    failAtStart = failure
    const response = await request('/v1/plugins/audit-test/read', { headers: { Authorization: 'Bearer fixture' } })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  }
})

test('starts on loopback and removes and restores routes when reloading a plugin', async t => {
  const { host, request } = await startHost(t)
  const health = await request('/v1/status')
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { status: 'ok' })

  const path = '/v1/plugins/example/hello'
  assert.equal((await request(path)).status, 404)
  const dispose = await host.mountPlugin('example', example)
  const first = await request(path)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { message: 'Hello from Cordis' })
  await assert.rejects(host.mountPlugin('example', example), /already mounted/)

  const wrongMethod = await request(path, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET')
  await Promise.all([dispose(), dispose()])
  assert.equal((await request(path)).status, 404)

  await host.mountPlugin('example', example, { message: '  本机已就绪  ' })
  const restored = await request(path)
  assert.equal(restored.status, 200)
  assert.deepEqual(await restored.json(), { message: '本机已就绪' })
})

test('rejects invalid configuration or missing services and lets a corrected load retry', async t => {
  const { host, request } = await startHost(t)
  const path = '/v1/plugins/example/hello'

  await assert.rejects(host.mountPlugin('example', example, { message: ' ' }), /Message must contain/)
  const missing = {
    inject: ['missingService'],
    apply() { assert.fail('plugin must wait for its required dependency') },
  }
  await assert.rejects(host.mountPlugin('example', missing), /not active/)
  assert.equal((await request(path)).status, 404)

  await host.mountPlugin('example', example)
  assert.equal((await request(path)).status, 200)
})

test('rejects namespace escape or duplicate routes and rolls back a partial load', async t => {
  const { host, request } = await startHost(t)
  const route = { public: true }
  const handler = () => ({ ok: true })

  function registerRoutes(ctx, path) {
    ctx.platformRoutes.register('hello', route, handler)
    ctx.platformRoutes.register(path, route, handler)
  }
  registerRoutes.inject = ['platformRoutes']

  await assert.rejects(host.mountPlugin('example', registerRoutes, '../other'), /relative path/)
  await assert.rejects(host.mountPlugin('example', registerRoutes, 'hello'), /already registered/)
  assert.equal((await request('/v1/plugins/example/hello')).status, 404)
  assert.equal((await request('/v1/status')).status, 200)
  await host.mountPlugin('example', example)
  assert.equal((await request('/v1/plugins/example/hello')).status, 200)
})

test('hides routes until an asynchronous plugin load succeeds', async t => {
  const { host, request } = await startHost(t)
  const registering = Promise.withResolvers()
  const activation = Promise.withResolvers()
  const loading = host.mountPlugin('example', {
    inject: ['platformRoutes'],
    async apply(ctx) {
      ctx.platformRoutes.register('hello', { public: true }, () => ({ ok: true }))
      registering.resolve()
      await activation.promise
    },
  })
  const path = '/v1/plugins/example/hello'
  await registering.promise
  try {
    assert.equal((await request(path)).status, 404)
  } finally {
    activation.resolve()
    await loading
  }
  assert.equal((await request(path)).status, 200)
})

test('checks authorization on every request before invoking the protected handler', async t => {
  const { host, request } = await startHost(t)
  let handled = 0
  await host.mountPlugin('guarded', {
    inject: ['platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('read', { permission: 'guarded:read' }, () => {
        handled += 1
        return { ok: true }
      })
    },
  })
  const path = '/v1/plugins/guarded/read'
  assert.equal((await request(path)).status, 503)

  const provider = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => ({ id: 'tester', kind: 'user' }))
    ctx.provide('platformAuthorize', ({ request: current, permission }) => {
      assert.equal(permission, 'guarded:read')
      if (current.headers['x-test-auth'] === 'error') throw new Error('authorizer failed')
      return current.headers['x-test-auth'] === 'allow'
    })
  })
  assert.equal((await request(path)).status, 403)
  assert.equal((await request(path, { headers: { 'X-Test-Auth': 'error' } })).status, 503)
  assert.equal(handled, 0)

  assert.equal((await request(path, { headers: { 'X-Test-Auth': 'allow' } })).status, 200)
  await provider.dispose()
  assert.equal((await request(path, { headers: { 'X-Test-Auth': 'allow' } })).status, 503)
  assert.equal(handled, 1)
})

test('cache transport trust requires a private proxy proof or an explicit loopback listener', async t => {
  const proof = Buffer.alloc(32, 7).toString('base64url'), origin = 'https://fixture.example:8443'
  const host = await createHost({ browserOrigin: origin, trustedProxyToken: proof })
  t.after(() => host.close())
  await host.mountPlugin('trust-probe', { inject: ['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('check', { public: true }, (request, context) => ({
      origin: context.trustedOrigin, transport: context.trustedTransport,
      leaked: request.headers['x-cordiss-proxy-proof'] ?? null,
      immutable: !Object.getOwnPropertyDescriptor(context, 'trustedOrigin').writable,
    }))
  } })
  const address = await host.listen(0, '127.0.0.1')
  const call = rawHeaders => new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: address.port, path: '/v1/plugins/trust-probe/check', headers: rawHeaders }, response => {
      const chunks = []; response.on('data', value => chunks.push(value))
      response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())))
    })
    request.on('error', reject); request.end()
  })
  const untrusted = { origin: null, transport: null, leaked: null, immutable: true }
  assert.deepEqual(await call(['Host', 'fixture.example:8443', 'X-Forwarded-Proto', 'https']), untrusted)
  assert.deepEqual(await call(['Host', 'fixture.example:8443', 'X-Cordiss-Proxy-Proof', 'wrong']), untrusted)
  assert.deepEqual(await call(['Host', 'fixture.example:8443', 'X-Cordiss-Proxy-Proof', proof, 'X-Cordiss-Proxy-Proof', proof]), untrusted)
  assert.deepEqual(await call(['Host', 'other.example:8443', 'X-Cordiss-Proxy-Proof', proof]), untrusted)
  assert.deepEqual(await call(['Host', 'fixture.example:8443', 'X-Cordiss-Proxy-Proof', proof]),
    { origin, transport: 'https', leaked: null, immutable: true })

  const wide = await createHost({ browserOrigin: origin, trustedProxyToken: proof })
  t.after(() => wide.close())
  await wide.mountPlugin('trust-probe', { inject: ['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('check', { public: true }, (_request, context) => ({ origin: context.trustedOrigin }))
  } })
  const wideAddress = await wide.listen(0, '0.0.0.0')
  const wideResponse = await new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: wideAddress.port, path: '/v1/plugins/trust-probe/check',
      headers: { Host: 'fixture.example:8443', 'X-Cordiss-Proxy-Proof': proof } }, response => {
      const chunks = []; response.on('data', value => chunks.push(value)); response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))))
    })
    request.on('error', reject); request.end()
  })
  assert.deepEqual(wideResponse, { origin: null })

  const loopback = await createHost({ allowLoopbackSecureContext: true })
  t.after(() => loopback.close())
  await loopback.mountPlugin('trust-probe', { inject: ['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('check', { public: true }, (_request, context) => ({ origin: context.trustedOrigin, transport: context.trustedTransport }))
  } })
  const local = await loopback.listen(0, '127.0.0.1')
  const localOrigin = `http://127.0.0.1:${local.port}`
  assert.deepEqual(await (await fetch(localOrigin + '/v1/plugins/trust-probe/check')).json(),
    { origin: localOrigin, transport: 'loopback-development' })
})

test('a TLS gateway proves its private upstream channel without trusting client headers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-cache-tls-'))
  const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' })
  const key = await readFile(keyPath), cert = await readFile(certPath), proof = Buffer.alloc(32, 8).toString('base64url')
  let backend, origin
  const gateway = createHttpsServer({ key, cert }, (request, response) => {
    const headers = { ...request.headers, host: new URL(origin).host, 'x-cordiss-proxy-proof': proof }
    const upstream = httpRequest({ host: '127.0.0.1', port: backend.port, path: request.url, method: request.method, headers }, result => {
      response.writeHead(result.statusCode, result.headers); result.pipe(response)
    })
    upstream.on('error', () => response.destroy()); request.pipe(upstream)
  })
  let host
  t.after(async () => {
    if (host) await host.close()
    await new Promise(resolve => gateway.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
  origin = `https://127.0.0.1:${gateway.address().port}`
  host = await createHost({ browserOrigin: origin, trustedProxyToken: proof })
  await host.mountPlugin('cache-probe', { inject: ['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('context', { public: true }, (_request, transport) => ({
      thumbnailCache: cacheForTransport({ namespace: 'fixture', key: 'synthetic-key' }, transport.trustedOrigin, transport.trustedTransport),
    }))
  } })
  backend = await host.listen(0, '127.0.0.1')
  const viaGateway = await new Promise((resolve, reject) => {
    const request = httpsRequest(origin + '/v1/plugins/cache-probe/context', { ca: cert,
      headers: { 'X-Cordiss-Proxy-Proof': 'client-forgery' } }, response => {
      const chunks = []; response.on('data', value => chunks.push(value)); response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))))
    })
    request.on('error', reject); request.end()
  })
  assert.deepEqual(viaGateway, { thumbnailCache: { namespace: 'fixture', key: 'synthetic-key' } })
  const direct = await new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: backend.port, path: '/v1/plugins/cache-probe/context',
      headers: { Host: new URL(origin).host, 'X-Forwarded-Proto': 'https' } }, response => {
      const chunks = []; response.on('data', value => chunks.push(value)); response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))))
    })
    request.on('error', reject); request.end()
  })
  assert.deepEqual(direct, { thumbnailCache: { namespace: 'fixture' } })
})
