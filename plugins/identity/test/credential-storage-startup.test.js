import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../src/store.js'

test('identity startup rejects an incomplete credential backup and restores the original proxy pair', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-credential-startup-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'identity.sqlite')
  const sidecar = `${databasePath}.credential-key`
  let identity = openIdentityStore({ databasePath })
  t.after(() => identity.close())
  const owner = await identity.bootstrapAdministrator({ username: 'synthetic-owner', password: 'synthetic testing password' })
  const scope = identity.credentialCenter.forPlugin('proxy-services')
  const pair = scope.issueBatch(['proxy-subscription', 'proxy-connect'].map(type => ({
    type, subjectId: owner.id, name: 'Synthetic assignment', resourceId: 'fixture-resource',
  })))
  identity.close()

  const original = await readFile(sidecar)
  try {
    assert.equal((await stat(sidecar)).mode & 0o777, 0o600)
    await unlink(sidecar)
    assert.throws(() => openIdentityStore({ databasePath }), { code: 'credential_storage_unavailable' })
    await assert.rejects(stat(sidecar), { code: 'ENOENT' })
    const wrong = randomBytes(32)
    try {
      await writeFile(sidecar, wrong, { mode: 0o600 })
      assert.throws(() => openIdentityStore({ databasePath }), { code: 'credential_storage_unavailable' })
      assert.equal((await readFile(sidecar)).equals(wrong), true)
    } finally { wrong.fill(0) }
    await writeFile(sidecar, original, { mode: 0o600 })
  } finally { original.fill(0) }

  identity = openIdentityStore({ databasePath })
  const restored = identity.credentialCenter.forPlugin('proxy-services')
  for (const { credential, token } of pair) {
    assert.equal(restored.resolve(credential.type, token)?.id, credential.id)
    assert.equal(restored.reveal(credential.type, credential.id) === token, true)
  }
})
