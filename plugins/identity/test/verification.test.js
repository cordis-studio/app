import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createActionVerification } from '../src/verification.js'
import { IdentityError } from '../src/errors.js'

test('an interactive authorization belongs to one live session, action activation and payload', () => {
  let now = 1_000_000
  const primary = { subjectId: 'user', sessionId: 'session-1' }
  const secondary = { ...primary, sessionId: 'session-2' }
  const allowed = new Set([primary, secondary])
  const broker = createActionVerification({
    now: () => now,
    sessionBinding(principal) {
      if (!allowed.has(principal)) throw new IdentityError('unauthenticated', 401)
      return principal
    },
  })
  const action = { metadata: { id: 'example.rotate', title: 'Rotate access' } }
  const otherAction = { metadata: { ...action.metadata } }
  const args = { resource: 'example', enabled: true }
  const { id } = broker.begin(primary, action, args)
  assert.throws(() => broker.consume(primary, id, action, args), { code: 'verification_required' })
  assert.throws(() => broker.approve(secondary, id), { code: 'verification_expired' })
  assert.throws(() => broker.approveOidc({ verificationId: id, subjectId: 'user', sessionDigest: 'session-2' }),
    { code: 'verification_expired' })
  broker.rejectOidc({ verificationId: id, subjectId: 'user', sessionDigest: 'session-1' })
  assert.deepEqual(broker.status(primary, id), { verified: false, providerFailed: true })
  broker.startProvider(primary, id)
  assert.deepEqual(broker.status(primary, id), { verified: false, providerFailed: false })
  broker.approveOidc({ verificationId: id, subjectId: 'user', sessionDigest: 'session-1' })
  assert.throws(() => broker.consume(primary, id, action, { ...args, enabled: false }), { code: 'verification_required' })
  assert.throws(() => broker.consume(primary, id, otherAction, args), { code: 'verification_required' })
  broker.consume(primary, id, action, { enabled: true, resource: 'example' })
  assert.throws(() => broker.consume(primary, id, action, args), { code: 'verification_expired' })

  const cancelled = broker.begin(primary, action, args).id
  broker.cancel(primary, cancelled)
  assert.throws(() => broker.approve(primary, cancelled), { code: 'verification_expired' })
  const expired = broker.begin(primary, action, args).id
  broker.approve(primary, expired)
  now += 61_000
  assert.throws(() => broker.consume(primary, expired, action, args), { code: 'verification_expired' })
  const revoked = broker.begin(primary, action, args).id
  broker.approve(primary, revoked)
  allowed.delete(primary)
  assert.throws(() => broker.consume(primary, revoked, action, args), { code: 'unauthenticated' })
})
