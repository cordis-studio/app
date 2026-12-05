import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createTransferCommitGuard } from '../src/routes.js'
import { createStorageService } from '../src/storage.js'

const permissions = ['storage:access', 'storage:read', 'storage:write', 'storage:delete']
const owner = { id: 'alice', kind: 'user', credential: { kind: 'api-key' }, permissions }
const scope = 'user:alice'

test('recoverable trash and restore recheck key permissions at publication', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-trash-key-'))
  const storage = await createStorageService({ directory })
  t.after(async () => { await storage.close(); await rm(directory, { recursive: true, force: true }) })
  const file = await storage.write(owner, scope, { name: 'fixture.txt', size: 5, body: Readable.from([Buffer.from('hello')]) })
  const options = removed => ({ refreshPrincipal: () => owner, withCurrentPrincipal: use => use({
    ...owner, permissions: permissions.filter(permission => permission !== removed),
  }) })
  await assert.rejects(storage.moveToTrash(owner, scope, file.id, options('storage:delete')), { code: 'forbidden' })
  await assert.rejects(storage.moveToTrash(owner, scope, file.id, options('storage:read')), { code: 'forbidden' })
  assert.equal(await text((await storage.read(owner, scope, file.id)).stream), 'hello')
  await storage.moveToTrash(owner, scope, file.id, { refreshPrincipal: () => owner, withCurrentPrincipal: use => use(owner) })
  await assert.rejects(storage.restoreTrash(owner, scope, file.id, options('storage:write')), { code: 'forbidden' })
  await assert.rejects(storage.restoreTrash(owner, scope, file.id, options('storage:read')), { code: 'forbidden' })
  assert.equal((await storage.listTrash(owner, scope))[0].id, file.id)
  await storage.restoreTrash(owner, scope, file.id, { refreshPrincipal: () => owner, withCurrentPrincipal: use => use(owner) })
  assert.equal(await text((await storage.read(owner, scope, file.id)).stream), 'hello')
})

test('a real revoked API key cannot commit a pending trash operation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-trash-key-identity-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  const storage = await createStorageService({ directory: join(directory, 'storage') })
  t.after(async () => { await storage.close(); identity.close(); await rm(directory, { recursive: true, force: true }) })
  const credentials = { username: 'fixture-owner', password: 'synthetic test password' }
  await identity.bootstrapAdministrator({ ...credentials, permissions })
  const session = await identity.login(credentials)
  const key = identity.createKey(session.principal, { name: 'fixture', permissions })
  const principal = identity.resolveApiKey(key.token)
  const namespace = 'user:' + principal.id
  const file = await storage.write(principal, namespace, { name: 'fixture.txt', size: 5, body: Readable.from([Buffer.from('hello')]) })
  let checks = 0
  const guard = createTransferCommitGuard({
    principal, credentialKind: 'api-key', signal: new AbortController().signal,
    reauthorize() {
      if (++checks === 2) identity.revokeKey(session.principal, { id: key.key.id })
      return true
    },
    verifyPrincipal: identity.refreshPrincipal,
    acquireLockedSession: identity.acquireLockedApiKey,
  })
  await assert.rejects(storage.moveToTrash(principal, namespace, file.id, guard), { code: 'unauthenticated' })
  assert.equal(await text((await storage.read(session.principal, namespace, file.id)).stream), 'hello')
  assert.deepEqual(await storage.listTrash(session.principal, namespace), [])
})
