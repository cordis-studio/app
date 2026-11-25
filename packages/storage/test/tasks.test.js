import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { ServiceError } from '../src/access.js'
import { createTaskService } from '../src/tasks.js'

const execFile = promisify(execFileCallback)
const namespace = 'user:alice'
const permissions = ['tasks:read', 'tasks:start', 'tasks:cancel']
const alice = { kind: 'user', id: 'alice', permissions }

async function localTasks(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-tasks-'))
  const services = []
  t.after(async () => {
    try {
      for (const service of services.reverse()) await service.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  return {
    directory,
    async open(options) {
      const service = await createTaskService({ directory, ...options })
      services.push(service)
      return service
    },
  }
}

async function waitForStatus(service, id, status) {
  const deadline = performance.now() + 3000
  do {
    const task = await service.get(alice, namespace, id)
    if (task.status === status) return task
    await setTimeout(5)
  } while (performance.now() < deadline)
  const task = await service.get(alice, namespace, id)
  assert.equal(task.status, status)
}

test('creates, reads and persists task results with an explicit owner and namespace', async (t) => {
  const local = await localTasks(t)
  const tasks = await local.open()
  const result = { copied: [{ id: 'synthetic-object' }] }
  const task = await tasks.start(alice, namespace, { type: 'copy' }, async ({ reportProgress }) => {
    await assert.rejects(reportProgress({ completed: 2, total: 1 }), { code: 'invalid_input' })
    await reportProgress({ completed: 1 })
    return result
  })
  assert.equal(task.status, 'queued')
  assert.deepEqual(task.owner, { kind: 'user', id: 'alice' })
  const succeeded = await waitForStatus(tasks, task.id, 'succeeded')
  assert.deepEqual(succeeded.progress, { completed: 1 })
  assert.deepEqual(succeeded.result, result)
  result.copied.pop()
  succeeded.progress.completed = 99
  succeeded.result.copied.pop()
  const listed = await tasks.list(alice, namespace)
  assert.equal(listed.length, 1)
  assert.deepEqual(listed[0].progress, { completed: 1 })
  assert.deepEqual(listed[0].result, { copied: [{ id: 'synthetic-object' }] })
  await tasks.close()
  const reopened = await local.open()
  assert.deepEqual(await reopened.get(alice, namespace, task.id), listed[0])
})

test('checks each operation capability, the bound plugin and the exact task owner', async (t) => {
  const tasks = await (await localTasks(t)).open()
  const otherUser = {
    kind: 'user',
    id: 'bob',
    permissions: ['tasks:read:user:alice', 'tasks:cancel:user:alice'],
  }
  const sameIdService = { ...otherUser, kind: 'service', id: 'alice' }
  const pluginNamespace = 'plugin:example'
  const pluginUser = {
    ...alice,
    permissions: [...permissions, ...permissions.map((action) => `${action}:${pluginNamespace}`)],
    plugin: { id: 'example', permissions: ['tasks:start:plugin:example', 'tasks:read:plugin:example'] },
  }

  const task = await tasks.start(alice, namespace, { type: 'copy' }, () => null)
  await assert.rejects(tasks.list(null, namespace), { code: 'unauthenticated' })
  await assert.rejects(tasks.list({ ...otherUser, permissions }, namespace), { code: 'forbidden' })
  await assert.rejects(tasks.get(otherUser, namespace, task.id), { code: 'not_found' })
  await assert.rejects(tasks.cancel(sameIdService, namespace, task.id), { code: 'not_found' })
  assert.deepEqual(await tasks.list(otherUser, namespace), [])
  await assert.rejects(tasks.get(alice, 'plugin:example', task.id), { code: 'forbidden' })
  await assert.rejects(tasks.get(alice, namespace, '../something'), { code: 'invalid_input' })
  await assert.rejects(tasks.start(pluginUser, namespace, { type: 'copy' }, () => null), { code: 'forbidden' })
  const pluginTask = await tasks.start(pluginUser, pluginNamespace, { type: 'copy' }, () => null)
  assert.equal((await tasks.get(pluginUser, pluginNamespace, pluginTask.id)).namespace, pluginNamespace)
  await assert.rejects(tasks.cancel(pluginUser, pluginNamespace, pluginTask.id), { code: 'forbidden' })
})

test('supports the Docker caller contract in the authenticated owner namespace', async (t) => {
  const tasks = await (await localTasks(t)).open()
  const id = await tasks.start(alice, {
    kind: 'docker.inspect',
    async run({ reportProgress }) {
      await reportProgress({ phase: 'validating' })
      await reportProgress({ phase: 'inspecting' })
      return { inspected: true }
    },
  })
  assert.equal(typeof id, 'string')
  await waitForStatus(tasks, id, 'succeeded')
  const task = await tasks.get(alice, id)
  assert.equal(task.namespace, namespace)
  assert.equal(task.type, 'docker.inspect')
  assert.deepEqual(task.progress, { phase: 'inspecting' })
  assert.deepEqual(task.result, { inspected: true })
  await assert.rejects(tasks.start(null, { kind: 'docker.inspect', run: () => null }), { code: 'unauthenticated' })
  await assert.rejects(tasks.get({ ...alice, id: 'bob' }, id), { code: 'not_found' })
})

test('cancels a cooperative worker and honors an already-aborted plugin lifecycle', async (t) => {
  const tasks = await (await localTasks(t)).open()
  const entered = Promise.withResolvers()
  const task = await tasks.start(alice, namespace, { type: 'long-io' }, async ({ signal, reportProgress }) => {
    await reportProgress({ completed: 1, total: 3 })
    entered.resolve()
    await setTimeout(5000, undefined, { signal })
  })
  await entered.promise
  assert.equal((await tasks.get(alice, namespace, task.id)).status, 'running')
  const cancelling = await tasks.cancel(alice, namespace, task.id)
  assert.equal(cancelling.status, 'cancelling')
  const cancelled = await waitForStatus(tasks, task.id, 'cancelled')
  assert.deepEqual(cancelled.progress, { completed: 1, total: 3 })
  assert.deepEqual(await tasks.cancel(alice, namespace, task.id), cancelled)

  const runner = t.mock.fn()
  const stopped = await tasks.start(alice, namespace, { type: 'long-io' }, runner, { signal: AbortSignal.abort() })
  await waitForStatus(tasks, stopped.id, 'cancelled')
  assert.equal(runner.mock.callCount(), 0)
})

test('reports success if the operation completes after a cancellation request', async (t) => {
  const tasks = await (await localTasks(t)).open()
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const task = await tasks.start(alice, namespace, { type: 'write' }, async () => {
    entered.resolve()
    await finish.promise
    return { committed: true }
  })
  try {
    await entered.promise
    assert.equal((await tasks.cancel(alice, namespace, task.id)).status, 'cancelling')
  } finally {
    finish.resolve()
  }
  const succeeded = await waitForStatus(tasks, task.id, 'succeeded')
  assert.deepEqual(succeeded.result, { committed: true })
})

test('maps a storage abort to cancellation only when the task signal was aborted', async (t) => {
  const tasks = await (await localTasks(t)).open()
  const entered = Promise.withResolvers()
  const lifecycle = new AbortController()
  const task = await tasks.start(alice, namespace, { type: 'upload' }, async ({ signal }) => {
    entered.resolve()
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    throw new ServiceError('aborted')
  }, { signal: lifecycle.signal })
  await entered.promise
  lifecycle.abort()
  await waitForStatus(tasks, task.id, 'cancelled')

  const failed = await tasks.start(alice, namespace, { type: 'upload' }, () => {
    throw new ServiceError('aborted')
  })
  assert.deepEqual((await waitForStatus(tasks, failed.id, 'failed')).error, { code: 'task_failed' })
})

test('persists an uncertain dispatched result even if task cancellation was requested', async (t) => {
  const local = await localTasks(t)
  const tasks = await local.open()
  const dispatched = Promise.withResolvers()
  const marker = 'synthetic private engine error'
  const id = await tasks.start(alice, {
    kind: 'docker.start',
    async run({ signal, reportProgress }) {
      await reportProgress({ phase: 'dispatching' })
      dispatched.resolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      throw Object.assign(new Error(marker), { name: 'AbortError', code: 'task_outcome_uncertain' })
    },
  })
  await dispatched.promise
  assert.equal((await tasks.cancel(alice, namespace, id)).status, 'cancelling')
  const failed = await waitForStatus(tasks, id, 'failed')
  assert.deepEqual(failed.error, { code: 'task_outcome_uncertain' })
  assert.deepEqual(failed.progress, { phase: 'dispatching' })
  assert.equal((await readFile(join(local.directory, `task-${id}.json`), 'utf8')).includes(marker), false)
  await tasks.close()
  const reopened = await local.open()
  assert.deepEqual(await reopened.get(alice, id), failed)
})

test('persists safe task failure reasons without worker details', async t => {
  const local = await localTasks(t)
  const tasks = await local.open()
  const marker = 'synthetic-private-engine-detail'
  const snapshots = []
  for (const code of [
    'task_insufficient_space', 'task_timed_out', 'task_configuration_invalid',
    'task_limits_unavailable', 'task_dependency_unavailable',
  ]) {
    const id = await tasks.start(alice, {
      kind: 'docker.pull',
      run() {
        throw Object.assign(new Error(marker), { code })
      },
    })
    const failed = await waitForStatus(tasks, id, 'failed')
    assert.deepEqual(failed.error, { code })
    assert.equal((await readFile(join(local.directory, `task-${id}.json`), 'utf8')).includes(marker), false)
    snapshots.push(failed)
  }
  await tasks.close()
  const reopened = await local.open()
  for (const snapshot of snapshots) assert.deepEqual(await reopened.get(alice, snapshot.id), snapshot)
})

test('persists bounded results and suppresses worker exceptions and invalid payloads', async (t) => {
  const local = await localTasks(t)
  const tasks = await local.open()
  const failureMarker = 'synthetic-secret-in-worker-error'
  const broken = await tasks.start(alice, namespace, { type: 'broken' }, () => {
    throw new Error(failureMarker)
  })
  const failed = await waitForStatus(tasks, broken.id, 'failed')
  assert.deepEqual(failed.error, { code: 'task_failed' })
  assert.equal(JSON.stringify(failed).includes(failureMarker), false)
  assert.equal((await readFile(join(local.directory, `task-${broken.id}.json`), 'utf8')).includes(failureMarker), false)
  const oversized = await tasks.start(alice, namespace, { type: 'large' }, () => 'x'.repeat(65_537))
  assert.deepEqual((await waitForStatus(tasks, oversized.id, 'failed')).error, { code: 'invalid_result' })
})

test('shutdown aborts and drains workers before another service can reopen their records', async (t) => {
  const local = await localTasks(t)
  const tasks = await local.open()
  const entered = Promise.withResolvers()
  const abortSeen = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const task = await tasks.start(alice, namespace, { type: 'long-io' }, async ({ signal }) => {
    signal.addEventListener('abort', () => abortSeen.resolve(), { once: true })
    entered.resolve()
    await finish.promise
    signal.throwIfAborted()
  })
  await entered.promise
  let closing
  try {
    closing = tasks.close()
    assert.equal(tasks.close(), closing)
    await abortSeen.promise
    await assert.rejects(tasks.list(alice, namespace), { code: 'unavailable' })
    await assert.rejects(local.open())
  } finally {
    finish.resolve()
  }
  await closing
  const reopened = await local.open()
  assert.equal((await reopened.get(alice, namespace, task.id)).status, 'cancelled')
})

test('shutdown interrupts uncooperative workers and ignores their late progress and result', async (t) => {
  const local = await localTasks(t)
  const tasks = await local.open({ shutdownTimeoutMs: 25 })
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const lateProgress = Promise.withResolvers()
  const task = await tasks.start(alice, namespace, { type: 'long-io' }, async ({ signal, reportProgress }) => {
    await reportProgress({ completed: 1, total: 2 })
    entered.resolve(signal)
    await finish.promise
    try {
      await reportProgress({ completed: 2, total: 2 })
      lateProgress.resolve()
    } catch (error) {
      lateProgress.resolve(error.code)
    }
    return { late: true }
  })
  const signal = await entered.promise
  const guard = new AbortController()
  try {
    assert.equal(await Promise.race([
      tasks.close().then(() => 'closed'),
      setTimeout(1000, 'timed out', { signal: guard.signal }),
    ]), 'closed')
    assert.equal(signal.aborted, true)
    const reopened = await local.open()
    const interrupted = await reopened.get(alice, namespace, task.id)
    assert.equal(interrupted.status, 'interrupted')
    assert.deepEqual(interrupted.error, { code: 'task_interrupted' })
    assert.deepEqual(interrupted.progress, { completed: 1, total: 2 })

    finish.resolve()
    assert.equal(await lateProgress.promise, 'unavailable')
    await setTimeout(25)
    assert.deepEqual(await reopened.get(alice, namespace, task.id), interrupted)
    await reopened.close()
    const secondOpen = await local.open()
    assert.deepEqual(await secondOpen.get(alice, namespace, task.id), interrupted)
  } finally {
    guard.abort()
    finish.resolve()
  }
})

test('rejects invalid shutdown grace periods before acquiring a store lease', async (t) => {
  const local = await localTasks(t)
  for (const shutdownTimeoutMs of [-1, 1.5, Infinity, null, 2_147_483_648]) {
    await assert.rejects(local.open({ shutdownTimeoutMs }), { code: 'invalid_input' })
  }
  assert.deepEqual(await (await local.open({ shutdownTimeoutMs: 0 })).list(alice, namespace), [])
})

test('recovery marks a persisted running task interrupted after abrupt process exit', async (t) => {
  const local = await localTasks(t)
  const moduleUrl = new URL('../src/tasks.js', import.meta.url).href
  const { stdout } = await execFile(process.execPath, ['--input-type=module', '-e', `
    import { createTaskService } from ${JSON.stringify(moduleUrl)}
    const tasks = await createTaskService({ directory: process.argv[1] })
    const principal = { id: 'alice', kind: 'user', permissions: ['tasks:start'] }
    let exitNow
    const done = new Promise((resolve) => { exitNow = resolve })
    const task = await tasks.start(principal, 'user:alice', { type: 'copy' }, async ({ reportProgress }) => {
      await reportProgress({ completed: 2, total: 4 })
      exitNow()
      await new Promise(() => {})
    })
    await done
    console.log(task.id)
    process.exit(0)
  `, local.directory], { timeout: 5000 })
  const id = stdout.trim()
  const reopened = await local.open()
  const task = await reopened.get(alice, namespace, id)
  assert.equal(task.status, 'interrupted')
  assert.deepEqual(task.error, { code: 'task_interrupted' })
  assert.deepEqual(task.progress, { completed: 2, total: 4 })
})

test('corrupt task records fail startup and release the local store lease', async (t) => {
  const local = await localTasks(t)
  const corrupt = join(local.directory, `task-${randomUUID()}.json`)
  await writeFile(corrupt, '{"version":1,"task":{')
  await assert.rejects(local.open(), { code: 'unavailable' })
  await unlink(corrupt)
  assert.deepEqual(await (await local.open()).list(alice, namespace), [])
})
