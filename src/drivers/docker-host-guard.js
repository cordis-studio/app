import { statfs as statLocalFs } from 'node:fs/promises'
import { posix as path } from 'node:path'

const boundedOperations = new Set(['pull', 'create', 'start'])
const resourceLimitFlags = ['MemoryLimit', 'SwapLimit', 'CpuCfsQuota', 'PidsLimit']

class DockerHostGuardError extends Error {
  constructor(code, status) {
    super(code)
    this.name = 'DockerHostGuardError'
    this.code = code
    this.status = status
  }
}

function availableBytes(stats) {
  const { bsize, bavail, blocks, bfree } = stats
  if (typeof bsize !== 'bigint' || bsize <= 0n || typeof bavail !== 'bigint' || bavail < 0n ||
      (blocks !== undefined && (typeof blocks !== 'bigint' || blocks <= 0n || bavail > blocks)) ||
      (bfree !== undefined && (typeof bfree !== 'bigint' || bfree < bavail ||
        (blocks !== undefined && bfree > blocks)))) {
    throw new DockerHostGuardError('docker_host_status_unavailable', 503)
  }
  return bsize * bavail
}

async function waitFor(pending, signal) {
  let onAbort
  const canceled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([pending, canceled])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function isNormalizedAbsolutePath(value) {
  return typeof value === 'string' && !value.includes('\0') &&
    path.isAbsolute(value) && path.resolve(value) === value
}

export function createDockerHostGuard({
  rootPath,
  statfsPath = rootPath,
  minFreeBytes,
  minPullFreeBytes,
  statusTimeoutMs = 5_000,
  statfs = statLocalFs,
} = {}) {
  if (!isNormalizedAbsolutePath(rootPath)) {
    throw new TypeError('Docker root must be an explicit normalized absolute path')
  }
  if (!isNormalizedAbsolutePath(statfsPath)) {
    throw new TypeError('Docker capacity sample requires a normalized absolute path')
  }
  if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 1 ||
      !Number.isSafeInteger(minPullFreeBytes) || minPullFreeBytes < minFreeBytes) {
    throw new TypeError('Docker free-space watermarks must be positive integer bytes and pull must meet the general watermark')
  }
  if (!Number.isSafeInteger(statusTimeoutMs) || statusTimeoutMs < 1 || statusTimeoutMs > 2_147_483_647 ||
      typeof statfs !== 'function') {
    throw new TypeError('Invalid Docker host sampling configuration')
  }

  const minimum = BigInt(minFreeBytes)
  const pullMinimum = BigInt(minPullFreeBytes)
  let statfsWaiters

  function sampleCapacity(signal) {
    if (!statfsWaiters) {
      // statfs cannot be canceled. Remove expired waiters without starting another syscall.
      statfsWaiters = new Set()
      function settle(method, value) {
        const waiting = statfsWaiters
        statfsWaiters = undefined
        for (const waiter of waiting) waiter[method](value)
      }
      Promise.resolve().then(() => statfs(statfsPath, { bigint: true })).then(availableBytes).then(
        free => settle('resolve', free),
        error => settle('reject', error),
      )
    }
    const waiting = statfsWaiters
    let onAbort
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject }
      onAbort = () => {
        waiting.delete(waiter)
        reject(signal.reason)
      }
      waiting.add(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    }).finally(() => signal.removeEventListener('abort', onAbort))
  }

  return async function check(kind, engine, signal) {
    signal?.throwIfAborted()
    if (kind === 'stop') return
    if (!boundedOperations.has(kind)) throw new TypeError('Invalid Docker host guard operation')

    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), statusTimeoutMs)
    const probeSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    try {
      const info = await waitFor(Promise.resolve().then(() => {
        probeSignal.throwIfAborted()
        return engine.info(probeSignal, { fresh: true })
      }), probeSignal)
      if (!info || typeof info.DockerRootDir !== 'string') {
        throw new DockerHostGuardError('docker_host_status_unavailable', 503)
      }
      if (info.DockerRootDir !== rootPath) throw new DockerHostGuardError('docker_root_mismatch', 503)
      const pulling = kind === 'pull'
      if (!pulling && !resourceLimitFlags.every(flag => info[flag] === true)) {
        throw new DockerHostGuardError('docker_resource_limits_unavailable', 503)
      }

      probeSignal.throwIfAborted()
      const free = await sampleCapacity(probeSignal)
      probeSignal.throwIfAborted()
      if (free < (pulling ? pullMinimum : minimum)) {
        throw new DockerHostGuardError('docker_insufficient_space', 507)
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (timeout.signal.aborted || error?.code === 'engine_timeout') {
        throw new DockerHostGuardError('docker_preflight_timeout', 504)
      }
      if (error instanceof DockerHostGuardError) throw error
      throw new DockerHostGuardError('docker_host_status_unavailable', 503)
    } finally {
      clearTimeout(timer)
    }
  }
}
