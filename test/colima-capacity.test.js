import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mountDevice } from '../src/device.js'
import { createColimaCapacitySampler } from '../src/drivers/colima-capacity.js'

const profile = 'cordiss'
const colimaHome = join(homedir(), '.colima')
const socketPath = join(colimaHome, profile, 'docker.sock')
const rootPath = '/var/lib/docker'
const guestCapacity = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vdb1 8000 1000 6000 15% /var/lib/docker\n'
const guestFilesystem = { bsize: 1024n, blocks: 8000n, bfree: 7000n, bavail: 6000n }

function fixture(run, host) {
  return createColimaCapacitySampler({ profile, socketPath }, {
    run,
    inspectSocket: async path => {
      assert.equal(path, socketPath)
      return { isSocket: () => true, uid: process.getuid() }
    },
    inspectFilesystem: async (path, options) => {
      assert.equal(path, join(colimaHome, profile))
      assert.deepEqual(options, { bigint: true })
      return host
    },
  })
}

test('Colima budget samples the named profile and honors the tightest filesystem capacity', async () => {
  const host = { bsize: 4096n, blocks: 2500n, bfree: 2000n, bavail: 1800n }
  const run = async (command, args, options) => {
    assert.equal(command, 'colima')
    assert.deepEqual(args, ['ssh', '--profile', profile, '--', '/usr/bin/env', 'LC_ALL=C',
      '/bin/df', '-Pk', '--', rootPath])
    assert.equal(options.env.COLIMA_HOME, colimaHome)
    assert.equal(options.timeout, 4_000)
    assert.equal(options.maxBuffer, 4096)
    return { stdout: guestCapacity }
  }
  const sample = fixture(run, host)
  assert.deepEqual(await sample(rootPath), guestFilesystem)
  host.bavail = 1000n
  assert.deepEqual(await sample(rootPath), host)
  await assert.rejects(sample('/var/lib/docker\n'), TypeError)
  await assert.rejects(sample('/var/lib/docker;cmd'), TypeError)

  const malformed = fixture(async () => ({ stdout: guestCapacity.replace('1000 6000', '1000 9000') }), host)
  await assert.rejects(malformed(rootPath), /Invalid Colima Docker filesystem capacity/)
})

test('standalone write config excludes NAS and requires its own named Colima socket', () => {
  const host = { mountPlugin: () => assert.fail('Unsafe configuration mounted') }
  const rootBudget = { rootPath, minFreeBytes: 1, minPullFreeBytes: 1, colimaProfile: profile }
  const docker = { socketPath, rootBudget, standalone: true }
  assert.throws(() => mountDevice(host, { xiaomi: {}, docker }), TypeError)
  assert.throws(() => mountDevice(host, { docker: { ...docker, standalone: false } }), TypeError)
  assert.throws(() => mountDevice(host, { docker: { ...docker, socketPath: '/var/run/docker.sock' } }), TypeError)
  assert.throws(() => mountDevice(host, { docker: { ...docker, rootBudget: { ...rootBudget, statfs() {} } } }), TypeError)
  assert.throws(() => mountDevice(host, { docker, dockerConfig: { vendorContainerId: 'a'.repeat(64) } }), TypeError)
  assert.throws(() => createColimaCapacitySampler({
    profile: 'default', socketPath: join(colimaHome, 'default', 'docker.sock'),
  }), TypeError)
})
