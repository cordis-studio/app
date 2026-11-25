import { randomUUID } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { authorize, isIdentifier, ServiceError, validateNamespace } from './access.js'
import {
  cleanupSnapshots, commitSnapshot, openStoreDirectory, readSnapshot, syncDirectory, uuidPattern,
} from './disk.js'

const activeStatuses = new Set(['queued', 'running', 'cancelling'])
const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])
const failedCodes = new Set([
  'task_failed', 'invalid_result', 'task_outcome_uncertain', 'task_insufficient_space', 'task_timed_out',
  'task_configuration_invalid', 'task_limits_unavailable', 'task_dependency_unavailable',
])
const maxResultBytes = 64 * 1024
const interrupted = { status: 'interrupted', error: { code: 'task_interrupted' } }
const maxTimerDelay = 2_147_483_647

function taskFile(id) {
  return `task-${id}.json`
}

function isTaskId(id) {
  return typeof id === 'string' && id.length === 36 && uuidPattern.test(id)
}

function ownerNamespace(principal) {
  return principal && `${principal.kind}:${principal.id}`
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isProgress(progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return false
  const { completed, total, phase } = progress
  if (phase !== undefined && !isIdentifier(phase)) return false
  if (completed === undefined) return phase !== undefined && total === undefined
  return isCount(completed) && (total === undefined || (isCount(total) && completed <= total))
}

function isTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function decodeTask(snapshot, id) {
  const task = snapshot?.task
  if (
    snapshot?.version !== 1 || task?.id !== id ||
    !isIdentifier(task.type) || !['user', 'service'].includes(task.owner?.kind) ||
    !isIdentifier(task.owner.id) ||
    !isTimestamp(task.createdAt) || !isTimestamp(task.updatedAt) ||
    (!activeStatuses.has(task.status) && !terminalStatuses.has(task.status)) ||
    (task.label !== undefined && !isTaskLabel(task.label)) ||
    (task.progress !== undefined && !isProgress(task.progress)) ||
    (task.status === 'failed' && !failedCodes.has(task.error?.code)) ||
    (task.status === 'interrupted' && task.error?.code !== 'task_interrupted') ||
    (!['failed', 'interrupted'].includes(task.status) && task.error !== undefined) ||
    (task.status !== 'succeeded' && task.result !== undefined)
  ) {
    throw new ServiceError('unavailable')
  }
  return {
    id,
    namespace: validateNamespace(task.namespace),
    owner: { kind: task.owner.kind, id: task.owner.id },
    type: task.type,
    status: task.status,
    ...(task.label !== undefined && { label: task.label }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.progress !== undefined && { progress: normalizeProgress(task.progress) }),
    ...(task.result !== undefined && { result: normalizeResult(task.result) }),
    ...(task.error !== undefined && { error: { code: task.error.code } }),
  }
}

function isTaskLabel(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 255 && !/[\p{Cc}\p{Cs}]/u.test(value)
}

function normalizeProgress(progress) {
  if (!isProgress(progress)) throw new ServiceError('invalid_input')
  const { completed, total, phase } = progress
  return {
    ...(phase !== undefined && { phase }),
    ...(completed !== undefined && { completed }),
    ...(total !== undefined && { total }),
  }
}

function normalizeResult(result) {
  const json = JSON.stringify(result, (_key, value) => {
    if (
      value === undefined || typeof value === 'function' || typeof value === 'symbol' ||
      (typeof value === 'number' && !Number.isFinite(value))
    ) {
      throw new TypeError('Task result must contain JSON values')
    }
    return value
  })
  if (Buffer.byteLength(json) > maxResultBytes) throw new RangeError('Task result is too large')
  return JSON.parse(json)
}

function outcomeForError(error, signal) {
  try {
    const code = error?.code
    if (failedCodes.has(code) && code !== 'task_failed' && code !== 'invalid_result') {
      return { status: 'failed', error: { code } }
    }
    if (signal.aborted && (error === signal.reason || error?.name === 'AbortError' || code === 'ABORT_ERR' ||
        (error instanceof ServiceError && code === 'aborted'))) {
      return { status: 'cancelled' }
    }
  } catch {
    // A thrown value can have custom getters. Keep it out of task metadata.
  }
  return { status: 'failed', error: { code: 'task_failed' } }
}

async function drainWorkers(workers, deadline) {
  const remaining = Math.ceil(deadline - performance.now())
  if (!workers.length || remaining <= 0) return
  let timer
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, remaining) })
    await Promise.race([Promise.all(workers), timeout])
  } finally {
    clearTimeout(timer)
  }
}

class TaskService {
  #lease
  #tasks
  #shutdownTimeoutMs
  #executions = new Map()
  #tail = Promise.resolve()
  #closing
  #faulted = false

  constructor(lease, tasks, shutdownTimeoutMs) {
    this.#lease = lease
    this.#tasks = tasks
    this.#shutdownTimeoutMs = shutdownTimeoutMs
  }

  #serial(operation) {
    const pending = this.#tail.then(operation)
    this.#tail = pending.catch(() => {})
    return pending
  }

  #checkAvailable() {
    if (this.#closing || this.#faulted) throw new ServiceError('unavailable')
  }

  #markFaulted() {
    this.#faulted = true
    for (const { controller } of this.#executions.values()) controller.abort()
  }

  async #save(task) {
    if (this.#faulted) throw new ServiceError('unavailable')
    try {
      const durable = await commitSnapshot(join(this.#lease.root, taskFile(task.id)), { version: 1, task })
      this.#tasks.set(task.id, task)
      if (!durable) throw new ServiceError('unavailable')
    } catch {
      this.#markFaulted()
      throw new ServiceError('unavailable')
    }
    return task
  }

  #change(task, changes) {
    return this.#save({ ...task, ...changes, updatedAt: new Date().toISOString() })
  }

  #ownedBy(task, namespace, owner) {
    return task?.namespace === namespace && task.owner.kind === owner.kind && task.owner.id === owner.id
  }

  #find(id, namespace, owner) {
    if (!isTaskId(id)) throw new ServiceError('invalid_input')
    const task = this.#tasks.get(id)
    if (!this.#ownedBy(task, namespace, owner)) throw new ServiceError('not_found')
    return task
  }

  async #cancelTask(task, execution) {
    if (!execution || execution.detached || !activeStatuses.has(task.status) || task.status === 'cancelling') {
      return task
    }
    const next = await this.#change(task, { status: task.status === 'queued' ? 'cancelled' : 'cancelling' })
    execution.controller.abort()
    return next
  }

  #cancelForLifecycle(id, execution) {
    if (execution.detached || execution.controller.signal.aborted) return
    void this.#serial(() => this.#cancelTask(this.#tasks.get(id), execution)).catch(() => {})
    execution.controller.abort()
  }

  #finishExecution(id, execution) {
    if (execution.detached) return
    execution.detached = true
    execution.removeListener?.()
    this.#executions.delete(id)
  }

  async #interruptRemaining() {
    const remaining = [...this.#executions]
    for (const [id, execution] of remaining) this.#finishExecution(id, execution)
    if (this.#faulted) throw new ServiceError('unavailable')
    for (const [id] of remaining) {
      const task = this.#tasks.get(id)
      if (activeStatuses.has(task.status)) await this.#change(task, interrupted)
    }
  }

  async #run(id, execution, worker) {
    const { signal } = execution.controller
    const reportProgress = async (progress) => {
      if (execution.detached) throw new ServiceError('unavailable')
      const normalized = normalizeProgress(progress)
      return this.#serial(async () => {
        if (execution.detached) throw new ServiceError('unavailable')
        signal.throwIfAborted()
        const task = this.#tasks.get(id)
        if (task.status !== 'running') throw new ServiceError('unavailable')
        return structuredClone(await this.#change(task, { progress: normalized }))
      })
    }
    try {
      const started = await this.#serial(async () => {
        if (execution.detached) return false
        const task = this.#tasks.get(id)
        if (task.status !== 'queued') return false
        if (signal.aborted) {
          await this.#change(task, { status: 'cancelled' })
          return false
        }
        await this.#change(task, { status: 'running' })
        return true
      })
      if (!started) return

      let outcome
      let result
      try {
        signal.throwIfAborted()
        result = await worker({ signal, reportProgress })
      } catch (error) {
        outcome = outcomeForError(error, signal)
      }
      if (execution.detached) return
      if (!outcome) {
        try {
          outcome = result === undefined
            ? { status: 'succeeded' }
            : { status: 'succeeded', result: normalizeResult(result) }
        } catch {
          outcome = { status: 'failed', error: { code: 'invalid_result' } }
        }
      }
      await this.#serial(() => {
        if (!execution.detached) return this.#change(this.#tasks.get(id), outcome)
      })
    } catch {
      if (!execution.detached) this.#markFaulted()
    } finally {
      this.#finishExecution(id, execution)
    }
  }

  async start(principal, namespace, options, worker, lifecycle = {}) {
    if (arguments.length === 2 && namespace && typeof namespace === 'object') {
      const { kind, label, run, signal } = namespace
      const task = await this.start(principal, ownerNamespace(principal), { type: kind, label }, run, { signal })
      return task.id
    }
    namespace = authorize(principal, namespace, 'tasks:start')
    const type = options?.type
    const label = options?.label
    const { signal } = lifecycle ?? {}
    if (!isIdentifier(type) || label !== undefined && !isTaskLabel(label) || typeof worker !== 'function' || (signal !== undefined && !(signal instanceof AbortSignal))) {
      throw new ServiceError('invalid_input')
    }
    const owner = { kind: principal.kind, id: principal.id }
    return this.#serial(async () => {
      this.#checkAvailable()
      const id = randomUUID()
      const createdAt = new Date().toISOString()
      const task = await this.#save({ id, namespace, owner, type, ...(label !== undefined && { label }), status: 'queued', createdAt, updatedAt: createdAt })
      const execution = { controller: new AbortController() }
      this.#executions.set(id, execution)
      if (signal) {
        const onAbort = () => this.#cancelForLifecycle(id, execution)
        signal.addEventListener('abort', onAbort, { once: true })
        execution.removeListener = () => signal.removeEventListener('abort', onAbort)
        if (signal.aborted) onAbort()
      }
      // The initial write can finish after close has already started draining.
      if (this.#closing) execution.controller.abort()
      execution.done = this.#run(id, execution, worker)
      return structuredClone(task)
    })
  }

  async get(principal, namespace, id) {
    if (arguments.length === 2) {
      id = namespace
      namespace = ownerNamespace(principal)
    }
    namespace = authorize(principal, namespace, 'tasks:read')
    this.#checkAvailable()
    return structuredClone(this.#find(id, namespace, principal))
  }

  async list(principal, namespace) {
    namespace = authorize(principal, namespace, 'tasks:read')
    this.#checkAvailable()
    const tasks = [...this.#tasks.values()]
      .filter((task) => this.#ownedBy(task, namespace, principal))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
    return structuredClone(tasks)
  }

  async cancel(principal, namespace, id) {
    namespace = authorize(principal, namespace, 'tasks:cancel')
    const owner = { kind: principal.kind, id: principal.id }
    return this.#serial(async () => {
      this.#checkAvailable()
      const task = this.#find(id, namespace, owner)
      return structuredClone(await this.#cancelTask(task, this.#executions.get(id)))
    })
  }

  close() {
    if (this.#closing) return this.#closing

    const deadline = performance.now() + this.#shutdownTimeoutMs
    this.#closing = Promise.resolve().then(async () => {
      try {
        for (const { controller } of this.#executions.values()) controller.abort()
        // Let an in-flight submission finish registering its execution before collecting workers.
        await this.#tail
        await drainWorkers([...this.#executions.values()].map(({ done }) => done), deadline)
        await this.#serial(() => this.#interruptRemaining())
      } finally {
        await this.#lease.close()
      }
    })
    return this.#closing
  }
}

export async function createTaskService({ directory, shutdownTimeoutMs = 5000 } = {}, preparedLease) {
  if (!isCount(shutdownTimeoutMs) || shutdownTimeoutMs > maxTimerDelay) {
    throw new ServiceError('invalid_input')
  }
  const lease = preparedLease ?? await openStoreDirectory(directory)
  try {
    if (preparedLease && lease.root !== await realpath(directory)) throw new ServiceError('unavailable')
    const tasks = new Map()
    for (const filename of await readdir(lease.root)) {
      if (!filename.startsWith('task-') || !filename.endsWith('.json')) continue
      const id = filename.slice(5, -5)
      if (!isTaskId(id)) throw new ServiceError('unavailable')
      tasks.set(id, decodeTask(await readSnapshot(join(lease.root, filename)), id))
    }
    await syncDirectory(lease.root)
    await cleanupSnapshots(lease.root)
    for (const task of tasks.values()) {
      if (!activeStatuses.has(task.status)) continue
      Object.assign(task, interrupted)
      task.updatedAt = new Date().toISOString()
      if (!(await commitSnapshot(join(lease.root, taskFile(task.id)), { version: 1, task }))) {
        throw new ServiceError('unavailable')
      }
    }
    return new TaskService(lease, tasks, shutdownTimeoutMs)
  } catch {
    await lease.close().catch(() => {})
    throw new ServiceError('unavailable')
  }
}
