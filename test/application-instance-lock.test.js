import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { startApplication } from '../src/application.js'
import { acquireDataDirectoryLock } from '@personal-platform/storage'

const applicationUrl = pathToFileURL(new URL('../src/application.js', import.meta.url).pathname).href

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-instance-lock-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function databases(directory) {
  const result = {}
  for (const name of ['identity', 'inbox', 'plugin-state']) {
    for (const file of await readdir(join(directory, name))) {
      if (!file.endsWith('.sqlite') && !file.endsWith('.sqlite-wal')) continue
      const path = join(directory, name, file)
      result[`${name}/${file}`] = {
        size: (await stat(path)).size,
        digest: createHash('sha256').update(await readFile(path)).digest('hex'),
      }
    }
  }
  return result
}

test('a held data-root lock rejects startup before any state directories are opened', async t => {
  const directory = await fixture(t)
  const lock = await acquireDataDirectoryLock(directory)
  t.after(() => lock.close())
  await assert.rejects(startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }), { code: 'unavailable' })
  const entries = await readdir(directory)
  for (const name of ['identity', 'inbox', 'plugin-state']) assert.equal(entries.includes(name), false)
})

test('a second application process fails before modifying any database and the lock releases on close', async t => {
  const directory = await fixture(t)
  const script = `import { startApplication } from ${JSON.stringify(applicationUrl)};
    let app = await startApplication({port: 0, dataDirectory: process.argv[1], pluginStore: []});
    console.log('ready');
    process.stdin.on('end', async () => { await app.close(); process.exit(0); }); process.stdin.resume();`
  const first = spawn(process.execPath, ['--input-type=module', '-e', script, directory], { stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => { if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL') })
  const [ready] = await once(first.stdout, 'data')
  assert.match(String(ready), /ready/)
  const before = await databases(directory)
  await assert.rejects(startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }), { code: 'unavailable' })
  assert.deepEqual(await databases(directory), before)
  first.stdin.end()
  assert.equal((await once(first, 'exit'))[0], 0)
  const restarted = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  await restarted.close()
})

test('failed startup closes the data-root lock after already opened services', async t => {
  const directory = await fixture(t)
  await mkdir(join(directory, 'identity'), { mode: 0o700 })
  const database = join(directory, 'identity', 'identity.sqlite')
  await writeFile(database, 'synthetic invalid database', { mode: 0o600 })
  await assert.rejects(startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }))
  assert.equal((await readdir(directory)).includes('plugin-state'), true)
  await rm(database)
  const app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  await app.close()
})

for (const subdirectory of ['storage', 'tasks']) {
  test(`a legacy ${subdirectory} lease stops startup before database opens or storage recovery`, async t => {
    const directory = await fixture(t)
    await mkdir(join(directory, 'storage'), { mode: 0o700 })
    if (subdirectory === 'tasks') await mkdir(join(directory, 'tasks'), { mode: 0o700 })
    const marker = join(directory, subdirectory, `writer-1-${randomUUID()}.lease`)
    await writeFile(marker, '', { mode: 0o600 })
    const inventory = join(directory, 'storage', 'inventory.json')
    await writeFile(inventory, 'synthetic unchanged inventory', { mode: 0o600 })
    await assert.rejects(startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }), { code: 'unavailable' })
    const entries = await readdir(directory)
    for (const name of ['identity', 'inbox', 'plugin-state']) assert.equal(entries.includes(name), false)
    assert.equal(await readFile(inventory, 'utf8'), 'synthetic unchanged inventory')
    assert.equal(await readFile(marker, 'utf8'), '')
  })
}

test('a cleanup error retains the root lock until the old process exits', { skip: process.getuid?.() === 0 }, async t => {
  const directory = await fixture(t)
  const script = `import { startApplication } from ${JSON.stringify(applicationUrl)};
    import { chmod } from 'node:fs/promises'; import { join } from 'node:path';
    let app = await startApplication({port: 0, dataDirectory: process.argv[1], pluginStore: []});
    await chmod(join(process.argv[1], 'storage'), 0o500);
    try { await app.close(); console.log('unexpected-success'); }
    catch { app = null; for (let i = 0; i < 8; i++) { global.gc(); await new Promise(resolve => setImmediate(resolve)); } console.log('cleanup-failed'); }
    process.stdin.resume();`
  const first = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', script, directory], { stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => { if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL') })
  const [message] = await once(first.stdout, 'data')
  assert.match(String(message), /cleanup-failed/)
  await assert.rejects(startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }), { code: 'unavailable' })
  first.kill('SIGKILL')
  assert.equal((await once(first, 'exit'))[1], 'SIGKILL')
  await chmod(join(directory, 'storage'), 0o700)
  const restarted = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  await restarted.close()
})
