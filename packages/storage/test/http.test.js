import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request as requestHttp } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import { createStorageHttpHandler } from './fixtures/standalone-http.js'
import { createStorageService } from '../src/storage.js'
import { createTaskService } from '../src/tasks.js'

const aliceNamespace = 'user:alice'
const alice = {
  id: 'alice',
  kind: 'user',
  permissions: [
    'storage:read', 'storage:write', 'storage:delete', 'storage:quota',
    'tasks:start', 'tasks:read', 'tasks:cancel',
  ],
}
const aliceReadOnly = { ...alice, permissions: ['storage:read', 'tasks:read'] }
const bob = { ...alice, id: 'bob' }
const jsonMedia = { 'Content-Type': 'application/json' }
const streamMedia = { 'Content-Type': 'application/octet-stream' }
const prefix = '/api/resources'
const alicePath = prefix + '/user/alice'

async function fixture(t, { withTasks = false, defaultBytes = 16 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-http-'))
  const storage = await createStorageService({
    directory: join(directory, 'storage'),
    quotas: { defaultBytes },
  })
  const tasks = withTasks ? await createTaskService({ directory: join(directory, 'tasks') }) : undefined
  const handler = createStorageHttpHandler({
    prefix,
    storage,
    tasks,
    async authenticate(request) {
      switch (request.headers.authorization) {
        case 'Bearer test-alice': return alice
        case 'Bearer test-alice-read-only': return aliceReadOnly
        case 'Bearer test-bob': return bob
        case 'Bearer test-error': throw new Error('internal credential detail')
        default: return null
      }
    },
  })
  const server = createServer(async (request, response) => {
    if (await handler(request, response)) return
    response.writeHead(404)
    response.end('fallback')
  })
  t.after(async () => {
    try {
      const closed = new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
      server.closeAllConnections()
      await closed
      await Promise.all([storage.close(), tasks?.close()])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port

  function send(path, { token = 'test-alice', headers, ...options } = {}) {
    return fetch(origin + path, {
      ...options,
      headers: token ? { ...headers, Authorization: 'Bearer ' + token } : headers,
    })
  }
  return { origin, send, storage, tasks }
}

async function expectJson(response, status) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  return response.json()
}

async function eventually(probe) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await probe()
    if (result) return result
    await setTimeout(10)
  }
  assert.fail('Expected state was never reached')
}

test('browser clients can list, create, upload, download, replace, move and delete using IDs', { timeout: 10000 }, async t => {
  const { send } = await fixture(t)
  const entries = alicePath + '/entries'
  assert.deepEqual(await expectJson(await send(entries), 200), [])

  const directory = await expectJson(await send(entries, {
    method: 'POST', headers: jsonMedia, body: JSON.stringify({ name: 'Reports' }),
  }), 201)
  assert.equal(directory.kind, 'directory')

  const name = '报价 (11).txt'
  const payload = Buffer.from([0, 1, 0xFF, 2])
  const params = new URLSearchParams({ parentId: directory.id, name })
  const file = await expectJson(await send(alicePath + '/files?' + params, {
    method: 'POST', headers: streamMedia, body: payload,
  }), 201)
  assert.equal(file.size, payload.length)
  assert.equal(file.parentId, directory.id)
  const contentPath = entries + '/' + file.id + '/content'
  const read = await send(contentPath)
  assert.equal(read.status, 200)
  assert.equal(read.headers.get('content-type'), 'application/octet-stream')
  assert.equal(read.headers.get('content-length'), String(payload.length))
  assert.equal(read.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(read.headers.get('content-disposition'), "attachment; filename*=UTF-8''%E6%8A%A5%E4%BB%B7%20%2811%29.txt")
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), payload)

  const contents = await expectJson(await send(entries + '?parentId=' + directory.id), 200)
  assert.deepEqual(contents, [file])
  const quota = await expectJson(await send(alicePath + '/quota'), 200)
  assert.deepEqual(quota, { usedBytes: payload.length, reservedBytes: 0, limitBytes: 16 })
  const tooLarge = await expectJson(await send(contentPath, {
    method: 'PUT', headers: streamMedia, body: Buffer.alloc(17),
  }), 413)
  assert.deepEqual(tooLarge, { error: 'quota_exceeded' })
  assert.deepEqual(Buffer.from(await (await send(contentPath)).arrayBuffer()), payload)

  const replacement = Buffer.from('update')
  const updated = await expectJson(await send(contentPath, {
    method: 'PUT', headers: streamMedia, body: replacement,
  }), 200)
  assert.equal(updated.id, file.id)
  assert.equal(updated.name, file.name)
  assert.equal(updated.size, replacement.length)
  assert.deepEqual(Buffer.from(await (await send(contentPath)).arrayBuffer()), replacement)

  const directoryEntry = entries + '/' + directory.id
  const fileEntry = entries + '/' + file.id
  const conflict = await expectJson(await send(directoryEntry, { method: 'DELETE' }), 409)
  assert.deepEqual(conflict, { error: 'conflict' })
  const moved = await expectJson(await send(fileEntry, {
    method: 'PATCH', headers: jsonMedia, body: JSON.stringify({ parentId: null, name: 'Moved.txt' }),
  }), 200)
  assert.equal(moved.id, file.id)
  assert.equal(moved.parentId, null)
  assert.equal(moved.name, 'Moved.txt')
  assert.equal((await send(directoryEntry, { method: 'DELETE' })).status, 204)
  assert.equal((await send(fileEntry, { method: 'DELETE' })).status, 204)
  assert.deepEqual(await expectJson(await send(entries), 200), [])
})

test('only the host authenticator supplies identity and errors contain safe codes', { timeout: 10000 }, async t => {
  const { send } = await fixture(t)
  const fallback = await send(prefix + '-other/user/alice/entries')
  assert.equal(await fallback.text(), 'fallback')

  const path = alicePath + '/entries'
  const guests = await expectJson(await send(path, { token: null }), 401)
  assert.deepEqual(guests, { error: 'unauthenticated' })
  const otherUser = await expectJson(await send(path, { token: 'test-bob' }), 403)
  assert.deepEqual(otherUser, { error: 'forbidden' })
  const failure = await expectJson(await send(path, { token: 'test-error' }), 503)
  assert.deepEqual(failure, { error: 'unavailable' })
  const readonly = await expectJson(await send(path, {
    token: 'test-alice-read-only', method: 'POST', headers: jsonMedia, body: '{"name":"Read-only"}',
  }), 403)
  assert.deepEqual(readonly, { error: 'forbidden' })
  const forged = await expectJson(await send(path, {
    method: 'POST', headers: jsonMedia, body: JSON.stringify({ name: 'Fake', principal: bob }),
  }), 400)
  assert.deepEqual(forged, { error: 'invalid_input' })
  const encodedSlash = await expectJson(await send(prefix + '/user/alice%2Fbob/entries'), 400)
  assert.deepEqual(encodedSlash, { error: 'invalid_input' })
  const wrongMethod = await send(path, { method: 'PUT' })
  assert.equal(wrongMethod.headers.get('allow'), 'GET, POST')
  assert.deepEqual(await expectJson(wrongMethod, 405), { error: 'method_not_allowed' })
  const oversizedBody = await expectJson(await send(path, {
    method: 'POST', headers: jsonMedia, body: JSON.stringify({ name: 'a'.repeat(20 * 1024) }),
  }), 413)
  assert.deepEqual(oversizedBody, { error: 'payload_too_large' })
  assert.deepEqual(await expectJson(await send(path), 200), [])
})

test('chunked uploads enforce declared size and recover after disconnect', { timeout: 10000 }, async t => {
  const { origin, send, storage } = await fixture(t)
  const uploadPath = alicePath + '/files?name=sample.bin'
  function uploadHeaders(size) {
    return { ...streamMedia, 'X-Upload-Size': String(size) }
  }
  function chunkedUpload(body, headers) {
    return send(uploadPath, { method: 'POST', headers, body: Readable.from(body), duplex: 'half' })
  }
  const undeclared = await expectJson(await chunkedUpload([Buffer.from('x')], streamMedia), 411)
  assert.deepEqual(undeclared, { error: 'length_required' })
  const mismatch = await expectJson(await chunkedUpload([Buffer.from('short')], uploadHeaders(8)), 400)
  assert.deepEqual(mismatch, { error: 'size_mismatch' })
  const complete = await expectJson(await chunkedUpload([
    Buffer.from('first'), Buffer.from('next'),
  ], uploadHeaders(9)), 201)
  assert.equal(complete.size, 9)

  const quotaRequest = requestHttp(origin + alicePath + '/files?name=over-quota.bin', {
    method: 'POST',
    headers: { ...uploadHeaders(8), Authorization: 'Bearer test-alice' },
  })
  t.after(() => { quotaRequest.destroy() })
  quotaRequest.on('error', () => {})
  const quotaResponse = once(quotaRequest, 'response')
  quotaRequest.write('partial body')
  const [rejected] = await quotaResponse
  assert.equal(rejected.statusCode, 413)
  const rejection = []
  for await (const chunk of rejected) rejection.push(chunk)
  assert.deepEqual(JSON.parse(Buffer.concat(rejection).toString()), { error: 'quota_exceeded' })
  quotaRequest.destroy()

  const interrupted = requestHttp(origin + alicePath + '/files?name=disconnected.bin', {
    method: 'POST',
    headers: { ...uploadHeaders(7), Authorization: 'Bearer test-alice' },
  })
  t.after(() => { interrupted.destroy() })
  interrupted.on('error', () => {})
  const closed = new Promise(resolve => interrupted.once('close', resolve))
  interrupted.write('half')
  await eventually(async () => (await storage.quota(alice, aliceNamespace)).reservedBytes === 7)
  interrupted.destroy()
  await closed
  await eventually(async () => (await storage.quota(alice, aliceNamespace)).reservedBytes === 0)
  const entries = await expectJson(await send(alicePath + '/entries'), 200)
  assert.deepEqual(entries, [complete])
})

test('task status and cancellation use the same authenticated scope', { timeout: 10000 }, async t => {
  const { send, tasks } = await fixture(t, { withTasks: true })
  const started = await tasks.start(alice, aliceNamespace, { type: 'example' }, async ({ signal }) => {
    signal.throwIfAborted()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  })
  const tasksPath = alicePath + '/tasks'
  const taskPath = tasksPath + '/' + started.id
  const listed = await expectJson(await send(tasksPath), 200)
  assert.deepEqual(listed.map(task => task.id), [started.id])
  const snapshot = await expectJson(await send(taskPath), 200)
  assert.equal(snapshot.type, 'example')
  const otherUser = await expectJson(await send(taskPath, { token: 'test-bob' }), 403)
  assert.deepEqual(otherUser, { error: 'forbidden' })

  const cancel = { method: 'POST', headers: jsonMedia, body: '{}' }
  const reduced = await expectJson(await send(taskPath + '/cancel', { ...cancel, token: 'test-alice-read-only' }), 403)
  assert.deepEqual(reduced, { error: 'forbidden' })
  const cancelled = await expectJson(await send(taskPath + '/cancel', cancel), 200)
  assert.equal(cancelled.id, started.id)
  const terminal = await eventually(async () => {
    const state = await expectJson(await send(taskPath), 200)
    return state.status === 'cancelled' && state
  })
  assert.equal(terminal.id, started.id)
})
