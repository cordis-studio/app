import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { IdentityError } from './errors.js'

const duration = 5 * 60_000
const approvedDuration = 60_000
const maxIntents = 512
const maxIntentBytes = 32 * 1024

export function createActionVerification({ sessionBinding, now = Date.now }) {
  const intents = new Map()

  function find(id, digest, subjectId) {
    const intent = intents.get(id)
    if (!intent || intent.expiresAt <= now() || intent.digest !== digest || intent.subjectId !== subjectId) {
      throw new IdentityError('verification_expired', 403)
    }
    return intent
  }

  function own(principal, id) {
    const session = sessionBinding(principal)
    return find(id, session.sessionId, session.subjectId)
  }

  function mark(intent) {
    if (!intent.verified) {
      intent.verified = true
      intent.expiresAt = Math.min(intent.expiresAt, now() + approvedDuration)
    }
  }

  return Object.freeze({
    begin(principal, action, input) {
      const session = sessionBinding(principal)
      const time = now()
      if (Buffer.byteLength(JSON.stringify(input)) > maxIntentBytes) throw new IdentityError('payload_too_large', 413)
      let count = 0
      for (const [id, existing] of intents) {
        if (existing.expiresAt <= time) intents.delete(id)
        else if (existing.digest === session.sessionId) count++
      }
      if (intents.size >= maxIntents || count >= 8) throw new IdentityError('verification_rate_limited', 429)
      const id = randomBytes(24).toString('base64url')
      intents.set(id, { digest: session.sessionId, subjectId: session.subjectId, action,
        input: structuredClone(input), verified: false, expiresAt: time + duration })
      return { id, action: action.metadata.id, title: action.metadata.title, expiresAt: time + duration }
    },
    status(principal, id) {
      const intent = own(principal, id)
      return { verified: intent.verified, providerFailed: intent.providerFailed === true }
    },
    pending(principal, id) {
      if (own(principal, id).verified) throw new IdentityError('verification_expired', 403)
    },
    startProvider(principal, id) {
      const intent = own(principal, id)
      if (intent.verified) throw new IdentityError('verification_expired', 403)
      intent.providerFailed = false
    },
    approve(principal, id) {
      mark(own(principal, id))
    },
    approveOidc({ verificationId, subjectId, sessionDigest }) {
      mark(find(verificationId, sessionDigest, subjectId))
    },
    rejectOidc({ verificationId, subjectId, sessionDigest }) {
      const intent = find(verificationId, sessionDigest, subjectId)
      if (!intent.verified) intent.providerFailed = true
    },
    cancel(principal, id) {
      own(principal, id)
      intents.delete(id)
    },
    consume(principal, id, action, input) {
      const intent = own(principal, id)
      if (!intent.verified || intent.action !== action || !isDeepStrictEqual(intent.input, input)) {
        throw new IdentityError('verification_required', 403)
      }
      intents.delete(id)
    },
  })
}
