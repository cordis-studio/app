import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const originalPreflight = process.env.CORDISS_TEST_PREFLIGHT
if (!originalPreflight) throw new Error('Set CORDISS_TEST_PREFLIGHT to the isolated reviewed preflight fixture')
const configuration = fileURLToPath(new URL('../src/configuration.js', import.meta.url))
const root = new URL('../scripts/', import.meta.url)

async function until(check) {
  for (let count = 0; count < 120; count += 1) {
    const result = await check()
    if (result) return result
    await delay(35)
  }
  assert.fail('fixture did not reach its expected state')
}

function replaceOnce(source, before, after) {
  assert.equal(source.split(before).length, 2)
  return source.replace(before, () => after)
}

async function fixture(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'cordiss-preflight-launcher-')))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const scripts = join(folder, 'scripts'), src = join(folder, 'src'), run = join(folder, 'run')
  const dataDirectory = join(folder, 'data'), runtime = join(folder, 'runtime')
  await Promise.all([scripts, src, run, dataDirectory, runtime].map(path => mkdir(path, { mode: 0o700 })))
  await writeFile(join(folder, 'package.json'), '{"type":"module"}', { mode: 0o600 })
  const entry = join(run, 'cordiss-preflight.mjs')
  const launcher = join(scripts, 'start-private-egress.mjs')
  const stored = await readFile(new URL('start-private-egress.mjs', root), 'utf8')
  // Remap only fixed filesystem locations and the trusted file owner for the test host.
  let source = replaceOnce(stored, "const dataRoot = '/data'", 'const dataRoot = ' + JSON.stringify(dataDirectory))
  source = replaceOnce(source, "const run = '/run'", 'const run = ' + JSON.stringify(run))
  source = replaceOnce(source, "const entry = '/run/cordiss-preflight.mjs'", 'const entry = ' + JSON.stringify(entry))
  source = replaceOnce(source, 'directory.uid !== 0 || script.uid !== 0',
    'directory.uid !== process.geteuid() || script.uid !== process.geteuid()')
  await writeFile(launcher, source, { mode: 0o600 })
  await copyFile(new URL('private-egress-guard.mjs', root), join(scripts, 'private-egress-guard.mjs'))

  const main = join(src, 'main.js'), events = join(folder, 'trace.jsonl')
  const traced = event => `await appendFile(process.env.FIXTURE_TRACE, JSON.stringify({
    pid: process.pid, entry: process.argv[1], phase: ${JSON.stringify(event)},
    guardPort: Number(new URL(process.env.HTTP_PROXY).port),
  }) + '\\n')`
  // Keep the stored bootstrap() and executable-entry condition. Supply synthetic
  // storage inspection, and a local application module instead of /app.
  const saved = await readFile(originalPreflight, 'utf8')
  await writeFile(entry, 'import { appendFile } from "node:fs/promises"\n' +
    replaceOnce(saved, 'await bootstrap()', `await bootstrap({
      check: async () => {
        ${traced('preflight')}
        if (process.env.FIXTURE_MODE === 'bad-storage') throw new PreflightError('mount_missing')
        if (process.env.FIXTURE_MODE === 'pending-preflight') await new Promise(() => setInterval(() => {}, 500))
      },
      load: () => import(${JSON.stringify(main)}),
    })`), { mode: 0o644 })
  await writeFile(main, `
    import { appendFile } from 'node:fs/promises'
    import { createServer } from 'node:net'
    import { readConfiguration } from ${JSON.stringify(configuration)}
    const { dataDirectory } = await readConfiguration()
    if (dataDirectory !== process.env.CORDISS_DATA_DIR) throw new Error('configuration override')
    ${traced('main')}
    if (['term', 'double-term'].includes(process.env.FIXTURE_MODE)) {
      const listener = createServer(socket => socket.destroy()).listen(0, '127.0.0.1')
      process.on('SIGTERM', async () => {
        ${traced('sigterm')}
        if (process.env.FIXTURE_MODE === 'term') listener.close()
      })
      await new Promise(resolve => {
        listener.once('listening', async () => { ${traced('ready')} })
        listener.once('close', resolve)
      })
    }
  `, { mode: 0o600 })
  const configurationFile = join(folder, 'server.json')
  await writeFile(configurationFile, JSON.stringify({ dataDirectory: join(folder, 'unsafe-root') }), { mode: 0o600 })
  const credentials = join(folder, 'credentials.json')
  await writeFile(credentials, JSON.stringify({ username: 'fixture-agent', password: Buffer.alloc(32, 42).toString('base64url') }), { mode: 0o600 })

  let gatewayHits = 0
  const gateway = createServer(socket => { gatewayHits += 1; socket.destroy() })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(() => new Promise(resolve => gateway.close(resolve)))
  const port = gateway.address().port
  const env = {
    TMPDIR: runtime, CORDISS_INTERNAL_EGRESS_FILE: credentials,
    CORDISS_PROXY_ENGINE: '/synthetic/mihomo', CORDISS_PROXY_BIND_HOST: '127.0.0.1',
    CORDISS_PROXY_BIND_PORT: String(port), CORDISS_PROXY_GATEWAY_URL: 'https://127.0.0.1:' + port,
    CORDISS_PROXY_SUBSCRIPTION_ORIGIN: 'https://cordiss.fixture.invalid', CORDISS_DATA_DIR: dataDirectory,
    CORDISS_SERVER_CONFIG: configurationFile, FIXTURE_TRACE: events, CORDISS_INTERNAL_EGRESS_PREFLIGHT: '1',
  }
  function launch(overrides = {}) {
    const environment = { ...env, ...overrides }
    if (environment.CORDISS_INTERNAL_EGRESS_PREFLIGHT === undefined) delete environment.CORDISS_INTERNAL_EGRESS_PREFLIGHT
    const child = spawn(process.execPath, [launcher], { env: environment, stdio: 'ignore' })
    const done = once(child, 'exit', { signal: AbortSignal.timeout(10_000) })
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await done
    })
    return { child, done }
  }
  async function history() {
    try { return (await readFile(events, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    catch (error) { if (error?.code === 'ENOENT') return []; throw error }
  }
  async function cleaned() {
    assert(!(await readdir(runtime)).some(name => name.startsWith('cordiss-private-egress-')))
    assert.equal(gatewayHits, 0)
    const [first] = await history()
    if (first) {
      const socket = connect({ host: '127.0.0.1', port: first.guardPort })
      try {
        await assert.rejects(once(socket, 'connect', { signal: AbortSignal.timeout(1_000) }), { code: 'ECONNREFUSED' })
      } finally { socket.destroy() }
    }
  }
  return { launch, history, cleaned, entry, main }
}

test('legacy default still launches main.js directly', { timeout: 15_000 }, async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.launch({ CORDISS_INTERNAL_EGRESS_PREFLIGHT: undefined }).done, [0, null])
  const [main] = await f.history()
  assert.equal(main.phase, 'main')
  assert.equal(main.entry, f.main)
  await f.cleaned()
})

test('preflight runs before import and keeps the main module in its own child PID', { timeout: 15_000 }, async t => {
  const f = await fixture(t)
  const running = f.launch({ CORDISS_INTERNAL_EGRESS_PREFLIGHT_PATH: f.main })
  assert.deepEqual(await running.done, [0, null])
  const events = await f.history()
  assert.deepEqual(events.map(row => row.phase), ['preflight', 'main'])
  assert(events.every(row => row.entry === f.entry && row.pid === events[0].pid && row.pid !== running.child.pid))
  await f.cleaned()
})

test('storage denial prevents app import, gateway traffic and persistent TLS artifacts', { timeout: 15_000 }, async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.launch({ FIXTURE_MODE: 'bad-storage' }).done, [1, null])
  assert.deepEqual((await f.history()).map(row => row.phase), ['preflight'])
  await f.cleaned()
})

test('SIGTERM during the storage check prevents app import and releases the loopback guard', { timeout: 15_000 }, async t => {
  const f = await fixture(t)
  const { child, done } = f.launch({ FIXTURE_MODE: 'pending-preflight' })
  await until(async () => (await f.history()).some(row => row.phase === 'preflight'))
  child.kill('SIGTERM')
  assert.deepEqual(await done, [143, null])
  assert.deepEqual((await f.history()).map(row => row.phase), ['preflight'])
  await f.cleaned()
})

test('opt-in refuses any other entry value, an alternate data root or an unsafe preflight file', { timeout: 15_000 }, async t => {
  const f = await fixture(t)
  for (const config of [
    { CORDISS_INTERNAL_EGRESS_PREFLIGHT: f.main }, { CORDISS_INTERNAL_EGRESS_PREFLIGHT: '0' },
    { CORDISS_DATA_DIR: '/unapproved-fixture' }, { CORDISS_DATA_DIR: undefined },
  ]) assert.deepEqual(await f.launch(config).done, [1, null])
  await chmod(f.entry, 0o666)
  assert.deepEqual(await f.launch().done, [1, null])
  await rm(f.entry)
  assert.deepEqual(await f.launch().done, [1, null])
  await symlink(f.main, f.entry)
  assert.deepEqual(await f.launch().done, [1, null])
  assert.deepEqual(await f.history(), [])
  await f.cleaned()
})

for (const mode of ['term', 'double-term']) {
  test('opt-in entry forwards ' + mode + ' and releases its private artifacts', { timeout: 15_000 }, async t => {
    const f = await fixture(t)
    const running = f.launch({ FIXTURE_MODE: mode })
    const events = await until(async () => {
      const rows = await f.history()
      return rows.some(row => row.phase === 'ready') ? rows : false
    })
    running.child.kill('SIGTERM')
    const acknowledged = await until(async () => (await f.history()).find(row => row.phase === 'sigterm'))
    assert.equal(acknowledged.pid, events[0].pid)
    if (mode === 'double-term') running.child.kill('SIGTERM')
    assert.deepEqual(await running.done, [mode === 'term' ? 0 : 143, null])
    await f.cleaned()
  })
}
