import assert from 'node:assert/strict'
import { promises as fsPromises } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { createStorageRuntime, prepareStorageDataDirectory } from '../src/runtime.js'

const alice = { kind: 'user', id: 'alice', permissions: ['storage:read', 'storage:write'] }
const scope = 'user:alice'
const rejected = operation => assert.rejects(operation, { code: 'unavailable' })

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-root-symlink-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('a trusted data root symlink is resolved once and does not follow a later retarget', async t => {
  const base = await fixture(t), first = join(base, 'first'), second = join(base, 'second'), alias = join(base, 'data')
  await mkdir(first, { mode: 0o700 }); await mkdir(second, { mode: 0o700 }); await symlink('first', alias)
  const runtime = await createStorageRuntime({ dataDirectory: alias })
  t.after(() => runtime.close())
  await assert.rejects(createStorageRuntime({ dataDirectory: first }), { code: 'unavailable' })
  await unlink(alias); await symlink('second', alias)
  await runtime.storage.mkdir(alice, scope, { name: 'saved to the original root' })
  assert.deepEqual((await runtime.storage.list(alice, scope)).map(item => item.name), ['saved to the original root'])
  assert.ok((await readdir(join(first, 'storage'))).includes('inventory.json'))
  assert.deepEqual(await readdir(second), [])
})

test('new, relative, and symlinked-parent roots retain normal creation semantics', async t => {
  const base = await fixture(t), parent = join(base, 'target'), alias = join(base, 'alias')
  await mkdir(parent, { mode: 0o700 }); await symlink(parent, alias)
  const path = relative(process.cwd(), join(alias, 'new-root'))
  const runtime = await createStorageRuntime({ dataDirectory: path })
  await runtime.close()
  const root = await realpath(join(parent, 'new-root'))
  assert.equal((await stat(root)).mode & 0o777, 0o700)
  assert.ok((await readdir(root)).includes('storage'))
  assert.ok((await readdir(root)).includes('tasks'))
})

test('a root link changed between opening and canonicalization fails closed', async t => {
  const base = await fixture(t), first = join(base, 'first'), second = join(base, 'second'), alias = join(base, 'data')
  await mkdir(first, { mode: 0o700 }); await mkdir(second, { mode: 0o700 }); await symlink(first, alias)
  const originalRealpath = fsPromises.realpath
  let changed = false
  t.mock.method(fsPromises, 'realpath', async (path, options) => {
    if (path === alias && !changed) { changed = true; await unlink(alias); await symlink(second, alias) }
    return originalRealpath(path, options)
  })
  syncBuiltinESMExports()
  try { await rejected(() => prepareStorageDataDirectory(alias)) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  assert.equal(changed, true)
  assert.deepEqual(await readdir(first), [])
  assert.deepEqual(await readdir(second), [])
})

test('a canonical root replaced by a symlink during verification fails closed', async t => {
  const base = await fixture(t), root = join(base, 'root'), moved = join(base, 'moved'), outside = join(base, 'outside')
  await mkdir(root, { mode: 0o700 }); await mkdir(outside, { mode: 0o700 })
  const canonical = await realpath(root), originalLstat = fsPromises.lstat
  let changed = false
  t.mock.method(fsPromises, 'lstat', async (path, options) => {
    if (path === canonical && !changed) { changed = true; await rename(root, moved); await symlink(outside, root) }
    return originalLstat(path, options)
  })
  syncBuiltinESMExports()
  try { await rejected(() => prepareStorageDataDirectory(root)) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  assert.equal(changed, true)
  assert.deepEqual(await readdir(outside), [])
})

test('a simulated different owner on the resolved root is rejected', async t => {
  if (typeof process.getuid !== 'function') return t.skip('POSIX owner checks are unavailable')
  const base = await fixture(t), root = join(base, 'root'), alias = join(base, 'data')
  await mkdir(root, { mode: 0o700 }); await symlink(root, alias)
  const canonical = await realpath(root), originalLstat = fsPromises.lstat
  let changed = false
  t.mock.method(fsPromises, 'lstat', async (path, options) => {
    const info = await originalLstat(path, options)
    if (path === canonical) { changed = true; info.uid = typeof info.uid === 'bigint' ? info.uid + 1n : info.uid + 1 }
    return info
  })
  syncBuiltinESMExports()
  try { await rejected(() => createStorageRuntime({ dataDirectory: alias })) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  assert.equal(changed, true)
  assert.deepEqual(await readdir(root), [])
})

test('broken links, file links, and non-private root targets are rejected', async t => {
  const base = await fixture(t), dangling = join(base, 'dangling'), file = join(base, 'file'), fileAlias = join(base, 'file-link')
  await symlink(join(base, 'missing'), dangling); await writeFile(file, 'fixture'); await symlink(file, fileAlias)
  await rejected(() => createStorageRuntime({ dataDirectory: dangling }))
  await rejected(() => createStorageRuntime({ dataDirectory: fileAlias }))
  assert.equal(await readFile(file, 'utf8'), 'fixture')
  const loose = join(base, 'loose'), looseAlias = join(base, 'loose-link')
  await mkdir(loose, { mode: 0o700 }); await chmod(loose, 0o755); await symlink(loose, looseAlias)
  await rejected(() => createStorageRuntime({ dataDirectory: looseAlias }))
  assert.deepEqual(await readdir(loose), [])
})

for (const name of ['storage', 'tasks', 'storage/blobs', 'storage/staging']) {
  test(`an internal ${name} symlink remains rejected`, async t => {
    const base = await fixture(t), root = join(base, 'data'), outside = join(base, 'outside'), alias = join(base, 'root-link')
    await mkdir(root, { mode: 0o700 }); await mkdir(outside, { mode: 0o700 }); await symlink(root, alias)
    if (name.startsWith('storage/')) await mkdir(join(root, 'storage'), { mode: 0o700 })
    await symlink(outside, join(root, name))
    await rejected(() => createStorageRuntime({ dataDirectory: alias }))
    assert.deepEqual(await readdir(outside), [])
  })
}

test('canonicalizing the configured root does not weaken internal hard-link checks', async t => {
  const base = await fixture(t), root = join(base, 'data'), alias = join(base, 'data-link')
  await mkdir(root, { mode: 0o700 }); await symlink(root, alias)
  let runtime = await createStorageRuntime({ dataDirectory: alias })
  const file = await runtime.storage.write(alice, scope, { name: 'synthetic', size: 3, body: Readable.from(Buffer.from('abc')) })
  await runtime.close()
  const [blob] = await readdir(join(root, 'storage', 'blobs'))
  const original = join(root, 'storage', 'blobs', blob), linked = join(base, 'linked-blob')
  await link(original, linked)
  await rejected(() => createStorageRuntime({ dataDirectory: alias }))
  assert.equal(await readFile(linked, 'utf8'), 'abc')
  await unlink(linked)
  runtime = await createStorageRuntime({ dataDirectory: alias })
  t.after(() => runtime.close())
  assert.equal(await text((await runtime.storage.read(alice, scope, file.id)).stream), 'abc')
})
