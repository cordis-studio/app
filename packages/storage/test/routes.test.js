import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import { createStorageRoutesPlugin, createTaskRoutesPlugin } from '../src/routes.js'
import { createStorageService } from '../src/storage.js'
import { createTaskService } from '../src/tasks.js'

const alice = {
  id: 'alice',
  kind: 'user',
  permissions: [
    'storage:access', 'storage:read', 'storage:write', 'storage:delete', 'storage:quota',
    'tasks:access', 'tasks:read', 'tasks:start', 'tasks:cancel',
  ],
}
const aliceScope = { kind: 'user', namespaceId: 'alice' }
const octetStream = { 'content-type': 'application/octet-stream' }
const entries = ':kind/:namespaceId/entries'
const files = ':kind/:namespaceId/files'
const content = entries + '/:id/content'
const scopedTasks = ':kind/:namespaceId/items'

function respond(status, body, headers) {
  return { status, body, headers }
}

function incoming(query = '', headers = {}, body = Readable.from([]), signal = new AbortController().signal) {
  return Object.freeze({
    method: 'POST',
    url: '/mount-path' + query,
    headers,
    headersDistinct: headers.origin === undefined ? {} : { origin: [headers.origin] },
    signal,
    [Symbol.asyncIterator]() {
      return body[Symbol.asyncIterator]()
    },
  })
}

function register(plugin) {
  const routes = new Map()
  const cleanups = []
  assert.deepEqual(plugin.inject, ['platformRoutes'])
  plugin.apply({
    effect(effect) {
      cleanups.push(effect())
    },
    platformRoutes: {
      register(path, options, handler) {
        const key = options.method + ' ' + path
        assert.equal(routes.has(key), false)
        routes.set(key, { options, handler })
      },
    },
  })
  return {
    routes,
    invoke(method, path, context = {}) {
      const { request = incoming(), ...rest } = context
      const route = routes.get(method + ' ' + path)
      assert.ok(route, 'No registration for ' + method + ' ' + path)
      return route.handler(request, {
        principal: alice,
        params: aliceScope,
        reauthorize: async () => true,
        ...rest,
      })
    },
    dispose() {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

function mountStorage(storage, verifyPrincipal = async principal => principal) {
  return register(createStorageRoutesPlugin({ respond, storage, verifyPrincipal }))
}

async function localStore(t, createService) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-routes-'))
  let service
  t.after(async () => {
    try {
      await service?.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  service = await createService({ directory, quotas: { defaultBytes: 16 } })
  return service
}

async function waitForReservation(storage, bytes) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { reservedBytes } = await storage.quota(alice, 'user:alice')
    if (reservedBytes === bytes) return
    await setTimeout(10)
  }
  assert.fail('Expected upload reservation was never reached')
}

test('registers host-owned form routes and validates both outer and scoped capabilities', async t => {
  const storage = await localStore(t, createStorageService)
  const { routes, invoke } = mountStorage(storage)
  assert.ok([...routes.values()].every(({ options }) =>
    options.permission === 'storage:access' && options.public === undefined,
  ))
  assert.deepEqual(routes.get('POST ' + entries).options, {
    method: 'POST', permission: 'storage:access', body: 'json', maxBodyBytes: 16 * 1024,
  })
  const forged = await invoke('POST', entries, { input: { name: 'fake', principal: alice } })
  assert.equal(forged.status, 400)
  const directory = await invoke('POST', entries, { input: { name: 'Directory' } })
  assert.equal(directory.status, 201)
  assert.equal(directory.body.kind, 'directory')
  const foreign = { kind: 'plugin', namespaceId: 'vault' }
  const denied = await invoke('GET', entries, { params: foreign })
  assert.equal(denied.status, 403)
  const allowed = await invoke('GET', entries, {
    params: foreign,
    principal: { ...alice, permissions: ['storage:access', 'storage:read:plugin:vault'] },
  })
  assert.deepEqual(allowed, [])
})

test('streaming route checks host authorization before commit and returns binary downloads', async t => {
  const storage = await localStore(t, createStorageService)
  let hasWrite = true
  const { invoke } = mountStorage(storage, async principal => hasWrite ? principal : {
    ...principal, permissions: ['storage:access'],
  })
  const bytes = Buffer.from([1, 0, 255])
  const headers = { ...octetStream, 'x-upload-size': String(bytes.length) }
  const query = '?' + new URLSearchParams({ name: '实测 (1).bin' })
  const denied = await invoke('POST', files, {
    request: incoming(query, headers, Readable.from([bytes])),
    reauthorize: async () => false,
  })
  assert.equal(denied.status, 401)
  assert.deepEqual(denied.body, { error: 'unauthenticated' })
  assert.deepEqual(await storage.list(alice, 'user:alice'), [])
  assert.equal((await storage.quota(alice, 'user:alice')).reservedBytes, 0)
  hasWrite = false
  const revoked = await invoke('POST', files, { request: incoming(query, headers, Readable.from([bytes])) })
  assert.deepEqual(revoked.body, { error: 'forbidden' })
  assert.deepEqual(await storage.list(alice, 'user:alice'), [])
  assert.equal((await storage.quota(alice, 'user:alice')).reservedBytes, 0)
  hasWrite = true

  const uploaded = await invoke('POST', files, { request: incoming(query, headers, Readable.from([bytes])) })
  assert.equal(uploaded.status, 201)
  const downloaded = await invoke('GET', content, { params: { ...aliceScope, id: uploaded.body.id } })
  assert.equal(downloaded.status, 200)
  assert.equal(downloaded.headers['Content-Disposition'], "attachment; filename*=UTF-8''%E5%AE%9E%E6%B5%8B%20%281%29.bin")
  assert.equal(downloaded.headers['Content-Length'], bytes.length)
  assert.deepEqual(Buffer.concat(await downloaded.body.toArray()), bytes)
})

for (const cancellation of ['route disposal', 'request abort']) {
  test(cancellation + ' cancels an in-flight upload and releases quota', { timeout: 5000 }, async t => {
    const storage = await localStore(t, createStorageService)
    const { invoke, dispose } = mountStorage(storage)
    const disconnected = new AbortController()
    const body = new PassThrough()
    const request = incoming('?name=interrupted.bin', { ...octetStream, 'x-upload-size': '8' }, body, disconnected.signal)
    t.after(() => { body.destroy() })
    const pending = invoke('POST', files, { request })
    body.write('chunk')
    await waitForReservation(storage, 8)
    if (cancellation === 'route disposal') dispose()
    else disconnected.abort()
    const failed = await pending
    assert.equal(failed.status, 400)
    assert.deepEqual(failed.body, { error: 'aborted' })
    assert.deepEqual(await storage.list(alice, 'user:alice'), [])
    await waitForReservation(storage, 0)
  })
}

test('an oversized upload is rejected before reading the projected request', async t => {
  const storage = await localStore(t, createStorageService)
  const { invoke } = mountStorage(storage)
  let consumed = false
  const body = {
    async *[Symbol.asyncIterator]() {
      consumed = true
      yield Buffer.from('body')
    },
  }
  const request = incoming('?name=oversized', { ...octetStream, 'x-upload-size': '17' }, body)
  const response = await invoke('POST', files, { request })
  assert.equal(response.status, 413)
  assert.deepEqual(response.body, { error: 'quota_exceeded' })
  assert.equal(consumed, false)
})

test('system task status uses authenticated owner and scoped routes keep an outer entitlement', async t => {
  const tasks = await localStore(t, createTaskService)
  const { routes, invoke } = register(createTaskRoutesPlugin({ respond, tasks }))
  const task = await tasks.start(alice, 'user:alice', { type: 'sample' }, async () => ({ ready: true }))
  assert.equal(routes.get('GET status').options.permission, 'tasks:read')
  assert.equal(routes.get('GET ' + scopedTasks).options.permission, 'tasks:access')
  const request = incoming('?id=' + task.id)
  const status = await invoke('GET', 'status', { request })
  assert.equal(status.id, task.id)
  const other = await invoke('GET', 'status', { request, principal: { ...alice, id: 'bob' } })
  assert.equal(other.status, 404)
  const invalid = await invoke('GET', 'status', { request: incoming('?id=' + task.id + '&owner=alice') })
  assert.equal(invalid.status, 400)
  const list = await invoke('GET', scopedTasks)
  assert.deepEqual(list.map(task => task.id), [task.id])
})

test('managed transfer route requires the session origin and refreshes scoped capabilities', async t => {
  const storage = await localStore(t, createStorageService)
  const origin = 'http://localhost:3000'
  const session = { ...alice, credential: { kind: 'session' } }
  const scope = 'user:alice'
  const source = await storage.mkdir(session, scope, { name: 'Source' })
  const destination = await storage.mkdir(session, scope, { name: 'Destination' })
  const path = 'user/:namespaceId/transfer'
  const { invoke } = register(createStorageRoutesPlugin({
    storage, respond, origin, verifyPrincipal: async () => session,
  }))
  const input = { ids: [source.id], parentId: destination.id, mode: 'copy' }
  const foreign = await invoke('POST', path, { principal: session, input, trustedOrigin: origin, request: incoming('', { origin: 'http://example.test' }) })
  assert.deepEqual(foreign.body, { error: 'forbidden' })
  const missing = await invoke('POST', path, { principal: session, input, trustedOrigin: origin })
  assert.equal(missing.status, 403)
  const request = incoming('', { origin })
  const unauthorized = await invoke('POST', path, { principal: session, input, request, trustedOrigin: origin, reauthorize: async () => false })
  assert.deepEqual(unauthorized.body, { error: 'unauthenticated' })
  const result = await invoke('POST', path, { principal: session, input, request, trustedOrigin: origin })
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].parentId, destination.id)
  assert.notEqual(result.entries[0].id, source.id)
})

test('conditional transfer routes require an owning session and reauthorize both steps', async t => {
  const storage = await localStore(t, createStorageService)
  const origin = 'http://localhost:3000'
  const session = { ...alice, credential: { kind: 'session' } }
  const source = await storage.mkdir(alice, 'user:alice', { name: 'Source' })
  const preparePath = 'user/:namespaceId/entries/:id/transfer-snapshot'
  const commitPath = 'user/:namespaceId/entries/:id/transfer-trash'
  const context = {
    principal: session,
    trustedOrigin: origin,
    params: { ...aliceScope, id: source.id },
    request: incoming('', { origin }),
  }
  let current = session
  const { routes, invoke } = register(createStorageRoutesPlugin({
    storage, respond, origin, verifyPrincipal: async () => current,
  }))

  assert.equal(routes.get('POST ' + preparePath).options.body, undefined)
  assert.equal(routes.get('POST ' + commitPath).options.body, 'json')
  assert.equal((await invoke('POST', preparePath, {
    ...context, request: incoming('', { origin: 'http://foreign.test' }),
  })).status, 403)
  assert.equal((await invoke('POST', preparePath, { ...context, principal: alice })).status, 403)
  assert.equal((await invoke('POST', preparePath, {
    ...context, params: { ...context.params, namespaceId: 'bob' },
  })).status, 403)
  assert.equal((await invoke('POST', preparePath, { ...context, reauthorize: async () => false })).status, 401)

  const prepared = await invoke('POST', preparePath, context)
  assert.equal(prepared.status, 201)
  assert.equal(typeof prepared.body.snapshot, 'string')
  assert.deepEqual(prepared.body.entry, source)
  const submission = { ...context, input: { snapshot: prepared.body.snapshot } }
  const malformed = await invoke('POST', commitPath, { ...submission, input: { snapshot: 'invalid' } })
  assert.deepEqual(malformed.body, { error: 'invalid_input' })
  assert.equal(malformed.status, 400)
  assert.equal((await invoke('POST', commitPath, {
    ...submission, request: incoming('', { origin: 'http://foreign.test' }),
  })).status, 403)
  assert.equal((await invoke('POST', commitPath, { ...submission, reauthorize: async () => false })).status, 401)
  current = { ...session, permissions: ['storage:access', 'storage:read'] }
  assert.equal((await invoke('POST', commitPath, submission)).status, 403)
  assert.deepEqual(await storage.list(alice, 'user:alice'), [source])
  assert.deepEqual(await storage.listTrash(alice, 'user:alice'), [])

  current = session
  const committed = await invoke('POST', commitPath, submission)
  assert.equal(committed.status, 201)
  assert.equal(committed.body.id, source.id)
  assert.deepEqual(await storage.listTrash(alice, 'user:alice'), [committed.body])
})
