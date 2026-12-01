import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { openLocalPhotoBridgeServer } from '../src/drivers/local-photo-bridge-server.js'
import { createLocalPhotoBridge } from '../src/drivers/local-photo-bridge.js'

test('local photo bridge confines, pages, reads, and stages authorized shared writes', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'cordiss-local-photo-'))
  const root = join(temp, 'root'), outside = join(temp, 'outside'), socketPath = join(temp, 'bridge.sock')
  await mkdir(root); await mkdir(outside)
  for (let index = 0; index < 505; index++) await writeFile(join(root, `photo-${index}.jpg`), `image-content-${index}`)
  await writeFile(join(outside, 'secret.jpg'), 'not within the album')
  await symlink(outside, join(root, 'escape'))
  const server = await openLocalPhotoBridgeServer({ socketPath, locations: [{ id: 'album', root }] })
  const bridge = createLocalPhotoBridge(socketPath), signal = new AbortController().signal
  try {
    const first = await bridge.photoList('album', [], 0, signal)
    const second = await bridge.photoList('album', [], Number(first.nextCursor), signal)
    assert.equal(first.entries.length, 500)
    assert.equal(first.directoryVersion, second.directoryVersion)
    assert.equal(second.nextCursor, null)
    assert.equal(first.entries.length + second.entries.length, 505)
    assert.equal([...first.entries, ...second.entries].some(entry => entry.name === 'escape'), false)
    await assert.rejects(bridge.photoInfo('album', ['escape', 'secret.jpg'], signal))
    const info = await bridge.photoInfo('album', ['photo-0.jpg'], signal)
    assert.equal((await bridge.photoRead('album', ['photo-0.jpg'], info.fingerprint, 6, 7, signal)).toString(), 'content')
    await writeFile(join(root, 'photo-0.jpg'), 'changed')
    await assert.rejects(bridge.photoRead('album', ['photo-0.jpg'], info.fingerprint, 0, 1, signal), { code: 'conflict' })
    const denied = await bridge.stageUpload('album', [], 'denied.jpg', { size: 4, body: Readable.from(['nope']), signal })
    await assert.rejects(denied.commit(async () => false), { code: 'forbidden' })
    assert.equal((await readdir(root)).includes('denied.jpg'), false)
    const raced = await bridge.stageUpload('album', [], 'cancelled.jpg', { size: 4, body: Readable.from(['nope']), signal })
    const gate = Promise.withResolvers()
    const publishing = raced.commit(async () => { await gate.promise; return true })
    await raced.abort(); gate.resolve()
    await assert.rejects(publishing, { code: 'aborted' })
    assert.equal((await readdir(root)).includes('cancelled.jpg'), false)
    const allowed = await bridge.stageUpload('album', [], 'new.jpg', { size: 4, body: Readable.from(['okay']), signal })
    await allowed.commit(async () => true)
    assert.equal(await readFile(join(root, 'new.jpg'), 'utf8'), 'okay')
    assert.equal((await stat(join(root, 'new.jpg'))).mode & 0o777, 0o660)
    await bridge.mkdir('album', [], 'new-dir', signal)
    assert.equal((await stat(join(root, 'new-dir'))).mode & 0o777, 0o770)
    await bridge.move('album', ['new.jpg'], ['new-dir'], 'renamed.jpg', signal)
    const transfer = await bridge.openDownload('album', ['new-dir', 'renamed.jpg'], { signal })
    const chunks = []; for await (const part of transfer.stream) chunks.push(part)
    await transfer.completed
    assert.equal(Buffer.concat(chunks).toString(), 'okay')
    await bridge.remove('album', ['new-dir', 'renamed.jpg'], signal)
    await bridge.remove('album', ['new-dir'], signal)
  } finally { await server.close(); await rm(temp, { recursive: true, force: true }) }
})
