import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { transaction } from '../src/database.js'
import { IdentityError } from '../src/errors.js'
import { passkeySchema } from '../src/passkey-schema.js'
import { createPasskeyService } from '../src/passkeys.js'

const origin = 'https://fixture.local:3000'
const validSession = { subjectId: 'alice-opaque', username: 'alice', sessionId: 'current' }
const siblingSession = { ...validSession, sessionId: 'sibling' }
const otherUser = { subjectId: 'bob-opaque', username: 'bob', sessionId: 'other' }
const rejection = code => ({ code })

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE subjects (id TEXT PRIMARY KEY, kind TEXT, disabled INTEGER); ${passkeySchema}`)
  const createSubject = db.prepare("INSERT INTO subjects VALUES (?, 'user', 0)")
  for (const { subjectId } of [validSession, otherUser]) createSubject.run(subjectId)
  const active = new Set([validSession, siblingSession, otherUser])
  const issuedSessions = []
  const rememberSettings = []
  const createService = (browserOrigin = origin) => createPasskeyService({
    origin: browserOrigin,
    sql: statement => db.prepare(statement),
    transaction: work => transaction(db, work),
    sessionBinding(principal) {
      if (!active.has(principal)) throw new IdentityError('unauthenticated', 401)
      return principal
    },
    issueSession(subjectId, method, rememberDevice) {
      issuedSessions.push({ subjectId, method })
      rememberSettings.push(rememberDevice)
      return { subjectId }
    },
  })
  return { createService, issuedSessions, rememberSettings, active,
    disable: id => db.prepare('UPDATE subjects SET disabled = 1 WHERE id = ?').run(id) }
}

function hash(value) {
  return createHash('sha256').update(value).digest()
}

function authenticator() {
  const credentialId = randomBytes(32)
  const id = credentialId.toString('base64url')
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const coseKey = isoCBOR.encode(new Map([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')],
  ]))
  let handle

  function clientData(type, challenge, { browserOrigin = origin, crossOrigin = false } = {}) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: browserOrigin, crossOrigin }))
  }

  function authenticatorData({ rpId = 'fixture.local', userVerified = true, counter = 0, attested = false } = {}) {
    const data = Buffer.alloc(37)
    hash(rpId).copy(data)
    data[32] = 1 | (userVerified ? 4 : 0) | (attested ? 64 : 0)
    data.writeUInt32BE(counter, 33)
    return data
  }

  function registration({ ceremonyId, options }, overrides) {
    handle = options.user.id
    const client = clientData('webauthn.create', options.challenge, overrides)
    const header = Buffer.alloc(18)
    header.writeUInt16BE(credentialId.length, 16)
    const authData = Buffer.concat([authenticatorData({ ...overrides, attested: true }), header, credentialId, coseKey])
    const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))
    return { ceremonyId, response: { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
      clientDataJSON: client.toString('base64url'), attestationObject: Buffer.from(attestation).toString('base64url'),
      transports: ['internal'],
    } } }
  }

  function assertion({ ceremonyId, options }, overrides) {
    const client = clientData('webauthn.get', options.challenge, overrides)
    const data = authenticatorData(overrides)
    const signature = sign('sha256', Buffer.concat([data, hash(client)]), privateKey)
    return { ceremonyId, response: { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
      clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'),
      signature: signature.toString('base64url'), userHandle: overrides?.handle ?? handle,
    } } }
  }

  return { id, registration, assertion }
}

test('WebAuthn enrolment is session-bound and persists across service restarts, and passkey login and removal respect account ownership', async t => {
  const { createService, issuedSessions } = fixture(t)
  const key = authenticator()
  const beforeRestart = createService()
  const ceremony = await beforeRestart.startRegistration(validSession, { name: '  Laptop  ' })
  assert.equal(ceremony.options.authenticatorSelection.residentKey, 'required')
  assert.equal(ceremony.options.authenticatorSelection.userVerification, 'required')
  const signed = key.registration(ceremony)
  await assert.rejects(beforeRestart.finishRegistration(siblingSession, signed), rejection('passkey_ceremony_expired'))
  const registration = await beforeRestart.finishRegistration(validSession, signed)
  await assert.rejects(beforeRestart.finishRegistration(validSession, signed), rejection('passkey_ceremony_expired'))
  assert.deepEqual(Object.keys(registration), ['id', 'name', 'createdAt', 'lastUsedAt', 'deviceType', 'backedUp'])
  assert.notEqual(registration.id, key.id)
  assert.equal(registration.name, 'Laptop')

  const service = createService()
  assert.deepEqual(service.list(validSession), [registration])
  assert.deepEqual(service.list(otherUser), [])
  assert.throws(() => service.remove(otherUser, { id: registration.id }), rejection('passkey_not_found'))
  const login = await service.startLogin()
  assert.equal(login.options.userVerification, 'required')
  assert.equal(login.options.allowCredentials?.length ?? 0, 0)
  const proof = key.assertion(login, { counter: 1 })
  const [authenticated, replay] = await Promise.allSettled([service.finishLogin(proof), service.finishLogin(proof)])
  assert.deepEqual(authenticated, { status: 'fulfilled', value: { subjectId: validSession.subjectId } })
  assert.equal(replay.status, 'rejected')
  assert.equal(replay.reason.code, 'passkey_ceremony_expired')
  assert.deepEqual(issuedSessions, [{ subjectId: validSession.subjectId, method: 'passkey' }])
  assert.ok(service.list(validSession)[0].lastUsedAt >= registration.createdAt)
  const staleCounter = await service.startLogin()
  await assert.rejects(service.finishLogin(key.assertion(staleCounter, { counter: 1 })), rejection('passkey_invalid'))

  const duplicate = await service.startRegistration(otherUser, { name: 'Duplicate credential' })
  await assert.rejects(service.finishRegistration(otherUser, key.registration(duplicate)), rejection('passkey_exists'))
  assert.deepEqual(service.list(otherUser), [])

  assert.deepEqual(service.remove(validSession, { id: registration.id }), { ok: true })
  assert.deepEqual(service.list(validSession), [])
  const removed = await service.startLogin()
  await assert.rejects(service.finishLogin(key.assertion(removed, { counter: 2 })), rejection('passkey_invalid'))
  assert.deepEqual(issuedSessions, [{ subjectId: validSession.subjectId, method: 'passkey' }])
})

test('a passkey login binds the remembered-device selection to the issued challenge', async t => {
  const { createService, issuedSessions, rememberSettings } = fixture(t)
  const service = createService()
  const key = authenticator()
  const enrol = await service.startRegistration(validSession, { name: 'Remembered fixture' })
  await service.finishRegistration(validSession, key.registration(enrol))
  await assert.rejects(service.startLogin({ rememberDevice: 'true' }), rejection('invalid_input'))
  await assert.rejects(service.startLogin({ rememberDevice: true, extra: 1 }), rejection('invalid_input'))

  const standard = await service.startLogin({ rememberDevice: false })
  const long = await service.startLogin({ rememberDevice: true })
  const standardProof = key.assertion(standard)
  await assert.rejects(service.finishLogin({ ...standardProof, rememberDevice: true }), rejection('invalid_input'))
  await service.finishLogin(standardProof)
  await service.finishLogin(key.assertion(long))
  assert.deepEqual(rememberSettings, [false, true])
  assert.deepEqual(issuedSessions, [
    { subjectId: validSession.subjectId, method: 'passkey' },
    { subjectId: validSession.subjectId, method: 'passkey' },
  ])
})

test('WebAuthn rejects non-localhost HTTP, wrong origin and RP, absent user verification, and unexpected user handles', async t => {
  const { createService, disable, issuedSessions } = fixture(t)
  const unavailable = createService('http://127.0.0.1:3000')
  assert.equal(unavailable.enabled, false)
  await assert.rejects(unavailable.startLogin(), rejection('passkey_unavailable'))
  const service = createService()
  assert.equal(service.enabled, true)
  const key = authenticator()
  const bad = await service.startRegistration(validSession, { name: 'Not verified' })
  await assert.rejects(service.finishRegistration(validSession, key.registration(bad, { userVerified: false })),
    rejection('passkey_invalid'))
  const enrol = await service.startRegistration(validSession, { name: 'Local' })
  await service.finishRegistration(validSession, key.registration(enrol))
  for (const overrides of [
    { browserOrigin: 'http://localhost:9999' }, { rpId: 'example.com' }, { userVerified: false },
    { crossOrigin: true }, { handle: Buffer.from(otherUser.subjectId).toString('base64url') }, { handle: '' },
  ]) {
    const login = await service.startLogin()
    await assert.rejects(service.finishLogin(key.assertion(login, { ...overrides, counter: 1 })), rejection('passkey_invalid'))
  }
  disable(validSession.subjectId)
  const disabled = await service.startLogin()
  await assert.rejects(service.finishLogin(key.assertion(disabled, { counter: 1 })), rejection('passkey_invalid'))
  assert.deepEqual(issuedSessions, [])
})

test('step-up assertions are single-use, bound to a live session and an exact app intent, and do not issue sessions', async t => {
  const { createService, issuedSessions, active } = fixture(t)
  const service = createService()
  const key = authenticator()
  const binding = 'prepared-plugin-intent'
  await assert.rejects(service.startVerification(validSession, binding), rejection('passkey_required'))
  const enrol = await service.startRegistration(validSession, { name: 'Local' })
  await service.finishRegistration(validSession, key.registration(enrol))
  const verification = await service.startVerification(validSession, binding)
  assert.deepEqual(verification.options.allowCredentials.map(entry => entry.id), [key.id])
  const proof = key.assertion(verification, { counter: 1 })
  await assert.rejects(service.finishLogin(proof), rejection('passkey_ceremony_expired'))
  await assert.rejects(service.finishVerification(siblingSession, binding, proof), rejection('passkey_ceremony_expired'))
  await assert.rejects(service.finishVerification(validSession, 'another-intent', proof), rejection('passkey_ceremony_expired'))
  assert.deepEqual(await service.finishVerification(validSession, binding, proof), { verified: true })
  await assert.rejects(service.finishVerification(validSession, binding, proof), rejection('passkey_ceremony_expired'))
  const second = await service.startVerification(validSession, binding)
  active.delete(validSession)
  assert.throws(() => service.finishVerification(validSession, binding, key.assertion(second, { counter: 2 })),
    rejection('unauthenticated'))
  assert.deepEqual(issuedSessions, [])
})

test('passkey ceremonies are isolated by origin and reject unsuitable relying party IDs', async t => {
  const { createService, issuedSessions } = fixture(t)
  const first = createService(origin)
  const sameRpOtherOrigin = createService('https://fixture.local:3001')
  const otherRp = createService('https://other.local:3000')
  const key = authenticator()
  const registration = await first.startRegistration(validSession, { name: 'Synthetic key' })
  const response = key.registration(registration)
  await assert.rejects(sameRpOtherOrigin.finishRegistration(validSession, response), rejection('passkey_ceremony_expired'))
  await first.finishRegistration(validSession, response)
  assert.equal(otherRp.list(validSession).length, 0)
  const challenge = await first.startLogin()
  const signed = key.assertion(challenge, { counter: 1 })
  await assert.rejects(sameRpOtherOrigin.finishLogin(signed), rejection('passkey_ceremony_expired'))
  assert.ok(await first.finishLogin(signed))
  assert.deepEqual(issuedSessions, [{ subjectId: validSession.subjectId, method: 'passkey' }])

  assert.equal(createService('http://localhost:3000').enabled, true)
  for (const forbidden of ['http://fixture.local:3000', 'https://127.0.0.1:3000',
    'https://[::1]:3000', 'https://co.uk', 'https://github.io', 'https://fixture.local.']) {
    const service = createService(forbidden)
    assert.equal(service.enabled, false, forbidden)
    await assert.rejects(service.startLogin(), rejection('passkey_unavailable'))
    assert.throws(() => service.list(validSession), rejection('passkey_unavailable'))
  }
})
