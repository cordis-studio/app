import assert from 'node:assert/strict'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HOST_FILE_TRANSFER_LIMIT, openHostDirectories } from '../src/drivers/host-directory.js'

const supported = ['darwin', 'linux'].includes(process.platform)
const allEntryOperations = { download: true, rename: true, delete: true }
const noEntryOperations = { download: false, rename: false, delete: false }

async function fixture(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'cordiss-directory-driver-'))
  let directories
  t.after(async () => {
    try { await directories?.close() } finally { await rm(scratch, { recursive: true, force: true }) }
  })
  const root = join(scratch, 'root')
  const outside = join(scratch, 'outside')
  await mkdir(root)
  await mkdir(outside)
  directories = await openHostDirectories([{ id: 'fixture', root }])
  return { root, outside, directories }
}

test('native file capabilities follow actual access and guarded mutations do not overwrite', { skip: !supported }, async t => {
  const { root, directories } = await fixture(t)
  const bytes = Buffer.from([0, 10, 120, 255])
  await directories.mkdir('fixture', [], '新建')
  await directories.upload('fixture', ['新建'], '文件\t1.bin', bytes)
  const description = await directories.inspect('fixture', ['新建'])
  assert.deepEqual(description.capabilities, { mkdir: true, upload: true })
  assert.equal(description.entries[0].name, '文件\t1.bin')
  assert.deepEqual(description.entries[0].capabilities, allEntryOperations)
  assert.deepEqual(await directories.download('fixture', ['新建', '文件\t1.bin']), bytes)

  await directories.upload('fixture', [], '存在.bin', Buffer.from('keep'))
  await assert.rejects(directories.upload('fixture', [], '存在.bin', bytes), { code: 'conflict' })
  await assert.rejects(directories.move('fixture', ['新建', '文件\t1.bin'], [], '存在.bin'), { code: 'conflict' })
  await assert.rejects(directories.remove('fixture', ['新建']), { code: 'conflict' })
  assert.equal(await readFile(join(root, '存在.bin'), 'utf8'), 'keep')
  assert.deepEqual((await readdir(root)).sort(), ['存在.bin', '新建'])
  assert.deepEqual(await readdir(join(root, '新建')), ['文件\t1.bin'])

  await directories.move('fixture', ['新建', '文件\t1.bin'], [], '移动.bin')
  assert.deepEqual(await readFile(join(root, '移动.bin')), bytes)
  await directories.remove('fixture', ['新建'])
  await directories.remove('fixture', ['移动.bin'])
  assert.deepEqual(await readdir(root), ['存在.bin'])
})

test('native file operations stay beneath the chosen root without following links', { skip: !supported }, async t => {
  const { root, outside, directories } = await fixture(t)
  const outsideFile = join(outside, 'secret')
  await writeFile(outsideFile, 'outside fixture')
  await symlink(outside, join(root, 'redirect'))
  await symlink(outsideFile, join(root, 'pointer'))
  await link(outsideFile, join(root, 'additional-link'))
  await mkdir(join(root, 'restricted'))
  await writeFile(join(root, 'restricted', 'readable'), 'read only')

  const { entries } = await directories.inspect('fixture', [])
  assert.deepEqual(entries.map(row => row.name).sort(), ['additional-link', 'restricted'])
  assert.deepEqual(entries.find(row => row.name === 'additional-link').capabilities, noEntryOperations)
  await assert.rejects(directories.download('fixture', ['additional-link']), { code: 'forbidden' })
  await assert.rejects(directories.download('fixture', ['pointer']), { code: 'not_found' })
  await assert.rejects(directories.upload('fixture', ['redirect'], 'secret', Buffer.from('bad')), { code: 'not_found' })
  await assert.rejects(directories.mkdir('fixture', ['..'], 'bad'), { code: 'invalid_input' })
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside fixture')

  if (process.geteuid() !== 0) {
    await chmod(join(root, 'restricted'), 0o500)
    try {
      const restricted = await directories.inspect('fixture', ['restricted'])
      assert.deepEqual(restricted.capabilities, { mkdir: false, upload: false })
      assert.deepEqual(restricted.entries[0].capabilities, { ...noEntryOperations, download: true })
      await assert.rejects(directories.mkdir('fixture', ['restricted'], 'blocked'), { code: 'forbidden' })
    } finally {
      await chmod(join(root, 'restricted'), 0o700)
    }
  }

  await writeFile(join(root, 'large'), '')
  await truncate(join(root, 'large'), HOST_FILE_TRANSFER_LIMIT + 1)
  await assert.rejects(directories.download('fixture', ['large']), { code: 'too_large' })
  await assert.rejects(directories.upload('fixture', [], 'too-large', Buffer.alloc(HOST_FILE_TRANSFER_LIMIT + 1)), {
    code: 'too_large',
  })
  await assert.rejects(directories.upload('fixture', [], 'cancelled', Buffer.from('test'), AbortSignal.abort()), {
    code: 'unavailable',
  })
  assert.equal((await readdir(root)).some(name => name.startsWith('.cordiss-upload-') || name === 'too-large' || name === 'cancelled'), false)
})
