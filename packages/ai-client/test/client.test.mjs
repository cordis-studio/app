import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { maxActionResponseBytes } from '@personal-platform/action-protocol'
import { ApiError, createApiClient } from '../src/client.mjs'

async function loopbackServer(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

function apiError(expectedCode, status) {
  return error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, expectedCode)
    assert.equal(error.status, status)
    return true
  }
}

test('an HTTP redirect never forwards a protected request or its Bearer key', async t => {
  let redirectedRequests = 0
  const target = await loopbackServer(t, (_, response) => {
    redirectedRequests++
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"actions":[]}')
  })
  let originalAuthorization
  const baseUrl = await loopbackServer(t, (request, response) => {
    originalAuthorization = request.headers.authorization
    response.writeHead(307, { Location: `${target}/v1/actions` }).end()
  })
  const apiKey = 'local-synthetic-key'
  const client = createApiClient({ baseUrl, apiKey })

  await assert.rejects(client.listActions(), apiError('http_error', 307))
  assert.equal(originalAuthorization, `Bearer ${apiKey}`)
  assert.equal(redirectedRequests, 0)
})

test('network timeouts and caller cancellation work during response streaming', async t => {
  const events = new EventTarget()
  const baseUrl = await loopbackServer(t, (_, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write('{"status":')
    events.dispatchEvent(new Event('response-started'))
  })
  const shortDeadline = createApiClient({ baseUrl, timeoutMs: 300 })
  await assert.rejects(shortDeadline.status(), apiError('request_timeout'))

  const controller = new AbortController()
  const client = createApiClient({ baseUrl })
  const ready = once(events, 'response-started')
  const cancelled = assert.rejects(client.status({ signal: controller.signal }), apiError('request_cancelled'))
  await ready
  controller.abort()
  await cancelled
})

test('action failures describe missing device configuration, timeouts and disk space', async t => {
  const failures = [
    [503, 'nas_not_configured', 'The NAS device connection is not configured.'],
    [504, 'device_timeout', 'Reading device status timed out. Check the device connection and try again.'],
    [507, 'docker_insufficient_space', 'Docker is low on disk space. Free up space and try again.'],
  ]
  let index = 0
  const baseUrl = await loopbackServer(t, (_, response) => {
    const [status, code] = failures[index++]
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: code }))
  })
  const client = createApiClient({ baseUrl, apiKey: 'synthetic-key' })
  for (const [status, code, message] of failures) {
    await assert.rejects(client.executeAction('device.status'), { code, status, message })
  }
})

test('HTTP success still requires valid JSON media type, encoding, syntax and payload shape', async t => {
  const responses = [
    { contentType: 'text/plain', body: '{"status":"ok"}' },
    { contentType: 'application/json', body: Buffer.from([0xff]) },
    { contentType: 'application/json', body: '{"status":' },
    { contentType: 'application/json', body: '{"status":true}' },
  ]
  let cursor = 0
  const baseUrl = await loopbackServer(t, (_, response) => {
    const { contentType, body } = responses[cursor++]
    response.writeHead(200, { 'Content-Type': contentType }).end(body)
  })
  const client = createApiClient({ baseUrl })
  for (const _ of responses) {
    await assert.rejects(client.status(), apiError('invalid_response', 200))
  }
})

test('the client bounds responses with and without Content-Length', async t => {
  const emptyJson = '{"status":""}'
  const largestValue = 'x'.repeat(maxActionResponseBytes - Buffer.byteLength(emptyJson))
  const largestJson = JSON.stringify({ status: largestValue })
  const oversizedJson = JSON.stringify({ status: `${largestValue}x` })
  let requestCount = 0
  const baseUrl = await loopbackServer(t, (_, response) => {
    requestCount++
    const headers = { 'Content-Type': 'application/json' }
    if (requestCount === 1) {
      response.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(oversizedJson) })
      response.end(oversizedJson)
    } else if (requestCount === 2) {
      response.writeHead(200, headers)
      response.write(oversizedJson.slice(0, 4096))
      response.end(oversizedJson.slice(4096))
    } else {
      response.writeHead(200, headers)
      response.end(largestJson)
    }
  })
  const client = createApiClient({ baseUrl })
  await assert.rejects(client.status(), apiError('invalid_response', 200))
  await assert.rejects(client.status(), apiError('invalid_response', 200))
  const result = await client.status()
  assert.equal(result.status.length, largestValue.length)
})
