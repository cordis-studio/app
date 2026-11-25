import { validateManifest } from '../sdk/manifest.mjs'

const eventsPath = '/_cordiss/dev/plugins'
const resultPath = '/_cordiss/dev/result'
const revisionPattern = /^[0-9a-f]{64}$/
const tokenPattern = /^[A-Za-z0-9_-]{24,128}$/
const maxEventLength = 4 * 1024 * 1024

function indexPlugins(plugins) {
  if (!Array.isArray(plugins)) throw new TypeError('Expected a list of browser plugins')
  const index = new Map()
  for (const { manifest: input, revision, grants } of plugins) {
    const manifest = validateManifest(input)
    if (!manifest.entries.browser || typeof revision !== 'string' || !revisionPattern.test(revision) || index.has(manifest.id)) {
      throw new Error('Invalid or duplicate browser plugin descriptor: ' + manifest.id)
    }
    index.set(manifest.id, { manifest, revision, grants })
  }
  return index
}

function scopeDependencies(record, known, hostScopes) {
  const dependencies = new Set()
  for (const scope of record.manifest.routeScopes) {
    if (hostScopes.has(scope)) continue
    const owner = scope.split('.', 1)[0]
    if (owner !== record.manifest.id && known.has(owner)) dependencies.add(owner)
  }
  return dependencies
}

function ordered(ids, index, dependencies) {
  const sorted = []
  const visiting = new Set()
  const seen = new Set()
  function visit(id) {
    if (!ids.has(id) || !index.has(id) || seen.has(id)) return
    if (visiting.has(id)) throw new Error('Circular browser plugin scope dependency: ' + id)
    visiting.add(id)
    for (const owner of dependencies(index.get(id))) visit(owner)
    visiting.delete(id)
    seen.add(id)
    sorted.push(id)
  }
  for (const id of ids) visit(id)
  return sorted
}

function changeGroups(current, desired, dependencies) {
  const entries = [...current, ...desired]
  const ids = new Set(entries.map(([id]) => id))
  const groups = []
  for (const root of ids) {
    if (current.get(root)?.revision === desired.get(root)?.revision) continue
    const group = new Set([root])
    let lastSize
    do {
      lastSize = group.size
      for (const [id, entry] of entries) {
        if ([...dependencies(entry)].some(owner => group.has(owner))) group.add(id)
      }
    } while (lastSize !== group.size)
    for (const other of groups.slice()) {
      if (![...other].some(id => group.has(id))) continue
      for (const id of other) group.add(id)
      groups.splice(groups.indexOf(other), 1)
    }
    groups.push(group)
  }
  return groups
}

function notify(onError, error) {
  try {
    onError(error)
  } catch {
    // A diagnostic must not interrupt reconciliation.
  }
}

export function createBrowserPluginHmr({ loader, initial = [], hostScopes = [], configFor = () => undefined, report = () => {}, onError = console.error }) {
  const active = indexPlugins(initial)
  const activeConfig = new Map([...active].map(([id, record]) => [id, configFor(record)]))
  const known = new Set(active.keys())
  const hostScopeIds = new Set(hostScopes)
  const dependencies = record => scopeDependencies(record, known, hostScopeIds)
  const failed = new Map()
  let tail = Promise.resolve()
  let closed = false

  async function remove(id) {
    try {
      await loader.unmount(id)
    } finally {
      active.delete(id)
      activeConfig.delete(id)
    }
  }

  async function mount(record, config) {
    await loader.mount(record, config)
    active.set(record.manifest.id, record)
    activeConfig.set(record.manifest.id, config)
  }

  function hasMissingProvider(id, desired, visited = new Set()) {
    const record = desired.get(id)
    if (!record) return true
    if (visited.has(id)) return false
    visited.add(id)
    return [...dependencies(record)].some(owner => hasMissingProvider(owner, desired, visited))
  }

  async function replace(group, desired) {
    const priorIds = ordered(group, active, dependencies)
    const previous = priorIds.map(id => [active.get(id), activeConfig.get(id)])
    const next = ordered(group, desired, dependencies).map(id => {
      const record = desired.get(id)
      const config = active.get(id)?.revision === record.revision ? activeConfig.get(id) : configFor(record)
      return [record, config]
    })
    const started = []
    try {
      for (const id of priorIds.slice().reverse()) await remove(id)
      for (const [record, config] of next) {
        await mount(record, config)
        started.push(record.manifest.id)
      }
    } catch (error) {
      const failures = [error]
      for (const id of started.reverse()) {
        try {
          await remove(id)
        } catch (rollbackError) {
          failures.push(rollbackError)
        }
      }
      for (const [record, config] of previous) {
        if (active.has(record.manifest.id)) continue
        try {
          await mount(record, config)
        } catch (rollbackError) {
          failures.push(rollbackError)
        }
      }
      throw failures.length === 1 ? error : new AggregateError(failures, 'Browser plugin replacement and rollback failed')
    }
  }

  async function apply({ plugins, candidates = [] }) {
    const desired = indexPlugins(plugins)
    if (!Array.isArray(candidates)) throw new TypeError('Expected a list of browser plugin candidates')
    const pending = new Map()
    for (const { id, revision } of candidates) {
      if (typeof id !== 'string' || !desired.has(id) || desired.get(id).revision !== revision || pending.has(id)) {
        throw new Error('Invalid or duplicate browser plugin candidate: ' + id)
      }
      pending.set(id, revision)
    }
    for (const id of desired.keys()) known.add(id)
    for (const [id, revision] of failed) {
      if (pending.get(id) !== revision) failed.delete(id)
    }
    const available = new Map([...desired].filter(([id]) => !hasMissingProvider(id, desired)))
    for (const group of changeGroups(active, available, dependencies)) {
      if ([...group].some(id => failed.has(id))) continue
      try {
        await replace(group, available)
      } catch (error) {
        for (const id of group) {
          if (pending.has(id)) failed.set(id, pending.get(id))
        }
        notify(onError, error)
      }
    }
    for (const [id, revision] of pending) {
      const status = active.get(id)?.revision === revision ? 'accepted' : 'rejected'
      await report({ id, revision, status })
    }
  }

  return {
    reconcile(snapshot) {
      if (closed) return Promise.resolve()
      const operation = tail.then(() => {
        if (!closed) return apply(snapshot)
      })
      tail = operation.catch(() => {})
      return operation
    },
    dispose() {
      closed = true
      return tail
    },
  }
}

async function consumeEventStream(response, receive) {
  if (!response.ok || !response.headers.get('Content-Type')?.startsWith('text/event-stream') || !response.body) {
    throw new Error('Browser plugin development stream rejected: ' + response.status)
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  let eventName = ''
  let data = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffered += value
      let newline
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline).replace(/\r$/, '')
        buffered = buffered.slice(newline + 1)
        if (!line) {
          if (eventName === 'cordiss-plugins' && data) await receive(JSON.parse(data))
          eventName = ''
          data = ''
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          data += line.slice(5).replace(/^ /, '') + '\n'
        }
        if (data.length > maxEventLength) throw new Error('Browser plugin development event is too large')
      }
      if (buffered.length > maxEventLength) throw new Error('Browser plugin development event is too large')
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function retry(delay, signal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(finish, delay)
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

export function connectBrowserPluginHmr({ enabled, token, fetcher = globalThis.fetch, retryMs = 750, onError = console.error, ...options }) {
  if (enabled !== true) return { async dispose() {} }
  if (typeof token !== 'string' || !tokenPattern.test(token)) throw new TypeError('Expected an explicit browser plugin development token')
  if (!Number.isFinite(retryMs) || retryMs < 0) throw new TypeError('Expected a valid browser plugin development retry delay')
  const controller = new AbortController()
  const { signal } = controller
  const headers = { Authorization: 'Bearer ' + token }
  async function request(path, init = {}) {
    return fetcher(path, {
      ...init, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { ...headers, ...init.headers },
    })
  }
  const hmr = createBrowserPluginHmr({
    ...options, onError,
    async report(result) {
      const response = await request(resultPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result),
      })
      if (response.status !== 204) throw new Error('Browser plugin development result rejected: ' + response.status)
    },
  })

  const run = (async () => {
    while (!signal.aborted) {
      try {
        const response = await request(eventsPath, { headers: { Accept: 'text/event-stream' } })
        if (response.status === 401 || response.status === 403) {
          notify(onError, new Error('Browser plugin development authorization rejected: ' + response.status))
          return
        }
        if (response.status !== 409) await consumeEventStream(response, hmr.reconcile)
      } catch (error) {
        if (signal.aborted) return
        notify(onError, error)
      }
      await retry(retryMs, signal)
    }
  })()

  return {
    async dispose() {
      controller.abort()
      await Promise.all([run, hmr.dispose()])
    },
  }
}

