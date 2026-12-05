import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import storagePlugin from '@personal-platform/storage/cordis'
import { createStorageRuntime } from '@personal-platform/storage'
import { createTaskRoutesPlugin } from '@personal-platform/storage/routes'
import { createHost, httpResponse } from '../src/host.js'
import { createDownloadsPlugin } from '../plugins/downloads/index.js'
import { createDownloadTransport, isPublicAddress, normalizeDownloadOrigins, parseDownloadUrl } from '../plugins/downloads/transport.js'

const source = 'https://downloads.example.org'
const publicIp = { address: '93.184.215.14', family: 4 }

function responseFixture(statusCode, headers, bytes = 'sample') {
  return Object.assign(Readable.from([Buffer.from(bytes)]), { statusCode, headers })
}

function transportFixture({ addresses = [publicIp], response = responseFixture(200, { 'content-length': '6' }) } = {}) {
  const calls = []
  const transport = createDownloadTransport({
    async resolve(hostname, options) {
      calls.push({ hostname, options })
      return addresses
    },
    connect(url, options, callback) {
      const client = new EventEmitter()
      client.end = () => {
        calls.push({ url, options })
        queueMicrotask(() => callback(response))
      }
      return client
    },
  })
  return { transport, calls, response }
}

test('accepts public HTTP and HTTPS URLs while rejecting credentials and private targets', () => {
  assert.deepEqual(normalizeDownloadOrigins([source, source + '/']), [source])
  assert.equal(parseDownloadUrl('http://downloads.example.org/file').protocol, 'http:')
  assert.equal(parseDownloadUrl(source + '/file#fragment').hash, '')
  assert.throws(() => normalizeDownloadOrigins([source + '/nested']))
  for (const value of [
    'https://user:password@downloads.example.org/file',
    'https://@downloads.example.org/file', 'https://localhost/file', 'https://localhost.local/file',
    'https://127.0.0.1/', 'https://0x7f000001/', 'https://[::ffff:7f00:1]/',
  ]) assert.throws(() => parseDownloadUrl(value), { name: 'TypeError' })
  for (const address of ['127.0.0.1', '10.1.1.1', '100.64.0.1', '169.254.169.254', '198.18.1.1', '224.0.0.2']) {
    assert.equal(isPublicAddress(address, 4), false)
  }
  for (const address of ['fc00::1', 'fe80::1', '2001:db8::20', '::ffff:127.0.0.1', '2002:a00:1::', '3fff::1']) {
    assert.equal(isPublicAddress(address, 6), false)
  }
  assert.equal(isPublicAddress(publicIp.address, 4), true)
  assert.equal(isPublicAddress('2606:4700:4700::1111', 6), true)
})

test('pins the vetted DNS result on the TLS request and refuses an address set containing private addresses', async () => {
  const { calls, transport } = transportFixture()
  const url = new URL(source + '/object')
  const { size, stream } = await transport(url, new AbortController().signal)
  assert.equal(size, 6)
  assert.equal((await stream.toArray()).join(''), 'sample')
  assert.deepEqual(calls[0], { hostname: url.hostname, options: { all: true } })
  assert.equal(calls[1].url.hostname, url.hostname, 'TLS keeps the original hostname')
  assert.equal(calls[1].options.rejectUnauthorized, true)
  assert.equal(calls[1].options.agent, false)
  calls[1].options.lookup(url.hostname, { all: false }, (error, address, family) => {
    assert.ifError(error)
    assert.deepEqual({ address, family }, publicIp)
  })
  calls[1].options.lookup('other.example.org', {}, error => assert.ok(error))

  const blocked = transportFixture({ addresses: [publicIp, { address: '10.0.0.9', family: 4 }] })
  await assert.rejects(blocked.transport(url, new AbortController().signal), /Invalid download address/)
  assert.equal(blocked.calls.length, 1)
})

test('accepts unknown and large lengths while rejecting malformed or encoded payloads', async () => {
  for (const [headers, expected] of [[{}, undefined], [{ 'content-length': String(8 * 1024 ** 3) }, 8 * 1024 ** 3]]) {
    const { transport } = transportFixture({ response: responseFixture(200, headers) })
    const result = await transport(new URL(source + '/file'), new AbortController().signal)
    assert.equal(result.size, expected)
    result.stream.destroy()
  }
  for (const response of [
    responseFixture(200, { 'content-length': '1.5' }),
    responseFixture(200, { 'content-length': String(Number.MAX_SAFE_INTEGER + 1) }),
    responseFixture(200, { 'content-length': '6', 'content-encoding': 'gzip' }),
    responseFixture(200, { 'content-length': '6', 'transfer-encoding': 'chunked' }),
  ]) {
    const { transport, calls } = transportFixture({ response })
    await assert.rejects(transport(new URL(source + '/file'), new AbortController().signal))
    assert.equal(calls.length, 2)
    assert.equal(response.destroyed, true)
  }
})

test('revalidates each redirect and enforces any configured origin restriction', async () => {
  const calls = []
  const transport = createDownloadTransport({
    async resolve(hostname) { calls.push(hostname); return hostname === 'private.example.org' ? [{ address: '10.0.0.1', family: 4 }] : [publicIp] },
    connect(url, _options, callback) {
      const client = new EventEmitter()
      client.end = () => queueMicrotask(() => callback(url.pathname === '/start'
        ? responseFixture(302, { location: 'http://cdn.example.org/file' })
        : responseFixture(200, { 'content-length': '6' })))
      return client
    },
  })
  const result = await transport(new URL(source + '/start'), new AbortController().signal)
  assert.equal((await result.stream.toArray()).join(''), 'sample')
  assert.deepEqual(calls, ['downloads.example.org', 'cdn.example.org'])
  await assert.rejects(transport(new URL(source + '/start'), new AbortController().signal, { allowedOrigins: [source] }))
  await assert.rejects(transport(new URL('http://private.example.org/file'), new AbortController().signal), /Invalid download address/)
})

test('queues an authenticated download, commits only complete data, supports cancellation, and keeps work scoped to its owner', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'c-downloads-'))
  const host = await createHost()
  const runtime = await createStorageRuntime({ dataDirectory: directory })
  t.after(async () => {
    try {
      await host.close()
      await runtime.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  const { port } = await host.listen(0)
  const origin = `http://127.0.0.1:${port}`
  host.installActionRoutes({ browserOrigin: origin })
  const permissions = ['storage:access', 'storage:read', 'storage:write', 'tasks:access', 'tasks:start', 'tasks:read', 'tasks:cancel']
  const user = { id: 'fixture-a', kind: 'user', credential: { kind: 'session' }, permissions }
  const other = { ...user, id: 'fixture-b' }
  const agent = { ...user, credential: { kind: 'api-key' }, permissions: [...permissions, 'actions:discover'] }
  const limited = { ...agent, permissions: agent.permissions.filter(permission => permission !== 'storage:write') }
  let sessionActive = true, agentActive = true
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => request.headers.authorization === 'Bearer fixture-agent'
      ? (agentActive ? agent : null) : request.headers.authorization === 'Bearer fixture-limited' ? limited
      : request.headers['x-fixture-subject'] === other.id ? other
      : request.headers['x-fixture-subject'] === user.id && sessionActive ? user : null)
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
  })
  await host.context.use(storagePlugin, {
    runtime,
    verifyPrincipal: principal => principal.credential?.kind === 'api-key'
      ? (principal === limited || agentActive ? principal : null)
      : principal.id !== user.id || sessionActive ? principal : null,
    getPluginScope: (_ctx, principal) => ({ id: 'downloads', permissions: [
      `storage:write:user:${principal.id}`, `tasks:start:user:${principal.id}`,
    ] }),
  })
  await host.mountPlugin('tasks', createTaskRoutesPlugin({ tasks: runtime.tasks, respond: httpResponse }))
  const began = Promise.withResolvers()
  const agentBegan = Promise.withResolvers(), agentRelease = Promise.withResolvers()
  t.after(() => agentRelease.resolve())
  const plugin = createDownloadsPlugin({
    allowedOrigins: [source],
    async transport(url, signal) {
      if (url.pathname === '/agent-long') {
        return { size: 6, stream: Readable.from((async function* () {
          yield Buffer.from('one')
          agentBegan.resolve()
          await agentRelease.promise
          yield Buffer.from('two')
        })()) }
      }
      if (url.pathname === '/long') {
        return { size: 6, stream: Readable.from((async function* () {
          began.resolve()
          yield Buffer.from('one')
          await delay(2000, undefined, { signal })
          yield Buffer.from('two')
        })()) }
      }
      if (url.pathname === '/fragmented') return { size: 6, stream: Readable.from(['sa', 'mp', 'le'].map(value => Buffer.from(value))) }
      return { size: url.pathname === '/truncated' ? 7 : 6, stream: Readable.from([Buffer.from('sample')]) }
    },
  })
  const dispose = await host.mountPlugin('downloads', plugin)

  const post = (path, input, subject = user.id, requestOrigin = origin) => fetch(origin + path, {
    method: 'POST', headers: { Origin: requestOrigin, 'Content-Type': 'application/json', 'X-Fixture-Subject': subject },
    body: JSON.stringify(input), signal: AbortSignal.timeout(5000),
  })
  const invoke = (action, input = {}, subject, requestOrigin) => post(`/v1/actions/downloads.${action}`, { input }, subject, requestOrigin)
  const finish = async (id, expected) => {
    for (let spin = 0; spin < 100; spin++) {
      const value = await runtime.tasks.get(user, id)
      if (value.status === expected) return value
      await delay(25)
    }
    assert.fail('Download did not reach expected state')
  }
  const queue = async (path, name, options = {}) => {
    const response = await invoke('start', { url: source + path, name, ...options })
    assert.equal(response.status, 200)
    return (await response.json()).result.taskId
  }
  assert.deepEqual((await (await invoke('settings')).json()).result, { allowedOrigins: [source] })
  assert.equal((await invoke('start', { url: 'https://unknown.example.org/file', name: 'file.txt' })).status, 403)
  assert.equal((await invoke('start', { url: source + '/file', name: '../escape' })).status, 400)
  assert.equal((await invoke('start', { url: source + '/file', name: 'file.txt', expectedSha256: 'z'.repeat(64) })).status, 400)
  assert.equal((await invoke('start', { url: source + '/file', name: 'file.txt' }, user.id, 'https://other-origin.example.org')).status, 403)
  const complete = await finish(await queue('/file', 'report.txt'), 'succeeded')
  assert.equal(complete.label, 'report.txt')
  assert.equal(complete.result.name, 'report.txt')
  assert.equal(complete.result.size, 6)
  assert.equal(complete.result.sha256, undefined)
  assert.deepEqual(complete.progress, { phase: 'saving', completed: 6, total: 6 })
  const saved = await runtime.storage.read(user, `user:${user.id}`, complete.result.fileId)
  assert.equal((await saved.stream.toArray()).join(''), 'sample')
  const checksum = createHash('sha256').update('sample').digest('hex')
  const verified = await finish(await queue('/fragmented', 'verified.txt', { expectedSha256: checksum.toUpperCase() }), 'succeeded')
  assert.equal(verified.result.sha256, checksum)
  const checked = await runtime.storage.read(user, `user:${user.id}`, verified.result.fileId)
  assert.equal((await checked.stream.toArray()).join(''), 'sample')
  const mismatch = await finish(await queue('/fragmented', 'bad-checksum.txt', { expectedSha256: '0'.repeat(64) }), 'failed')
  assert.equal(mismatch.label, 'bad-checksum.txt')
  assert.deepEqual(mismatch.progress, { phase: 'checksum_mismatch', completed: 6, total: 6 })
  assert.equal(mismatch.result, undefined)
  assert.deepEqual(await runtime.storage.list(other, `user:${other.id}`), [])
  await finish(await queue('/truncated', 'partial.txt'), 'failed')

  const agentPost = (input, key = 'fixture-agent') => fetch(origin + '/v1/actions/downloads.start', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }), signal: AbortSignal.timeout(5000),
  })
  const catalog = await (await fetch(origin + '/v1/actions', { headers: { Authorization: 'Bearer fixture-agent' } })).json()
  assert.ok(catalog.actions.some(action => action.id === 'downloads.start'))
  assert.equal((await agentPost({ url: source + '/file', name: 'no-write.txt' }, 'fixture-limited')).status, 403)
  const agentStart = await agentPost({ url: source + '/file', name: 'agent.txt' })
  assert.equal(agentStart.status, 200)
  const agentComplete = await finish((await agentStart.json()).result.taskId, 'succeeded')
  assert.equal(await (await runtime.storage.read(user, `user:${user.id}`, agentComplete.result.fileId)).stream.toArray().then(chunks => Buffer.concat(chunks).toString()), 'sample')
  const pendingAgent = await agentPost({ url: source + '/agent-long', name: 'revoked-agent.txt' })
  assert.equal(pendingAgent.status, 200)
  const agentTask = (await pendingAgent.json()).result.taskId
  await agentBegan.promise
  agentActive = false
  agentRelease.resolve()
  await finish(agentTask, 'failed')
  assert.equal((await runtime.storage.list(user, `user:${user.id}`)).some(entry => entry.name === 'revoked-agent.txt'), false)
  assert.equal((await agentPost({ url: source + '/file', name: 'denied.txt' })).status, 401)
  agentActive = true

  const pending = await queue('/long', 'unfinished.txt')
  await began.promise
  const unauthorized = await post(`/v1/plugins/tasks/user/${user.id}/items/${pending}/cancel`, {}, other.id)
  assert.equal(unauthorized.status, 403)
  const cancel = await post(`/v1/plugins/tasks/user/${user.id}/items/${pending}/cancel`, {})
  assert.equal(cancel.status, 200)
  await finish(pending, 'cancelled')
  assert.deepEqual((await runtime.storage.list(user, `user:${user.id}`)).map(entry => entry.name), ['agent.txt', 'report.txt', 'verified.txt'])
  sessionActive = false
  assert.equal((await invoke('settings')).status, 401)
  await dispose()
  assert.equal((await invoke('settings', {}, other.id)).status, 404)
  sessionActive = true
  await host.mountPlugin('downloads', createDownloadsPlugin({
    async transport(url) {
      assert.equal(url.protocol, 'http:')
      return { size: 6, stream: Readable.from([Buffer.from('sample')]) }
    },
  }))
  const publicDownload = await invoke('start', { url: 'http://downloads.example.org/file', name: 'public.txt' })
  assert.equal(publicDownload.status, 200)
  assert.equal((await finish((await publicDownload.json()).result.taskId, 'succeeded')).label, 'public.txt')
})
