import { timingSafeEqual } from 'node:crypto'
import { watchFile, unwatchFile } from 'node:fs'
import { join, resolve } from 'node:path'
import { PLUGIN_MANIFEST_FILENAME } from '../sdk/manifest.mjs'

const eventsPath = '/_cordiss/dev/plugins'
const resultPath = '/_cordiss/dev/result'
const pluginId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const fingerprint = /^[a-f0-9]{64}$/
const loopback = /^(?:::1|(?:::ffff:)?127\.(?:\d{1,3}\.){2}\d{1,3})$/
const maxFeedbackBytes = 1024

function authorize(request, expected) {
  const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1]
  if (!token || token.length !== expected.length || !loopback.test(request.socket.remoteAddress)) return false
  return timingSafeEqual(Buffer.from(token), expected)
}

async function parseFeedback(request) {
  if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') return
  let size = 0
  const chunks = []
  try {
    // Returning from a normal stream iterator destroys the request. Leave the
    // connection usable long enough to send the bounded error response.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > maxFeedbackBytes) {
        request.resume()
        return
      }
      chunks.push(chunk)
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof result?.id === 'string' && pluginId.test(result.id) &&
        typeof result.revision === 'string' && fingerprint.test(result.revision) &&
        (result.status === 'accepted' || result.status === 'rejected')) return result
  } catch {
    return
  }
}

export function createDevPluginCoordinator({
  catalog, enabled = false, token,
  debounceMs = 100, retryMs = 450, watchIntervalMs = 200, acknowledgementMs = 15_000,
  onError = (error, id) => console.error('CordisS plugin HMR:', id ?? '', error),
} = {}) {
  if (enabled !== true) return {
    async watch() { throw new Error('Enable the development plugin coordinator before watching plugins') },
    async handle() { return false },
    async dispose() {},
  }
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(token)) {
    throw new TypeError('Development plugin HMR requires a random URL-safe token of at least 24 characters')
  }
  if (!catalog) throw new TypeError('Development plugin HMR requires a local plugin catalog')
  for (const duration of [debounceMs, retryMs, watchIntervalMs, acknowledgementMs]) {
    if (!Number.isInteger(duration) || duration < 1 || duration > 2_147_483_647) {
      throw new RangeError('Plugin HMR intervals must be positive timer durations')
    }
  }

  const expectedToken = Buffer.from(token)
  const records = new Map()
  const order = new Map()
  let pending
  let client
  let waitingForDrain = false
  let disposal
  let queue = Promise.resolve()

  function run(operation) {
    const completion = queue.then(operation)
    queue = completion.catch(() => {})
    return completion
  }

  function report(error, record) {
    try {
      onError(error, record?.id)
    } catch {
      // A diagnostics consumer cannot interfere with reconciliation.
    }
  }

  function hold(prepared) {
    return { prepared, release: catalog.retain(prepared) }
  }

  function publish() {
    if (!client || client.destroyed) return
    if (client.writableNeedDrain) {
      if (!waitingForDrain) {
        const stream = client
        waitingForDrain = true
        stream.once('drain', () => {
          if (client !== stream) return
          waitingForDrain = false
          publish()
        })
      }
      return
    }
    const installed = [...catalog.list()]
    for (const { manifest } of installed) {
      if (!order.has(manifest.id)) order.set(manifest.id, order.size)
    }
    const plugins = installed.sort((a, b) => order.get(a.manifest.id) - order.get(b.manifest.id))
    const candidates = pending ? [{ id: pending.record.id, revision: pending.next.prepared.revision }] : []
    client.write('event: cordiss-plugins\ndata: ' + JSON.stringify({ plugins, candidates }) + '\n\n')
  }

  function schedule(record, delay = debounceMs) {
    if (record.stopping || disposal) return
    clearTimeout(record.timer)
    record.timer = setTimeout(() => {
      record.timer = undefined
      track(record).catch(error => report(error, record))
    }, delay).unref()
  }

  function track(record) {
    return run(() => reconcile(record))
  }

  function flushDirty() {
    for (const record of records.values()) {
      if (!record.dirty) continue
      record.dirty = false
      schedule(record)
    }
  }

  function syncWatchFiles(record, manifest) {
    const { backend, browser, styles, assets } = manifest.entries
    const files = new Set([PLUGIN_MANIFEST_FILENAME, backend, browser, ...(styles ?? []), ...(assets ?? [])]
      .filter(Boolean).map(name => join(record.root, name)))
    for (const file of record.files) {
      if (!files.has(file)) unwatchFile(file, record.onChange)
    }
    for (const file of files) {
      if (!record.files.has(file)) watchFile(file, { persistent: false, interval: watchIntervalMs }, record.onChange)
    }
    record.files = files
  }

  async function swap(record, next) {
    record.active = undefined
    await catalog.uninstall(record.id)
    if (record.stopping || disposal) return false
    await catalog.activate(next.prepared)
    record.active = next
    return true
  }

  async function restore(record) {
    try {
      return await swap(record, record.committed)
    } catch (error) {
      schedule(record, retryMs)
      report(new Error('Could not restore the previous plugin revision for ' + record.id, { cause: error }), record)
      return false
    }
  }

  async function finish(candidate, accepted, reason) {
    if (pending !== candidate) return false
    const { record, next } = candidate
    clearTimeout(candidate.timer)
    pending = undefined
    try {
      if (record.stopping || disposal) {
        next.release()
        return false
      }
      if (accepted) {
        record.committed.release()
        record.committed = next
        return true
      }
      record.rejected = next.prepared.revision
      try {
        return await restore(record)
      } finally {
        next.release()
        report(new Error(reason + ': ' + record.id + '@' + candidate.next.prepared.revision), record)
      }
    } finally {
      publish()
      flushDirty()
    }
  }

  async function reconcile(record) {
    if (record.stopping || disposal) return false
    if (pending) {
      record.dirty = true
      return false
    }
    if (!record.active) {
      if (!await restore(record)) return false
      publish()
    }

    let prepared
    try {
      prepared = await catalog.prepare(record.root, record.options)
      if (prepared.manifest.id !== record.id) throw new Error('Watched plugin package changed its ID')
      record.prepareError = undefined
    } catch (error) {
      const info = error.code === 'ENOENT' ? 'incomplete plugin build' : error.message
      if (record.prepareError !== info) report(new Error('Plugin build is not ready: ' + info, { cause: error }), record)
      record.prepareError = info
      schedule(record, retryMs)
      return false
    }
    if (record.stopping || disposal) return false
    syncWatchFiles(record, prepared.manifest)
    if (prepared.revision === record.active.prepared.revision || prepared.revision === record.rejected) return false

    const next = hold(prepared)
    try {
      if (!await swap(record, next)) {
        next.release()
        return false
      }
    } catch (error) {
      record.rejected = prepared.revision
      await restore(record)
      next.release()
      publish()
      report(new Error('Plugin backend rejected the new revision for ' + record.id, { cause: error }), record)
      return false
    }

    if (record.stopping || disposal) {
      next.release()
      return false
    }
    if (prepared.client) {
      const candidate = { record, next }
      pending = candidate
      candidate.timer = setTimeout(() => {
        run(() => finish(candidate, false, 'Browser did not acknowledge the new plugin revision'))
          .catch(error => report(error, record))
      }, acknowledgementMs).unref()
    } else {
      record.committed.release()
      record.committed = next
    }
    publish()
    return true
  }

  function stop(record) {
    if (record.stop) return record.stop
    record.stopping = true
    clearTimeout(record.timer)
    for (const file of record.files) unwatchFile(file, record.onChange)
    record.files.clear()
    record.stop = run(async () => {
      const candidate = pending?.record === record ? pending : undefined
      if (candidate) {
        clearTimeout(candidate.timer)
        pending = undefined
      }
      try {
        await catalog.uninstall(record.id)
      } finally {
        candidate?.next.release()
        record.committed.release()
        records.delete(record.id)
        publish()
        flushDirty()
      }
    })
    return record.stop
  }

  async function watch(packageRoot, options) {
    if (disposal) throw new Error('Development plugin coordinator is closing')
    // Preserve the publication path so stat polling tracks an atomically
    // swapped build directory pointer as well as edits to individual files.
    const root = resolve(packageRoot)
    const installOptions = { ...options }
    for (const key of ['permissions', 'scopes']) {
      if (Array.isArray(installOptions[key])) installOptions[key] = Object.freeze([...installOptions[key]])
    }
    const prepared = await catalog.prepare(root, installOptions)
    return run(async () => {
      if (disposal) throw new Error('Development plugin coordinator is closing')
      const id = prepared.manifest.id
      if (records.has(id)) throw new Error('Plugin is already watched: ' + id)
      const committed = hold(prepared)
      try {
        await catalog.activate(prepared)
      } catch (error) {
        committed.release()
        throw error
      }
      if (disposal) {
        try {
          await catalog.uninstall(id)
        } finally {
          committed.release()
        }
        throw new Error('Development plugin coordinator is closing')
      }
      const record = { id, root, options: installOptions, committed, active: committed, files: new Set() }
      record.onChange = () => schedule(record)
      records.set(id, record)
      if (!order.has(id)) order.set(id, order.size)
      syncWatchFiles(record, prepared.manifest)
      // Catch changes between the initial read and watcher attachment.
      schedule(record)
      publish()
      return { id, reload: () => track(record), stop: () => stop(record) }
    })
  }

  async function handle(request, response, pathname) {
    if (disposal) return false
    const events = request.method === 'GET' && pathname === eventsPath
    const acknowledgement = request.method === 'POST' && pathname === resultPath
    if (!events && !acknowledgement) return false
    if (!authorize(request, expectedToken)) {
      response.writeHead(401, { 'Cache-Control': 'no-store', 'WWW-Authenticate': 'Bearer' }).end()
      return true
    }
    if (events) {
      if (client && !client.destroyed) {
        response.writeHead(409, { 'Cache-Control': 'no-store' }).end()
        return true
      }
      client = response
      waitingForDrain = false
      response.once('close', () => { if (client === response) client = undefined })
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      })
      publish()
      return true
    }
    const result = await parseFeedback(request)
    if (!result) {
      response.writeHead(400, { 'Cache-Control': 'no-store' }).end()
      return true
    }
    const okay = await run(() => {
      const candidate = pending
      if (!candidate || candidate.record.id !== result.id || candidate.next.prepared.revision !== result.revision) return true
      return finish(candidate, result.status === 'accepted', 'Browser rejected the new plugin revision')
    })
    response.writeHead(okay ? 204 : 500, { 'Cache-Control': 'no-store' }).end()
    return true
  }

  function dispose() {
    if (disposal) return disposal
    client?.end()
    client = undefined
    disposal = Promise.allSettled([...records.values()].map(stop)).then(async results => {
      await queue
      order.clear()
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length) throw new AggregateError(failures, 'Development plugin coordinator disposal failed')
    })
    return disposal
  }

  return { watch, handle, dispose }
}
