import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectManagedProcess, recordManagedProcess, recoverManagedProcess, releaseManagedProcess } from '../plugins/model-services/managed-proxy-process.js'

test('live or unverified process record blocks recovery without signalling PID', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-process-record-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = randomUUID(), binaryDigest = 'a'.repeat(64), pid = 987654
  await recordManagedProcess(directory, { id, pid, binaryDigest })
  assert.equal((await lstat(join(directory, '.proxy-process'))).mode & 0o777, 0o600)
  const status = await inspectManagedProcess(directory, () => false)
  assert.equal(status.pid, pid); assert.equal(status.gone, false)
  await assert.rejects(recoverManagedProcess(directory, () => false), /requires inspection/)
  await assert.rejects(releaseManagedProcess(directory, randomUUID()), /requires inspection/)
  assert.equal((await inspectManagedProcess(directory, () => false)).id, id)
  await recoverManagedProcess(directory, () => true)
  assert.equal(await inspectManagedProcess(directory, () => true), null)
})
