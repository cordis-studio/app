import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createHost, httpResponse } from '../src/host.js'

async function startHost(t, options) {
  const host = await createHost(options)
  t.after(() => host.close())
  const { address, port } = await host.listen(0)
  const origin = `http://${address}:${port}`
  return { host, origin, request: (path, options) => fetch(origin + path, options) }
}

function plugin(apply) {
  return { inject: ['platformRoutes'], apply }
}

test('dispatches by exact path and HTTP method and rejects registrations that can overlap', async t => {
  const { host, request } = await startHost(t)
  const path = '/v1/plugins/records/items/A9-2.docs'
  const open = { public: true }
  await host.mountPlugin('records', plugin(ctx => {
    ctx.platformRoutes.register('items/:id', open, (_request, { params, principal }) => ({ id: params.id, principal }))
    ctx.platformRoutes.register('items/:id', { ...open, method: 'DELETE' }, () => httpResponse(204))
  }))

  const found = await request(path + '?mode=one')
  assert.equal(found.status, 200)
  assert.deepEqual(await found.json(), { id: 'A9-2.docs', principal: null })
  const deleted = await request(path, { method: 'DELETE' })
  assert.equal(deleted.status, 204)
  assert.equal(await deleted.text(), '')
  const wrongMethod = await request(path, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'DELETE, GET')

  for (const suffix of ['items/a%2Fb', 'items/%41', 'items/a/', 'items//a', 'items/.hidden']) {
    assert.equal((await request('/v1/plugins/records/' + suffix)).status, 404)
  }
  await assert.rejects(host.mountPlugin('ambiguous', plugin(ctx => {
    ctx.platformRoutes.register('items/:id', open, () => ({}))
    ctx.platformRoutes.register('items/summary', open, () => ({}))
  })), /overlaps/)
  await assert.rejects(host.mountPlugin('methods', plugin(ctx => {
    ctx.platformRoutes.register('items', { ...open, method: 'TRACE' }, () => ({}))
  })), /method/)
  await assert.rejects(host.mountPlugin('params', plugin(ctx => {
    ctx.platformRoutes.register(':id/:id', open, () => ({}))
  })), /Duplicate HTTP route parameter/)
})

test('bounds JSON on declared endpoints, preserves raw request bodies, and streams wrapped responses', async t => {
  const { host, request } = await startHost(t)
  const path = '/v1/plugins/transport'
  let handled = 0
  await host.mountPlugin('transport', plugin(ctx => {
    ctx.platformRoutes.register('json', { public: true, method: 'POST', body: 'json' }, (_request, { input }) => {
      handled += 1
      return httpResponse(201, input, {
        'Cache-Control': 'public, max-age=3600',
        'Set-Cookie': ['session=test; HttpOnly', 'mode=local; SameSite=Strict'],
      })
    })
    ctx.platformRoutes.register('raw', { public: true, method: 'PUT' }, async (request, { input }) => {
      assert.equal(input, undefined)
      const chunks = []
      for await (const bytes of request) chunks.push(bytes)
      return httpResponse(200, Readable.from(chunks), {
        'Cache-Control': 'public, max-age=3600',
        'Content-Type': 'application/octet-stream',
      })
    })
    ctx.platformRoutes.register('larger', { public: true, method: 'POST', body: 'json', maxBodyBytes: 96 * 1024 },
      (_request, { input }) => ({ length: input.length }))
  }))
  const json = body => request(path + '/json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body,
  })

  const created = await json('{"message":"本机"}')
  assert.equal(created.status, 201)
  assert.deepEqual(await created.json(), { message: '本机' })
  assert.equal(created.headers.get('cache-control'), 'no-store')
  assert.deepEqual(created.headers.getSetCookie(), ['session=test; HttpOnly', 'mode=local; SameSite=Strict'])
  assert.equal((await json('{"bad"')).status, 400)
  assert.equal((await json(Buffer.from([0x22, 0xff, 0x22]))).status, 400)
  assert.equal((await json(JSON.stringify('a'.repeat(65 * 1024)))).status, 413)
  assert.equal((await request(path + '/json', { method: 'POST', body: '{}' })).status, 400)

  const chunked = await request(path + '/json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: Readable.from([Buffer.alloc(32 * 1024), Buffer.alloc(32 * 1024), Buffer.alloc(4096)]),
    duplex: 'half',
  })
  assert.equal(chunked.status, 413)
  assert.equal(handled, 1)
  const sendLarger = size => request(path + '/larger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify('a'.repeat(size)),
  })
  const larger = await sendLarger(70 * 1024)
  assert.equal(larger.status, 200)
  assert.deepEqual(await larger.json(), { length: 70 * 1024 })
  assert.equal((await sendLarger(96 * 1024)).status, 413)
  for (const options of [
    { method: 'POST', maxBodyBytes: 1024 },
    { method: 'POST', body: 'json', maxBodyBytes: 4 * 1024 * 1024 + 1 },
  ]) {
    await assert.rejects(host.mountPlugin('invalid-limit', plugin(ctx => {
      ctx.platformRoutes.register('json', { public: true, ...options }, () => ({}))
    })), /size limit/)
  }
  const input = new Uint8Array([0, 2, 255, 20, 170])
  const raw = await request(path + '/raw', { method: 'PUT', body: input })
  assert.equal(raw.status, 200)
  assert.equal(raw.headers.get('content-type'), 'application/octet-stream')
  assert.equal(raw.headers.get('cache-control'), 'no-store')
  assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), input)
})

test('optionally resolves identity for public routes without granting protected authority', async t => {
  const { host, request } = await startHost(t)
  const path = '/v1/plugins/profile'
  await assert.rejects(host.mountPlugin('invalid', plugin(ctx => {
    ctx.platformRoutes.register('me', { permission: 'profile:read', authenticate: 'optional' }, () => ({}))
  })), /requires a public/)
  await host.mountPlugin('profile', plugin(ctx => {
    ctx.platformRoutes.register('me', { public: true, authenticate: 'optional' }, (_request, { principal, reauthorize }) => {
      assert.equal(reauthorize, undefined)
      return { principal }
    })
    ctx.platformRoutes.register('static', { public: true }, (_request, { principal }) => ({ principal }))
  }))
  const credential = { headers: { 'X-Test-Session': 'session' } }
  const guest = await request(path + '/me', credential)
  assert.equal(guest.status, 200)
  assert.deepEqual(await guest.json(), { principal: null })

  let authenticated = 0
  const provider = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request: current }) => {
      authenticated += 1
      if (current.headers['x-test-session'] === 'fail') throw new Error('authenticator failed')
      return current.headers['x-test-session'] === 'session' ? { id: 'viewer', kind: 'session' } : null
    })
  })
  const session = await request(path + '/me', credential)
  assert.equal(session.status, 200)
  assert.deepEqual(await session.json(), { principal: { id: 'viewer', kind: 'session' } })
  assert.deepEqual(await (await request(path + '/me')).json(), { principal: null })
  assert.equal((await request(path + '/me', { headers: { 'X-Test-Session': 'fail' } })).status, 503)
  assert.deepEqual(await (await request(path + '/static', credential)).json(), { principal: null })
  assert.equal(authenticated, 3)
  await provider.dispose()
  assert.deepEqual(await (await request(path + '/me', credential)).json(), { principal: null })
})

test('authenticates, authorizes by principal and scoped metadata, and rechecks credentials for queued work', async t => {
  const { host, request } = await startHost(t)
  let principal
  let requestedAccess
  let permit = true
  let reauthorize
  let handled = 0
  const path = '/v1/actions/records.rebuild'
  const dispose = host.registerSystemRoute('/v1/actions/:id', { method: 'POST', permission: 'actions:invoke' },
    (_request, context) => {
      assert.ok(Object.isFrozen(context.params))
      handled += 1
      reauthorize = context.reauthorize
      return httpResponse(202, { user: context.principal.id, action: context.params.id }, { 'Cache-Control': 'public, max-age=60' })
    })
  assert.throws(() => host.registerSystemRoute('/v1/status', { public: true }, () => ({})), /reserved/)
  assert.equal((await request(path, { method: 'POST' })).status, 503)

  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request: current }) =>
      current.headers['x-test-credential'] === 'session' ? principal : null)
    ctx.provide('platformAuthorize', access => {
      requestedAccess = access
      return permit
    })
  })
  const authenticated = () => request(path, { method: 'POST', headers: { 'X-Test-Credential': 'session' } })
  assert.equal((await authenticated()).status, 401)
  principal = { id: 'user-1' }
  assert.equal((await authenticated()).status, 401)
  principal = { id: 'user-1', kind: 'session' }
  assert.equal((await request(path, { method: 'POST' })).status, 401)
  permit = { allowed: true }
  assert.equal((await authenticated()).status, 403)
  assert.equal(handled, 0)
  permit = true
  const accepted = await authenticated()
  assert.equal(accepted.status, 202)
  assert.equal(accepted.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await accepted.json(), { user: 'user-1', action: 'records.rebuild' })
  assert.equal(requestedAccess.principal, principal)
  assert.equal(requestedAccess.actionId, 'records.rebuild')
  assert.equal(requestedAccess.permission, 'actions:invoke')
  assert.equal(requestedAccess.pluginId, undefined)
  assert.equal(await reauthorize(), true)
  permit = false
  assert.equal(await reauthorize(), false)
  permit = true
  principal = { id: 'user-2', kind: 'session' }
  assert.equal(await reauthorize(), false)
  principal = { id: 'user-1', kind: 'api-key' }
  assert.equal(await reauthorize(), false)
  principal = { id: 'user-1', kind: 'session' }
  assert.equal(await reauthorize(), true)
  dispose()
  dispose()
  assert.equal(await reauthorize(), false)
  assert.equal((await authenticated()).status, 404)
})

test('rejects an auth provider replaced while identity is being checked and keeps requests isolated', async t => {
  const { host, request } = await startHost(t)
  const enter = Promise.withResolvers()
  const release = Promise.withResolvers()
  let allowed = 0
  await host.mountPlugin('guarded', plugin(ctx => {
    ctx.platformRoutes.register('read', { permission: 'guarded:read' }, (_request, { principal }) => ({ id: principal.id }))
  }))
  const path = '/v1/plugins/guarded/read'
  const providers = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', async () => {
      enter.resolve()
      await release.promise
      return { id: 'stale', kind: 'session' }
    })
    ctx.provide('platformAuthorize', () => {
      allowed += 1
      return true
    })
  })
  const pending = request(path)
  try {
    await enter.promise
    await providers.dispose()
    await host.context.use(ctx => {
      ctx.provide('platformAuthenticate', ({ request }) => ({ id: request.headers['x-test-user'], kind: 'session' }))
      ctx.provide('platformAuthorize', ({ pluginId, principal }) => pluginId === 'guarded' && principal.id.startsWith('user-'))
    })
  } finally {
    release.resolve()
  }
  assert.equal((await pending).status, 503)
  assert.equal(allowed, 0)

  const users = ['user-first', 'user-second']
  const responses = await Promise.all(users.map(user => request(path, { headers: { 'X-Test-User': user } })))
  assert.ok(responses.every(response => response.ok))
  assert.deepEqual(await Promise.all(responses.map(response => response.json())), users.map(id => ({ id })))
})

test('checks current credentials again after receiving a protected JSON body', async t => {
  const { host, origin } = await startHost(t)
  const authenticated = Promise.withResolvers()
  const response = Promise.withResolvers()
  let principal = { id: 'user-1', kind: 'session' }
  let handled = 0
  await host.mountPlugin('guarded', plugin(ctx => {
    ctx.platformRoutes.register('write', { permission: 'guarded:write', method: 'POST', body: 'json' }, () => {
      handled += 1
      return { ok: true }
    })
  }))
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => principal)
    ctx.provide('platformAuthorize', () => {
      authenticated.resolve()
      return true
    })
  })

  const client = httpRequest(origin + '/v1/plugins/guarded/write', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
  }, incoming => {
    incoming.resume()
    response.resolve(incoming)
  })
  client.once('error', response.reject)
  try {
    client.write('{"value":')
    await Promise.race([
      authenticated.promise,
      response.promise.then(() => assert.fail('Authorization must check the request before waiting for body completion')),
    ])
    principal = null
    client.end('1}')
    assert.equal((await response.promise).statusCode, 401)
    assert.equal(handled, 0)
  } finally {
    client.destroy()
  }
})

test('application handlers receive only approved request data and exact streamed byte chunks', async t => {
  const { host, origin, request } = await startHost(t)
  const principal = { id: 'viewer', kind: 'session' }
  const metadata = new WeakMap([[principal, { authenticated: true }]])
  const expectedHeaders = {
    accept: 'application/json',
    'content-length': '4',
    'content-type': 'application/octet-stream',
    origin,
    range: 'bytes=0-3',
    'x-upload-size': '4',
  }
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request: incoming }) => {
      assert.equal(incoming.headers.cookie, 'session=fixture')
      assert.equal(incoming.headers.authorization, 'Bearer synthetic-route-test')
      assert.ok(Array.isArray(incoming.rawHeaders))
      assert.equal(typeof incoming.socket.remoteAddress, 'string')
      return principal
    })
    ctx.provide('platformAuthorize', ({ request: incoming, principal: actor }) =>
      incoming.headers.cookie === 'session=fixture' && metadata.has(actor))
  })
  await host.mountPlugin('probe', plugin(ctx => {
    ctx.platformRoutes.register('bytes', { method: 'PUT', permission: 'probe:write' }, async (view, context) => {
      assert.ok(Object.isFrozen(view))
      assert.ok(Object.isFrozen(view.headers))
      assert.ok(Object.isFrozen(view.body))
      assert.deepEqual({ ...view.headers }, expectedHeaders)
      assert.equal(view.method, 'PUT')
      assert.equal(view.url, '/v1/plugins/probe/bytes?preview=1')
      assert.equal(view.remoteAddress, '127.0.0.1')
      assert.ok(view.signal instanceof AbortSignal)
      assert.equal(view.signal, context.signal)
      assert.equal(context.principal, principal)
      assert.ok(metadata.has(context.principal))
      assert.ok(Object.isFrozen(view.headersDistinct) && Object.isFrozen(view.headersDistinct.origin))
      assert.deepEqual(view.headersDistinct.origin, [origin])
      for (const hidden of ['socket', 'connection', 'rawHeaders', 'req']) {
        assert.equal(hidden in view, false)
      }

      const chunks = []
      for await (const chunk of view.body) {
        assert.ok(chunk instanceof Uint8Array)
        assert.equal(chunk.byteOffset, 0)
        assert.equal(chunk.buffer.byteLength, chunk.byteLength)
        chunks.push(chunk)
      }
      assert.throws(() => view[Symbol.asyncIterator](), /already consumed/)
      return { bytes: [...Buffer.concat(chunks)] }
    })
  }))
  const upload = await request('/v1/plugins/probe/bytes?preview=1', {
    method: 'PUT',
    headers: {
      ...expectedHeaders,
      Cookie: 'session=fixture',
      Authorization: 'Bearer synthetic-route-test',
      'X-Private-Header': 'not to be forwarded',
    },
    body: new Uint8Array([0, 2, 255, 20]),
  })
  assert.equal(upload.status, 200)
  assert.deepEqual(await upload.json(), { bytes: [0, 2, 255, 20] })
})

test('only the current host-owned mount resolves a plugin scope', async t => {
  const { host } = await startHost(t)
  let previous
  const dispose = await host.mountPlugin('scoped', {
    apply(ctx) {
      previous = ctx
      assert.equal(host.getPluginId(ctx), 'scoped')
    },
  })
  assert.equal(host.getPluginId(host.context), undefined)
  assert.equal(host.getPluginId(previous), 'scoped')
  await dispose()
  assert.equal(host.getPluginId(previous), undefined)
  await host.mountPlugin('scoped', {
    apply(ctx) {
      assert.equal(host.getPluginId(ctx), 'scoped')
      assert.equal(host.getPluginId(previous), undefined)
    },
  })
})

test('the composition asset handler only sees its own namespace and a limited response writer', async t => {
  const catalog = '/_cordiss/plugins'
  const seen = []
  const { origin, request } = await startHost(t, {
    async pluginAssets(view, writer, path) {
      seen.push(path)
      assert.equal('authorization' in view.headers, false)
      assert.equal('cookie' in view.headers, false)
      assert.equal('socket' in view, false)
      assert.deepEqual(Object.keys(writer).sort(), ['end', 'writeHead'])
      assert.ok(Object.isFrozen(writer))
      if (path !== catalog && path !== catalog + '/example/revision/index.mjs') return false
      assert.equal(writer.writeHead(200, {
        'Content-Type': 'text/javascript',
        'Cache-Control': 'public, max-age=31536000, immutable',
      }), undefined)
      assert.equal(writer.end(view.method === 'HEAD' ? undefined : 'export default {}'), undefined)
      return true
    },
  })

  const fetched = await request(catalog + '/example/revision/index.mjs?rev=1', {
    headers: { Authorization: 'Bearer synthetic-asset-test', Cookie: 'session=fixture' },
  })
  assert.equal(fetched.status, 200)
  assert.equal(await fetched.text(), 'export default {}')
  assert.equal(fetched.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  const metadata = await request(catalog, { method: 'HEAD' })
  assert.equal(metadata.status, 200)
  assert.equal(await metadata.text(), '')
  assert.equal((await request(catalog + '/unknown')).status, 404)
  assert.equal((await request(catalog + '-other')).status, 404)
  assert.equal((await request(catalog + '/bad%2Fname')).status, 404)
  assert.equal((await request(catalog, { method: 'POST' })).status, 405)
  assert.deepEqual(await (await request('/v1/status')).json(), { status: 'ok' })
  const traversal = await new Promise((resolve, reject) => {
    const server = new URL(origin)
    const attempt = httpRequest({
      hostname: server.hostname,
      port: server.port,
      path: catalog + '/../outside',
    }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    attempt.on('error', reject)
    attempt.end()
  })
  assert.equal(traversal, 404)
  assert.deepEqual(seen, [catalog + '/example/revision/index.mjs', catalog, catalog + '/unknown'])
})

test('queued reauthorization rejects changed claims or replacement of the principal owner', async t => {
  const { host, origin, request } = await startHost(t)
  const original = {
    id: 'viewer',
    kind: 'user',
    permissions: new Set(['probe:write', 'probe:read']),
    groupIds: ['writer', 'editor'],
    credential: { kind: 'session', details: { version: 1 } },
  }
  let principal = original
  let reauthorize
  const provider = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => principal)
    ctx.provide('platformAuthorize', () => true)
  })
  await host.mountPlugin('probe', plugin(ctx => {
    ctx.platformRoutes.register('write', { method: 'POST', permission: 'probe:write' }, (_request, context) => {
      assert.equal(context.principal, original)
      reauthorize = context.reauthorize
      return { ok: true }
    })
  }))
  const response = await request('/v1/plugins/probe/write', { method: 'POST', headers: { Origin: origin } })
  assert.equal(response.status, 200)
  assert.equal(await reauthorize(), true)
  principal = { ...original, permissions: ['probe:read', 'probe:write'], groupIds: ['editor', 'writer'] }
  assert.equal(await reauthorize(), true)
  principal = { ...original, permissions: ['probe:write'] }
  assert.equal(await reauthorize(), false)
  principal = { ...original, groupIds: ['writer'] }
  assert.equal(await reauthorize(), false)
  principal = { ...original, credential: { kind: 'session', details: { version: 2 } } }
  assert.equal(await reauthorize(), false)

  principal = structuredClone(original)
  original.permissions.delete('probe:read')
  assert.equal(await reauthorize(), false)
  original.permissions.add('probe:read')
  assert.equal(await reauthorize(), true)
  await provider.dispose()
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', () => structuredClone(original))
    ctx.provide('platformAuthorize', () => true)
  })
  assert.equal(await reauthorize(), false)
})
