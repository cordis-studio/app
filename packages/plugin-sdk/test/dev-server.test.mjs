import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { pluginAssetPath } from '../host/asset-path.mjs'
import { createDevPluginCoordinator } from '../host/dev-server.mjs'
import { createLocalPluginCatalog } from '../host/local-catalog.mjs'

const token = 'cordiss-fixture-token-000000'
const devHeaders = { Authorization: 'Bearer ' + token }

async function waitFor(test, timeout = 3500) {
  const stopAt = Date.now() + timeout
  do {
    const value = await test()
    if (value) return value
    await delay(20)
  } while (Date.now() < stopAt)
  assert.fail('Timed out waiting for a plugin development change')
}

async function fixture(t, { browser = false, acknowledgementMs = 3000 } = {}) {
  const trace = []
  const errors = []
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-dev-test-'))
  const source = join(temporary, 'package')
  const staging = join(temporary, 'staging')
  await mkdir(join(source, 'dist'), { recursive: true })
  await mkdir(staging)
  await writeFile(join(source, 'cordiss.plugin.json'), JSON.stringify({
    id: 'demo', version: '1.0.0', sdkVersion: '1.0.0',
    entries: {
      backend: 'dist/backend.mjs',
      ...(browser && { browser: 'dist/browser.mjs', styles: ['dist/style.css'] }),
    },
  }))
  async function write(path, content) {
    const file = join(source, path)
    await writeFile(file + '.pending', content)
    await rename(file + '.pending', file)
  }
  const backend = version => write('dist/backend.mjs', 'export default ' + JSON.stringify(version))
  const stylesheet = n => write('dist/style.css', 'main { padding: ' + n + 'px }')
  await backend('original')
  if (browser) {
    await write('dist/browser.mjs', 'export default {}')
    await stylesheet(1)
  }
  let active
  const catalog = createLocalPluginCatalog({
    temporaryDirectory: staging,
    async mountBackend({ modulePath }) {
      const { default: version } = await import(pathToFileURL(modulePath).href)
      assert.equal(active, undefined, 'the old plugin is disposed before replacement')
      active = version
      trace.push(['mount', version])
      return () => {
        trace.push(['stop', version])
        active = undefined
      }
    },
  })
  const dev = createDevPluginCoordinator({
    enabled: true, token, catalog, debounceMs: 35, retryMs: 90,
    watchIntervalMs: 30, acknowledgementMs,
    onError(error) { errors.push(error.message) },
  })
  const server = createServer(async (request, response) => {
    const pathname = request.url.split('?', 1)[0]
    try {
      if (await dev.handle(request, response, pathname)) return
      if (await catalog.handle(request, response, pathname)) return
      response.writeHead(404).end()
    } catch (error) {
      response.writeHead(500).end(error.message)
    }
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(async () => {
    await dev.dispose()
    await catalog.dispose()
    await new Promise(resolve => server.close(resolve))
    await rm(temporary, { recursive: true, force: true })
  })
  const fetchPath = (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options)
  const respond = data => fetchPath('/_cordiss/dev/result', {
    method: 'POST',
    headers: { ...devHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
  return {
    dev, catalog, source, staging, trace, errors, fetchPath, respond, write, backend, stylesheet,
    active: () => active,
    start: () => dev.watch(source, { trusted: true }),
  }
}

async function events(fetchPath) {
  const result = await fetchPath('/_cordiss/dev/plugins', {
    headers: devHeaders,
    signal: AbortSignal.timeout(7000),
  })
  assert.equal(result.status, 200)
  assert.match(result.headers.get('Content-Type'), /text\/event-stream/)
  const reader = result.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  async function next() {
    while (!pending.includes('\n\n')) {
      const { value, done } = await reader.read()
      if (done) throw new Error('Plugin dev stream closed unexpectedly')
      pending += value
    }
    const end = pending.indexOf('\n\n')
    const lines = pending.slice(0, end).split('\n')
    pending = pending.slice(end + 2)
    assert.equal(lines[0], 'event: cordiss-plugins')
    return JSON.parse(lines[1].slice('data: '.length))
  }
  return {
    cancel: () => reader.cancel(),
    async until(predicate) {
      for (;;) {
        const snapshot = await next()
        if (predicate(snapshot)) return snapshot
      }
    },
  }
}

test('plugin development routes and filesystem watchers are disabled by default', async () => {
  const dev = createDevPluginCoordinator()
  assert.equal(await dev.handle(undefined, undefined, '/_cordiss/dev/plugins'), false)
  await assert.rejects(dev.watch('/tmp', { trusted: true }), /Enable/)
  assert.throws(() => createDevPluginCoordinator({ enabled: true, token: 'short' }), /token/)
  await dev.dispose()
})

test('a real filesystem watch defers incomplete builds, rolls back a broken backend, and reconciles later fixes', async t => {
  const setup = await fixture(t)
  const watch = await setup.start()
  assert.equal(setup.active(), 'original')
  const backend = join(setup.source, 'dist/backend.mjs')
  await rm(backend)
  await waitFor(() => setup.errors.some(message => message.includes('incomplete plugin build')))
  assert.equal(setup.active(), 'original')
  assert.deepEqual(setup.trace, [['mount', 'original']])

  await setup.write('dist/backend.mjs', 'export default <<invalid syntax')
  await waitFor(() => setup.errors.some(message => message.includes('backend rejected')))
  assert.equal(setup.active(), 'original')
  assert.deepEqual(setup.trace, [['mount', 'original'], ['stop', 'original'], ['mount', 'original']])

  await setup.backend('repaired')
  await waitFor(() => setup.active() === 'repaired')
  assert.deepEqual(setup.trace.slice(-2), [['stop', 'original'], ['mount', 'repaired']])
  await watch.stop()
  await setup.backend('after stop')
  await delay(200)
  assert.equal(setup.active(), undefined)
  assert.deepEqual(await readdir(setup.staging), [])
  assert.deepEqual(setup.trace.slice(-2), [['mount', 'repaired'], ['stop', 'repaired']])
})

test('browser rejection rolls back the paired backend and immutable assets before accepting a newer build', async t => {
  const setup = await fixture(t, { browser: true })
  await setup.start()
  assert.equal((await setup.fetchPath('/_cordiss/dev/plugins')).status, 401)
  assert.equal((await setup.fetchPath('/_cordiss/dev/result', { method: 'POST' })).status, 401)
  assert.equal((await setup.respond({ id: 'demo', revision: 'invalid', status: 'rejected' })).status, 400)
  const stream = await events(setup.fetchPath)
  t.after(() => stream.cancel())
  const original = await stream.until(snapshot => snapshot.plugins.length === 1 && !snapshot.candidates.length)
  assert.equal((await setup.fetchPath('/_cordiss/dev/plugins', { headers: devHeaders })).status, 409)
  const [old] = original.plugins
  const oldStyle = pluginAssetPath('demo', old.revision, 'dist/style.css')

  // A backend-only edit to a two-sided plugin still changes the browser revision.
  await setup.backend('candidate')
  const candidate = await stream.until(snapshot => snapshot.candidates.length === 1)
  const [feedback] = candidate.candidates
  assert.equal(candidate.plugins[0].revision, feedback.revision)
  assert.notEqual(feedback.revision, old.revision)
  assert.equal(setup.active(), 'candidate')
  assert.equal(await (await setup.fetchPath(oldStyle)).text(), 'main { padding: 1px }')
  assert.equal((await setup.respond({ ...feedback, revision: old.revision, status: 'rejected' })).status, 204)
  assert.equal(setup.active(), 'candidate')

  assert.equal((await setup.respond({ ...feedback, status: 'rejected' })).status, 204)
  await stream.until(snapshot => snapshot.plugins[0]?.revision === old.revision && !snapshot.candidates.length)
  assert.equal(setup.active(), 'original')
  assert.equal((await setup.fetchPath(pluginAssetPath('demo', feedback.revision, 'dist/browser.mjs'))).status, 404)

  await setup.backend('fixed')
  await setup.stylesheet(2)
  const fixed = await stream.until(snapshot => snapshot.candidates.length === 1)
  assert.equal(setup.active(), 'fixed')
  assert.notEqual(fixed.candidates[0].revision, feedback.revision)
  assert.equal((await setup.respond({ ...fixed.candidates[0], status: 'accepted' })).status, 204)
  const committed = await stream.until(snapshot => !snapshot.candidates.length && snapshot.plugins[0]?.revision !== old.revision)
  assert.equal(await (await setup.fetchPath(pluginAssetPath('demo', committed.plugins[0].revision, 'dist/style.css'))).text(),
    'main { padding: 2px }')
  assert.equal((await setup.fetchPath(oldStyle)).status, 404)
})

test('a candidate with no browser acknowledgement times out, restores the original package, and stops cleanly', async t => {
  const setup = await fixture(t, { browser: true, acknowledgementMs: 180 })
  const watch = await setup.start()
  const [old] = setup.catalog.list()
  await setup.backend('offline candidate')
  await waitFor(() => setup.active() === 'offline candidate')
  await waitFor(() => setup.errors.some(message => message.includes('did not acknowledge')))
  assert.equal(setup.active(), 'original')
  assert.equal(setup.catalog.list()[0].revision, old.revision)

  await setup.backend('pending at shutdown')
  await waitFor(() => setup.active() === 'pending at shutdown')
  await watch.stop()
  await delay(220)
  assert.equal(setup.active(), undefined)
  assert.deepEqual(setup.catalog.list(), [])
  assert.deepEqual(await readdir(setup.staging), [])
})

test('the watcher follows a build directory pointer only when the next paired build is ready', async t => {
  const setup = await fixture(t, { browser: true })
  const root = dirname(setup.source)
  const current = join(root, 'current')
  const next = join(root, 'next')
  const stagedPackage = join(root, 'staged-package')
  await symlink(setup.source, current, 'dir')
  await setup.dev.watch(current, { trusted: true })
  const stream = await events(setup.fetchPath)
  t.after(() => stream.cancel())
  await stream.until(snapshot => snapshot.plugins.length === 1 && !snapshot.candidates.length)

  await cp(setup.source, stagedPackage, { recursive: true })
  await writeFile(join(stagedPackage, 'dist/backend.mjs'), 'export default "staged"')
  await delay(160)
  assert.deepEqual(setup.trace, [['mount', 'original']])
  await writeFile(join(stagedPackage, 'dist/style.css'), 'main { padding: 3px }')
  await symlink(stagedPackage, next, 'dir')
  await rename(next, current)

  const candidate = await stream.until(snapshot => snapshot.candidates.length === 1)
  assert.equal(setup.active(), 'staged')
  const url = pluginAssetPath('demo', candidate.candidates[0].revision, 'dist/style.css')
  assert.equal(await (await setup.fetchPath(url)).text(), 'main { padding: 3px }')
  assert.equal((await setup.respond({ ...candidate.candidates[0], status: 'accepted' })).status, 204)
})
