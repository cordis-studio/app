import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { ServiceError } from './access.js'
import { openStoreDirectory } from './disk.js'
import { createStorageService } from './storage.js'
import { createTaskService } from './tasks.js'

export async function prepareStorageDataDirectory(dataDirectory) {
  if (typeof dataDirectory !== 'string' || !dataDirectory) throw new ServiceError('invalid_input')
  try {
    const configured = resolve(dataDirectory)
    await mkdir(configured, { recursive: true, mode: 0o700 })
    const handle = await open(configured, constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      const directory = await realpath(configured)
      const info = await lstat(directory, { bigint: true }), opened = await handle.stat({ bigint: true })
      const uid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null
      const privateDirectory = item => item.isDirectory() && (uid === null || item.uid === uid) && (item.mode & 0o077n) === 0n
      if (!privateDirectory(info) || !privateDirectory(opened) || info.dev !== opened.dev || info.ino !== opened.ino) {
        throw new ServiceError('unavailable')
      }
      return directory
    } finally { await handle.close() }
  } catch {
    throw new ServiceError('unavailable')
  }
}

const preparedLocks = new WeakMap()

function releasePrepared(state) {
  state.closing ??= (async () => {
    const outcomes = await Promise.allSettled([state.storageLease.close(), state.tasksLease.close()])
    const failed = outcomes.find(outcome => outcome.status === 'rejected')
    if (failed) { state.phase = 'failed'; throw failed.reason }
    state.phase = 'closed'
  })()
  return state.closing
}

// Reserve both child directories before opening databases or recovering any
// storage state. The returned object is an internal, one-use capability.
export async function acquireStorageRuntimeLocks(dataDirectory) {
  const directory = await prepareStorageDataDirectory(dataDirectory)
  const storageLease = await openStoreDirectory(join(directory, 'storage'))
  let tasksLease
  try {
    tasksLease = await openStoreDirectory(join(directory, 'tasks'))
  } catch (error) {
    await storageLease.close().catch(() => {})
    throw error
  }
  const state = { directory, storageLease, tasksLease, phase: 'prepared', closing: undefined }
  const locks = Object.freeze({
    close() {
      if (state.phase === 'claimed' || state.phase === 'failed') return Promise.reject(new ServiceError('unavailable'))
      return releasePrepared(state)
    },
  })
  preparedLocks.set(locks, state)
  return locks
}

export async function createStorageRuntime({ dataDirectory, quotas, getGroupIds, shutdownTimeoutMs, initializeUserHomes,
  preacquiredLocks } = {}) {
  const directory = await prepareStorageDataDirectory(dataDirectory)
  const locks = preacquiredLocks ?? await acquireStorageRuntimeLocks(directory)
  const state = preparedLocks.get(locks)
  if (!state || state.directory !== directory || state.phase !== 'prepared' || state.closing) throw new ServiceError('unavailable')
  state.phase = 'claimed'
  let storage, tasks
  try {
    storage = await createStorageService({ directory: join(directory, 'storage'), quotas, getGroupIds, initializeUserHomes }, state.storageLease)
    tasks = await createTaskService({ directory: join(directory, 'tasks'), shutdownTimeoutMs }, state.tasksLease)
  } catch (error) {
    const outcomes = await Promise.allSettled([
      storage ? storage.close() : state.storageLease.close(),
      tasks ? tasks.close() : state.tasksLease.close(),
    ])
    const failed = outcomes.find(outcome => outcome.status === 'rejected')
    state.phase = failed ? 'failed' : 'closed'
    if (failed) {
      state.closing = Promise.reject(failed.reason)
      state.closing.catch(() => {})
    } else state.closing = Promise.resolve()
    throw error
  }

  let closing
  return Object.freeze({
    storage,
    tasks,
    close() {
      closing ??= (async () => {
        // Stop both services at once so a draining task cannot wait on a transfer
        // that would otherwise only be cancelled after task shutdown.
        const outcomes = await Promise.allSettled([tasks.close(), storage.close()])
        const failed = outcomes.find(outcome => outcome.status === 'rejected')
        if (failed) {
          state.phase = 'failed'
          state.closing = Promise.reject(failed.reason)
          state.closing.catch(() => {})
          throw failed.reason
        }
        state.phase = 'closed'
        state.closing = Promise.resolve()
      })()
      return closing
    },
  })
}
