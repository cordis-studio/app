import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/cordiss.mjs', import.meta.url))
const apiKey = 'synthetic-api-key'

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function runCli(configHome, args, { env, stdin } = {}) {
  const child = spawn(process.execPath, [bin, ...args], {
    env: { XDG_CONFIG_HOME: configHome, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: AbortSignal.timeout(10_000),
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdin.on('error', () => {})
  child.stdin.end(stdin)
  const [code, signal] = await once(child, 'close')
  assert.equal(signal, null)
  return { code, stdout, stderr }
}

async function loopbackServer(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(value))
}

function assertSuccess(result, data) {
  assert.deepEqual(result, { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: '' })
}

function assertFailure(result, exitCode, code, status) {
  assert.equal(result.code, exitCode, result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trimEnd().split('\n').length, 1)
  const value = JSON.parse(result.stderr)
  const { message } = value.error
  assert.ok(typeof message === 'string' && message.length > 0)
  assert.deepEqual(value, { ok: false, error: { code, message, ...(status === undefined ? {} : { status }) } })
}

test('help is plain text stdout, even when config cannot be read', async t => {
  const directory = await scratch(t)
  const { code, stdout, stderr } = await runCli(directory, ['--help'], {
    env: { CORDISS_CONFIG: join(directory, 'missing.json') },
  })
  assert.equal(code, 0)
  assert.equal(stderr, '')
  assert.match(stdout, /cordiss actions run <action-id>/)
  assert.match(stdout, /CORDISS_API_KEY/)
})

test('public commands use their registered endpoints without sending credentials', async t => {
  const directory = await scratch(t)
  const seen = []
  const baseUrl = await loopbackServer(t, (request, response) => {
    seen.push([request.method, request.url, request.headers.authorization])
    send(response, 200, request.url === '/v1/status' ? { status: 'ok' } : { message: 'hello' })
  })
  const env = { CORDISS_BASE_URL: baseUrl, CORDISS_API_KEY: apiKey }
  assertSuccess(await runCli(directory, ['status'], { env }), { status: 'ok' })
  assertSuccess(await runCli(directory, ['hello'], { env }), { message: 'hello' })
  assert.deepEqual(seen, [
    ['GET', '/v1/status', undefined],
    ['GET', '/v1/plugins/example/hello', undefined],
  ])
})

test('actions use normal HTTP with environment or piped credentials and object input', async t => {
  const directory = await scratch(t)
  const inputPath = join(directory, 'input.json')
  await writeFile(inputPath, '{"name":"Ada"}')
  const action = {
    id: 'example.hello', title: 'Greeting', description: 'Greet',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { message: { type: 'string' } } },
    readOnly: true,
  }
  const seen = []
  const baseUrl = await loopbackServer(t, async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    seen.push([request.method, request.url, request.headers.authorization, body && JSON.parse(body)])
    if (request.method === 'GET') send(response, 200, { actions: [action] })
    else send(response, 200, { result: { message: 'hello' } })
  })

  const env = { CORDISS_BASE_URL: baseUrl, CORDISS_API_KEY: apiKey }
  assertSuccess(await runCli(directory, ['actions', 'list'], { env }), [action])
  assertSuccess(await runCli(directory, ['actions', 'run', 'example.hello', '--api-key-stdin', '--input-file', inputPath], {
    env: { ...env, CORDISS_API_KEY: 'override-me' }, stdin: `${apiKey}\r\n`,
  }), { message: 'hello' })
  assertSuccess(await runCli(directory, ['actions', 'run', 'example.hello', '--input-stdin'], {
    env, stdin: '{"name":"Grace"}',
  }), { message: 'hello' })
  assertSuccess(await runCli(directory, ['actions', 'run', 'example.hello'], { env }), { message: 'hello' })

  assert.deepEqual(seen, [
    ['GET', '/v1/actions', `Bearer ${apiKey}`, ''],
    ['POST', '/v1/actions/example.hello', `Bearer ${apiKey}`, { input: { name: 'Ada' } }],
    ['POST', '/v1/actions/example.hello', `Bearer ${apiKey}`, { input: { name: 'Grace' } }],
    ['POST', '/v1/actions/example.hello', `Bearer ${apiKey}`, { input: {} }],
  ])
})

test('config lookup uses owned private files and preserves endpoint precedence', async t => {
  const directory = await scratch(t)
  const configDirectory = join(directory, 'cordiss')
  const configPath = join(configDirectory, 'cli.json')
  await mkdir(configDirectory)
  const baseUrl = await loopbackServer(t, (_, response) => send(response, 200, { status: 'ok' }))
  await writeFile(configPath, JSON.stringify({ baseUrl }), { mode: 0o600 })

  assertSuccess(await runCli(directory, ['status']), { status: 'ok' })
  assertFailure(await runCli(directory, ['status'], { env: { CORDISS_BASE_URL: 'https://example.invalid' } }), 2, 'remote_not_allowed')
  assertSuccess(await runCli(directory, ['status', '--base-url', baseUrl], {
    env: { CORDISS_BASE_URL: 'https://example.invalid' },
  }), { status: 'ok' })

  const explicitPath = join(directory, 'explicit.json')
  await writeFile(explicitPath, JSON.stringify({ baseUrl }), { mode: 0o600 })
  const symlinkPath = join(directory, 'link.json')
  await symlink(explicitPath, symlinkPath)
  assertSuccess(await runCli(directory, ['status', '--config', explicitPath], {
    env: { CORDISS_CONFIG: symlinkPath },
  }), { status: 'ok' })
  assertFailure(await runCli(directory, ['status', '--config', symlinkPath]), 2, 'invalid_config')
  assertFailure(await runCli(directory, ['status', '--config', join(directory, 'missing.json')]), 2, 'invalid_config')

  await chmod(configPath, 0o644)
  assertFailure(await runCli(directory, ['status']), 2, 'invalid_config')
  await chmod(configPath, 0o600)
  await writeFile(configPath, JSON.stringify({ baseUrl, apiKey }))
  const invalid = await runCli(directory, ['actions', 'list'])
  assertFailure(invalid, 2, 'invalid_config')
  assert.ok(!invalid.stderr.includes(apiKey))
})

test('invalid options, conflicting stdin, bad JSON and missing credentials use stable failures', async t => {
  const directory = await scratch(t)
  const invalidOption = await runCli(directory, ['actions', 'list', `--api-key=${apiKey}`])
  assertFailure(invalidOption, 2, 'invalid_usage')
  assert.ok(!invalidOption.stderr.includes(apiKey))
  assertFailure(await runCli(directory, ['actions', 'run', 'example.hello', '--api-key-stdin', '--input-stdin']), 2, 'invalid_usage')
  assertFailure(await runCli(directory, ['actions', 'run', 'example.hello', '--input-stdin'], {
    env: { CORDISS_API_KEY: apiKey }, stdin: '["invalid"]',
  }), 2, 'invalid_input')
  assertFailure(await runCli(directory, ['actions', 'list']), 3, 'authentication_required')
  assertFailure(await runCli(directory, ['actions', 'list', '--base-url', 'http://example.invalid', '--allow-remote'], {
    env: { CORDISS_API_KEY: apiKey },
  }), 2, 'invalid_config')
})

test('API errors keep status and exit classification without relaying untrusted message text', async t => {
  const directory = await scratch(t)
  const baseUrl = await loopbackServer(t, (request, response) => {
    if (request.url === '/v1/status') {
      request.socket.destroy()
    } else if (request.url === '/v1/actions') {
      send(response, 403, { error: 'forbidden', message: apiKey })
    } else {
      send(response, 404, { error: 'not_found', message: apiKey })
    }
  })
  const env = { CORDISS_BASE_URL: baseUrl, CORDISS_API_KEY: apiKey }
  const denied = await runCli(directory, ['actions', 'list'], { env })
  assertFailure(denied, 3, 'forbidden', 403)
  assert.ok(!denied.stderr.includes(apiKey))
  assertFailure(await runCli(directory, ['hello'], { env }), 4, 'not_found', 404)
  assertFailure(await runCli(directory, ['status'], { env }), 5, 'network_error')
})
