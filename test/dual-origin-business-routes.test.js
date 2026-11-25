import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openHostFiles } from '../src/host-files.js'
import { createStorageRoutesPlugin } from '../packages/storage/src/routes.js'
import { ServiceError } from '../packages/storage/src/access.js'
import { createMediaPlugin } from '../plugins/media/server.js'
import { createBackupsPlugin } from '../plugins/backups/index.js'

const http = 'http://192.0.2.10:3000'
const https = 'https://fixture.example:3443'
const id = '12345678-1234-1234-1234-123456789abc'
const principal = { id, kind: 'user', credential: { kind: 'session' },
  permissions: ['storage:access', 'storage:read', 'storage:write', 'storage:delete'] }
const respond = (status, body, headers) => ({ status, body, headers })
const status = value => value?.status ?? 200

function mount(plugin, platformStorage = {}) {
  const routes = new Map(), cleanups = []
  plugin.apply({
    effect(callback) { cleanups.push(callback()) },
    platformStorage,
    platformRoutes: { register(path, options, handler) { routes.set(`${options.method ?? 'GET'} ${path}`, handler) } },
    platformActions: { register() {} }, platformTasks: {},
  })
  return { routes, close: () => { for (const cleanup of cleanups.reverse()) cleanup?.() } }
}

function request({ url = '/', origins = [], headers = {}, signal = new AbortController().signal } = {}) {
  return { url, signal, headers: { ...headers, ...(origins.length ? { origin: origins[0] } : {}) },
    headersDistinct: origins.length ? { origin: origins } : {} }
}

test('host files use the listener origin without bypassing file grants or reauthorization', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-dual-host-files-'))
  const files = await openHostFiles([{ id: 'fixture', label: 'fixture', root: directory, subjects: [id], operations: ['createDirectory'] }], { origin: http })
  const mounted = mount(files.component)
  t.after(async () => { mounted.close(); await files.close(); await rm(directory, { recursive: true, force: true }) })
  const mkdir = mounted.routes.get('POST mkdir')
  const list = mounted.routes.get('GET locations')
  const signal = new AbortController().signal
  for (const [index, target] of [http, https].entries()) {
    const ctx = { principal, signal, input: { parentId: null, name: `valid-${index}` }, trustedOrigin: target, reauthorize: async () => true }
    assert.equal(status(await mkdir(request({ url: '/mkdir?location=fixture', origins: [target] }), ctx)), 204)
    assert.equal(status(await list(request(), ctx)), 200, 'origin-less read remains available')
    const other = target === http ? https : http
    for (const origins of [[other], [target, other], [], [target, target]]) {
      assert.equal(status(await mkdir(request({ url: '/mkdir?location=fixture', origins,
        headers: { host: 'fixture.example:3443', 'x-forwarded-proto': 'https' } }),
      { ...ctx, input: { parentId: null, name: 'forbidden' } })), 403)
    }
    assert.equal(status(await mkdir(request({ url: '/mkdir?location=fixture', origins: [target] }),
      { ...ctx, trustedOrigin: null, input: { parentId: null, name: 'null-origin' } })), 403)
    assert.equal(status(await mkdir(request({ url: '/mkdir?location=fixture', origins: [target] }),
      { ...ctx, reauthorize: async () => false, input: { parentId: null, name: 'revoked' } })), 403)
    assert.equal(status(await mkdir(request({ url: '/mkdir?location=fixture', origins: [target] }),
      { ...ctx, principal: { ...principal, permissions: ['storage:read'] }, input: { parentId: null, name: 'no-write' } })), 403)
  }
  assert.deepEqual((await readdir(directory)).sort(), ['valid-0', 'valid-1'])
})

test('media accepts origin-less reads but rejects unmatched and duplicate origins', async t => {
  const mounted = mount(createMediaPlugin({ origin: http }), { async list() { return [] } })
  t.after(() => mounted.close())
  const library = mounted.routes.get('GET library')
  for (const target of [http, https]) {
    const context = { principal, params: {}, trustedOrigin: target }
    for (const origins of [[], [target]]) assert.equal(status(await library(request({ url: '/library', origins }), context)), 200)
    const other = target === http ? https : http
    for (const origins of [[other], [target, other], [target, target]]) {
      assert.equal(status(await library(request({ url: '/library', origins }), context)), 403)
    }
    assert.equal(status(await library(request({ url: '/library' }), { ...context, trustedOrigin: null })), 403)
    assert.equal(status(await library(request({ url: '/library' }), { ...context, principal: { ...principal, credential: { kind: 'api-key' } } })), 403)
  }
})

test('backup deletion checks the target origin before reauthorizing or removing an artifact', async t => {
  let removals = 0, rechecks = 0
  const archive = { id, kind: 'file', name: 'cordiss-backup-20261123T120000Z-0123456789ab.tar.gz', size: 1, updatedAt: '2026-11-23T12:00:00Z' }
  const storage = {
    async list(_principal, _namespace, { parentId }) { return parentId ? [archive] : [{ id: 'folder', kind: 'directory', name: '.cordiss-backups' }] },
    async remove() { removals++ },
  }
  const mounted = mount(createBackupsPlugin({ origin: http, respond }), storage)
  t.after(() => mounted.close())
  const remove = mounted.routes.get('DELETE archives/:id')
  for (const target of [http, https]) {
    const ctx = { principal, params: { id }, trustedOrigin: target, reauthorize: async () => { rechecks++; return true } }
    const other = target === http ? https : http
    for (const origins of [[other], [target, other], [], [target, target]]) {
      assert.equal(status(await remove(request({ url: '/archives/' + id, origins }), ctx)), 403)
    }
    const before = rechecks
    assert.equal(status(await remove(request({ url: '/archives/' + id, origins: [target] }), { ...ctx, trustedOrigin: null })), 403)
    assert.equal(rechecks, before)
    assert.equal(status(await remove(request({ url: '/archives/' + id, origins: [target] }), { ...ctx, reauthorize: async () => false })), 403)
    assert.equal(status(await remove(request({ url: '/archives/' + id, origins: [target] }), ctx)), 204)
  }
  assert.equal(removals, 2)
})

test('storage session writes check their listener and API-key transfer remains origin-less', async t => {
  let writes = 0, allow = true, pause
  const storage = {
    async moveToTrash(_principal, _namespace, item, options) {
      if (!await options.refreshPrincipal()) throw new ServiceError('forbidden')
      writes++; return { id: item }
    },
    async transfer(_principal, _namespace, options) {
      if (pause) { pause.entered.resolve(); await pause.release.promise }
      if (!await options.refreshPrincipal()) throw new ServiceError('forbidden')
      writes++; return []
    },
  }
  const mounted = mount(createStorageRoutesPlugin({ respond, storage, origin: http, verifyPrincipal: async value => value }))
  t.after(() => mounted.close())
  const trash = mounted.routes.get('POST user/:namespaceId/trash')
  const transfer = mounted.routes.get('POST user/:namespaceId/transfer')
  for (const target of [http, https]) {
    const ctx = { principal, params: { namespaceId: id }, trustedOrigin: target,
      input: { id: 'fixture' }, reauthorize: async () => allow }
    const other = target === http ? https : http
    for (const origins of [[other], [target, other], [], [target, target]]) {
      assert.equal(status(await trash(request({ url: '/trash', origins }), ctx)), 403)
    }
    assert.equal(status(await trash(request({ url: '/trash', origins: [target] }), { ...ctx, trustedOrigin: null })), 403)
    assert.equal(status(await trash(request({ url: '/trash', origins: [target] }),
      { ...ctx, params: { namespaceId: 'someone-else' } })), 403)
    assert.equal(status(await trash(request({ url: '/trash', origins: [target] }), ctx)), 201)
    const key = { ...principal, credential: { kind: 'api-key' } }
    const transferCtx = { ...ctx, principal: key, input: { ids: ['fixture'], parentId: null, mode: 'copy' } }
    assert.equal(status(await transfer(request({ url: '/transfer' }), transferCtx)), 200)
    assert.equal(status(await transfer(request({ url: '/transfer' }), { ...transferCtx, trustedOrigin: null })), 403)
  }
  pause = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  const before = writes
  const pending = transfer(request({ url: '/transfer', origins: [https] }), { principal, params: { namespaceId: id },
    trustedOrigin: https, input: { ids: ['fixture'], parentId: null, mode: 'copy' }, reauthorize: async () => allow })
  await pause.entered.promise
  allow = false
  pause.release.resolve()
  assert.equal(status(await pending), 403)
  assert.equal(writes, before, 'A revoked long operation cannot commit')
})
