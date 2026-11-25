import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { archiveLegacyWriterLeases, openStoreDirectory } from '../src/disk.js'
import { acquireStorageRuntimeLocks, createStorageRuntime } from '../src/runtime.js'

const moduleUrl = pathToFileURL(fileURLToPath(new URL('../src/disk.js', import.meta.url))).href

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-writer-lease-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function child(root, hold = false) {
  const script = `import { openStoreDirectory } from ${JSON.stringify(moduleUrl)};
    try { const lease = await openStoreDirectory(process.argv[1]);
      if (${hold}) { console.log('ready'); process.stdin.resume(); }
      else { await lease.close(); process.exitCode = 0; }
    } catch { process.exitCode = 23; }`
  return spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: ['pipe', 'pipe', 'ignore'] })
}

async function childCode(root) {
  const process = child(root)
  const [code] = await once(process, 'exit')
  return code
}

test('the kernel lock excludes other processes and survives opening and closing another fd', async t => {
  const root = await directory(t)
  const lease = await openStoreDirectory(root)
  t.after(() => lease.close())
  await assert.rejects(openStoreDirectory(root), { code: 'unavailable' })
  const duplicate = await open(join(root, '.cordiss-writer.lock'), 'r')
  await duplicate.close()
  assert.equal(await childCode(root), 23)
  await lease.close()
  assert.equal(await childCode(root), 0)
  assert.equal((await stat(join(root, '.cordiss-writer.lock'))).isFile(), true)
})

test('lost JavaScript lease references and forced garbage collection do not release an active lock', async t => {
  const root = await directory(t)
  const script = `import { openStoreDirectory } from ${JSON.stringify(moduleUrl)};
    await openStoreDirectory(process.argv[1]);
    for (let i = 0; i < 8; i++) { global.gc(); await new Promise(resolve => setImmediate(resolve)); }
    console.log('ready'); process.stdin.resume();`
  const holder = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', script, root], { stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL') })
  const [ready] = await once(holder.stdout, 'data')
  assert.match(String(ready), /ready/)
  assert.equal(await childCode(root), 23)
  holder.kill('SIGKILL')
  assert.equal((await once(holder, 'exit'))[1], 'SIGKILL')
  assert.equal(await childCode(root), 0)
})

test('the preacquired handle cannot release child locks after ownership transfers to the runtime', async t => {
  const root = await directory(t)
  const locks = await acquireStorageRuntimeLocks(root)
  const runtime = await createStorageRuntime({ dataDirectory: root, preacquiredLocks: locks })
  t.after(() => runtime.close())
  await assert.rejects(locks.close(), { code: 'unavailable' })
  await assert.rejects(createStorageRuntime({ dataDirectory: root }), { code: 'unavailable' })
  await runtime.close()
  const reopened = await createStorageRuntime({ dataDirectory: root })
  await reopened.close()
})

test('a failed runtime close cannot be bypassed by closing the old preacquired handle', async t => {
  const root = await directory(t)
  const locks = await acquireStorageRuntimeLocks(root)
  const runtime = await createStorageRuntime({ dataDirectory: root, preacquiredLocks: locks })
  const realTaskClose = runtime.tasks.close.bind(runtime.tasks)
  runtime.tasks.close = async () => { throw new Error('synthetic cleanup failure') }
  t.after(() => realTaskClose())
  await assert.rejects(runtime.close(), /synthetic cleanup failure/)
  await assert.rejects(locks.close(), { code: 'unavailable' })
  assert.equal(await childCode(join(root, 'tasks')), 23)
  await realTaskClose()
})

test('SIGKILL releases the kernel lock and a new writer safely clears the v2 marker', async t => {
  const root = await directory(t)
  const writer = child(root, true)
  t.after(() => { if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL') })
  const [ready] = await once(writer.stdout, 'data')
  assert.match(String(ready), /ready/)
  assert.equal(await childCode(root), 23)
  writer.kill('SIGKILL')
  const [, signal] = await once(writer, 'exit')
  assert.equal(signal, 'SIGKILL')
  assert.equal((await readdir(root)).filter(name => name.endsWith('.lease')).length, 1)
  const lease = await openStoreDirectory(root)
  assert.equal((await readdir(root)).filter(name => name.endsWith('.lease')).length, 1)
  await lease.close()
  assert.equal((await readdir(root)).some(name => name.endsWith('.lease')), false)
})

test('legacy markers fail closed until an explicit offline assertion archives them', async t => {
  const root = await directory(t)
  const legacy = `writer-1-${randomUUID()}.lease`
  await writeFile(join(root, legacy), '', { mode: 0o600, flag: 'wx' })
  await assert.rejects(openStoreDirectory(root), { code: 'unavailable' })
  await assert.rejects(archiveLegacyWriterLeases(root), { code: 'invalid_input' })
  assert.equal(await readFile(join(root, legacy), 'utf8'), '')
  const result = await archiveLegacyWriterLeases(root, { allOldWritersStopped: true })
  assert.equal(result.archived, 1)
  assert.equal((await readdir(join(root, '.cordiss-legacy-writer-leases'))).length, 1)
  const lease = await openStoreDirectory(root)
  await lease.close()
})

test('malformed legacy markers remain in place even during offline migration', async t => {
  const root = await directory(t)
  const legacy = `writer-1-${randomUUID()}.lease`
  await writeFile(join(root, legacy), 'unexpected synthetic data', { mode: 0o600, flag: 'wx' })
  await assert.rejects(archiveLegacyWriterLeases(root, { allOldWritersStopped: true }), { code: 'unavailable' })
  assert.equal(await readFile(join(root, legacy), 'utf8'), 'unexpected synthetic data')
})

test('unknown writer marker filenames block startup and are never archived automatically', async t => {
  const root = await directory(t)
  const name = 'writer-invalid.lease'
  await writeFile(join(root, name), '', { mode: 0o600, flag: 'wx' })
  await assert.rejects(openStoreDirectory(root), { code: 'unavailable' })
  await assert.rejects(archiveLegacyWriterLeases(root, { allOldWritersStopped: true }), { code: 'unavailable' })
  assert.equal(await readFile(join(root, name), 'utf8'), '')
})

test('a replaced lock inode causes a second writer to fail closed while the old marker remains', async t => {
  const root = await directory(t)
  const lease = await openStoreDirectory(root)
  t.after(() => lease.close())
  await rename(join(root, '.cordiss-writer.lock'), join(root, '.original-lock'))
  await writeFile(join(root, '.cordiss-writer.lock'), '', { mode: 0o600, flag: 'wx' })
  assert.equal(await childCode(root), 23)
  assert.equal((await readdir(root)).filter(name => name.endsWith('.lease')).length, 1)
  await lease.close()
})

test('a copied v2 marker with a different inode requires explicit offline archive', async t => {
  const source = await directory(t)
  const target = await directory(t)
  const lease = await openStoreDirectory(source)
  const [marker] = (await readdir(source)).filter(name => name.endsWith('.lease'))
  const contents = await readFile(join(source, marker), 'utf8')
  await lease.close()
  await writeFile(join(target, marker), contents, { mode: 0o600, flag: 'wx' })
  await assert.rejects(openStoreDirectory(target), { code: 'unavailable' })
  assert.equal(await readFile(join(target, marker), 'utf8'), contents)
  assert.equal((await archiveLegacyWriterLeases(target, { allOldWritersStopped: true })).archived, 1)
  const reopened = await openStoreDirectory(target)
  await reopened.close()
})

test('the persistent lock refuses symlinks and multiply linked files', async t => {
  const root = await directory(t)
  const target = join(root, 'synthetic-target')
  await writeFile(target, 'keep', { mode: 0o600 })
  await symlink(target, join(root, '.cordiss-writer.lock'))
  await assert.rejects(openStoreDirectory(root), { code: 'unavailable' })
  assert.equal(await readFile(target, 'utf8'), 'keep')
  await rm(join(root, '.cordiss-writer.lock'))
  await link(target, join(root, '.cordiss-writer.lock'))
  await assert.rejects(openStoreDirectory(root), { code: 'unavailable' })
  assert.equal(await readFile(target, 'utf8'), 'keep')
})
