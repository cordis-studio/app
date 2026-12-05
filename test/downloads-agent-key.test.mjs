import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import identity, { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import storagePlugin from '@personal-platform/storage/cordis'
import { createTaskRoutesPlugin } from '@personal-platform/storage/routes'
import { createDownloadsPlugin } from '../plugins/downloads/index.js'
import { createHost, httpResponse } from '../src/host.js'

test('an actual scoped API key starts a download and revocation prevents an in-flight commit', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-download-agent-'))
  const databasePath = join(directory, 'identity.sqlite')
  const credentials = { username: 'fixture-owner', password: 'synthetic download password' }
  const permissions = ['actions:discover', 'tasks:start', 'tasks:read', 'storage:access', 'storage:read', 'storage:write']
  const identityStore = openIdentityStore({ databasePath })
  let key, noWrite
  try {
    await identityStore.bootstrapAdministrator({ ...credentials, permissions })
    const session = await identityStore.login(credentials)
    key = identityStore.createKey(session.principal, { name: 'agent', permissions })
    noWrite = identityStore.createKey(session.principal,
      { name: 'read-only-agent', permissions: permissions.filter(value => value !== 'storage:write') })
  } finally { identityStore.close() }
  const runtime = await createStorageRuntime({ dataDirectory: directory })
  const host = await createHost()
  const released = Promise.withResolvers(), begun = Promise.withResolvers()
  t.after(async () => {
    released.resolve()
    await host.close()
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  })
  const { port } = await host.listen(0), origin = 'http://127.0.0.1:' + port
  host.installActionRoutes({ browserOrigin: origin })
  await host.mountPlugin('identity', identity, { origin, databasePath, respond: httpResponse })
  await host.context.use(storagePlugin, { runtime,
    verifyPrincipal: principal => host.context.get('platformRefreshPrincipal', false)?.(principal),
    getPluginScope: (_ctx, principal) => ({ id: 'downloads', permissions: [
      `storage:write:user:${principal.id}`, `tasks:start:user:${principal.id}`,
    ] }) })
  await host.mountPlugin('tasks', createTaskRoutesPlugin({ tasks: runtime.tasks, respond: httpResponse }))
  await host.mountPlugin('downloads', createDownloadsPlugin({ allowedOrigins: ['https://downloads.example.org'],
    async transport(url) {
      if (url.pathname === '/long') return { size: 6, stream: Readable.from((async function* () {
        yield Buffer.from('one')
        begun.resolve()
        await released.promise
        yield Buffer.from('two')
      })()) }
      return { size: 6, stream: Readable.from([Buffer.from('sample')]) }
    },
  }))
  const call = (token, name) => fetch(origin + '/v1/actions/downloads.start', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: { url: 'https://downloads.example.org/' + name, name: name + '.txt' } }) })
  assert.equal((await call(noWrite.token, 'denied')).status, 403)
  const started = await call(key.token, 'complete')
  assert.equal(started.status, 200)
  const taskId = (await started.json()).result.taskId
  async function waitForTask(cookie, id, expected) {
    for (let i = 0; i < 100; i++) {
      const response = await fetch(origin + '/v1/plugins/tasks/status?id=' + id, { headers: { Cookie: cookie } })
      const task = await response.json()
      if (task.status === expected) return task
      await delay(25)
    }
    assert.fail('task did not reach ' + expected)
  }
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const completed = await waitForTask(cookie, taskId, 'succeeded')
  assert.equal(completed.result.size, 6)
  const pending = await call(key.token, 'long')
  assert.equal(pending.status, 200)
  const pendingId = (await pending.json()).result.taskId
  await begun.promise
  const manager = openIdentityStore({ databasePath })
  try {
    const session = await manager.login(credentials)
    manager.revokeKey(session.principal, { id: key.key.id })
  } finally { manager.close() }
  released.resolve()
  await waitForTask(cookie, pendingId, 'failed')
  const principal = host.context.get('platformAuthenticate', false)({
    request: { headers: { cookie }, headersDistinct: { cookie: [cookie] } },
  })
  const files = await runtime.storage.list(principal, 'user:' + principal.id)
  assert.equal(files.some(file => file.name === 'long.txt'), false)
  assert.equal((await call(key.token, 'after-revoke')).status, 401)
})
