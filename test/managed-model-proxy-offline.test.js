import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { parse } from 'yaml'
import { createManagedProxy } from '../plugins/model-services/managed-proxy.js'
import { beginFreshConfig } from '../plugins/model-services/managed-proxy-config-transaction.js'
import { releaseManagedProcess } from '../plugins/model-services/managed-proxy-process.js'

const run = promisify(execFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const releaseName = 'CLIProxyAPI_8.0.67_linux_aarch64.tar.gz'
function macho() {
  const bytes = Buffer.alloc(32); bytes.writeUInt32LE(0xfeedfacf, 0); bytes.writeUInt32LE(0x0100000c, 4); return bytes
}
function elfArm64() {
  const bytes = Buffer.alloc(32); bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); bytes.writeUInt16LE(183, 18); return bytes
}
function fakeProcess(fail) {
  const child = new EventEmitter(); child.exitCode = fail ? 1 : null; child.signalCode = null
  child.pid = 987654; child.stdin = new EventEmitter(); child.stdin.end = () => {}
  child.kill = signal => { child.signalCode = signal; queueMicrotask(() => child.emit('exit', null, signal)); return true }
  return child
}
async function fixture(t, { freshConfigFactory, identityFactory, processRelease } = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-offline-fixture-'))
  const directory = join(dataDirectory, 'model-services', 'cli-proxy')
  const releases = join(directory, 'releases')
  const target = join(directory, 'cli-proxy-api-8.0.67-linux-arm64')
  const oldBinary = join(directory, 'cli-proxy-api-8.0.67')
  const auth = join(directory, 'auth', 'fixture.json')
  const configPath = join(directory, 'config.yaml')
  const packageFiles = join(dataDirectory, 'fixture-package')
  await mkdir(join(directory, 'auth'), { recursive: true }); await mkdir(packageFiles)
  await writeFile(auth, '{"synthetic":"unchanged"}')
  await writeFile(oldBinary, macho())
  const config = 'server:\n  host: 127.0.0.1\n  port: 12345\nmanagement:\n  secret-key: synthetic-management\naccess:\n  api-keys: [synthetic-api]\noauth:\n  auth-dir: /Users/example/old/model-services/cli-proxy/auth\nplugins:\n  dir: /Users/example/old/model-services/cli-proxy/plugins\nrouting:\n  retry: 3\n'
  await writeFile(configPath, config, { mode: 0o600 })
  await writeFile(join(packageFiles, 'cli-proxy-api'), elfArm64())
  await writeFile(join(packageFiles, 'LICENSE'), 'fixture license')
  await writeFile(join(packageFiles, 'config.example.yaml'), 'fixture: true\n')
  const packagePath = join(dataDirectory, 'fixture.tar.gz')
  await run('tar', ['-czf', packagePath, '-C', packageFiles, 'cli-proxy-api', 'LICENSE', 'config.example.yaml'])
  const archive = await readFile(packagePath)
  let root = { managedProxy: { version: '8.0.67', binaryDigest: digest(macho()), sourceId: 'source', port: 12345,
    enabled: true, apiKey: 'synthetic-api', managementKey: 'synthetic-management' },
  upstreams: [{ id: 'source', provider: 'cli-proxy', managed: true, enabled: true, models: ['fixture-model'],
    baseUrl: 'http://127.0.0.1:12345/v1/', managementUrl: 'http://127.0.0.1:12345/v8/management/',
    credential: 'synthetic-api', managementCredential: 'synthetic-management' }] }
  const initialRoot = structuredClone(root)
  let downloads = 0, spawns = 0, failStartup = false
  const manager = createManagedProxy({ dataDirectory, platformKey: 'linux-arm64',
    ...(freshConfigFactory && { freshConfigFactory }),
    ...(processRelease && { processRelease }),
    releaseCatalog: { 'linux-arm64': ['linux_aarch64', digest(archive)] },
    read: () => structuredClone(root), update: fn => { const next = structuredClone(root), result = fn(next); root = next; return result },
    download: async () => { downloads++; throw new Error('synthetic offline') },
    identityFactory: identityFactory ?? (async () => ({ certificate: 'synthetic-certificate', certificatePath: '/fixture/cert', privateKeyPath: '/fixture/key',
      removePrivateKey: async () => {}, dispose: async () => {} })),
    transportFactory: () => ({ fetch: async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'fixture-model' }] }) : Response.json({}), close() {} }),
    spawnProcess: () => { spawns++; return fakeProcess(failStartup) } })
  t.after(async () => { await manager.close(); await rm(dataDirectory, { recursive: true, force: true }) })
  async function putArchive(bytes = archive) { await mkdir(releases); await writeFile(join(releases, releaseName), bytes) }
  async function assertOriginals() {
    assert.equal(await readFile(auth, 'utf8'), '{"synthetic":"unchanged"}')
    assert.deepEqual(await readFile(oldBinary), macho())
    assert.equal(await readFile(configPath, 'utf8'), config)
    assert.deepEqual(root, initialRoot)
    assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('.install-')), [])
  }
  return { directory, releases, target, archive, configPath, manager, putArchive, assertOriginals,
    get root() { return root }, get downloads() { return downloads }, get spawns() { return spawns },
    setFailStartup(value) { failStartup = value }, setRoot(value) { root = structuredClone(value) } }
}

test('Linux ARM64 migration consumes the pinned local archive without network', async t => {
  const f = await fixture(t); await f.putArchive(); await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 1)
  assert.equal(f.root.managedProxy.binaryPlatform, 'linux-arm64')
  assert.equal(f.root.managedProxy.binaryDigest, digest(elfArm64()))
  assert.deepEqual(await readFile(f.target), elfArm64())
  assert.equal((await lstat(f.target)).mode & 0o777, 0o700)
  assert.deepEqual(await readFile(join(f.directory, 'cli-proxy-api-8.0.67')), macho())
  assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
  assert.deepEqual(await readFile(join(f.releases, releaseName)), f.archive)
  const migrated = parse(await readFile(f.configPath, 'utf8'))
  assert.equal(migrated.oauth['auth-dir'], join(f.directory, 'auth'))
  assert.equal(migrated.plugins.dir, join(f.directory, 'plugins'))
  assert.equal(migrated.routing.retry, 3)
})

test('wrong archive checksum fails closed with authorization and state intact', async t => {
  const f = await fixture(t); await f.putArchive(Buffer.from('corrupt synthetic package')); await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 0); await f.assertOriginals()
  await assert.rejects(lstat(f.target), { code: 'ENOENT' })
})

test('missing local archive falls back to the original download and safely fails offline', async t => {
  const f = await fixture(t); await f.manager.restore()
  assert.equal(f.downloads, 1); assert.equal(f.spawns, 0); await f.assertOriginals()
  await assert.rejects(lstat(f.target), { code: 'ENOENT' })
})

for (const status of ['missing', 'damaged']) {
  test(`same-platform ${status} binary is repaired only with the pinned archive and recorded digest`, async t => {
    const f = await fixture(t); await f.putArchive()
    const root = structuredClone(f.root)
    root.managedProxy.binaryPlatform = 'linux-arm64'; root.managedProxy.binaryDigest = digest(elfArm64())
    f.setRoot(root)
    if (status === 'damaged') await writeFile(f.target, 'damaged synthetic binary', { mode: 0o700 })
    await f.manager.restore()
    assert.equal(f.downloads, 0); assert.equal(f.spawns, 1)
    assert.deepEqual(await readFile(f.target), elfArm64())
    assert.equal(f.root.managedProxy.binaryDigest, digest(elfArm64()))
    assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
    assert.deepEqual(await readFile(join(f.directory, 'cli-proxy-api-8.0.67')), macho())
  })
}

test('same-platform repair refuses an archive whose executable does not match the recorded digest', async t => {
  const f = await fixture(t); await f.putArchive()
  const root = structuredClone(f.root)
  root.managedProxy.binaryPlatform = 'linux-arm64'; root.managedProxy.binaryDigest = 'a'.repeat(64)
  f.setRoot(root); const before = structuredClone(f.root)
  await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 0); assert.deepEqual(f.root, before)
  await assert.rejects(lstat(f.target), { code: 'ENOENT' })
  assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
})

for (const mode of ['same-platform', 'fresh']) for (const condition of ['corrupt', 'missing']) {
  test(`${mode} ${condition} archive fails without changing authorization or state`, async t => {
    const f = await fixture(t)
    if (condition === 'corrupt') await f.putArchive(Buffer.from('synthetic-corruption'))
    if (mode === 'same-platform') {
      const root = structuredClone(f.root)
      root.managedProxy.binaryPlatform = 'linux-arm64'; root.managedProxy.binaryDigest = digest(elfArm64())
      f.setRoot(root)
    } else { f.setRoot({ upstreams: [] }); await rm(f.configPath) }
    const before = structuredClone(f.root)
    if (mode === 'same-platform') await f.manager.restore()
    else await assert.rejects(f.manager.enable(async () => true))
    assert.equal(f.downloads, condition === 'missing' ? 1 : 0); assert.equal(f.spawns, 0)
    assert.deepEqual(f.root, before)
    assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
    assert.deepEqual(await readFile(join(f.directory, 'cli-proxy-api-8.0.67')), macho())
    await assert.rejects(lstat(f.target), { code: 'ENOENT' })
  })
}

test('fresh offline install can retry after startup failure without deleting existing authorization', async t => {
  const f = await fixture(t); await f.putArchive(); f.setRoot({ upstreams: [] })
  await rm(f.configPath); f.setFailStartup(true)
  await assert.rejects(f.manager.enable(async () => true), /Proxy startup failed/)
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 1); assert.equal(f.root.managedProxy, undefined)
  await assert.rejects(lstat(f.configPath), { code: 'ENOENT' })
  assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
  f.setFailStartup(false)
  const source = await f.manager.enable(async () => true)
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 2); assert.equal(source.managed, true)
  assert.deepEqual(await readFile(f.target), elfArm64())
  assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
})

test('fresh marker cleanup failure conditionally restores state without touching concurrent Key usage', async t => {
  let f, failOnce = true
  f = await fixture(t, { freshConfigFactory: async (...args) => {
    const marker = await beginFreshConfig(...args)
    return { ...marker, async clear() {
      if (failOnce && f.root.managedProxy) {
        failOnce = false
        const state = structuredClone(f.root); state.keys[0].usedTokens = 14; f.setRoot(state)
        throw new Error('synthetic marker sync failure')
      }
      await marker.clear()
    } }
  } })
  await f.putArchive(); f.setRoot({ upstreams: [], keys: [{ id: 'synthetic-key', usedTokens: 13 }] })
  await rm(f.configPath)
  await assert.rejects(f.manager.enable(async () => true), /synthetic marker sync failure/)
  assert.equal(f.root.managedProxy, undefined); assert.deepEqual(f.root.upstreams, [])
  assert.equal(f.root.keys[0].usedTokens, 14)
  await assert.rejects(lstat(f.configPath), { code: 'ENOENT' })
  assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
})

test('fresh cleanup retains concurrent source edits and reports recovery instead of overwriting them', async t => {
  let f
  f = await fixture(t, { freshConfigFactory: async (...args) => {
    const marker = await beginFreshConfig(...args)
    return { ...marker, async clear() {
      if (f.root.managedProxy) {
        const state = structuredClone(f.root); state.upstreams[0].name = 'concurrent synthetic edit'; f.setRoot(state)
        throw new Error('synthetic marker sync failure')
      }
      await marker.clear()
    } }
  } })
  await f.putArchive(); f.setRoot({ upstreams: [], keys: [{ id: 'synthetic-key', usedTokens: 13 }] }); await rm(f.configPath)
  await assert.rejects(f.manager.enable(async () => true), { code: 'managed_proxy_recovery_required' })
  assert.equal(f.root.upstreams[0].name, 'concurrent synthetic edit')
  assert.equal(f.root.keys[0].usedTokens, 13)
  assert.ok(await lstat(join(f.directory, '.proxy-fresh-config')))
})

for (const failedCleanup of ['identity', 'lease']) {
  test(`fresh config marker failure still compensates state when ${failedCleanup} cleanup also fails`, async t => {
    let f, failMarker = true, failCleanup = true
    f = await fixture(t, { freshConfigFactory: async (...args) => {
      const marker = await beginFreshConfig(...args)
      return { ...marker, async clear() {
        if (failMarker && f.root.managedProxy) {
          failMarker = false
          const state = structuredClone(f.root); state.keys[0].usedTokens = 14; f.setRoot(state)
          throw new Error('synthetic marker failure')
        }
        await marker.clear()
      } }
    }, identityFactory: async () => ({ certificate: 'synthetic-certificate', certificatePath: '/fixture/cert', privateKeyPath: '/fixture/key',
      removePrivateKey: async () => {}, async dispose() { if (failedCleanup === 'identity' && failCleanup) throw new Error('synthetic cleanup failure') } }),
    processRelease: async (...args) => {
      if (failedCleanup === 'lease' && failCleanup) throw new Error('synthetic lease failure')
      await releaseManagedProcess(...args)
    } })
    await f.putArchive(); f.setRoot({ upstreams: [], keys: [{ id: 'synthetic-key', usedTokens: 13 }] }); await rm(f.configPath)
    await assert.rejects(f.manager.enable(async () => true), { code: 'managed_proxy_recovery_required' })
    assert.equal(f.root.managedProxy, undefined); assert.deepEqual(f.root.upstreams, [])
    assert.equal(f.root.keys[0].usedTokens, 14)
    assert.ok(await lstat(join(f.directory, '.proxy-fresh-config')))
    assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
    failCleanup = false
    const source = await f.manager.enable(async () => true)
    assert.equal(source.managed, true); assert.equal(f.root.keys[0].usedTokens, 14)
  })
}

test('fresh offline install never overwrites an unrelated existing target', async t => {
  const f = await fixture(t); await f.putArchive(); f.setRoot({ upstreams: [] })
  await rm(f.configPath); await writeFile(f.target, 'different existing executable', { mode: 0o700 })
  await assert.rejects(f.manager.enable(async () => true), /target already exists/)
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 0); assert.equal(f.root.managedProxy, undefined)
  assert.equal(await readFile(f.target, 'utf8'), 'different existing executable')
  assert.equal(await readFile(join(f.directory, 'auth', 'fixture.json'), 'utf8'), '{"synthetic":"unchanged"}')
})

test('offline install refuses to replace an existing different executable', async t => {
  const f = await fixture(t); await f.putArchive()
  await writeFile(f.target, 'unrelated synthetic executable', { mode: 0o700 })
  const before = await lstat(f.target)
  await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 0); await f.assertOriginals()
  assert.equal(await readFile(f.target, 'utf8'), 'unrelated synthetic executable')
  assert.equal((await lstat(f.target)).ino, before.ino)
})

test('failed startup rolls back configuration and can reuse the verified staged executable', async t => {
  const f = await fixture(t); await f.putArchive(); f.setFailStartup(true); await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 1); await f.assertOriginals()
  assert.deepEqual(await readFile(f.target), elfArm64())
  const inode = (await lstat(f.target)).ino
  f.setFailStartup(false); await f.manager.restore()
  assert.equal(f.downloads, 0); assert.equal(f.spawns, 2)
  assert.equal((await lstat(f.target)).ino, inode)
  assert.equal(f.root.managedProxy.binaryPlatform, 'linux-arm64')
})

for (const kind of ['symlink', 'hardlink', 'oversized']) {
  test(`offline install rejects ${kind} archive without network fallback`, async t => {
    const f = await fixture(t)
    await mkdir(f.releases)
    const local = join(f.releases, releaseName)
    if (kind === 'symlink') await symlink(join(f.directory, 'auth', 'fixture.json'), local)
    if (kind === 'hardlink') await link(join(f.directory, 'auth', 'fixture.json'), local)
    if (kind === 'oversized') { await writeFile(local, 'x'); await truncate(local, 40 * 1024 * 1024 + 1) }
    await f.manager.restore()
    assert.equal(f.downloads, 0); assert.equal(f.spawns, 0); await f.assertOriginals()
    await assert.rejects(lstat(f.target), { code: 'ENOENT' })
  })
}
