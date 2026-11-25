import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createDockerSocketEngine } from '../src/drivers/docker-engine.js'

const containerId = 'a'.repeat(64)
const imageDigest = 'b'.repeat(64)
const image = `registry.example:5000/cordiss/fixture@sha256:${imageDigest}`
const taggedImage = 'registry.example:5000/cordiss/fixture:arm64-v1'

async function daemon(t, respond, options = {}) {
  const directory = await mkdtemp('/tmp/cordiss-d-')
  const socketPath = join(directory, 'engine.sock')
  const requests = []
  const server = createServer(async (request, response) => {
    requests.push({ method: request.method, url: request.url })
    try {
      await respond(request, response)
    } catch {
      response.destroy()
    }
  })
  t.after(async () => {
    try {
      if (server.listening) {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closed
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  await once(server.listen(socketPath), 'listening')
  return { engine: createDockerSocketEngine({ socketPath, ...options }), requests, socketPath }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(value))
}

function safeError(code, status) {
  return error => {
    assert.equal(error.code, code)
    assert.equal(error.message, code)
    assert.equal(error.status, status)
    assert.equal(error.cause, undefined)
    return true
  }
}

function logFrame(stream, body) {
  const bytes = Buffer.from(body)
  const header = Buffer.alloc(8)
  header[0] = stream
  header.writeUInt32BE(bytes.length, 4)
  return Buffer.concat([header, bytes])
}

test('reads bounded Docker logs over the Unix socket and decodes interleaved channels', async t => {
  const messages = Buffer.concat([logFrame(1, 'stdout ✓\n'), logFrame(2, 'stderr\n')])
  const { engine, requests } = await daemon(t, async (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' })
    response.write(messages.subarray(0, 3))
    await delay(1)
    response.write(messages.subarray(3, 18))
    await delay(1)
    response.end(messages.subarray(18))
  })
  assert.deepEqual(await engine.containerLogs(containerId, { tail: 42 }), { text: 'stdout ✓\nstderr\n', truncated: false })
  assert.deepEqual(requests, [{ method: 'GET', url: `/v1.41/containers/${containerId}/logs?stdout=true&stderr=true&tail=42` }])
  assert.throws(() => engine.containerLogs(containerId.slice(0, 12)), TypeError)
  assert.throws(() => engine.containerLogs(containerId, { tail: Infinity }), TypeError)
})

test('keeps the newest log bytes, decodes TTY output, and rejects incomplete multiplexed frames', async t => {
  const cap = 256 * 1024
  let data = Buffer.concat([Buffer.alloc(cap, 0x61), Buffer.from('last line\n')])
  const { engine } = await daemon(t, (_request, response) => { response.end(data) })
  const { text, truncated } = await engine.containerLogs(containerId, { tty: true })
  assert.equal(truncated, true)
  assert.equal(Buffer.byteLength(text), cap)
  assert.match(text, /last line\n$/)
  data = Buffer.alloc(cap, 0xff)
  const invalidUtf8 = await engine.containerLogs(containerId, { tty: true })
  assert.equal(invalidUtf8.truncated, true)
  assert.ok(Buffer.byteLength(invalidUtf8.text) <= cap)
  data = logFrame(1, 'omitted').subarray(0, 9)
  await assert.rejects(engine.containerLogs(containerId), safeError('invalid_engine_response', 502))
})

test('uses Engine API 1.41 routes and sends only the expected create body', async t => {
  const body = { Image: `sha256:${imageDigest}`, HostConfig: { NetworkMode: 'none' } }
  let written
  const { engine, requests } = await daemon(t, async (request, response) => {
    if (request.method === 'GET') return json(response, 200, { endpoint: request.url })

    if (request.url.startsWith('/v1.41/containers/create?')) {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      written = {
        contentType: request.headers['content-type'],
        contentLength: request.headers['content-length'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }
      return json(response, 201, { Id: containerId })
    }

    response.writeHead(204)
    response.end()
  })

  assert.deepEqual(await engine.info(), { endpoint: '/v1.41/info' })
  assert.deepEqual(await engine.images(), { endpoint: '/v1.41/images/json' })
  assert.deepEqual(await engine.containers(), { endpoint: '/v1.41/containers/json?all=1' })
  assert.deepEqual(await engine.inspectImage(image), {
    endpoint: `/v1.41/images/${encodeURIComponent(image)}/json`,
  })
  assert.deepEqual(await engine.inspectContainer(containerId), {
    endpoint: `/v1.41/containers/${containerId}/json`,
  })
  assert.deepEqual(await engine.createContainer('fixture.one', body), { Id: containerId })
  assert.equal(await engine.startContainer(containerId), undefined)
  assert.equal(await engine.stopContainer(containerId), undefined)
  assert.deepEqual(requests, [
    { method: 'GET', url: '/v1.41/info' },
    { method: 'GET', url: '/v1.41/images/json' },
    { method: 'GET', url: '/v1.41/containers/json?all=1' },
    { method: 'GET', url: `/v1.41/images/${encodeURIComponent(image)}/json` },
    { method: 'GET', url: `/v1.41/containers/${containerId}/json` },
    { method: 'POST', url: '/v1.41/containers/create?name=fixture.one' },
    { method: 'POST', url: `/v1.41/containers/${containerId}/start` },
    { method: 'POST', url: `/v1.41/containers/${containerId}/stop?t=10` },
  ])
  assert.deepEqual(written, {
    contentType: 'application/json',
    contentLength: String(Buffer.byteLength(JSON.stringify(body))),
    body,
  })
})

test('rejects short IDs and aliases before sending container mutations', async t => {
  const { engine, requests } = await daemon(t, (_, response) => response.end())
  for (const value of ['fixture.one', 'miot_central', containerId.slice(0, 12),
    containerId.toUpperCase(), `${containerId}\n`, null]) {
    assert.throws(() => engine.startContainer(value), TypeError)
    assert.throws(() => engine.stopContainer(value), TypeError)
  }
  assert.deepEqual(requests, [])
})

test('accepts the daemon already-in-state response for start and stop', async t => {
  const state = new Set()
  const { engine, requests } = await daemon(t, (request, response) => {
    const alreadyApplied = state.has(request.url)
    state.add(request.url)
    response.writeHead(alreadyApplied ? 304 : 204)
    response.end()
  })
  assert.equal(await engine.startContainer(containerId), undefined)
  assert.equal(await engine.startContainer(containerId), undefined)
  assert.equal(await engine.stopContainer(containerId), undefined)
  assert.equal(await engine.stopContainer(containerId), undefined)
  assert.equal(requests.length, 4)
  assert.equal(state.size, 2)
})

test('sends the entire exact image reference in fromImage and reads fragmented progress', async t => {
  const firstLine = Buffer.from('{"status":"拉取","progressDetail":{"current":1,"total":2}}\r\n')
  const split = firstLine.indexOf(Buffer.from('拉')) + 1
  const { engine, requests } = await daemon(t, async (_, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write(firstLine.subarray(0, split))
    await delay(8)
    response.write(firstLine.subarray(split))
    await delay(8)
    response.end('\n{"status":"complete"}')
  })
  assert.equal(await engine.pullImage(image), undefined)
  assert.equal(await engine.pullImage(taggedImage), undefined)
  assert.deepEqual(requests, [image, taggedImage].map(reference => ({
    method: 'POST',
    url: `/v1.41/images/create?fromImage=${encodeURIComponent(reference)}`,
  })))
})

test('rejects explicit pull error frames without waiting for the daemon to end the stream', { timeout: 5000 }, async t => {
  const payloads = [
    '{"errorDetail":{"message":"private registry credential"}}\n',
    '{"error":"private Docker storage path"}\n',
  ]
  let reply = 0
  const { engine, requests } = await daemon(t, (_, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write('{"status":"downloading"}\n')
    response.write(payloads[reply++])
  })
  for (let index = 0; index < payloads.length; index += 1) {
    await assert.rejects(engine.pullImage(image), safeError('image_pull_failed', 502))
  }
  assert.deepEqual(requests.map(request => request.method), ['POST', 'POST'])
})

test('recognizes a full disk during an image pull without exposing the daemon message', async t => {
  const payloads = [
    { errorDetail: { message: 'write /private/fixture: no space left on device' } },
    { error: 'ENOSPC: private fixture path' },
  ]
  let reply = 0
  const { engine, requests } = await daemon(t, (_, response) => {
    if (reply === payloads.length) return response.writeHead(507).end()
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(payloads[reply++]) + '\n')
  })
  for (let index = 0; index < payloads.length + 1; index++) {
    await assert.rejects(engine.pullImage(image), safeError('docker_insufficient_space', 507))
  }
  assert.deepEqual(requests.map(request => request.method), ['POST', 'POST', 'POST'])
})

test('reports oversized, malformed and empty pull streams as uncertain after dispatch', async t => {
  let reply = 0
  const payloads = [
    '{"status":"downloading"}\n{"status"',
    '{"status":"' + 'a'.repeat(64 * 1024) + '"}\n',
    '\n \r\n',
  ]
  const { engine } = await daemon(t, async (_, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    const payload = payloads[reply++]
    response.write(payload.slice(0, 13))
    await delay(4)
    response.end(payload.slice(13))
  })
  for (let index = 0; index < payloads.length; index += 1) {
    await assert.rejects(engine.pullImage(image), safeError('engine_write_uncertain', 502))
  }
})

test('exposes only stable errors for HTTP failures and unreadable JSON', async t => {
  const replies = [
    { response: 404, code: 'engine_resource_not_found' },
    { response: 409, code: 'engine_conflict' },
    { response: 500, status: 502, code: 'engine_operation_failed' },
    { response: 200, status: 502, code: 'invalid_engine_response' },
  ]
  let request = 0
  const { engine, socketPath } = await daemon(t, (_, response) => {
    response.writeHead(replies[request++].response)
    response.end('{ malformed secret /private/daemon-root')
  })
  for (const { response, status = response, code } of replies) {
    await assert.rejects(engine.info(), safeError(code, status))
  }
  const missing = createDockerSocketEngine({ socketPath: `${socketPath}.missing` })
  await assert.rejects(missing.info(), safeError('engine_unavailable', 503))
})

test('reports an accepted POST that times out mid-stream as uncertain without repeating it', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const { engine, requests } = await daemon(t, (_, response) => {
    response.once('close', disconnected.resolve)
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write('{"status":"downloading"}\n')
    received.resolve()
  }, { pullTimeoutMs: 175 })

  const timedOut = assert.rejects(engine.pullImage(image), safeError('engine_write_uncertain', 502))
  await received.promise
  await timedOut
  await disconnected.promise
  assert.deepEqual(requests, [{ method: 'POST', url: `/v1.41/images/create?fromImage=${encodeURIComponent(image)}` }])
})

test('skips mutations already cancelled and reports an interrupted dispatch as uncertain', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const { engine, requests } = await daemon(t, (_, response) => {
    response.once('close', disconnected.resolve)
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write('{"status":"downloading"}\n')
    received.resolve()
  })
  const alreadyAborted = new Error('caller cancelled')
  const signal = AbortSignal.abort(alreadyAborted)
  const cancelled = error => error === alreadyAborted
  await assert.rejects(engine.pullImage(image, signal), cancelled)
  await assert.rejects(engine.createContainer('fixture', { Image: `sha256:${imageDigest}` }, signal), cancelled)
  await assert.rejects(engine.startContainer(containerId, signal), cancelled)
  await assert.rejects(engine.stopContainer(containerId, signal), cancelled)
  assert.deepEqual(requests, [])

  const controller = new AbortController()
  const pull = assert.rejects(engine.pullImage(image, controller.signal), safeError('engine_write_uncertain', 502))
  await received.promise
  controller.abort()
  await pull
  await disconnected.promise
  assert.deepEqual(requests, [{ method: 'POST', url: `/v1.41/images/create?fromImage=${encodeURIComponent(image)}` }])
})

test('coalesces status reads with independent cancellation and bypasses the shared read when fresh', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  let generation = 0
  const { engine, requests } = await daemon(t, async (_, response) => {
    const sequence = ++generation
    if (sequence === 1) {
      received.resolve()
      await release.promise
    }
    json(response, 200, { sequence })
  })
  const controller = new AbortController()
  const callerCancelled = new Error('cancel only one reader')
  const cancelled = assert.rejects(engine.containers(controller.signal), error => error === callerCancelled)
  const waiting = engine.containers()
  await received.promise
  controller.abort(callerCancelled)
  await cancelled
  assert.deepEqual(requests, [{ method: 'GET', url: '/v1.41/containers/json?all=1' }])

  const fresh = await engine.containers(undefined, { fresh: true })
  assert.deepEqual(fresh, { sequence: 2 })
  assert.equal(requests.length, 2)

  const rejoined = engine.containers()
  release.resolve()
  assert.deepEqual(await Promise.all([waiting, rejoined]), [{ sequence: 1 }, { sequence: 1 }])
  assert.deepEqual(await engine.containers(), { sequence: 3 })
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({
    method: 'GET', url: '/v1.41/containers/json?all=1',
  })))
})

test('bounds the oldest shared read and lets the next request try again', { timeout: 5000 }, async t => {
  const received = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  let generation = 0
  const { engine, requests } = await daemon(t, (_, response) => {
    const sequence = ++generation
    if (sequence > 1) return json(response, 200, { sequence })
    response.once('close', disconnected.resolve)
    received.resolve()
  }, { requestTimeoutMs: 225 })
  const oldest = assert.rejects(engine.info(), safeError('engine_timeout', 504))
  await received.promise
  const joined = assert.rejects(engine.info(), safeError('engine_timeout', 504))
  await Promise.all([oldest, joined])
  await disconnected.promise
  assert.deepEqual(requests, [{ method: 'GET', url: '/v1.41/info' }])
  assert.deepEqual(await engine.info(), { sequence: 2 })
})
