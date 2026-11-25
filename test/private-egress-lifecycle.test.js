import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const host = '127.0.0.1'
const childFixture = `
import { existsSync, renameSync, writeFileSync } from 'node:fs'
const report = process.env.CORDISS_FIXTURE_REPORT
const action = process.env.CORDISS_FIXTURE_ACTION
function write(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value), { mode: 0o600 })
  renameSync(path + '.tmp', path)
}
process.on('SIGTERM', () => {
  write(report + '.term', true)
  if (process.env.CORDISS_FIXTURE_SCENARIO !== 'stubborn') process.exit(0)
})
write(report, { pid: process.pid, argv: process.argv, env: process.env })
process.stdout.write('synthetic child started\\n')
setInterval(() => {
  if (existsSync(action)) {
    process.stderr.write('synthetic abnormal exit\\n')
    process.exit(19)
  }
}, 10)
`

const earlyGuardFixture = `
import { renameSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { startPrivateEgressGuard as start } from './private-egress-guard-original.mjs'
export async function startPrivateEgressGuard(options) {
  const guard = await start(options)
  const report = process.env.CORDISS_FIXTURE_EARLY
  writeFileSync(report + '.tmp', JSON.stringify({ port: Number(new URL(guard.url).port) }), { mode: 0o600 })
  renameSync(report + '.tmp', report)
  process.kill(process.pid, 'SIGTERM')
  // Keep startup paused while the operating-system signal reaches the launcher.
  await delay(80)
  return guard
}
`

function enforceDeadline(promise, ms) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Synthetic lifecycle phase timed out')), ms)
    promise.then(result => { clearTimeout(timeout); resolve(result) }, error => { clearTimeout(timeout); reject(error) })
  })
}

function killIfRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  try { process.kill(pid, 'SIGKILL') }
  catch (error) { if (error.code !== 'ESRCH') throw error }
}

async function waitForJson(file, launcher) {
  for (let attempt = 0; attempt < 250; attempt++) {
    try { return JSON.parse(await readFile(file, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!launcher || launcher.exitCode !== null || launcher.signalCode !== null) break
    await delay(20)
  }
  throw new Error('Synthetic launcher exited before reporting readiness')
}

async function makeFixture(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-private-egress-lifecycle-'))
  const scripts = join(root, 'scripts')
  const source = join(root, 'src')
  const privateTemp = join(root, 'runtime')
  const reportFile = join(root, 'child.json')
  const earlyFile = join(root, 'early.json')
  const abortChild = join(root, 'child-abort')
  let launcher, outcome, reportedChild
  t.after(async () => {
    if (launcher && launcher.exitCode === null && launcher.signalCode === null) killIfRunning(launcher.pid)
    if (!reportedChild) {
      try { reportedChild = JSON.parse(await readFile(reportFile, 'utf8')).pid }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    if (reportedChild && !outcome?.completed) killIfRunning(reportedChild)
    await rm(root, { recursive: true, force: true })
  })
  await Promise.all([scripts, source, privateTemp].map(path => mkdir(path, { mode: 0o700 })))
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  await writeFile(join(source, 'main.js'), childFixture)
  const launcherFile = join(scripts, 'start-private-egress.mjs')
  const guardFile = join(scripts, 'private-egress-guard.mjs')
  const actualGuard = new URL('../scripts/private-egress-guard.mjs', import.meta.url)
  await copyFile(new URL('../scripts/start-private-egress.mjs', import.meta.url), launcherFile)
  if (scenario === 'early') {
    await copyFile(actualGuard, join(scripts, 'private-egress-guard-original.mjs'))
    await writeFile(guardFile, earlyGuardFixture)
  } else {
    await copyFile(actualGuard, guardFile)
  }
  const username = 'g-' + randomBytes(12).toString('hex')
  const password = randomBytes(32).toString('base64url')
  const credentialFile = join(root, 'persistent.json')
  await writeFile(credentialFile, JSON.stringify({ username, password }), { mode: 0o600 })
  // Reserve the synthetic configured gateway port for this test. Lifecycle
  // assertions never use it as an outwards listener or perform an egress request.
  const reservation = createServer(socket => socket.destroy())
  reservation.listen(0, host)
  await once(reservation, 'listening')
  t.after(() => new Promise(resolve => reservation.close(resolve)))
  const gatewayPort = reservation.address().port
  const env = {
    TMPDIR: privateTemp,
    CORDISS_PROXY_ENGINE: process.execPath,
    CORDISS_PROXY_BIND_HOST: host, CORDISS_PROXY_BIND_PORT: String(gatewayPort),
    CORDISS_PROXY_GATEWAY_URL: `https://${host}:${gatewayPort}`,
    CORDISS_PROXY_SUBSCRIPTION_ORIGIN: 'http://127.0.0.1',
    CORDISS_INTERNAL_EGRESS_FILE: credentialFile,
    CORDISS_FIXTURE_REPORT: reportFile,
    CORDISS_FIXTURE_EARLY: earlyFile,
    CORDISS_FIXTURE_ACTION: abortChild,
    CORDISS_FIXTURE_SCENARIO: scenario,
  }
  launcher = spawn(process.execPath, [launcherFile], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  launcher.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  launcher.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const completion = once(launcher, 'close').then(([code, signal]) => {
    outcome = { code, signal, stdout, stderr, completed: true }
    return outcome
  })
  completion.catch(() => {})
  function assertRedacted(found) {
    const persistent = username + ':' + password
    for (const value of [username, password, persistent, Buffer.from(persistent).toString('base64'), credentialFile]) {
      assert.equal(found.includes(value), false, 'Persistent gateway material appeared outside the launcher')
    }
  }
  return {
    launcher, privateTemp, reportFile,
    ready: async () => {
      const child = await waitForJson(reportFile, launcher)
      reportedChild = child.pid
      assert.notEqual(child.pid, launcher.pid)
      assertRedacted(JSON.stringify([child.env, child.argv]))
      assert.equal(Object.hasOwn(child.env, 'CORDISS_INTERNAL_EGRESS_FILE'), false)
      assert.equal(child.env.NODE_USE_ENV_PROXY, '1')
      assert.equal(child.env.HTTP_PROXY, child.env.HTTPS_PROXY)
      const endpoint = new URL(child.env.HTTP_PROXY)
      assert.equal(endpoint.hostname, host)
      assert.notEqual(Number(endpoint.port), gatewayPort)
      assert.match(endpoint.username, /^internal-/)
      assert.match(endpoint.password, /^[A-Za-z0-9_-]{43}$/)
      const cert = child.env.CORDISS_PROXY_TLS_CERT_FILE
      const key = child.env.CORDISS_PROXY_TLS_KEY_FILE
      assert.equal(isAbsolute(cert), true)
      assert.equal(dirname(cert), dirname(key))
      assert(!relative(privateTemp, dirname(cert)).startsWith('..'))
      assert.equal((await stat(dirname(cert))).mode & 0o777, 0o700)
      for (const path of [cert, key]) assert.equal((await stat(path)).mode & 0o777, 0o600)
      return { port: Number(endpoint.port), directory: dirname(cert), pid: child.pid }
    },
    waitForEarly: () => waitForJson(earlyFile, launcher),
    crash: () => writeFile(abortChild, ''),
    async completed(ms = 4_000) {
      const result = await enforceDeadline(completion, ms)
      assertRedacted(result.stdout + '\n' + result.stderr)
      assert.deepEqual(await readdir(privateTemp), [], 'The ephemeral certificate directory survived launcher exit')
      return result
    },
  }
}

async function openGuardSocket(t, port) {
  const socket = connect({ host, port })
  const closed = new Promise(resolve => socket.once('close', resolve))
  socket.on('error', () => {})
  t.after(() => socket.destroy())
  await enforceDeadline(once(socket, 'connect'), 2_000)
  return { closed }
}

async function assertReleased(port) {
  const socket = connect({ host, port })
  try {
    await assert.rejects(enforceDeadline(once(socket, 'connect'), 2_000), { code: 'ECONNREFUSED' })
  } finally { socket.destroy() }
}

test('launcher cleans guard and certificates when terminated or when its child exits abnormally', { timeout: 20_000 }, async t => {
  for (const scenario of ['terminate', 'abnormal']) {
    await t.test(scenario, async t => {
      const fixture = await makeFixture(t, scenario)
      const app = await fixture.ready()
      const { closed } = await openGuardSocket(t, app.port)
      if (scenario === 'terminate') fixture.launcher.kill('SIGTERM')
      else await fixture.crash()
      const result = await fixture.completed()
      assert.equal(result.signal, null)
      assert.equal(result.code, scenario === 'terminate' ? 0 : 19)
      await enforceDeadline(closed, 2_000)
      await assertReleased(app.port)
      await assert.rejects(access(app.directory), { code: 'ENOENT' })
      assert.throws(() => process.kill(app.pid, 0), { code: 'ESRCH' })
    })
  }
})

test('launcher cleans certificates and guard when stopped before spawning the app', { timeout: 12_000 }, async t => {
  const fixture = await makeFixture(t, 'early')
  const { port } = await fixture.waitForEarly()
  const result = await fixture.completed()
  assert.equal(result.signal, null)
  assert.notEqual(result.code, 0)
  await assert.rejects(access(fixture.reportFile), { code: 'ENOENT' })
  await assertReleased(port)
})

for (const repeated of [false, true]) {
  const scenario = repeated ? 'a second SIGTERM' : 'the shutdown deadline'
  test(`launcher reaps its child and cleans the guard after ${scenario}`, { timeout: 18_000 }, async t => {
    const fixture = await makeFixture(t, 'stubborn')
    const app = await fixture.ready()
    const { closed } = await openGuardSocket(t, app.port)
    assert.equal(fixture.launcher.kill('SIGTERM'), true)
    assert.equal(await waitForJson(fixture.reportFile + '.term', fixture.launcher), true)
    if (repeated) assert.equal(fixture.launcher.kill('SIGTERM'), true)
    const result = await fixture.completed(repeated ? 4_000 : 12_000)
    assert.equal(result.signal, null)
    assert.notEqual(result.code, 0)
    assert.throws(() => process.kill(app.pid, 0), { code: 'ESRCH' })
    await enforceDeadline(closed, 2_000)
    await assertReleased(app.port)
    await assert.rejects(access(app.directory), { code: 'ENOENT' })
  })
}
