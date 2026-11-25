import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { createModelCredentialAdapter } from '../plugins/model-services/model-credentials.js'
import { beginModelCredentialAudit } from '../plugins/model-services/model-credential-audit.js'

test('model adapter interoperates with the real central service in temporary state', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-model-central-'))
  const identity = openIdentityStore({ databasePath: join(directory, 'identity.sqlite') })
  t.after(async () => { identity.close(); await rm(directory, { recursive: true, force: true }) })
  const login = { username: 'model-synthetic', password: randomBytes(24).toString('base64url') }
  await identity.bootstrapAdministrator({ ...login, permissions: ['device:read', 'plugins:develop', 'identity:subjects:manage'] })
  const principal = (await identity.login(login)).principal
  const serviceSubject = await identity.createSubject(principal, { kind: 'service', username: 'synthetic-service', groupIds: [] })
  const service = identity.credentialCenter.forPlugin('model-services')
  const oldToken = 'cgk_' + 'z'.repeat(43)
  let root = { keys: [{ id: 'legacy-key', ownerId: principal.id, name: 'legacy', enabled: true,
    digest: createHash('sha256').update(oldToken).digest('hex'), models: null, quotaTokens: null,
    usedTokens: 5, reservedTokens: 2, createdAt: '2026-01-01T00:00:00.000Z' }],
    accounts: [{ userId: principal.id, enabled: true }] }
  const read = () => structuredClone(root)
  const update = fn => { const next = structuredClone(root), result = fn(next); root = next; return result }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  const adapter = createModelCredentialAdapter({ getCredentials: () => service, read, update, fail, isActiveUser: id => id === principal.id,
    sanitizeKey: key => ({ id: key.id, name: key.name, ownerId: key.ownerId, enabled: key.enabled }) })
  adapter.initialize()
  assert.equal(adapter.requireKey(read(), oldToken).id, 'legacy-key')
  assert.equal(read().keys[0].digest, undefined)
  assert.equal(service.get('model-api', 'legacy-key').subjectId, principal.id)
  const fresh = adapter.create({ name: 'fresh', ownerId: principal.id, quotaTokens: null, models: null }, { provisionAccount: () => true })
  assert.equal(adapter.requireKey(read(), fresh.token).id, fresh.key.id)
  const machine = adapter.create({ name: 'machine', ownerId: serviceSubject.id, quotaTokens: null, models: null },
    { provisionAccount(draft, subject) { draft.accounts.push({ userId: subject.id, enabled: true }); return true } })
  assert.equal(adapter.requireKey(read(), machine.token).id, machine.key.id)
  assert.equal(adapter.change(fresh.key.id, { name: 'renamed', ownerId: principal.id, quotaTokens: null, models: null, enabled: true }).name, 'renamed')
  const rotated = adapter.rotate(fresh.key.id, principal.id)
  assert.throws(() => adapter.requireKey(read(), fresh.token), { status: 401 })
  assert.equal(adapter.requireKey(read(), rotated.token).id, fresh.key.id)
  const finish = beginModelCredentialAudit({ getCredentials: () => service, credentialId: fresh.key.id, operation: 'model.serve' })
  finish(200)
  assert.equal(service.usage('model-api', fresh.key.id).summary.total, 1)
  adapter.revoke(fresh.key.id, principal.id)
  assert.throws(() => adapter.requireKey(read(), rotated.token), { status: 401 })
  assert.equal(adapter.getCredential(fresh.key.id, principal.id).revokedAt !== null, true)
})
