import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { parse } from 'yaml'
import { createManagedProxy } from '../plugins/model-services/managed-proxy.js'
import { proxyBinaryPlatform, relocateProxyConfig } from '../plugins/model-services/managed-proxy-migration.js'

const run = promisify(execFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function macho() {
  const bytes = Buffer.alloc(32); bytes.writeUInt32LE(0xfeedfacf, 0); bytes.writeUInt32LE(0x0100000c, 4); return bytes
}
function elf() {
  const bytes = Buffer.alloc(32); bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); bytes.writeUInt16LE(62, 18); return bytes
}
function fakeProcess(exitImmediately = false) {
  const child = new EventEmitter(); child.exitCode = exitImmediately ? 1 : null; child.signalCode = null
  child.pid = 987654; child.stdin = new EventEmitter(); child.stdin.end = () => {}
  child.kill = signal => { child.signalCode = signal; queueMicrotask(() => child.emit('exit', null, signal)); return true }
  return child
}

test('recognizes executable formats and only relocates unambiguous managed paths', () => {
  assert.equal(proxyBinaryPlatform(macho()), 'darwin-arm64')
  assert.equal(proxyBinaryPlatform(elf()), 'linux-x64')
  assert.equal(proxyBinaryPlatform(Buffer.from('unknown')), null)
  const input = 'oauth:\n  auth-dir: /Users/example/old/model-services/cli-proxy/auth\nplugins:\n  dir: /Users/example/old/model-services/cli-proxy/plugins\nrouting:\n  retry: 3\n'
  const result = relocateProxyConfig(input, '/data/model-services/cli-proxy')
  const config = parse(result.text)
  assert.equal(config.oauth['auth-dir'], '/data/model-services/cli-proxy/auth')
  assert.equal(config.plugins.dir, '/data/model-services/cli-proxy/plugins')
  assert.equal(config.routing.retry, 3)
  assert.throws(() => relocateProxyConfig(input.replace('/Users/example/old/model-services/cli-proxy/plugins', '/custom/plugins'),
    '/data/model-services/cli-proxy'), /Ambiguous/)
  assert.equal(relocateProxyConfig('oauth:\n  auth-dir: /custom/auth\nplugins:\n  dir: /custom/plugins\n',
    '/data/model-services/cli-proxy').changed, false)
})

test('cross-platform restore retains synthetic authorization and rolls back failed changes', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-migration-'))
  t.after(() => rm(dataDirectory, { recursive: true, force: true }))
  const directory = join(dataDirectory, 'model-services', 'cli-proxy')
  const archiveDir = join(dataDirectory, 'archive')
  await mkdir(join(directory, 'auth'), { recursive: true }); await mkdir(archiveDir)
  await writeFile(join(directory, 'auth', 'fixture.json'), '{"synthetic":"keep"}')
  await writeFile(join(directory, 'cli-proxy-api-8.0.67'), macho())
  const config = 'server:\n  host: 127.0.0.1\n  port: 12345\nmanagement:\n  secret-key: synthetic-management\naccess:\n  api-keys: [synthetic-api]\noauth:\n  auth-dir: /Users/example/old/model-services/cli-proxy/auth\nplugins:\n  dir: /Users/example/old/model-services/cli-proxy/plugins\nrouting:\n  retry: 3\n'
  await writeFile(join(directory, 'config.yaml'), config, { mode: 0o600 })
  await writeFile(join(archiveDir, 'cli-proxy-api'), elf())
  await writeFile(join(archiveDir, 'LICENSE'), 'fixture license')
  await writeFile(join(archiveDir, 'config.example.yaml'), 'fixture: true\n')
  const archivePath = join(dataDirectory, 'fixture.tar.gz')
  await run('tar', ['-czf', archivePath, '-C', archiveDir, 'cli-proxy-api', 'LICENSE', 'config.example.yaml'])
  const archive = await readFile(archivePath)
  let root = { managedProxy: { version: '8.0.67', binaryDigest: digest(macho()), sourceId: 'source', port: 12345,
    enabled: true, apiKey: 'synthetic-api', managementKey: 'synthetic-management' },
  upstreams: [{ id: 'source', provider: 'cli-proxy', managed: true, enabled: true, models: ['fixture-model'],
    baseUrl: 'http://127.0.0.1:12345/v1/', managementUrl: 'http://127.0.0.1:12345/v8/management/',
    credential: 'synthetic-api', managementCredential: 'synthetic-management' }] }
  const state = { read: () => structuredClone(root), update: fn => { const next = structuredClone(root), result = fn(next); root = next; return result } }
  let downloads = 0, spawns = 0, failStartup = true, badArchive = true
  const options = { dataDirectory, ...state, platformKey: 'linux-x64', releaseCatalog: { 'linux-x64': ['fixture', digest(archive)] },
    download: async () => { downloads++; return new Response(badArchive ? 'corrupt' : archive) },
    identityFactory: async () => ({ certificate: 'synthetic-certificate', certificatePath: '/fixture/cert', privateKeyPath: '/fixture/key',
      removePrivateKey: async () => {}, dispose: async () => {} }),
    transportFactory: () => ({ fetch: async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'fixture-model' }] }) : Response.json({}), close() {} }),
    spawnProcess: () => { spawns++; return fakeProcess(failStartup) } }
  let manager = createManagedProxy(options)
  await rename(join(directory, 'auth'), join(directory, 'auth-held'))
  await manager.restore()
  assert.equal(downloads, 0); assert.equal(spawns, 0)
  assert.equal(await readFile(join(directory, 'config.yaml'), 'utf8'), config)
  await rename(join(directory, 'auth-held'), join(directory, 'auth'))
  await manager.restore()
  assert.equal(downloads, 1); assert.equal(spawns, 0)
  assert.deepEqual(await readFile(join(directory, 'cli-proxy-api-8.0.67')), macho())
  assert.equal(await readFile(join(directory, 'config.yaml'), 'utf8'), config)
  badArchive = false
  await manager.restore()
  assert.equal(spawns, 1); assert.equal(root.managedProxy.binaryDigest, digest(macho()))
  assert.equal(await readFile(join(directory, 'config.yaml'), 'utf8'), config)
  assert.equal(await readFile(join(directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"keep"}')
  await manager.close()
  failStartup = false; manager = createManagedProxy(options)
  await manager.restore()
  assert.equal(root.managedProxy.binaryPlatform, 'linux-x64'); assert.equal(root.managedProxy.binaryDigest, digest(elf()))
  const migrated = parse(await readFile(join(directory, 'config.yaml'), 'utf8'))
  assert.equal(migrated.oauth['auth-dir'], join(directory, 'auth'))
  assert.equal(migrated.plugins.dir, join(directory, 'plugins'))
  assert.equal(migrated.routing.retry, 3)
  assert.equal(await readFile(join(directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"keep"}')
  assert.deepEqual(await readFile(join(directory, 'cli-proxy-api-8.0.67')), macho())
  assert.equal(downloads, 3)
  await manager.close()
  root.managedProxy.enabled = false
  manager = createManagedProxy(options); await manager.restore(); await manager.close()
  assert.equal(downloads, 3); assert.equal(spawns, 2)
})
