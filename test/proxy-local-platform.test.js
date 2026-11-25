import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  createLocalProxyPlatform, createLocalProxyPlatformFromEnv, createLoginStartupDriver, LocalProxyPlatformError,
} from '../plugins/proxy-services/local-platform.js'

const endpoint = { host: '127.0.0.1', port: 18288 }
const baseline = {
  HTTPEnable: 0, HTTPProxy: 'old-config.example', HTTPPort: 4321,
  HTTPSEnable: null, HTTPSProxy: null, HTTPSPort: null, ExceptionsList: ['*.local', 'example.test'],
}

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-local-proxy-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function systemFixture(t) {
  const root = await directory(t)
  const journalPath = join(root, 'local-platform', 'system.json')
  const device = { snapshot: structuredClone(baseline), blocked: false, active: true, writable: true }
  const operations = []
  const driver = {
    scope: 'fixture-network-service',
    read: async () => structuredClone(device),
    async exchange({ before, after, requireFree }) {
      if (requireFree && device.blocked) throw new LocalProxyPlatformError('localConflict')
      if (JSON.stringify(before) !== JSON.stringify(device.snapshot)) throw new LocalProxyPlatformError('localConflict')
      operations.push({ before, after })
      device.snapshot = structuredClone(after)
      device.blocked = device.snapshot.HTTPEnable === 1
    },
  }
  const create = () => createLocalProxyPlatform({ system: driver, journalPath })
  return { create, root, device, driver, journalPath, operations }
}

test('host features are unavailable without explicit local opt-in', async () => {
  const plugin = createLocalProxyPlatformFromEnv({ env: {}, dataDirectory: '/unused' })
  const unsupported = { state: 'unsupported', enabled: false, available: false }
  assert.deepEqual(await plugin.status(), { systemProxy: unsupported, loginStartup: unsupported })
  await assert.rejects(plugin.set({ feature: 'systemProxy', enabled: true, endpoint }), { code: 'localUnsupported' })
  await plugin.restoreSystemProxy()
})

test('system proxy applies only the managed loopback endpoint and restores the exact snapshot after re-mount', async t => {
  const { create, device, journalPath, operations } = await systemFixture(t)
  const platform = create()
  assert.equal((await platform.status()).systemProxy.available, false)
  assert.equal((await platform.status({ endpoint })).systemProxy.state, 'disabled')
  await assert.rejects(platform.set({ feature: 'systemProxy', enabled: true, endpoint: { host: '10.0.0.3', port: 18288 } }),
    { code: 'localProxyNotReady' })
  let authorized = 0
  const authorize = () => { authorized++ }
  await Promise.all([
    platform.set({ feature: 'systemProxy', enabled: true, endpoint, authorize }),
    platform.set({ feature: 'systemProxy', enabled: true, endpoint, authorize }),
  ])
  assert.equal(operations.length, 1)
  assert.equal(authorized, 1)
  assert.deepEqual(device.snapshot, {
    HTTPEnable: 1, HTTPProxy: '127.0.0.1', HTTPPort: endpoint.port,
    HTTPSEnable: 1, HTTPSProxy: '127.0.0.1', HTTPSPort: endpoint.port,
    ExceptionsList: ['*.local', 'example.test', 'localhost', '127.0.0.1', '::1'],
  })
  assert.equal((await lstat(journalPath)).mode & 0o777, 0o600)
  assert.equal((await platform.status({ endpoint })).systemProxy.state, 'enabled')

  const remounted = create()
  assert.deepEqual((await remounted.status()).systemProxy, { enabled: true, available: true, state: 'unavailable' })
  assert.equal(operations.length, 1)
  await remounted.restoreSystemProxy()
  assert.deepEqual(device.snapshot, baseline)
  assert.equal(operations.length, 2)
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' })
  await remounted.restoreSystemProxy()
  assert.equal(operations.length, 2)
})

test('system proxy leaves existing active settings, stale ownership and failed authorization alone', async t => {
  const { create, device, operations, journalPath } = await systemFixture(t)
  const service = create()
  const enable = authorize => service.set({ feature: 'systemProxy', enabled: true, endpoint, authorize })
  device.blocked = true
  assert.equal((await service.status({ endpoint })).systemProxy.state, 'conflict')
  await assert.rejects(enable(), { code: 'localConflict' })
  device.blocked = false
  device.writable = false
  assert.equal((await service.status({ endpoint })).systemProxy.state, 'permissionDenied')
  await assert.rejects(enable(), { code: 'localPermissionDenied' })
  device.writable = true
  const forbidden = new Error('session-revoked')
  await assert.rejects(enable(() => { throw forbidden }), error => error === forbidden)
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' })
  assert.equal(operations.length, 0)

  await enable()
  device.snapshot.HTTPProxy = 'other-controller.example'
  assert.equal((await service.status({ endpoint })).systemProxy.state, 'conflict')
  await assert.rejects(service.restoreSystemProxy(), { code: 'localConflict' })
  assert.equal(device.snapshot.HTTPProxy, 'other-controller.example')
  assert.equal(operations.length, 1)
})

test('system proxy rolls back a write that fails after commit and keeps unresolved recovery data', async t => {
  const { create, device, driver, journalPath, operations } = await systemFixture(t)
  const deviceExchange = driver.exchange
  let allowRestore = false
  driver.exchange = async args => {
    if (!args.requireFree && !allowRestore) throw new LocalProxyPlatformError('localPermissionDenied')
    await deviceExchange(args)
    if (args.requireFree) throw new LocalProxyPlatformError('localUnavailable')
  }
  const service = create()
  const enable = () => service.set({ feature: 'systemProxy', enabled: true, endpoint })
  await assert.rejects(enable(), { code: 'localUnavailable' })
  assert.equal(device.snapshot.HTTPPort, endpoint.port)
  assert.equal(operations.length, 1)
  assert.ok(await lstat(journalPath))
  allowRestore = true
  await create().restoreSystemProxy()
  assert.deepEqual(device.snapshot, baseline)
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' })

  await assert.rejects(enable(), { code: 'localUnavailable' })
  assert.deepEqual(device.snapshot, baseline)
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' })
})

test('system proxy confirms native compare-and-set and preserves an intervening external proxy', async t => {
  const { create, device, driver, operations, journalPath } = await systemFixture(t)
  const change = driver.exchange
  driver.exchange = async args => {
    device.snapshot.HTTPSProxy = 'external-change.example'
    return change(args)
  }
  const service = create()
  await assert.rejects(service.set({ feature: 'systemProxy', enabled: true, endpoint }), { code: 'localConflict' })
  assert.equal(operations.length, 0)
  assert.equal(device.snapshot.HTTPSProxy, 'external-change.example')
  assert.equal((await service.status({ endpoint })).systemProxy.state, 'disabled')
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' })
})

test('login startup changes an isolated LaunchAgent and reports operating-system approval separately', async t => {
  const root = await directory(t)
  const launchAgents = join(root, 'LaunchAgents')
  const executable = join(root, 'start CordisS & stay')
  const label = 'com.cordiss.proxy.fixture'
  const path = join(launchAgents, label + '.plist')
  let inspectedState = 'pending'
  let inspectCalls = 0
  let authorized = false
  const driver = createLoginStartupDriver({
    directory: launchAgents, label, executable, uid: process.getuid?.(),
    checkExecutable: async () => assert.equal((await lstat(executable)).mode & 0o777, 0o700),
    inspect: async actual => {
      assert.equal(actual, path)
      inspectCalls++
      return inspectedState
    },
  })
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const service = createLocalProxyPlatform({ login: driver })
  assert.equal((await service.status()).loginStartup.state, 'disabled')
  const change = enabled => service.set({
    feature: 'loginStartup', enabled,
    authorize: () => {
      assert.equal(authorized, false)
      authorized = true
    },
  })
  const result = await change(true)
  assert.equal(authorized, true)
  assert.deepEqual(result.loginStartup, { available: true, enabled: true, state: 'pending' })
  assert.equal(inspectCalls, 1)
  const plist = await readFile(path, 'utf8')
  assert.match(plist, /<key>RunAtLoad<\/key>\s+<true\/>/)
  assert.match(plist, /start CordisS &amp; stay/)
  if (process.platform === 'darwin') await promisify(execFile)('/usr/bin/plutil', ['-lint', path])

  inspectedState = 'permissionDenied'
  assert.equal((await service.status()).loginStartup.state, 'permissionDenied')
  inspectedState = 'enabled'
  assert.equal((await service.status()).loginStartup.state, 'enabled')
  await chmod(executable, 0o600)
  assert.deepEqual((await service.status()).loginStartup, { available: true, enabled: true, state: 'unavailable' })
  authorized = false
  assert.equal((await change(false)).loginStartup.enabled, false)
  assert.equal(authorized, true)
  assert.deepEqual(await readdir(launchAgents), [])
})

test('login startup refuses foreign agents and symlinks', async t => {
  const root = await directory(t)
  const directoryPath = join(root, 'LaunchAgents')
  const target = join(root, 'other-data.txt')
  const label = 'com.cordiss.proxy.foreign'
  const path = join(directoryPath, label + '.plist')
  const untouched = 'foreign'
  await mkdir(dirname(path), { mode: 0o700 })
  await writeFile(target, untouched, { mode: 0o600 })
  const service = createLocalProxyPlatform({ login: createLoginStartupDriver({
    directory: directoryPath, label, executable: join(root, 'launch'), uid: process.getuid?.(),
    checkExecutable: async () => {}, inspect: async () => assert.fail('unexpected LaunchAgent inspection'),
  }) })
  const attempt = enabled => service.set({ feature: 'loginStartup', enabled })
  await writeFile(path, untouched, { mode: 0o600 })
  assert.equal((await service.status()).loginStartup.state, 'conflict')
  await assert.rejects(attempt(true), { code: 'localConflict' })
  await assert.rejects(attempt(false), { code: 'localConflict' })
  assert.equal(await readFile(path, 'utf8'), untouched)
  await rm(path)

  await symlink(target, path)
  await assert.rejects(attempt(true), { code: 'localConflict' })
  assert.equal(await readFile(target, 'utf8'), untouched)
})
