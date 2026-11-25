import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDockerHostGuard } from '../src/drivers/docker-host-guard.js'

const rootPath = '/fixture/docker-data'
const statfsPath = '/fixture/mounted-docker-capacity'
const engineInfo = Object.freeze({
  DockerRootDir: rootPath,
  MemoryLimit: true,
  SwapLimit: true,
  CpuCfsQuota: true,
  PidsLimit: true,
})
const thresholds = { rootPath, minFreeBytes: 4096, minPullFreeBytes: 8192 }
const defaultEngine = { async info() { return engineInfo } }
const capacity = { bsize: 4096n, bavail: 2n, blocks: 10n, bfree: 3n }

function guardError(code, status) {
  return error => error.code === code && error.status === status && error.message === code &&
    !Object.hasOwn(error, 'cause')
}

test('defaults to the configured Engine root and retains distinct free-space floors', async () => {
  const calls = []
  let available = 1n
  const check = createDockerHostGuard({
    ...thresholds,
    async statfs(path, options) {
      calls.push([path, options])
      return { ...capacity, bavail: available }
    },
  })
  await check('create', defaultEngine)
  await check('start', defaultEngine)
  await assert.rejects(check('pull', defaultEngine), guardError('docker_insufficient_space', 507))
  available = 2n
  await check('pull', defaultEngine)
  available = 0n
  await assert.rejects(check('start', defaultEngine), guardError('docker_insufficient_space', 507))
  assert.deepEqual(calls, Array.from({ length: 5 }, () => [rootPath, { bigint: true }]))
})

test('uses the trusted mount mapping for capacity while the Engine still identifies its own root', async () => {
  const calls = []
  const check = createDockerHostGuard({
    ...thresholds,
    statfsPath,
    async statfs(path, options) {
      calls.push(['statfs', path, options])
      return capacity
    },
  })
  const engine = {
    async info(signal, options) {
      assert.ok(signal instanceof AbortSignal)
      calls.push(['info', options])
      return engineInfo
    },
  }
  await check('pull', engine)
  assert.deepEqual(calls, [
    ['info', { fresh: true }],
    ['statfs', statfsPath, { bigint: true }],
  ])
})

test('rejects mismatched or missing Engine roots before sampling and omits paths from errors', async () => {
  let statCalls = 0
  const check = createDockerHostGuard({
    ...thresholds,
    statfsPath,
    async statfs() {
      statCalls++
      return capacity
    },
  })
  for (const DockerRootDir of ['/fixture/secret-root', statfsPath]) {
    const otherEngine = { async info() { return { ...engineInfo, DockerRootDir } } }
    await assert.rejects(check('create', otherEngine), guardError('docker_root_mismatch', 503))
  }
  await assert.rejects(check('pull', { async info() { return {} } }), guardError('docker_host_status_unavailable', 503))
  assert.equal(statCalls, 0)
})

test('requires all kernel quota flags before create or start, while pull checks disk only', async () => {
  let statCalls = 0
  const check = createDockerHostGuard({
    ...thresholds,
    async statfs() {
      statCalls++
      return capacity
    },
  })
  const flags = ['MemoryLimit', 'SwapLimit', 'CpuCfsQuota', 'PidsLimit']
  for (const [index, flag] of flags.entries()) {
    const engine = { async info() { return { ...engineInfo, [flag]: index % 2 ? 'true' : false } } }
    await assert.rejects(check('create', engine), guardError('docker_resource_limits_unavailable', 503))
    await assert.rejects(check('start', engine), guardError('docker_resource_limits_unavailable', 503))
    await check('pull', engine)
  }
  assert.equal(statCalls, flags.length)
})

test('fails closed on malformed counters and does not forward errors from Engine or statfs', async () => {
  const responses = [
    () => ({ ...capacity, bsize: -4096n }),
    () => ({ ...capacity, bavail: 1 }),
    () => ({ ...capacity, bfree: 1n }),
    () => ({ ...capacity, blocks: 1n }),
    () => { throw new Error('sensitive path in capacity failure') },
    () => capacity,
  ]
  const check = createDockerHostGuard({
    ...thresholds,
    async statfs() { return responses.shift()() },
  })
  await assert.rejects(check('pull', {
    async info() { throw new Error('sensitive path in engine failure') },
  }), guardError('docker_host_status_unavailable', 503))
  for (let index = 0; index < 5; index++) {
    await assert.rejects(check('create', defaultEngine), guardError('docker_host_status_unavailable', 503))
  }
  await check('create', defaultEngine)
})

test('shares a stalled filesystem probe, honors individual cancellation, and bounds waiting', { timeout: 2000 }, async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let statCalls = 0
  const check = createDockerHostGuard({
    ...thresholds,
    statfsPath,
    statusTimeoutMs: 50,
    statfs(path) {
      assert.equal(path, statfsPath)
      statCalls++
      started.resolve()
      return statCalls === 1 ? release.promise : capacity
    },
  })
  const caller = new AbortController()
  const stopWaiting = check('start', defaultEngine, caller.signal)
  await started.promise
  const reason = new Error('caller cancellation')
  caller.abort(reason)
  await assert.rejects(stopWaiting, error => error === reason)
  await assert.rejects(check('pull', defaultEngine), guardError('docker_preflight_timeout', 504))
  await assert.rejects(check('create', defaultEngine), guardError('docker_preflight_timeout', 504))
  assert.equal(statCalls, 1)
  release.resolve(capacity)
  await check('start', defaultEngine)
  assert.equal(statCalls, 2)
})

test('bounds waiting when Engine ignores cancellation and avoids sampling after timeout', { timeout: 2000 }, async () => {
  let sampled = false
  let observedSignal
  const check = createDockerHostGuard({
    ...thresholds,
    statusTimeoutMs: 50,
    statfs() { sampled = true },
  })
  const input = Promise.withResolvers()
  const engine = {
    info(signal) {
      observedSignal = signal
      return input.promise
    },
  }
  await assert.rejects(check('start', engine), guardError('docker_preflight_timeout', 504))
  assert.equal(observedSignal.aborted, true)
  input.resolve(engineInfo)
  assert.equal(sampled, false)
})

test('preserves an Engine read timeout as a preflight timeout', async () => {
  const check = createDockerHostGuard({
    ...thresholds,
    statfs: async () => assert.fail('A timed-out Engine read must not sample capacity'),
  })
  const engine = { async info() { throw Object.assign(new Error('private daemon detail'), { code: 'engine_timeout' }) } }
  await assert.rejects(check('pull', engine), guardError('docker_preflight_timeout', 504))
})

test('stopping skips host probes and a pre-aborted caller opens no probes', async () => {
  let probes = 0
  const check = createDockerHostGuard({
    ...thresholds,
    statfs() { probes++ },
  })
  const engine = { async info() { probes++ } }
  await check('stop', engine)
  const alreadyAborted = AbortSignal.abort(new Error('fixture cancellation'))
  await assert.rejects(check('pull', engine, alreadyAborted), error => error === alreadyAborted.reason)
  assert.equal(probes, 0)
})

test('requires an explicit normalized absolute root and bounded watermarks', () => {
  for (const input of [
    { rootPath: 'relative' },
    { rootPath: '/absolute/../noncanonical' },
    { rootPath: '/trailing-slash/' },
    { rootPath: '/invalid\0path' },
    { minFreeBytes: 0 },
    { minPullFreeBytes: thresholds.minFreeBytes - 1 },
    { minPullFreeBytes: Number.MAX_SAFE_INTEGER + 1 },
    { statusTimeoutMs: 0 },
  ]) assert.throws(() => createDockerHostGuard({ ...thresholds, ...input }), TypeError)
})

test('rejects relative, noncanonical, and malformed capacity paths during configuration', () => {
  for (const invalidPath of [
    'relative', '', './sample', '/fixture/../sample', '/fixture/./sample',
    '/fixture//sample', '/fixture/sample/', '/invalid\0path', null, 123,
  ]) {
    assert.throws(() => createDockerHostGuard({ ...thresholds, statfsPath: invalidPath }), TypeError)
  }
  assert.throws(() => createDockerHostGuard({
    ...thresholds, rootPath: 'relative-engine-root', statfsPath,
  }), TypeError)
})
