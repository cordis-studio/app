import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import example from '@personal-platform/example-plugin'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createHost } from '../src/host.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../packages/ai-client/bin/cordiss.mjs', import.meta.url))
const mcp = fileURLToPath(new URL('../packages/ai-client/bin/mcp.mjs', import.meta.url))
const readKey = 'synthetic-read-key'
const listKey = 'synthetic-list-key'
const catalog = '/v1/actions'
const hello = catalog + '/example.hello'
const emptyObject = { type: 'object', additionalProperties: false }

async function start(t, options) {
  const host = await createHost()
  host.installActionRoutes(options)
  t.after(() => host.close())
  const { address, port } = await host.listen(0)
  const baseUrl = `http://${address}:${port}`
  await host.mountPlugin('example', example, { message: 'CordisS action integration' })
  return { host, baseUrl }
}

async function provideAuthorization(host, decide = () => true) {
  const identities = new Map([
    [readKey, { id: 'reader', kind: 'user', credential: { kind: 'api-key' }, permissions: new Set(['actions:discover', 'example:read']) }],
    [listKey, { id: 'listing', kind: 'service', credential: { kind: 'api-key' }, permissions: ['actions:discover'] }],
  ])
  const provider = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => identities.get(request.headers.authorization?.slice(7)) ?? null)
    ctx.provide('platformAuthorize', access =>
      new Set(access.principal.permissions).has(access.permission) && decide(access))
  })
  return { provider, identities }
}

function request(base, path, { key, ...options } = {}) {
  const headers = new Headers(options.headers)
  if (key !== undefined) headers.set('Authorization', `Bearer ${key}`)
  return fetch(base + path, { ...options, headers })
}

async function response(base, path, options) {
  const res = await request(base, path, options)
  return [res.status, await res.json()]
}

function post(key = readKey, body = '{"input":{}}') {
  return { method: 'POST', key, headers: { 'Content-Type': 'application/json' }, body }
}

test('CLI and current MCP stdio run the same Cordis action through the HTTP host', { timeout: 15_000 }, async t => {
  const { host, baseUrl } = await start(t)
  const { identities } = await provideAuthorization(host)
  const configHome = await mkdtemp(join(tmpdir(), 'cordiss-client-'))
  t.after(() => rm(configHome, { recursive: true, force: true }))
  const env = {
    ...process.env,
    CORDISS_API_KEY: readKey,
    CORDISS_BASE_URL: baseUrl,
    XDG_CONFIG_HOME: configHome,
  }
  delete env.CORDISS_CONFIG

  const message = { message: 'CordisS action integration' }
  const run = async (...args) => {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { env, timeout: 5000 })
    assert.equal(stderr, '')
    return JSON.parse(stdout)
  }
  assert.deepEqual(await run('status'), { ok: true, data: { status: 'ok' } })
  assert.deepEqual(await run('hello'), { ok: true, data: message })
  const cliList = await run('actions', 'list')
  assert.equal(cliList.data[0].id, 'example.hello')
  assert.deepEqual(await run('actions', 'run', 'example.hello'), { ok: true, data: message })

  const client = new Client({ name: 'cordiss-integration', version: '1.0.0' }, {
    versionNegotiation: { mode: { pin: '2026-07-28' } },
  })
  const transport = new StdioClientTransport({ command: process.execPath, args: [mcp], env })
  t.after(() => client.close())
  await client.connect(transport)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name), ['example.hello'])
  assert.deepEqual(tools[0].inputSchema, cliList.data[0].inputSchema)
  assert.deepEqual(tools[0].outputSchema, cliList.data[0].outputSchema)
  const result = await client.callTool({ name: 'example.hello', arguments: {} })
  assert.deepEqual(result.structuredContent, message)
  assert.deepEqual(JSON.parse(result.content[0].text), message)

  identities.delete(readKey)
  await assert.rejects(run('actions', 'run', 'example.hello'), err => {
    assert.equal(err.code, 3)
    assert.equal(JSON.parse(err.stderr).error.code, 'authentication_required')
    assert.equal(err.stdout, '')
    return true
  })
  await assert.rejects(client.callTool({ name: 'example.hello', arguments: {} }), error => {
    assert.equal(error.code, -32603)
    assert.equal(error.data.code, 'authentication_required')
    return true
  })
})

test('HTTP action requests fail closed on missing identity, denied scope and provider policy', async t => {
  const { host, baseUrl } = await start(t)
  assert.deepEqual(await response(baseUrl, catalog), [401, { error: 'authentication_required' }])
  assert.deepEqual(await response(baseUrl, catalog, { key: readKey }), [503, { error: 'authorization_unavailable' }])
  let policy = true
  const { provider } = await provideAuthorization(host, ({ principal, permission, pluginId }) => {
    assert.ok(principal.id)
    if (permission === 'actions:discover') {
      assert.equal(pluginId, undefined)
      return true
    }
    assert.equal(pluginId, 'example')
    return policy
  })
  assert.deepEqual(await response(baseUrl, catalog, { key: 'unknown' }), [401, { error: 'authentication_required' }])
  assert.deepEqual(await response(baseUrl, catalog, { key: listKey }), [200, { actions: [] }])
  assert.deepEqual(await response(baseUrl, hello, post(listKey)), [403, { error: 'forbidden' }])
  assert.deepEqual(await response(baseUrl, catalog + '/example.protected', post()), [404, { error: 'not_found' }])

  policy = false
  assert.deepEqual(await response(baseUrl, catalog, { key: readKey }), [200, { actions: [] }])
  assert.deepEqual(await response(baseUrl, hello, post()), [403, { error: 'forbidden' }])
  policy = true
  assert.deepEqual(await response(baseUrl, hello, post()), [200, { result: { message: 'CordisS action integration' } }])
  await provider.dispose()
  assert.deepEqual(await response(baseUrl, hello, post()), [503, { error: 'authorization_unavailable' }])
})

test('host bounds requests, validates schemas, and passes the authenticated principal without request headers', async t => {
  const { host, baseUrl } = await start(t)
  const { identities } = await provideAuthorization(host)
  const identity = identities.get(readKey)
  identity.permissions.add('probe:read')
  let handled = 0
  let failOutput = false
  await host.mountPlugin('probe', {
    inject: ['platformActions'],
    apply(ctx) {
      ctx.platformActions.register('inspect', {
        exposeToAi: true,
        permission: 'probe:read',
        title: 'Probe action',
        description: 'Check action request identity isolation',
        inputSchema: emptyObject,
        outputSchema: emptyObject,
        readOnly: true,
      }, context => {
        handled++
        assert.deepEqual(Object.keys(context).sort(), ['input', 'principal', 'reauthorize', 'signal', 'trustedOrigin', 'trustedTransport'])
        assert.equal(context.principal, identity)
        assert.ok(context.signal instanceof AbortSignal)
        return failOutput ? { private: 'invalid-output-fixture' } : {}
      })
    },
  })
  const url = catalog + '/probe.inspect'
  assert.deepEqual(await response(baseUrl, url, { key: readKey }), [405, { error: 'method_not_allowed' }])
  assert.deepEqual(await response(baseUrl, url, { method: 'POST', key: readKey, body: '{}' }), [
    415, { error: 'unsupported_media_type' },
  ])
  assert.deepEqual(await response(baseUrl, url, post(readKey, '{"input":{"unknown":true}}')), [
    400, { error: 'invalid_input' },
  ])
  assert.deepEqual(await response(baseUrl, url, post(readKey, '{')), [400, { error: 'invalid_input' }])
  assert.deepEqual(await response(baseUrl, url, post(readKey, ' '.repeat(65_537))), [
    413, { error: 'payload_too_large' },
  ])
  assert.equal(handled, 0)
  assert.deepEqual(await response(baseUrl, url, post()), [200, { result: {} }])
  failOutput = true
  assert.deepEqual(await response(baseUrl, url, post()), [500, { error: 'invalid_output' }])
  assert.equal(handled, 2)
})

test('failed action registration rolls back an earlier registration', async t => {
  const { host, baseUrl } = await start(t)
  const { identities } = await provideAuthorization(host)
  identities.get(readKey).permissions.add('probe:read')
  const action = {
    exposeToAi: true,
    permission: 'probe:read',
    title: 'Probe action',
    description: 'Check action rollback',
    inputSchema: emptyObject,
    outputSchema: emptyObject,
    readOnly: true,
  }
  await assert.rejects(host.mountPlugin('probe', {
    inject: ['platformActions'],
    apply(ctx) {
      ctx.platformActions.register('good', action, () => ({}))
      ctx.platformActions.register('bad', { ...action, exposeToAi: undefined }, () => ({}))
    },
  }), /Invalid action metadata/)
  assert.deepEqual(await response(baseUrl, catalog + '/probe.good', post()), [404, { error: 'not_found' }])
  assert.deepEqual(await response(baseUrl, catalog + '/probe.bad', post()), [404, { error: 'not_found' }])
})

test('browser-only actions require a same-origin session and queued work repeats the exact check', async t => {
  const { host, baseUrl } = await start(t)
  const browserOrigin = baseUrl
  let session = {
    id: 'session-user', kind: 'user', credential: { kind: 'session' }, permissions: ['probe:operator'],
  }
  let allowed = true
  const checks = []
  const identity = await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request, credential }) => {
      if (credential === 'session' && request.headers.cookie === 'session=fixture') return session
      if (credential === 'api-key' && request.headers.authorization === `Bearer ${readKey}`) {
        return {
          id: 'reader', kind: 'user', credential: { kind: 'api-key' },
          permissions: ['actions:discover', 'example:read', 'probe:operator'],
        }
      }
      // A provider returning a session for a requested API Key cannot broaden the audience.
      return request.headers.cookie === 'session=fixture' ? session : null
    })
    ctx.provide('platformAuthorize', ({ principal, permission, actionId, pluginId }) => {
      checks.push({ permission, actionId, pluginId })
      // The policy maps a session grant to the concrete action permission.
      const grant = permission === 'probe:write' ? 'probe:operator' : permission
      return allowed && principal.permissions.includes(grant)
    })
  })
  t.after(() => identity.dispose())

  let reauthorize
  const dispose = await host.mountPlugin('probe', {
    inject: ['platformActions'],
    apply(ctx) {
      ctx.platformActions.register('write', {
        exposeToAi: false,
        permission: 'probe:write',
        title: 'Write example record',
        description: 'Test the web-only action boundary.',
        inputSchema: emptyObject,
        outputSchema: emptyObject,
        readOnly: false,
      }, context => {
        assert.equal(context.principal.id, 'session-user')
        reauthorize = context.reauthorize
        return {}
      })
    },
  })
  const url = catalog + '/probe.write'
  const browser = origin => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'session=fixture', ...(origin && { Origin: origin }) },
    body: '{"input":{}}',
  })

  assert.deepEqual(await response(baseUrl, catalog, { headers: { Cookie: 'session=fixture' } }), [
    401, { error: 'authentication_required' },
  ])
  const [, keyActions] = await response(baseUrl, catalog, { key: readKey })
  assert.deepEqual(keyActions.actions.map(({ id }) => id), ['example.hello'])
  assert.deepEqual(await response(baseUrl, url, post()), [404, { error: 'not_found' }])
  const invalidKey = post('other-key')
  invalidKey.headers.Cookie = 'session=fixture'
  assert.deepEqual(await response(baseUrl, url, invalidKey), [401, { error: 'authentication_required' }])
  assert.deepEqual(await response(baseUrl, url, {
    ...browser(browserOrigin), headers: { 'Content-Type': 'application/json', Origin: browserOrigin },
  }), [401, { error: 'authentication_required' }])
  assert.deepEqual(await response(baseUrl, url, browser()), [403, { error: 'forbidden' }])
  assert.deepEqual(await response(baseUrl, url, browser('https://other.test')), [403, { error: 'origin_forbidden' }])
  assert.equal(checks.some(({ actionId }) => actionId === 'probe.write'), false)

  assert.deepEqual(await response(baseUrl, url, browser(browserOrigin)), [200, { result: {} }])
  assert.equal(await reauthorize(), true)
  assert.deepEqual(checks.at(-1), { permission: 'probe:write', actionId: 'probe.write', pluginId: 'probe' })
  allowed = false
  assert.equal(await reauthorize(), false)
  allowed = true
  session = { ...session, permissions: [] }
  assert.equal(await reauthorize(), false)
  session = { ...session, permissions: ['probe:operator'], id: 'different-user' }
  assert.equal(await reauthorize(), false)
  session = { ...session, id: 'session-user' }
  assert.equal(await reauthorize(), true)
  await dispose()
  assert.equal(await reauthorize(), false)
})

test('domain errors carry only approved codes and never relay exception messages', async t => {
  const { host, baseUrl } = await start(t)
  const { identities } = await provideAuthorization(host)
  identities.get(readKey).permissions.add('probe:read')
  const failures = new Map([
    ['protected', { code: 'protected_container', status: 403 }],
    ['unavailable', { code: 'device_unavailable', status: 503 }],
    ['nas-unconfigured', { code: 'nas_not_configured', status: 503 }],
    ['docker-unconfigured', { code: 'docker_not_configured', status: 503 }],
    ['nas-timeout', { code: 'device_timeout', status: 504 }],
    ['budget-unconfigured', { code: 'docker_host_not_configured', status: 503 }],
    ['vendor-unconfigured', { code: 'docker_vendor_identity_unconfigured', status: 503 }],
    ['space', { code: 'docker_insufficient_space', status: 507 }],
    ['preflight-timeout', { code: 'docker_preflight_timeout', status: 504 }],
    ['invalid-backend', { code: 'invalid_engine_response', status: 502 }],
    ['unknown', { code: 'synthetic_private_value', status: 403 }],
    ['mismatched', { code: 'protected_container', status: 503 }],
  ])
  await host.mountPlugin('probe', {
    inject: ['platformActions'],
    apply(ctx) {
      for (const [name, failure] of failures) {
        ctx.platformActions.register(name, {
          exposeToAi: true, permission: 'probe:read',
          title: 'Failure probe', description: 'Exercise serialization of configured error codes.',
          inputSchema: emptyObject, outputSchema: emptyObject, readOnly: true,
        }, () => { throw Object.assign(new Error('synthetic failure detail'), failure) })
      }
    },
  })
  const run = name => response(baseUrl, catalog + '/probe.' + name, post())
  assert.deepEqual(await run('protected'), [403, { error: 'protected_container' }])
  assert.deepEqual(await run('unavailable'), [503, { error: 'device_unavailable' }])
  assert.deepEqual(await run('nas-unconfigured'), [503, { error: 'nas_not_configured' }])
  assert.deepEqual(await run('docker-unconfigured'), [503, { error: 'docker_not_configured' }])
  assert.deepEqual(await run('nas-timeout'), [504, { error: 'device_timeout' }])
  assert.deepEqual(await run('budget-unconfigured'), [503, { error: 'docker_host_not_configured' }])
  assert.deepEqual(await run('vendor-unconfigured'), [503, { error: 'docker_vendor_identity_unconfigured' }])
  assert.deepEqual(await run('space'), [507, { error: 'docker_insufficient_space' }])
  assert.deepEqual(await run('preflight-timeout'), [504, { error: 'docker_preflight_timeout' }])
  assert.deepEqual(await run('invalid-backend'), [503, { error: 'invalid_engine_response' }])
  assert.deepEqual(await run('unknown'), [500, { error: 'internal_error' }])
  assert.deepEqual(await run('mismatched'), [500, { error: 'internal_error' }])
})

test('closing an in-flight action request aborts its handler signal', { timeout: 5_000 }, async t => {
  const { host, baseUrl } = await start(t)
  const { identities } = await provideAuthorization(host)
  identities.get(readKey).permissions.add('probe:read')
  const entered = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  await host.mountPlugin('probe', {
    inject: ['platformActions'],
    apply(ctx) {
      ctx.platformActions.register('wait', {
        exposeToAi: true, permission: 'probe:read', title: 'Wait for cancellation',
        description: 'Observe disconnect during a synthetic read.',
        inputSchema: emptyObject, outputSchema: emptyObject, readOnly: true,
      }, async ({ signal }) => {
        signal.addEventListener('abort', () => cancelled.resolve(signal.aborted), { once: true })
        entered.resolve()
        await cancelled.promise
        return {}
      })
    },
  })

  const controller = new AbortController()
  const pending = request(baseUrl, catalog + '/probe.wait', { ...post(), signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await entered.promise
  controller.abort()
  await rejected
  assert.equal(await cancelled.promise, true)
})
