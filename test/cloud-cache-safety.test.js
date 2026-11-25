import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openPluginState } from '../src/plugin-state.js'

async function worker(directory, ...options) {
  const child = fork(new URL('./fixtures/external-cache-worker.mjs', import.meta.url), [directory, ...options], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const ready = await new Promise((resolve, reject) => {
    child.once('error', reject); child.once('message', resolve); child.once('exit', code => reject(new Error(`worker_exited_${code}`)))
  })
  let seq = 0
  function send(command, value) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const onMessage = message => {
        if (message.seq !== id) return
        child.off('message', onMessage)
        message.error ? reject(new Error(message.error)) : resolve(message.value)
      }
      child.on('message', onMessage); child.send({ seq: id, command, value })
    })
  }
  return { child, ready, send, close: () => send('close') }
}

test('two actual processes fence older generations and cannot clean each other’s dirty marker', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-cache-safety-process-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = await worker(directory)
  t.after(() => first.child.connected && first.child.kill('SIGKILL'))
  assert.equal(first.ready.mayRestore, false)
  await first.send('save', { account: 'synthetic-old' })
  const second = await worker(directory)
  t.after(() => second.child.connected && second.child.kill('SIGKILL'))
  assert.equal(second.ready.mayRestore, false)
  assert.notDeepEqual(first.ready.epoch, second.ready.epoch)
  await assert.rejects(first.send('epoch'), /cache_instance_fenced/)
  assert.equal(await second.send('read'), null)
  await second.close()
  // The fenced first instance is unsafe; its own marker is left dirty on close.
  await first.close()
  const after = await worker(directory)
  t.after(() => after.child.connected && after.child.kill('SIGKILL'))
  assert.equal(after.ready.mayRestore, false)
  assert.equal(await after.send('read'), null)
  await after.close()
})

test('clean stop permits restored snapshots but SIGKILL forces online confirmation', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-cache-safety-crash-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const initial = await worker(directory)
  await initial.send('save', { account: 'synthetic-last' }); await initial.close()
  const clean = await worker(directory)
  assert.equal(clean.ready.mayRestore, true)
  assert.deepEqual(await clean.send('read'), { account: 'synthetic-last' })
  const stopped = once(clean.child, 'exit'); clean.child.kill('SIGKILL'); await stopped
  const restarted = await worker(directory)
  assert.equal(restarted.ready.mayRestore, false)
  assert.equal(await restarted.send('read'), null)
  await restarted.send('save', { account: 'new-online-confirmation' })
  await restarted.close()
  const offlineAgain = await worker(directory)
  assert.equal(offlineAgain.ready.mayRestore, false)
  assert.equal(await offlineAgain.send('read'), null)
  await offlineAgain.close()
})

test('failed revocation write leaves dirty marker and blocks restored data after restart', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-cache-safety-fault-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = await worker(directory)
  await first.send('save', { account: 'synthetic-secret' })
  await first.send('fail-writes')
  await assert.rejects(first.send('invalidate'), /injected_write_failure/)
  await assert.rejects(first.send('epoch'), /cache_instance_fenced/)
  await first.close()
  const restarted = await worker(directory)
  assert.equal(restarted.ready.mayRestore, false)
  assert.equal(await restarted.send('read'), null)
  await restarted.close()
})

test('read failure and failure to register startup both fail closed', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-cache-safety-read-fault-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await assert.rejects(worker(directory, 'fail-start'), /worker_exited_/)
  const first = await worker(directory)
  await first.send('save', { account: 'before-read-error' }); await first.send('fail-reads')
  await assert.rejects(first.send('epoch'), /injected_read_failure/)
  await first.close()
  const restarted = await worker(directory)
  assert.equal(restarted.ready.mayRestore, false); assert.equal(await restarted.send('read'), null)
  await restarted.close()
})

test('unverified process markers stay bounded without permitting offline restoration', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-cache-safety-bounded-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = await openPluginState(directory), state = db.forPlugin('external-storage')
  state.update(root => {
    root.externalCacheInitialized = true
    root.externalCacheSafety = { version: 1, generation: 'synthetic-generation', sources: {},
      active: Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`unknown-${i}`, true])) }
  })
  const next = await worker(directory)
  assert.equal(next.ready.mayRestore, false)
  await next.close()
  const journal = state.read().externalCacheSafety
  assert.deepEqual(journal.active, { unverified: true })
  db.close()
})
