import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createManagedProxy } from '../plugins/model-services/managed-proxy.js'

test('disabled managed state does not start or contact the old port', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-managed-hold-'))
  let requests = 0, downloads = 0, children = 0, localRequests = 0
  const listener = createServer((_request, response) => { requests++; response.writeHead(200); response.end('{}') })
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening')
  t.after(async () => { listener.closeAllConnections(); await new Promise(done => listener.close(done)); await rm(directory, { recursive: true, force: true }) })
  for (const enabled of [false]) {
    let root = { managedProxy: { version: '8.0.67', sourceId: 'source', port: listener.address().port, enabled,
      binaryDigest: 'a'.repeat(64), apiKey: 'synthetic-api', managementKey: 'synthetic-management' },
      upstreams: [{ id: 'source', managed: true, enabled, models: ['legacy-model'] }],
      keys: [{ id: 'old-key', enabled: true, models: ['legacy-model'] }] }
    const original = structuredClone(root)
    const proxy = createManagedProxy({ dataDirectory: directory, read: () => structuredClone(root), update: fn => {
      const next = structuredClone(root), result = fn(next); root = next; return result
    }, download: async () => { downloads++; throw new Error('unexpected download') },
    localFetch: async () => { localRequests++; throw new Error('unexpected request') },
    spawnProcess: () => { children++; throw new Error('unexpected process') } })
    await proxy.restore()
    assert.deepEqual(root, original)
    await proxy.close()
  }
  assert.deepEqual({ requests, downloads, children, localRequests }, { requests: 0, downloads: 0, children: 0, localRequests: 0 })
  assert.deepEqual(await readdir(directory), [])
})

test('an authorized administrator can disable previously enabled state', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-managed-hold-disable-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let root = { managedProxy: { sourceId: 'source', enabled: true }, upstreams: [{ id: 'source', managed: true, enabled: true }],
    keys: [{ id: 'old-key', models: ['legacy-model'], enabled: true }] }
  const proxy = createManagedProxy({ dataDirectory: directory, read: () => structuredClone(root), update: fn => {
    const next = structuredClone(root), result = fn(next); root = next; return result
  } })
  await assert.rejects(proxy.disable(async () => false), /Authorization changed/)
  assert.equal(root.managedProxy.enabled, true)
  await proxy.disable(async () => true)
  assert.equal(root.managedProxy.enabled, false); assert.equal(root.upstreams[0].enabled, false)
  assert.deepEqual(root.keys, [{ id: 'old-key', models: ['legacy-model'], enabled: true }])
  await proxy.close()
})
