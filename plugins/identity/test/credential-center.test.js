import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createCredentialCenter, credentialCenterSchema } from '../src/credential-center.js'

const modelType = 'model-api'
const connectType = 'proxy-connect'
const subscriptionType = 'proxy-subscription'
const platformType = 'platform-api'
const subjectId = 'fixture-user'
const resourceId = 'fixture-resource'
const input = (type, id, fields = {}) => ({ type, id, subjectId, resourceId, name: id, ...fields })

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cordiss-credentials-'))
  const databasePath = join(directory, 'sandbox.sqlite')
  const accounts = new Map([[subjectId, { id: subjectId, kind: 'user',
    permissions: ['device:read', 'model:invoke', 'storage:read'], groupIds: ['group-1'] }]])
  const groups = new Map([['group-1', { id: 'group-1', name: 'Family' }]])
  const databases = new Set()
  const open = (initialize = false) => {
    const db = new DatabaseSync(databasePath)
    try {
      db.exec('PRAGMA foreign_keys = ON')
      if (initialize) db.exec(credentialCenterSchema)
      const hub = createCredentialCenter({ db, databasePath, subject: id => accounts.get(id), group: id => groups.get(id) })
      databases.add(db)
      const close = () => { if (databases.delete(db)) db.close() }
      return { db, hub, close, model: hub.forPlugin('model-services'), proxy: hub.forPlugin('proxy-services'), identity: hub.forPlugin('identity') }
    } catch (error) {
      db.close()
      throw error
    }
  }
  t.after(() => {
    for (const db of databases) db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { ...open(true), open, accounts, groups, databasePath }
}

test('plugin audience and resource binding survive fresh SQLite reads and changes to the owner', t => {
  const { model, proxy, open, hub, accounts, groups } = fixture(t)
  const issued = model.issue(input(modelType, 'access-1', { permissions: ['model:invoke'] }))
  assert.match(issued.token, /^cgk_[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(model.get(modelType, 'access-1'), issued.credential)
  assert.deepEqual(model.resolve(modelType, issued.token)?.subject.groupIds, ['group-1'])
  assert.deepEqual(model.resolve(modelType, issued.token)?.permissions, ['model:invoke'])
  assert.equal(model.resolve(modelType, issued.token, { resourceId: 'other' }), null)
  assert.equal(model.resolve(modelType, issued.token, { id: 'other' }), null)
  assert.equal(proxy.resolve(connectType, issued.token), null)
  assert.equal(model.reveal(modelType, 'access-1'), null)
  assert.throws(() => proxy.get(modelType, 'access-1'), { code: 'credential_type_forbidden', status: 403 })
  assert.throws(() => hub.forPlugin('unrelated'), { code: 'credential_provider_forbidden', status: 403 })
  assert.deepEqual(model.group('group-1'), { id: 'group-1', name: 'Family' })
  groups.get('group-1').disabled = true
  assert.equal(model.group('group-1'), null)

  const second = open()
  accounts.get(subjectId).groupIds = []
  assert.deepEqual(second.model.resolve(modelType, issued.token)?.subject.groupIds, [])
  assert.equal(second.model.rename(modelType, 'access-1', 'Renamed').name, 'Renamed')
  const disabled = second.model.setDisabled(modelType, 'access-1', true)
  assert.equal(disabled.generation, issued.credential.generation + 1)
  assert.equal(model.resolve(modelType, issued.token), null)
  const enabled = model.setDisabled(modelType, 'access-1', false)
  assert.equal(enabled.generation, disabled.generation + 1)
  assert.ok(second.model.resolve(modelType, issued.token))
  accounts.get(subjectId).disabled = true
  assert.equal(model.resolve(modelType, issued.token), null)
  assert.throws(() => model.issue(input(modelType, 'access-2')), { code: 'credential_subject_unavailable', status: 403 })
})

test('legacy adoption keeps its original binding and cannot overwrite rotation or revive revocation', t => {
  const { model } = fixture(t)
  const token = 'cgk_' + 'A'.repeat(43)
  const digest = createHash('sha256').update(token).digest('hex')
  const legacy = input(modelType, 'old', { subjectId: null, digest, createdAt: '2026-01-01T00:00:00Z' })
  const [adopted] = model.adoptLegacy([legacy])
  assert.equal(adopted.createdAt, Date.UTC(2026, 0, 1))
  assert.equal(model.resolve(modelType, token)?.subject, null)
  const rotated = model.rotate(modelType, 'old')
  assert.equal(model.resolve(modelType, token), null)
  assert.ok(model.resolve(modelType, rotated.token))
  assert.deepEqual(model.adoptLegacy([legacy]), [rotated.credential])
  const [revoked] = model.revokeBatch([{ type: modelType, id: 'old' }])
  assert.ok(revoked.revokedAt)
  assert.deepEqual(model.adoptLegacy([legacy]), [revoked])
  assert.equal(model.resolve(modelType, rotated.token), null)
  assert.throws(() => model.setDisabled(modelType, 'old', false), { code: 'credential_revoked', status: 409 })
  assert.throws(() => model.issue(input(modelType, 'new-unbound', { subjectId: null })), { code: 'invalid_credential_input' })

  const added = input(modelType, 'rollback', { digest: '0'.repeat(64) })
  assert.throws(() => model.adoptLegacy([added, { ...legacy, resourceId: 'other' }]), {
    code: 'credential_adoption_conflict', status: 409,
  })
  assert.equal(model.get(modelType, 'rollback'), null)
  assert.throws(() => model.adoptLegacy([{ ...legacy, digest: '1'.repeat(64) }]), { code: 'credential_adoption_conflict' })
  assert.throws(() => model.adoptLegacy([{ ...legacy, subjectId }]), { code: 'credential_adoption_conflict' })
  assert.throws(() => model.adoptLegacy([{ ...legacy, id: 'different-key' }]), { code: 'credential_already_exists' })
  model.issue(input(modelType, 'new'))
  assert.throws(() => model.adoptLegacy([{ ...legacy, id: 'new', subjectId }]), { code: 'credential_adoption_conflict' })
})

test('platform credentials share the SQLite authority and narrow inside an enclosing identity transaction', t => {
  const { db, identity, model, databasePath } = fixture(t)
  assert.equal(identity.version, 1)
  assert.equal(model.version, 1)
  assert.equal(model.resolveDigest, undefined)
  assert.equal(model.narrow, undefined)
  assert.throws(() => identity.issue(input(platformType, 'wider', { permissions: ['storage:write'] })), {
    code: 'scope_exceeds_authority', status: 403,
  })
  const issued = identity.issue(input(platformType, 'platform-key', { permissions: ['storage:read', 'device:read'] }))
  model.issue(input(modelType, 'model-key'))
  assert.equal(existsSync(databasePath + '.credential-key'), false)
  assert.match(issued.token, /^ckey_[A-Za-z0-9_-]{43}$/)
  const digest = createHash('sha256').update(issued.token).digest('hex')
  assert.equal(identity.resolveDigest(platformType, digest, { id: 'platform-key' }).id, 'platform-key')
  assert.equal(identity.resolveDigest(platformType, digest, { resourceId: 'another-resource' }), null)
  assert.equal(model.resolve(modelType, issued.token), null)

  db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => identity.narrow(platformType, 'platform-key', ['storage:write']), { code: 'scope_exceeds_authority' })
    const narrowed = identity.narrow(platformType, 'platform-key', ['storage:read'])
    assert.equal(narrowed.generation, 2)
    assert.deepEqual(identity.narrow(platformType, 'platform-key', ['storage:read']), narrowed)
    assert.deepEqual(identity.resolveDigest(platformType, digest).permissions, ['storage:read'])
  } finally {
    db.exec('ROLLBACK')
  }
  assert.deepEqual(identity.resolveDigest(platformType, digest).permissions, ['device:read', 'storage:read'])
  const rotated = identity.rotate(platformType, 'platform-key', { permissions: ['device:read'] })
  assert.equal(identity.resolveDigest(platformType, digest), null)
  assert.deepEqual(identity.resolve(platformType, rotated.token).permissions, ['device:read'])
  assert.equal(rotated.credential.generation, 2)
  assert.equal(identity.reveal(platformType, 'platform-key'), null)

  const legacyToken = 'ckey_' + 'A'.repeat(43)
  const legacyDigest = createHash('sha256').update(legacyToken).digest('hex')
  identity.adoptLegacy([input(platformType, 'legacy-platform-key', { digest: legacyDigest, permissions: ['legacy:capability'] })])
  assert.equal(identity.get(platformType, 'legacy-platform-key').permissions[0], 'legacy:capability')
  assert.equal(identity.resolve(platformType, legacyToken).subject.id, subjectId)
  assert.throws(() => identity.adoptLegacy([input(platformType, 'unbound', { subjectId: null, digest: '0'.repeat(64) })]),
    { code: 'invalid_credential_input' })
})

test('proxy material is encrypted, separately scoped, paired atomically, and recoverable after reopen', t => {
  const { proxy, open, databasePath, db } = fixture(t)
  const refs = [{ type: connectType, id: 'grant-connect' }, { type: subscriptionType, id: 'grant-download' }]
  const [connect, download] = proxy.issueBatch(refs.map(({ type, id }) => input(type, id)))
  assert.match(connect.token, /^[A-Za-z0-9_-]{43}$/)
  assert.match(download.token, /^p-[A-Za-z0-9_-]{43}$/)
  const second = open()
  const keyPath = databasePath + '.credential-key'
  assert.equal(statSync(keyPath).mode & 0o777, 0o600)
  assert.equal(statSync(keyPath).size, 32)
  assert.ok(second.proxy.reveal(connectType, 'grant-connect') === connect.token)
  assert.ok(second.proxy.reveal(subscriptionType, 'grant-download') === download.token)
  assert.equal(second.proxy.resolve(connectType, download.token), null)
  assert.equal(second.proxy.resolve(subscriptionType, connect.token), null)
  const stored = readFileSync(databasePath)
  assert.equal(stored.includes(connect.token) || stored.includes(download.token), false)

  assert.throws(() => proxy.rotateBatch([refs[0], { ...refs[1], id: 'missing' }]), { code: 'credential_not_found', status: 404 })
  assert.ok(proxy.resolve(connectType, connect.token))
  const rotated = proxy.rotateBatch(refs)
  assert.ok(rotated.every(item => item.credential.generation === 2))
  assert.equal(second.proxy.resolve(connectType, connect.token), null)
  assert.equal(second.proxy.resolve(subscriptionType, download.token), null)
  second.proxy.revokeBatch(refs)
  assert.equal(second.proxy.reveal(connectType, 'grant-connect'), null)
  assert.equal(second.proxy.reveal(subscriptionType, 'grant-download'), null)
  assert.ok(db.prepare('SELECT material FROM plugin_credentials').all().every(row => row.material === null))
})

test('the sidecar binding commits with the first encrypted material and rolls back with a failed batch', t => {
  const { db, proxy } = fixture(t)
  const bindingCount = db.prepare('SELECT count(*) AS count FROM plugin_credential_material_key')
  assert.equal(bindingCount.get().count, 0)
  assert.throws(() => proxy.issueBatch([input(connectType, 'key-1'), input(subscriptionType, 'bad key')]), {
    code: 'invalid_credential_input', status: 400,
  })
  assert.equal(bindingCount.get().count, 0)
  assert.equal(proxy.get(connectType, 'key-1'), null)
  proxy.issue(input(connectType, 'key-1'))
  assert.equal(bindingCount.get().count, 1)
})

test('a missing or replaced bound sidecar fails closed until the matching copy is restored', t => {
  const { db, proxy, databasePath, open } = fixture(t)
  const [connect, download] = proxy.issueBatch([input(connectType, 'connect-1'), input(subscriptionType, 'download-1')])
  const keyPath = databasePath + '.credential-key'
  const originalKey = readFileSync(keyPath)
  const replacementKey = randomBytes(32)
  t.after(() => { originalKey.fill(0); replacementKey.fill(0) })
  const unavailable = { code: 'credential_storage_unavailable', status: 503 }

  function checkUnavailable() {
    assert.throws(() => open(), unavailable)
    assert.throws(() => proxy.resolve(connectType, connect.token), unavailable)
    assert.throws(() => proxy.resolve(subscriptionType, download.token), unavailable)
    assert.throws(() => proxy.reveal(connectType, 'connect-1'), unavailable)
    assert.throws(() => proxy.reveal(subscriptionType, 'download-1'), unavailable)
    assert.throws(() => proxy.issue(input(connectType, 'connect-2')), unavailable)
    assert.throws(() => proxy.rotate(subscriptionType, 'download-1'), unavailable)
    assert.equal(proxy.get(connectType, 'connect-2'), null)
    assert.equal(proxy.get(subscriptionType, 'download-1').generation, 1)
    assert.equal(db.prepare('SELECT count(*) AS count FROM plugin_credential_material_key').get().count, 1)
  }

  unlinkSync(keyPath)
  checkUnavailable()
  assert.equal(existsSync(keyPath), false)
  writeFileSync(keyPath, replacementKey, { mode: 0o600, flag: 'wx' })
  checkUnavailable()
  writeFileSync(keyPath, originalKey)

  assert.ok(proxy.resolve(connectType, connect.token))
  assert.ok(proxy.resolve(subscriptionType, download.token))
  const restarted = open()
  assert.ok(restarted.proxy.reveal(connectType, 'connect-1') === connect.token)
  assert.ok(restarted.proxy.reveal(subscriptionType, 'download-1') === download.token)
})

test('usage pages are credential-scoped and personal registrations follow their disposer', t => {
  const { hub, model, proxy } = fixture(t)
  model.issueBatch([input(modelType, 'key-1'), input(modelType, 'key-2')])
  assert.ok(model.recordUsage(modelType, 'key-1', { operation: 'responses', status: 200, durationMs: 5 }))
  assert.ok(model.recordUsage(modelType, 'key-1', { operation: 'responses', status: null, durationMs: 20 }))
  assert.ok(model.recordUsage(modelType, 'key-2', { operation: 'embeddings', status: 403, durationMs: 9 }))
  assert.equal(model.recordUsage(modelType, 'key-1', { operation: '/raw/path', status: 200, durationMs: 0 }), false)
  assert.equal(model.recordUsage(modelType, 'key-1', { operation: 'a'.repeat(43), status: 200, durationMs: 0 }), false)
  assert.equal(model.recordUsage(modelType, 'missing', { operation: 'responses', status: 200, durationMs: 5 }), false)
  const page = model.usage(modelType, 'key-1', { limit: 1 })
  assert.equal(page.summary.total, 2)
  assert.equal(page.summary.lastUsedAt, page.events[0].time)
  assert.deepEqual({ ...page.events[0], time: 'measured' }, {
    id: '2', time: 'measured', operation: 'responses', status: null, durationMs: 20,
  })
  const next = model.usage(modelType, 'key-1', { cursor: page.nextCursor, limit: 1 })
  assert.equal(next.events[0].id, '1')
  assert.equal(next.nextCursor, null)
  assert.throws(() => model.usage(modelType, 'key-2', { cursor: page.nextCursor }), { code: 'invalid_credential_cursor' })

  let active = true
  const clear = model.registerPersonal(modelType, { canIssue: () => true }, () => active)
  assert.equal(hub.personal(modelType).issuer, 'model-services')
  assert.equal(hub.personal(modelType).canIssue(), true)
  assert.deepEqual(hub.personalTypes(), [modelType])
  assert.throws(() => model.registerPersonal(modelType, {}), { code: 'credential_provider_conflict' })
  assert.throws(() => proxy.registerPersonal(modelType, {}), { code: 'credential_type_forbidden' })
  active = false
  assert.equal(hub.personal(modelType), undefined)
  assert.deepEqual(hub.personalTypes(), [])
  clear()
  assert.equal(hub.personal(modelType), undefined)
  assert.deepEqual(hub.personalTypes(), [])
})

test('approved external issuers register independent persistent digest-only credential types', t => {
  const { hub, open, accounts, databasePath } = fixture(t)
  const firstId = 'sample-read'
  const secondId = 'sample-other'
  const firstType = firstId + '.export'
  const secondType = secondId + '.export'
  const unavailable = { code: 'credential_provider_unavailable', status: 503 }
  const typeForbidden = { code: 'credential_type_forbidden', status: 403 }
  assert.throws(() => hub.forPlugin(firstId), { code: 'credential_provider_forbidden' })
  assert.throws(() => hub.forPlugin('platform', { approved: true }), { code: 'credential_provider_forbidden' })
  assert.throws(() => hub.forPlugin('identity', { approved: true }).registerType('free', { label: 'Free' }),
    { code: 'credential_provider_forbidden' })
  const first = hub.forPlugin(firstId, { approved: true })
  const second = hub.forPlugin(secondId, { approved: true })
  assert.throws(() => first.registerType('foreign.export', { label: 'Invalid' }), { code: 'invalid_credential_input' })
  assert.throws(() => first.registerType('broken', { label: { fr: 'Invalid' } }), { code: 'invalid_credential_input' })
  assert.throws(() => first.registerType('broken', { label: 'x'.repeat(101) }), { code: 'invalid_credential_input' })
  let active = true
  const unregister = first.registerType('export', { label: { 'zh-CN': '导出', en: '  Export  ' } }, () => active)
  first.registerPersonal(firstType, { actions: ['rotate'] })
  second.registerType('export', { label: 'Other', personal: false })
  assert.equal(hub.types().find(type => type.type === 'proxy-connect').personal, false)
  assert.equal(hub.types().find(type => type.type === 'platform-api').personal, true)
  assert.deepEqual(hub.types().find(type => type.type === firstType), {
    type: firstType, issuer: firstId, label: { 'zh-CN': '导出', en: 'Export' }, personal: true,
  })
  assert.deepEqual(hub.personalTypes(), [firstType])
  assert.throws(() => second.registerPersonal(secondType, {}), typeForbidden)
  assert.throws(() => first.get(secondType, 'same-id'), typeForbidden)
  assert.throws(() => first.issue(input(firstType, 'no-owner', { subjectId: null })), { code: 'invalid_credential_input' })

  const issued = first.issue(input(firstType, 'same-id', { permissions: ['storage:read'] }))
  second.issue(input(secondType, 'same-id'))
  assert.match(issued.token, /^ccv1_[A-Za-z0-9_-]{43}$/)
  assert.equal(first.reveal(firstType, 'same-id'), null)
  assert.equal(second.resolve(secondType, issued.token), null)
  assert.equal(first.resolve(firstType, issued.token, { resourceId: 'other' }), null)
  assert.equal(existsSync(databasePath + '.credential-key'), false)
  assert.equal(readFileSync(databasePath).includes(issued.token), false)
  assert.throws(() => first.adoptLegacy([input(firstType, 'legacy', { digest: '0'.repeat(64) })]), typeForbidden)
  accounts.get(subjectId).permissions = ['device:read']
  assert.deepEqual(first.resolve(firstType, issued.token).permissions, [])
  assert.deepEqual(first.get(firstType, 'same-id').permissions, ['storage:read'])

  active = false
  assert.equal(first.resolve(firstType, issued.token), null)
  assert.equal(first.get(firstType, 'same-id').id, 'same-id')
  assert.equal(first.list(firstType).length, 1)
  assert.equal(hub.personal(firstType), undefined)
  assert.deepEqual(hub.personalTypes(), [])
  assert.throws(() => first.issue(input(firstType, 'inactive')), unavailable)
  assert.throws(() => first.revoke(firstType, 'same-id'), unavailable)
  assert.equal(first.recordUsage(firstType, 'same-id', { operation: 'export', status: 200, durationMs: 1 }), false)
  unregister()
  assert.throws(() => first.registerType('export', { label: 'Changed policy', personal: false }), { code: 'credential_type_conflict' })

  const restarted = open().hub
  const restored = restarted.forPlugin(firstId, { approved: true })
  assert.equal(restored.resolve(firstType, issued.token), null)
  assert.equal(restored.list(firstType).length, 1)
  restored.registerType('export', { label: 'Exports' })
  assert.equal(restarted.types().find(type => type.type === firstType).label, 'Exports')
  assert.ok(restored.resolve(firstType, issued.token))
  assert.equal(restarted.personal(firstType), undefined)
  const rotated = restored.rotate(firstType, 'same-id')
  assert.equal(restored.resolve(firstType, issued.token), null)
  assert.ok(restored.resolve(firstType, rotated.token))
})

test('issue compensation revokes only the matching new credential, even after provider disposal', t => {
  const { hub, model, proxy, db } = fixture(t)
  const issuer = 'sample-read'
  const scope = hub.forPlugin(issuer, { approved: true })
  const clearType = scope.registerType('export', { label: 'Export' })
  const externalType = issuer + '.export'
  const notBefore = Date.now()
  const old = scope.issue(input(externalType, 'older', { createdAt: notBefore - 1 }))
  const fresh = scope.issue(input(externalType, 'fresh'))
  const rotating = scope.issue(input(externalType, 'rotating'))
  const rotated = scope.rotate(externalType, 'rotating')
  const legacyToken = 'cgk_' + 'A'.repeat(43)
  model.adoptLegacy([input(modelType, 'legacy-compensation', { digest: createHash('sha256').update(legacyToken).digest('hex') })])
  assert.equal(scope.compensateIssue, undefined)

  function compensate(type, id, token, fields = {}) {
    return hub.compensateIssue({ type, id, token, subjectId, notBefore, ...fields })
  }

  assert.equal(compensate(externalType, old.credential.id, old.token), false)
  assert.equal(compensate(externalType, fresh.credential.id, old.token), false)
  assert.equal(compensate(externalType, fresh.credential.id, fresh.token, { subjectId: 'other' }), false)
  assert.equal(compensate(modelType, fresh.credential.id, fresh.token), false)
  assert.equal(compensate(externalType, rotating.credential.id, rotating.token), false)
  assert.equal(compensate(externalType, rotating.credential.id, rotated.token), false)
  assert.equal(compensate(modelType, 'legacy-compensation', legacyToken), false)
  assert.ok(scope.resolve(externalType, old.token))
  assert.ok(scope.resolve(externalType, rotated.token))
  assert.ok(model.resolve(modelType, legacyToken))

  clearType()
  assert.equal(compensate(externalType, fresh.credential.id, fresh.token), true)
  assert.equal(compensate(externalType, fresh.credential.id, fresh.token), false)
  assert.equal(scope.get(externalType, fresh.credential.id).generation, 2)
  scope.registerType('export', { label: 'Export' })
  assert.equal(scope.resolve(externalType, fresh.token), null)

  const recoverable = proxy.issue(input(subscriptionType, 'g-restore'))
  assert.equal(compensate(subscriptionType, recoverable.credential.id, recoverable.token), true)
  assert.equal(db.prepare('SELECT material FROM plugin_credentials WHERE type = ? AND id = ?')
    .get(subscriptionType, recoverable.credential.id).material, null)
  assert.equal(proxy.reveal(subscriptionType, recoverable.credential.id), null)
})

test('a restart after an unreturned rotation preserves the committed generation and permits recovery by rotating again', t => {
  const { model, close, open } = fixture(t)
  const issued = model.issue(input(modelType, 'restart-during-rotation'))
  model.rotate(modelType, issued.credential.id)
  close()

  const restarted = open().model
  const row = restarted.get(modelType, issued.credential.id)
  assert.equal(row.subjectId, subjectId)
  assert.equal(row.generation, 2)
  assert.equal(restarted.resolve(modelType, issued.token), null)
  const recovered = restarted.rotate(modelType, row.id)
  assert.equal(recovered.credential.id, row.id)
  assert.equal(recovered.credential.generation, 3)
  assert.ok(restarted.resolve(modelType, recovered.token))
  assert.equal(restarted.resolve(modelType, issued.token), null)
})
