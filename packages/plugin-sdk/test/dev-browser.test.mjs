import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { connectBrowserPluginHmr, createBrowserPluginHmr } from '../host/dev-browser.mjs'

function descriptor(id, key, routeScopes = []) {
  return {
    manifest: { id, version: '1.0.0', sdkVersion: '1.0.0', entries: { browser: 'dist/browser.mjs' }, routeScopes },
    revision: key.repeat(64),
    grants: { permissions: [], scopes: routeScopes },
  }
}

function snapshot(plugins, candidate) {
  const candidates = candidate ? [{ id: candidate.manifest.id, revision: candidate.revision }] : []
  return { plugins, candidates }
}

function browserFixture(initial = []) {
  const mounts = new Map(initial.map(record => [record.manifest.id, record]))
  const changed = []
  const failures = []
  const results = []
  const loader = {
    async mount(record, config) {
      const id = record.manifest.id
      changed.push(['mount', id, record.revision[0], config])
      if (failures.some(rule => rule(record, mounts))) throw new Error('Plugin setup failed: ' + id)
      assert.equal(mounts.has(id), false, 'The plugin ID must be released before mounting a version')
      mounts.set(id, record)
    },
    async unmount(id) {
      changed.push(['unmount', id])
      return mounts.delete(id)
    },
  }
  return { loader, mounts, changed, failures, results }
}

test('serializes revisions and handles repeated tentative snapshots without replacing the host or unrelated plugins', async () => {
  const initial = descriptor('sample', 'a')
  const candidate = descriptor('sample', 'b')
  const repair = descriptor('sample', 'c')
  const unrelated = descriptor('other', 'd')
  const fixture = browserFixture([initial, unrelated])
  const hmr = createBrowserPluginHmr({
    loader: fixture.loader,
    initial: [initial, unrelated],
    configFor: record => record.manifest.id,
    report: result => { fixture.results.push(result) },
  })
  await Promise.all([
    hmr.reconcile(snapshot([candidate, unrelated], candidate)),
    hmr.reconcile(snapshot([candidate, unrelated], candidate)),
    hmr.reconcile(snapshot([repair, unrelated], repair)),
  ])
  assert.deepEqual(fixture.changed, [
    ['unmount', 'sample'], ['mount', 'sample', 'b', 'sample'],
    ['unmount', 'sample'], ['mount', 'sample', 'c', 'sample'],
  ])
  assert.deepEqual(fixture.results.map(result => [result.revision[0], result.status]),
    [['b', 'accepted'], ['b', 'accepted'], ['c', 'accepted']])
  assert.equal(fixture.mounts.get('other'), unrelated)
  await hmr.dispose()
  await hmr.reconcile(snapshot([]))
  assert.equal(fixture.mounts.size, 2, 'Closing dev watch preserves browser loader ownership')
})

test('rolls back same-revision scope consumers when a tentative provider fails, then applies the repaired package', async () => {
  const provider = descriptor('owner', 'a')
  const broken = descriptor('owner', 'b')
  const repaired = descriptor('owner', 'c')
  const dependent = descriptor('child', 'd', ['owner.features'])
  const nested = descriptor('nested', 'e', ['child.forwarded'])
  const unrelated = descriptor('other', 'f', ['settings.integrations'])
  const initial = [nested, unrelated, dependent, provider]
  const fixture = browserFixture(initial)
  fixture.failures.push((record, mounts) => record.manifest.id === 'child' && mounts.get('owner')?.revision === broken.revision)
  const errors = []
  let configSuffix = 'initial'
  const hmr = createBrowserPluginHmr({
    loader: fixture.loader, initial, onError: error => errors.push(error.message),
    configFor: record => record.manifest.id + ':' + configSuffix,
    report: result => { fixture.results.push(result) },
  })
  configSuffix = 'candidate'
  const failedUpdate = snapshot([nested, unrelated, dependent, broken], broken)
  await hmr.reconcile(failedUpdate)
  await hmr.reconcile(failedUpdate)
  assert.deepEqual(fixture.changed, [
    ['unmount', 'nested'], ['unmount', 'child'], ['unmount', 'owner'],
    ['mount', 'owner', 'b', 'owner:candidate'], ['mount', 'child', 'd', 'child:initial'],
    ['unmount', 'owner'], ['mount', 'owner', 'a', 'owner:initial'],
    ['mount', 'child', 'd', 'child:initial'], ['mount', 'nested', 'e', 'nested:initial'],
  ])
  assert.deepEqual(errors, ['Plugin setup failed: child'])
  assert.equal(fixture.mounts.get('owner').revision, provider.revision)
  assert.ok(fixture.mounts.has('nested'))

  await hmr.reconcile(snapshot(initial))
  configSuffix = 'repair'
  await hmr.reconcile(snapshot([nested, unrelated, dependent, repaired], repaired))
  assert.deepEqual(fixture.changed.slice(-6), [
    ['unmount', 'nested'], ['unmount', 'child'], ['unmount', 'owner'],
    ['mount', 'owner', 'c', 'owner:repair'], ['mount', 'child', 'd', 'child:initial'],
    ['mount', 'nested', 'e', 'nested:initial'],
  ])
  assert.deepEqual(fixture.results.map(result => [result.id, result.revision[0], result.status]), [
    ['owner', 'b', 'rejected'], ['owner', 'b', 'rejected'], ['owner', 'c', 'accepted'],
  ])
})

test('uninstalls absent plugins and their scope consumers, preserving host-owned scope contributions', async () => {
  const provider = descriptor('settings', 'a')
  const dependent = descriptor('leaf', 'b', ['settings.exposed'])
  const hostPanel = descriptor('host-panel', 'c', ['settings.integrations'])
  const initial = [provider, dependent, hostPanel]
  const fixture = browserFixture(initial)
  const hmr = createBrowserPluginHmr({
    loader: fixture.loader, initial, hostScopes: ['settings.integrations'],
  })
  await hmr.reconcile(snapshot([dependent, hostPanel]))
  assert.deepEqual(fixture.changed, [['unmount', 'leaf'], ['unmount', 'settings']])
  assert.equal(fixture.mounts.get('host-panel'), hostPanel)
  await hmr.reconcile(snapshot([dependent, provider, hostPanel]))
  assert.deepEqual(fixture.changed.slice(-2), [
    ['mount', 'settings', 'a', undefined], ['mount', 'leaf', 'b', undefined],
  ])
})

test('connects through authenticated fetch SSE, acknowledges candidates and aborts the stream on dispose', async t => {
  const initial = descriptor('example', 'a')
  const updated = descriptor('example', 'b')
  const body = JSON.stringify(snapshot([updated], updated))
  const fixture = browserFixture([initial])
  const encoder = new TextEncoder()
  const calls = []
  const errors = []
  let settled
  const acknowledged = new Promise(resolve => { settled = resolve })
  let disconnected = 0
  const connection = connectBrowserPluginHmr({
    enabled: true, token: 'test-dev-token-for-local-cordiss', loader: fixture.loader, initial: [initial],
    onError: error => { errors.push(error) },
    async fetcher(path, options) {
      calls.push({ path, options })
      if (path === '/_cordiss/dev/result') {
        settled()
        return new Response(null, { status: 204 })
      }
      assert.equal(path, '/_cordiss/dev/plugins')
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(': heartbeat\r\nevent: cordiss-plu'))
          controller.enqueue(encoder.encode('gins\r\ndata: ' + body + '\r\n'))
          controller.enqueue(encoder.encode('\r\n'))
          options.signal.addEventListener('abort', () => {
            disconnected++
            controller.close()
          }, { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
    },
  })
  t.after(() => connection.dispose())
  await acknowledged
  await connection.dispose()
  assert.equal(disconnected, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-dev-token-for-local-cordiss')
  assert.equal(calls[1].options.headers.Authorization, 'Bearer test-dev-token-for-local-cordiss')
  assert.deepEqual(JSON.parse(calls[1].options.body), { id: 'example', revision: updated.revision, status: 'accepted' })
  assert.deepEqual(errors, [])
  assert.equal(fixture.mounts.get('example').revision, updated.revision)
})

test('a busy stream retries silently and a dropped report resends the pending acknowledgement', async t => {
  const initial = descriptor('example', 'a')
  const updated = descriptor('example', 'b')
  const body = JSON.stringify(snapshot([updated], updated))
  const fixture = browserFixture([initial])
  const errors = []
  let connections = 0
  let posts = 0
  let settled
  const acknowledged = new Promise(resolve => { settled = resolve })
  const watcher = connectBrowserPluginHmr({
    enabled: true, token: 'test-dev-token-for-local-cordiss', retryMs: 0,
    loader: fixture.loader, initial: [initial], onError: error => { errors.push(error.message) },
    async fetcher(path) {
      if (path === '/_cordiss/dev/result') {
        if (++posts === 1) throw new Error('Simulated temporary network failure')
        settled()
        return new Response(null, { status: 204 })
      }
      if (++connections === 1) return new Response(null, { status: 409 })
      return new Response('event: cordiss-plugins\ndata: ' + body + '\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })
  t.after(() => watcher.dispose())
  await acknowledged
  await watcher.dispose()
  assert.equal(connections, 3)
  assert.equal(posts, 2)
  assert.deepEqual(fixture.changed, [['unmount', 'example'], ['mount', 'example', 'b', undefined]])
  assert.deepEqual(errors, ['Simulated temporary network failure'])
})

test('keeps production disabled and stops retrying unauthorized dev connections', async () => {
  const inactive = connectBrowserPluginHmr({
    enabled: false, loader: browserFixture().loader, fetcher: () => assert.fail('Unexpected production request'),
  })
  await inactive.dispose()

  const fixture = browserFixture()
  let requests = 0
  const authErrors = []
  const denied = connectBrowserPluginHmr({
    enabled: true, token: 'test-dev-token-for-local-cordiss', retryMs: 1,
    loader: fixture.loader, onError: error => authErrors.push(error.message),
    async fetcher() {
      requests++
      return new Response(null, { status: 401 })
    },
  })
  await delay(15)
  await denied.dispose()
  assert.equal(requests, 1)
  assert.match(authErrors[0], /authorization rejected: 401/)
  assert.deepEqual(fixture.changed, [])
})
