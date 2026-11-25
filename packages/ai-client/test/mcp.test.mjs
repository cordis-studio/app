import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const bin = fileURLToPath(new URL('../bin/mcp.mjs', import.meta.url))
const apiKey = 'synthetic-mcp-fixture-key'
const actionId = 'example.hello'
const greetingSchema = {
  type: 'object',
  additionalProperties: false,
  $defs: { name: { type: 'string', maxLength: 60 } },
  properties: { name: { $ref: '#/$defs/name' } },
}
const outputSchema = {
  type: 'object',
  required: ['message'],
  additionalProperties: false,
  properties: { message: { type: 'string' } },
}
const hello = {
  id: actionId,
  title: 'Say hello',
  description: 'Return a message for the requested name.',
  inputSchema: greetingSchema,
  outputSchema,
  readOnly: true,
}

async function isolatedEnv(testContext) {
  const configHome = await mkdtemp(join(tmpdir(), 'cordiss-mcp-test-'))
  testContext.after(() => rm(configHome, { recursive: true, force: true }))
  return { XDG_CONFIG_HOME: configHome }
}

async function mockApi(testContext) {
  const requests = []
  const state = { allowDiscover: true, allowCall: true, metadata: [hello], pauseDiscovery: undefined }
  const server = createServer(async (request, response) => {
    const { method, url } = request
    requests.push({ method, url, authorization: request.headers.authorization })
    const send = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      return send(401, { error: { code: 'authentication_required', message: 'Invalid key.' } })
    }
    if (method === 'GET' && url === '/v1/actions') {
      if (state.pauseDiscovery) {
        state.pauseDiscovery(response)
        return
      }
      if (!state.allowDiscover) {
        return send(403, { error: { code: 'forbidden', message: 'Discovery denied.' } })
      }
      return send(200, { actions: state.metadata })
    }
    if (method === 'POST' && url === `/v1/actions/${actionId}`) {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      requests.at(-1).body = body
      if (!state.allowCall) {
        return send(403, { error: { code: 'forbidden', message: `private details ${apiKey}` } })
      }
      const { name = 'CordisS' } = body.input
      return send(200, { result: { message: `Hello, ${name}!` } })
    }
    return send(404, { error: { code: 'not_found', message: 'Route absent.' } })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  testContext.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests, state }
}

async function connect(testContext, baseUrl, mode) {
  const env = await isolatedEnv(testContext)
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin],
    env: { ...env, CORDISS_BASE_URL: baseUrl, CORDISS_API_KEY: apiKey },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'cordiss-test', version: '1.0.0' }, {
    versionNegotiation: { mode },
  })
  const stderr = []
  transport.stderr.on('data', chunk => stderr.push(chunk))
  testContext.after(() => client.close())
  await client.connect(transport, { timeout: 3000 })
  return { client, stderr }
}

test('MCP uses the authenticated HTTP action catalog in the current stdio protocol', { timeout: 10_000 }, async t => {
  const { baseUrl, requests, state } = await mockApi(t)
  const { client, stderr } = await connect(t, baseUrl, { pin: '2026-07-28' })
  assert.equal(client.getProtocolEra(), 'modern')
  assert.equal(client.getServerVersion().name, 'cordiss')
  assert.deepEqual(client.getServerCapabilities().tools, {})

  state.metadata = [{ ...hello, id: 'sample.inspect', readOnly: false }, hello]
  const list = await client.listTools()
  assert.deepEqual(list.tools.map(tool => tool.name), ['example.hello', 'sample.inspect'])
  assert.deepEqual(list.tools[0], {
    name: actionId,
    title: hello.title,
    description: hello.description,
    inputSchema: greetingSchema,
    outputSchema,
    annotations: { readOnlyHint: true },
  })
  assert.equal(list.tools[1].annotations.readOnlyHint, false)
  const result = await client.callTool({ name: actionId, arguments: { name: '测试' } })
  assert.deepEqual(result.structuredContent, { message: 'Hello, 测试!' })
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
    ['GET', '/v1/actions'], ['GET', '/v1/actions'], ['POST', '/v1/actions/example.hello'],
  ])
  assert.ok(requests.every(({ authorization }) => authorization === `Bearer ${apiKey}`))
  assert.deepEqual(requests[2].body, { input: { name: '测试' } })

  state.metadata = []
  await assert.rejects(client.callTool({ name: actionId }), { code: -32602 })
  await assert.rejects(client.callTool({ name: 'host/command' }), { code: -32602 })
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 1)
  assert.deepEqual((await client.listTools()).tools, [])
  assert.equal(stderr.length, 0)
})

test('MCP uses legacy initialization and propagates sanitized authorization failures', { timeout: 10_000 }, async t => {
  const { baseUrl, requests, state } = await mockApi(t)
  const { client, stderr } = await connect(t, baseUrl, 'legacy')
  assert.equal(client.getProtocolEra(), 'legacy')
  assert.equal((await client.listTools()).tools[0].name, actionId)
  const result = await client.callTool({ name: actionId })
  assert.deepEqual(JSON.parse(result.content[0].text), { message: 'Hello, CordisS!' })
  assert.deepEqual(requests.at(-1).body, { input: {} })

  state.allowCall = false
  const rejected = await client.callTool({ name: actionId })
  assert.equal(rejected.isError, true)
  assert.equal(JSON.parse(rejected.content[0].text).error.code, 'forbidden')
  assert.equal(JSON.stringify(rejected).includes(apiKey), false)
  assert.equal(JSON.stringify(rejected).includes('private details'), false)

  state.allowDiscover = false
  await assert.rejects(client.listTools(), { code: -32603, data: { code: 'forbidden' } })
  assert.equal(stderr.length, 0)
})

async function connectWire(testContext, baseUrl) {
  const env = await isolatedEnv(testContext)
  const server = spawn(process.execPath, [bin], {
    env: { ...env, CORDISS_BASE_URL: baseUrl, CORDISS_API_KEY: apiKey },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = once(server, 'close')
  testContext.after(async () => {
    server.stdin.end()
    const [code] = await closed
    assert.equal(code, 0)
  })
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  const send = message => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  let id = 0
  return {
    async request(method, params) {
      const requestId = ++id
      send({ id: requestId, method, params })
      const { done, value } = await lines.next()
      assert.equal(done, false)
      const response = JSON.parse(value)
      assert.equal(response.jsonrpc, '2.0')
      assert.equal(response.id, requestId)
      assert.equal(response.error, undefined, JSON.stringify(response.error))
      return response.result
    },
    notify: method => send({ method }),
  }
}

test('MCP per-era result envelopes and cache hints agree with the stdio protocol', { timeout: 10_000 }, async t => {
  const { baseUrl, state } = await mockApi(t)
  const modern = await connectWire(t, baseUrl)
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const discovered = await modern.request('server/discover', { _meta })
  assert.ok(discovered.supportedVersions.includes('2026-07-28'))
  assert.deepEqual(discovered.capabilities.tools, {})
  assert.equal(discovered._meta['io.modelcontextprotocol/serverInfo'].name, 'cordiss')
  const list = await modern.request('tools/list', { _meta })
  assert.equal(list.resultType, 'complete')
  assert.equal(list.ttlMs, 0)
  assert.equal(list.cacheScope, 'private')
  assert.equal((await modern.request('tools/call', { _meta, name: actionId })).resultType, 'complete')
  state.allowCall = false
  const rejected = await modern.request('tools/call', { _meta, name: actionId })
  assert.equal(rejected.resultType, 'complete')
  assert.equal(rejected.isError, true)

  const legacy = await connectWire(t, baseUrl)
  const initialized = await legacy.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'wire-test', version: '1.0.0' },
  })
  assert.equal(initialized.protocolVersion, '2025-11-25')
  legacy.notify('notifications/initialized')
  const legacyList = await legacy.request('tools/list')
  assert.equal(Object.hasOwn(legacyList, 'resultType'), false)
  assert.equal(Object.hasOwn(legacyList, 'ttlMs'), false)
  assert.equal(Object.hasOwn(legacyList, 'cacheScope'), false)
  assert.equal(Object.hasOwn(await legacy.request('tools/call', { name: actionId }), 'resultType'), false)
})

test('MCP refuses metadata with an external nested schema reference', { timeout: 10_000 }, async t => {
  const { baseUrl, requests, state } = await mockApi(t)
  const { client } = await connect(t, baseUrl, 'legacy')
  state.metadata = [{
    ...hello,
    inputSchema: {
      type: 'object',
      $defs: { nested: { type: 'string', $ref: 'https://example.invalid/schema.json' } },
      properties: { name: { $ref: '#/$defs/nested' } },
    },
  }]
  const invalidMetadata = { code: -32603, data: { code: 'invalid_response' } }
  await assert.rejects(client.listTools(), invalidMetadata)
  await assert.rejects(client.callTool({ name: actionId }), invalidMetadata)
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 0)
})

test('MCP cancels the pending HTTP request when the tool call is cancelled', { timeout: 10_000 }, async t => {
  const { baseUrl, requests, state } = await mockApi(t)
  const { client } = await connect(t, baseUrl, { pin: '2026-07-28' })
  const discovery = Promise.withResolvers()
  state.pauseDiscovery = discovery.resolve
  const abort = new AbortController()
  const call = client.callTool({ name: actionId }, { signal: abort.signal })
  const rejected = assert.rejects(call)
  const response = await discovery.promise
  const disconnected = once(response, 'close')
  abort.abort()
  await Promise.all([rejected, disconnected])
  assert.deepEqual(requests.map(({ method }) => method), ['GET'])
})

test('MCP startup errors stay off stdout and omit the rejected argument value', { timeout: 10_000 }, async t => {
  const env = await isolatedEnv(t)
  const execFileAsync = promisify(execFile)
  await assert.rejects(execFileAsync(process.execPath, [bin, `--api-key=${apiKey}`], {
    env,
    timeout: 3000,
  }), error => {
    assert.equal(error.code, 2)
    assert.equal(error.stdout, '')
    assert.equal(error.stderr.includes(apiKey), false)
    assert.equal(JSON.parse(error.stderr).error.code, 'invalid_usage')
    return true
  })
})
