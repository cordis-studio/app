import { request } from 'node:http'
import { isAbsolute } from 'node:path'

const apiPrefix = '/v1.41'
const maxJsonBytes = 16 * 1024 * 1024
const maxProgressBytes = 64 * 1024 * 1024
const maxProgressLine = 64 * 1024
const maxLogBytes = 256 * 1024
const maxLogWireBytes = 8 * 1024 * 1024
const containerId = /^[a-f0-9]{64}$/
const imageId = /^sha256:[a-f0-9]{64}$/
const enginePath = value => encodeURIComponent(value)

class DockerEngineError extends Error {
  constructor(code, status) {
    super(code)
    this.code = code
    this.status = status
  }
}

export function createDockerSocketEngine({
  socketPath,
  requestTimeoutMs = 20_000,
  pullTimeoutMs = 900_000,
} = {}) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0')) {
    throw new TypeError('Docker requires an explicit absolute Unix socket path')
  }
  for (const timeout of [requestTimeoutMs, pullTimeoutMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw new TypeError('Invalid Docker request timeout')
    }
  }

  const snapshots = new Map()

  async function exchange(method, route, {
    body, signal, pull = false, accepted = [200],
  } = {}, consume) {
    signal?.throwIfAborted()
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const timeout = AbortSignal.timeout(pull ? pullTimeoutMs : requestTimeoutMs)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const mutation = method === 'POST' || method === 'DELETE'
    let dispatched = false
    try {
      const response = await new Promise((resolve, reject) => {
        const outgoing = request({
          socketPath,
          path: apiPrefix + route,
          method,
          agent: false,
          signal: requestSignal,
          headers: payload && { 'Content-Type': 'application/json', 'Content-Length': payload.length },
        }, response => {
          dispatched = true
          resolve(response)
        })
        outgoing.once('finish', () => { dispatched = true })
        outgoing.on('error', reject)
        outgoing.end(payload)
      })
      try {
        if (!accepted.includes(response.statusCode)) {
          if (response.statusCode === 404) throw new DockerEngineError('engine_resource_not_found', 404)
          if (response.statusCode === 409) throw new DockerEngineError('engine_conflict', 409)
          if (pull && response.statusCode === 507) throw new DockerEngineError('docker_insufficient_space', 507)
          if (mutation && response.statusCode >= 500) {
            throw new DockerEngineError('engine_write_uncertain', 502)
          }
          throw new DockerEngineError('engine_operation_failed', 502)
        }
        return await consume(response)
      } finally {
        response.destroy()
      }
    } catch (error) {
      const knownRejection = [
        'engine_resource_not_found', 'engine_conflict', 'engine_operation_failed', 'image_pull_failed',
        'docker_insufficient_space',
      ]
      if (mutation && dispatched && !knownRejection.includes(error?.code)) {
        throw new DockerEngineError('engine_write_uncertain', 502)
      }
      signal?.throwIfAborted()
      if (timeout.aborted) throw new DockerEngineError('engine_timeout', 504)
      if (error instanceof DockerEngineError) throw error
      throw new DockerEngineError('engine_unavailable', 503)
    }
  }

  const read = (route, signal) => exchange('GET', route, { signal }, readJson)
  async function snapshot(route, signal, { fresh = false } = {}) {
    signal?.throwIfAborted()
    if (fresh) return read(route, signal)

    if (!snapshots.has(route)) {
      const pending = read(route).finally(() => snapshots.delete(route))
      snapshots.set(route, pending)
    }
    const pending = snapshots.get(route)
    if (!signal) return pending
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  const setContainerState = (id, action, signal) => {
    if (typeof id !== 'string' || !containerId.test(id)) {
      throw new TypeError('Docker mutation requires the full container ID')
    }
    const options = action === 'start' ? '' : '?t=10'
    return exchange('POST', `/containers/${id}/${action}${options}`, { signal, accepted: [204, 304] }, () => {})
  }

  return Object.freeze({
    info: (signal, options) => snapshot('/info', signal, options),
    images: (signal, options) => snapshot('/images/json', signal, options),
    containers: (signal, options) => snapshot('/containers/json?all=1', signal, options),
    volumes: (signal, options) => snapshot('/volumes', signal, options),
    networks: (signal, options) => snapshot('/networks', signal, options),
    inspectImage: (image, signal) => read(`/images/${enginePath(image)}/json`, signal),
    inspectContainer: (id, signal) => read(`/containers/${enginePath(id)}/json`, signal),
    containerStats(id, signal) {
      if (typeof id !== 'string' || !containerId.test(id)) {
        throw new TypeError('Docker stats require a full container ID')
      }
      return snapshot(`/containers/${id}/stats?stream=false`, signal)
    },
    containerLogs(id, { tail = 200, tty = false, signal } = {}) {
      if (typeof id !== 'string' || !containerId.test(id) || !Number.isInteger(tail) || tail < 1 || tail > 500) {
        throw new TypeError('Docker logs require a full container ID and a valid tail count')
      }
      const query = new URLSearchParams({ stdout: 'true', stderr: 'true', tail: String(tail) })
      return exchange('GET', `/containers/${id}/logs?${query}`, { signal }, response => readLogs(response, tty))
    },
    pullImage(image, signal) {
      const query = new URLSearchParams({ fromImage: image })
      return exchange('POST', `/images/create?${query}`, { signal, pull: true }, readPull)
    },
    createContainer(name, body, signal) {
      const query = new URLSearchParams({ name })
      return exchange('POST', `/containers/create?${query}`, { body, signal, accepted: [201] }, readJson)
    },
    startContainer: (id, signal) => setContainerState(id, 'start', signal),
    stopContainer: (id, signal) => setContainerState(id, 'stop', signal),
    restartContainer: (id, signal) => setContainerState(id, 'restart', signal),
    removeContainer(id, signal) {
      if (typeof id !== 'string' || !containerId.test(id)) {
        throw new TypeError('Docker removal requires the full container ID')
      }
      return exchange('DELETE', `/containers/${id}?force=false&v=false`, { signal, accepted: [204] }, () => {})
    },
    removeImage(id, signal) {
      if (typeof id !== 'string' || !imageId.test(id)) {
        throw new TypeError('Docker image removal requires the full image ID')
      }
      return exchange('DELETE', `/images/${enginePath(id)}?force=false&noprune=true`, { signal }, readJson)
    },
  })
}

function decodeJson(value) {
  try {
    return JSON.parse(value)
  } catch {
    throw new DockerEngineError('invalid_engine_response', 502)
  }
}

async function readJson(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxJsonBytes) throw new DockerEngineError('invalid_engine_response', 502)
    chunks.push(chunk)
  }
  return decodeJson(Buffer.concat(chunks).toString('utf8'))
}

async function readPull(response) {
  response.setEncoding('utf8')
  let buffer = ''
  let bytes = 0
  let records = 0

  function consumeLine(line) {
    if (!line.trim()) return
    if (Buffer.byteLength(line) > maxProgressLine) {
      throw new DockerEngineError('invalid_engine_response', 502)
    }
    const record = decodeJson(line)
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new DockerEngineError('invalid_engine_response', 502)
    }
    if (record.error || record.errorDetail) {
      const messages = [record.error, record.errorDetail?.message]
      if (messages.some(message => typeof message === 'string' && /\b(?:no space left on device|ENOSPC)\b/i.test(message))) {
        throw new DockerEngineError('docker_insufficient_space', 507)
      }
      throw new DockerEngineError('image_pull_failed', 502)
    }
    records += 1
  }

  for await (const chunk of response) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > maxProgressBytes) throw new DockerEngineError('invalid_engine_response', 502)
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) consumeLine(line)
    if (Buffer.byteLength(buffer) > maxProgressLine) {
      throw new DockerEngineError('invalid_engine_response', 502)
    }
  }
  consumeLine(buffer)
  if (records === 0) throw new DockerEngineError('invalid_engine_response', 502)
}

async function readLogs(response, tty) {
  const visible = Buffer.allocUnsafe(maxLogBytes)
  const header = Buffer.allocUnsafe(8)
  let retained = 0
  let writeOffset = 0
  let headerOffset = 0
  let frameRemaining = 0
  let wireBytes = 0
  let truncated = false
  let wireTruncated = false

  function retain(chunk) {
    truncated ||= retained + chunk.length > visible.length
    if (chunk.length >= visible.length) {
      chunk.copy(visible, 0, chunk.length - visible.length)
      retained = visible.length
      writeOffset = 0
      return
    }
    const first = Math.min(chunk.length, visible.length - writeOffset)
    chunk.copy(visible, writeOffset, 0, first)
    chunk.copy(visible, 0, first)
    writeOffset = (writeOffset + chunk.length) % visible.length
    retained = Math.min(retained + chunk.length, visible.length)
  }

  function consume(chunk) {
    if (tty) return retain(chunk)
    // Non-TTY Docker output multiplexes stdout and stderr using eight-byte frame headers.
    let offset = 0
    while (offset < chunk.length) {
      if (!frameRemaining) {
        const count = Math.min(header.length - headerOffset, chunk.length - offset)
        chunk.copy(header, headerOffset, offset, offset + count)
        offset += count
        headerOffset += count
        if (headerOffset < header.length) continue
        if ((header[0] !== 1 && header[0] !== 2) || header[1] || header[2] || header[3]) {
          throw new DockerEngineError('invalid_engine_response', 502)
        }
        frameRemaining = header.readUInt32BE(4)
        headerOffset = 0
      }
      const count = Math.min(frameRemaining, chunk.length - offset)
      retain(chunk.subarray(offset, offset + count))
      offset += count
      frameRemaining -= count
    }
  }

  for await (const chunk of response) {
    const count = Math.min(chunk.length, maxLogWireBytes - wireBytes)
    consume(chunk.subarray(0, count))
    wireBytes += count
    if (count < chunk.length) {
      wireTruncated = true
      break
    }
  }
  if (!wireTruncated && (headerOffset || frameRemaining)) throw new DockerEngineError('invalid_engine_response', 502)

  const bytes = retained === visible.length && writeOffset
    ? Buffer.concat([visible.subarray(writeOffset), visible.subarray(0, writeOffset)])
    : visible.subarray(0, retained)
  const text = bytes.toString('utf8')
  if (Buffer.byteLength(text) <= maxLogBytes) return { text, truncated: truncated || wireTruncated }

  // Replacement characters for malformed UTF-8 may expand to three bytes each.
  const utf8 = Buffer.from(text)
  let start = utf8.length - maxLogBytes
  while ((utf8[start] & 0xc0) === 0x80) start++
  return { text: utf8.subarray(start).toString('utf8'), truncated: true }
}
