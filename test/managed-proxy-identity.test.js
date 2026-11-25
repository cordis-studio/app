import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse, parseDocument } from 'yaml'
import { hash } from 'bcryptjs'
import { createManagedProxy } from '../plugins/model-services/managed-proxy.js'
import { beginManagedConfig } from '../plugins/model-services/managed-proxy-config-transaction.js'
import { createManagedIdentity } from '../plugins/model-services/managed-proxy-identity.js'
import { releaseManagedProcess } from '../plugins/model-services/managed-proxy-process.js'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const binary = Buffer.from('synthetic-executable-only')
const managementKey = 'synthetic-only-management-key'
const apiKey = 'synthetic-only-api-key'
const requestBody = 'synthetic-only-request-body'

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  return server.address().port
}
async function closeServer(server) {
  if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
}
function childProcess(onStart = () => {}) {
  const child = new EventEmitter(); child.exitCode = null; child.signalCode = null
  child.pid = 987654
  child.stdin = new EventEmitter(); child.stdin.end = text => { assert.equal(text, 'start\n'); queueMicrotask(onStart) }
  child.kill = signal => { child.signalCode = signal; queueMicrotask(() => child.emit('exit', null, signal)); return true }
  return child
}
async function fixture(t, { port, enabled = true, spawnProcess, startupAttempts = 25, configTransactionFactory, identityFactory, processRelease } = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-pinned-fixture-'))
  const directory = join(dataDirectory, 'model-services', 'cli-proxy')
  await mkdir(join(directory, 'auth'), { recursive: true })
  await writeFile(join(directory, 'auth', 'synthetic.json'), '{"fixture":true}')
  await writeFile(join(directory, 'cli-proxy-api-8.0.67-linux-arm64'), binary)
  const originalConfig = `tls:\n  enable: false\nserver:\n  host: 127.0.0.1\n  port: ${port}\nmanagement:\n  secret-key: synthetic-only-management-key\naccess:\n  api-keys: [synthetic-only-api-key]\noauth:\n  auth-dir: /Users/example/old/model-services/cli-proxy/auth\nplugins:\n  dir: /Users/example/old/model-services/cli-proxy/plugins\n`
  await writeFile(join(directory, 'config.yaml'), originalConfig, { mode: 0o600 })
  let root = { managedProxy: { version: '8.0.67', binaryDigest: digest(binary), binaryPlatform: 'linux-arm64',
    sourceId: 'fixture-source', port, enabled, apiKey, managementKey }, upstreams: [{ id: 'fixture-source',
    provider: 'cli-proxy', managed: true, enabled, baseUrl: `http://127.0.0.1:${port}/v1/`,
    managementUrl: `http://127.0.0.1:${port}/v8/management/`, credential: apiKey, managementCredential: managementKey, models: [] }],
  keys: [{ id: 'synthetic-model-key', usedTokens: 13 }] }
  let downloads = 0, spawns = 0, reads = 0
  const manager = createManagedProxy({ dataDirectory, platformKey: 'linux-arm64', startupAttempts, startupDelay: 20,
    shutdownTimeout: 20, killTimeout: 20,
    ...(configTransactionFactory && { configTransactionFactory }),
    ...(identityFactory && { identityFactory }), ...(processRelease && { processRelease }),
    read: () => { reads++; return structuredClone(root) }, update: fn => { const next = structuredClone(root), result = fn(next); root = next; return result },
    download: async () => { downloads++; throw new Error('unexpected synthetic network') },
    spawnProcess: (...args) => { spawns++; return spawnProcess(...args) } })
  t.after(async () => { await manager.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  return { manager, directory, originalConfig, get root() { return structuredClone(root) },
    get downloads() { return downloads }, get spawns() { return spawns }, get reads() { return reads } }
}

test('disabled restore causes no identity generation, download, or subprocess', async t => {
  const f = await fixture(t, { port: 12345, enabled: false, spawnProcess: () => { throw new Error('unexpected spawn') } })
  await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 0)
  assert.equal(await readFile(join(f.directory, 'config.yaml'), 'utf8'), f.originalConfig)
  assert.deepEqual((await readdir(f.directory)).filter(name => name.startsWith('.proxy-')), [])
})

test('failed config commit leaves the prior disabled state and key usage unchanged', async t => {
  const probe = createHttpServer(); const port = await listen(probe); await closeServer(probe)
  let server
  const f = await fixture(t, { port, enabled: false, configTransactionFactory: async (...args) => {
    const transaction = await beginManagedConfig(...args)
    return { ...transaction, commit: async () => { throw new Error('synthetic commit failure') } }
  }, spawnProcess: (_path, args) => {
    const child = childProcess(() => { void (async () => {
      const config = parse(await readFile(args[5], 'utf8'))
      server = createHttpsServer({ key: await readFile(config.server.tls.key), cert: await readFile(config.server.tls.cert) },
        (_request, response) => { response.setHeader('content-type', 'application/json'); response.end('{"data":[]}') })
      await listen(server, port)
    })() })
    child.kill = signal => { child.signalCode = signal; void closeServer(server).then(() => child.emit('exit', null, signal)); return true }
    return child
  } })
  t.after(() => closeServer(server))
  await assert.rejects(f.manager.enable(async () => true), /synthetic commit failure/)
  assert.equal(f.root.managedProxy.enabled, false); assert.equal(f.root.upstreams[0].enabled, false)
  assert.equal(f.root.keys[0].usedTokens, 13)
  assert.equal(await readFile(join(f.directory, 'config.yaml'), 'utf8'), f.originalConfig)
})

test('disable fails without confirmed process exit and succeeds after late exit', async t => {
  const probe = createHttpServer(); const port = await listen(probe); await closeServer(probe)
  let server, child
  const f = await fixture(t, { port, enabled: true, spawnProcess: (_path, args) => {
    child = childProcess(() => { void (async () => {
      const config = parse(await readFile(args[5], 'utf8'))
      server = createHttpsServer({ key: await readFile(config.server.tls.key), cert: await readFile(config.server.tls.cert) },
        (_request, response) => { response.setHeader('content-type', 'application/json'); response.end('{"data":[]}') })
      await listen(server, port)
    })() })
    child.kill = () => { throw new Error('synthetic failure to signal') }
    return child
  } })
  t.after(() => closeServer(server))
  await f.manager.restore()
  await assert.rejects(f.manager.disable(async () => true), /shutdown unconfirmed/)
  assert.equal(f.root.managedProxy.enabled, true)
  assert.equal(f.root.upstreams[0].enabled, true)
  await closeServer(server); child.exitCode = 1; child.emit('exit', 1, null)
  await f.manager.disable(async () => true)
  assert.equal(f.root.managedProxy.enabled, false)
  assert.equal(f.root.upstreams[0].enabled, false)
})

for (const failedCleanup of ['identity', 'lease']) {
  test(`disable reports recovery and preserves enabled state when ${failedCleanup} cleanup fails`, async t => {
    const probe = createHttpServer(); const port = await listen(probe); await closeServer(probe)
    let server, failCleanup = true
    const f = await fixture(t, { port, identityFactory: async (...args) => {
      const identity = await createManagedIdentity(...args)
      return { ...identity, async dispose() {
        if (failedCleanup === 'identity' && failCleanup) throw new Error('synthetic identity cleanup failure')
        await identity.dispose()
      } }
    }, processRelease: async (...args) => {
      if (failedCleanup === 'lease' && failCleanup) throw new Error('synthetic lease cleanup failure')
      await releaseManagedProcess(...args)
    }, spawnProcess: (_path, args) => {
      const child = childProcess(() => { void (async () => {
        const config = parse(await readFile(args[5], 'utf8'))
        server = createHttpsServer({ key: await readFile(config.server.tls.key), cert: await readFile(config.server.tls.cert) },
          (_request, response) => { response.setHeader('content-type', 'application/json'); response.end('{"data":[]}') })
        await listen(server, port)
      })() })
      child.kill = signal => { child.signalCode = signal; void closeServer(server).then(() => child.emit('exit', null, signal)); return true }
      return child
    } })
    t.after(() => closeServer(server))
    await f.manager.restore()
    await assert.rejects(f.manager.disable(async () => true), { code: 'managed_proxy_recovery_required' })
    assert.equal(f.root.managedProxy.enabled, true); assert.equal(f.root.upstreams[0].enabled, true)
    assert.ok(await lstat(join(f.directory, '.proxy-process')))
    failCleanup = false
    await f.manager.disable(async () => true)
    assert.equal(f.root.managedProxy.enabled, false)
    await assert.rejects(lstat(join(f.directory, '.proxy-process')), { code: 'ENOENT' })
  })
}

test('explicit enable starts securely and each later enable gets a new certificate', async t => {
  const probe = createHttpServer(); const port = await listen(probe); await closeServer(probe)
  let server
  const fingerprints = []
  const f = await fixture(t, { port, enabled: false, spawnProcess: (_path, args) => {
    const child = childProcess(() => { void (async () => {
      const config = parse(await readFile(args[5], 'utf8'))
      const cert = await readFile(config.server.tls.cert)
      fingerprints.push(new X509Certificate(cert).fingerprint256)
      server = createHttpsServer({ key: await readFile(config.server.tls.key), cert },
        (_request, response) => { response.setHeader('content-type', 'application/json'); response.end('{"data":[]}') })
      await listen(server, port)
    })() })
    child.kill = signal => { child.signalCode = signal; void closeServer(server).then(() => child.emit('exit', null, signal)); return true }
    return child
  } })
  t.after(() => closeServer(server))
  const source = await f.manager.enable(async () => true)
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 1)
  assert.equal(f.root.managedProxy.enabled, true); assert.equal(source.enabled, true)
  assert.equal(new URL(source.baseUrl).protocol, 'https:')
  const response = await f.manager.fetchFor(source, new URL('models', source.baseUrl))
  assert.equal(response.status, 200); await response.body.cancel()
  const firstGeneration = f.manager.assertReady(source, f.root)
  await f.manager.disable(async () => true)
  assert.equal(f.root.managedProxy.enabled, false)
  const again = await f.manager.enable(async () => true)
  assert.equal(again.enabled, true); assert.equal(f.downloads, 0); assert.equal(f.spawns, 2)
  assert.equal(fingerprints.length, 2); assert.notEqual(fingerprints[0], fingerprints[1])
  assert.notEqual(f.manager.assertReady(again, f.root), firstGeneration)
})

test('plain HTTP occupying old port receives no management credential and canonical config rolls back after bcrypt rewrite', async t => {
  const packets = []
  const hostile = createHttpServer((_req, response) => response.end('not a proxy'))
  hostile.on('clientError', (error, socket) => { if (error.rawPacket) packets.push(error.rawPacket); socket.destroy() })
  const port = await listen(hostile)
  t.after(() => closeServer(hostile))
  let configPath
  const syntheticHash = await hash(managementKey, 4)
  const f = await fixture(t, { port, startupAttempts: 3, spawnProcess: (_path, args) => {
    configPath = args[5]
    const child = childProcess(() => { void (async () => {
      const doc = parseDocument(await readFile(configPath, 'utf8'))
      doc.setIn(['management', 'secret-key'], syntheticHash)
      await writeFile(configPath, doc.toString())
    })() })
    return child
  } })
  await f.manager.restore()
  assert.equal(f.spawns, 1); assert.equal(f.downloads, 0)
  assert.equal(await readFile(join(f.directory, 'config.yaml'), 'utf8'), f.originalConfig)
  assert.equal(f.root.managedProxy.binaryPlatform, 'linux-arm64')
  assert.equal(await readFile(join(f.directory, 'auth', 'synthetic.json'), 'utf8'), '{"fixture":true}')
  assert.ok(packets.length > 0)
  assert.equal(Buffer.concat(packets).includes(Buffer.from(managementKey)), false)
  assert.deepEqual((await readdir(f.directory)).filter(name => name.startsWith('.proxy-config-')), [])
})

test('pinned process handles models and OAuth; management config writes persist', async t => {
  const probe = createHttpServer(); const port = await listen(probe); await closeServer(probe)
  let server, child, configPath, keyPath
  const received = []
  const f = await fixture(t, { port, spawnProcess: (_path, args) => {
    configPath = args[5]
    child = childProcess(() => { void (async () => {
      const config = parse(await readFile(configPath, 'utf8')); keyPath = config.server.tls.key
      const key = await readFile(keyPath), cert = await readFile(config.server.tls.cert)
      server = createHttpsServer({ key, cert }, async (request, response) => {
        received.push({ path: request.url, authorization: request.headers.authorization })
        if (request.method === 'PATCH' && request.url === '/v8/management/config') {
          const document = parseDocument(await readFile(configPath, 'utf8'))
          document.setIn(['routing', 'retry'], 7)
          await writeFile(configPath, document.toString())
        }
        response.setHeader('content-type', 'application/json')
        response.end(request.url === '/v1/models' ? '{"data":[]}' : '{"ok":true}')
      })
      await listen(server, port)
    })() })
    child.kill = signal => { child.signalCode = signal; void closeServer(server).then(() => child.emit('exit', null, signal)); return true }
    return child
  } })
  t.after(() => closeServer(server))
  await f.manager.restore()
  assert.equal(f.spawns, 1); assert.equal(f.downloads, 0)
  const source = f.root.upstreams[0], endpoint = new URL(source.baseUrl).origin
  assert.equal(endpoint, `https://127.0.0.1:${port}`)
  const snapshot = f.root, reads = f.reads
  f.manager.assertReady(source, snapshot)
  assert.equal(f.reads, reads)
  const changedState = structuredClone(snapshot); changedState.managedProxy.apiKey = 'different-synthetic-key'
  assert.throws(() => f.manager.assertReady(source, changedState), /Managed proxy changed/)
  assert.equal(f.reads, reads)
  await assert.rejects(lstat(keyPath), { code: 'ENOENT' })
  const model = await f.manager.fetchFor(source, endpoint + '/v1/chat/completions', { method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey }, body: requestBody, redirect: 'error' })
  assert.equal(model.status, 200); await model.body.cancel()
  const currentConfig = await readFile(configPath, 'utf8'), current = parse(currentConfig)
  for (const section of ['server', 'management', 'access']) {
    const response = await f.manager.fetchFor(source, `${endpoint}/v8/management/config/${section}`,
      { method: 'PUT', body: JSON.stringify(current[section]) })
    assert.equal(response.status, 200); await response.body.cancel()
  }
  for (const version of ['v0', 'v8']) {
    const response = await f.manager.fetchFor(source, `${endpoint}/${version}/management/config.yaml`, { method: 'PUT', body: currentConfig })
    assert.equal(response.status, 200); await response.body.cancel()
  }
  for (const path of ['credentials/status', 'plugins/fixture/config']) {
    const response = await f.manager.fetchFor(source, `${endpoint}/v8/management/${path}`, { method: 'PATCH', body: '{}' })
    assert.equal(response.status, 200); await response.body.cancel()
  }
  for (const [path, method, body] of [['config', 'PUT', '{}'], ['config/server/port', 'PUT', '23456'],
    ['config/access/api-keys', 'PUT', '["different-key"]'], ['config/server/tls', 'DELETE', undefined]]) {
    const seen = received.filter(item => item.path === `/v8/management/${path}`).length
    await assert.rejects(f.manager.fetchFor(source, `${endpoint}/v8/management/${path}`, { method, ...(body && { body }) }),
      { code: 'managed_proxy_protected_field' })
    assert.equal(received.filter(item => item.path === `/v8/management/${path}`).length, seen)
  }
  const update = await f.manager.fetchFor(source, endpoint + '/v8/management/config', { method: 'PATCH', body: '{"routing":{"retry":7}}' })
  assert.equal(update.status, 200); await update.body.cancel()
  const callback = await f.manager.fetchFor(source, endpoint + '/v8/management/oauth/callback', { method: 'POST', body: '{}' })
  assert.equal(callback.status, 200); await callback.body.cancel()
  await f.manager.close()
  const persisted = parse(await readFile(join(f.directory, 'config.yaml'), 'utf8'))
  assert.equal(persisted.routing.retry, 7)
  assert.equal(persisted.tls.enable, false); assert.equal(persisted.server.tls.enable, true)
  assert.equal(persisted.oauth['auth-dir'], join(f.directory, 'auth'))
})

test('after the verified listener is replaced, synthetic API credential and body never reach replacement', async t => {
  const probe = createHttpServer(); const port = await listen(probe); await closeServer(probe)
  let server, child
  const packets = []
  const f = await fixture(t, { port, spawnProcess: (_path, args) => {
    child = childProcess(() => { void (async () => {
      const config = parse(await readFile(args[5], 'utf8'))
      server = createHttpsServer({ key: await readFile(config.server.tls.key), cert: await readFile(config.server.tls.cert) },
        (_request, response) => { response.setHeader('content-type', 'application/json'); response.end('{"data":[]}') })
      await listen(server, port)
    })() })
    child.kill = signal => { child.signalCode = signal; void closeServer(server).then(() => child.emit('exit', null, signal)); return true }
    return child
  } })
  await f.manager.restore()
  const source = f.root.upstreams[0], endpoint = new URL(source.baseUrl).origin
  await closeServer(server)
  const hostile = createHttpServer((_req, response) => response.end('wrong listener'))
  hostile.on('clientError', (error, socket) => { if (error.rawPacket) packets.push(error.rawPacket); socket.destroy() })
  await listen(hostile, port); t.after(() => closeServer(hostile))
  await assert.rejects(f.manager.fetchFor(source, endpoint + '/v1/chat/completions', { method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey }, body: requestBody }))
  assert.ok(packets.length > 0)
  const observed = Buffer.concat(packets)
  assert.equal(observed.includes(Buffer.from(apiKey)), false)
  assert.equal(observed.includes(Buffer.from(requestBody)), false)
})
