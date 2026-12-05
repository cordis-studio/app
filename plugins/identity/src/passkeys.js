import { randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { getPublicSuffix } from 'tldts'
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { IdentityError } from './errors.js'

const ceremonyLifetime = 120_000
const maxPending = 1024
const maxSessionPending = 8
const maxKeys = 32
const acceptedTransports = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'])
const base64url = /^[A-Za-z0-9_-]+$/
const managementId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function reject(code, status) {
  throw new IdentityError(code, status)
}

function validateInput(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) reject('invalid_input', 400)
}

function nameFor(input) {
  validateInput(input, ['name'])
  const name = typeof input.name === 'string' ? input.name.trim().normalize('NFC') : ''
  if (name.length < 1 || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) reject('invalid_name', 400)
  return name
}

function credentialView(row) {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    deviceType: row.device_type,
    backedUp: Boolean(row.backed_up),
  }
}

function userHandle(subjectId) {
  return Buffer.from(subjectId, 'utf8').toString('base64url')
}

function transportsFor(response) {
  const transports = response.response.transports
  return Array.isArray(transports) ? [...new Set(transports.filter(value => acceptedTransports.has(value)))] : []
}

// The platform issues credentials only for its own top-level origin. Origin
// and RP ID are also checked by the WebAuthn verifier against signed data.
function checkResponse(response) {
  if (response?.type !== 'public-key' || typeof response.id !== 'string' ||
      response.id.length > 1400 || !base64url.test(response.id) || response.rawId !== response.id ||
      typeof response.response?.clientDataJSON !== 'string' ||
      response.response.clientDataJSON.length > 8192 || !base64url.test(response.response.clientDataJSON)) {
    reject('passkey_invalid', 401)
  }
  let client
  try {
    client = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url'))
  } catch {
    reject('passkey_invalid', 401)
  }
  if (!client || (client.crossOrigin !== undefined && client.crossOrigin !== false) || client.topOrigin !== undefined) {
    reject('passkey_invalid', 401)
  }
}

export function createPasskeyService({ origin, sql, transaction, sessionBinding, issueSession }) {
  const url = new URL(origin)
  const rpID = url.hostname
  const suffix = getPublicSuffix(rpID, { allowPrivateDomains: true })
  const registrable = rpID === 'localhost' || Boolean(suffix && suffix !== rpID)
  const enabled = (url.protocol === 'https:' || (url.protocol === 'http:' && rpID === 'localhost')) &&
    !isIP(rpID.replace(/^\[|\]$/g, '')) && !rpID.endsWith('.') && registrable
  const pending = new Map()
  let closed = false

  function requireSupport() {
    if (!enabled || closed) reject('passkey_unavailable', 409)
  }

  function credentials(subjectId) {
    return sql(`SELECT * FROM passkey_credentials WHERE subject_id = ? AND rp_id = ?
                ORDER BY created_at DESC, id`).all(subjectId, rpID)
  }

  function activeCredential(id) {
    return sql(`SELECT keys.* FROM passkey_credentials AS keys JOIN subjects ON subjects.id = keys.subject_id
                WHERE keys.rp_id = ? AND keys.credential_id = ? AND subjects.disabled = 0
                AND subjects.kind = 'user'`).get(rpID, id)
  }

  function remember(kind, options, context = {}) {
    requireSupport()
    const now = performance.now()
    let matchingSession = 0
    for (const [id, ceremony] of pending) {
      if (ceremony.expiresAt <= now) pending.delete(id)
      else if (context.sessionId && ceremony.sessionId === context.sessionId) matchingSession += 1
    }
    if (pending.size >= maxPending || matchingSession >= maxSessionPending) reject('passkey_rate_limited', 429)
    const ceremonyId = randomBytes(32).toString('base64url')
    pending.set(ceremonyId, { kind, challenge: options.challenge, expiresAt: now + ceremonyLifetime, ...context })
    return { ceremonyId, options }
  }

  function consume(kind, input, { sessionId, binding } = {}) {
    validateInput(input, ['ceremonyId', 'response'])
    const { ceremonyId, response } = input
    const context = pending.get(ceremonyId)
    if (!context || context.kind !== kind || context.expiresAt <= performance.now() ||
        context.sessionId !== sessionId || context.binding !== binding) reject('passkey_ceremony_expired', 409)
    pending.delete(ceremonyId)
    checkResponse(response)
    return context
  }

  function list(principal) {
    requireSupport()
    return credentials(sessionBinding(principal).subjectId).map(credentialView)
  }

  async function startRegistration(principal, input) {
    requireSupport()
    const actor = sessionBinding(principal)
    const current = credentials(actor.subjectId)
    if (current.length >= maxKeys) reject('passkey_limit_reached', 409)
    const name = nameFor(input)
    const options = await generateRegistrationOptions({
      rpName: 'CordisS', rpID, userID: Buffer.from(actor.subjectId, 'utf8'),
      userName: actor.username, userDisplayName: actor.username, timeout: ceremonyLifetime,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: current.map(row => ({ id: row.credential_id, transports: JSON.parse(row.transports) })),
    })
    return remember('registration', { ...options, hints: ['client-device'] },
      { subjectId: actor.subjectId, sessionId: actor.sessionId, name })
  }

  async function finishRegistration(principal, input) {
    requireSupport()
    const actor = sessionBinding(principal)
    const ceremony = consume('registration', input, actor)
    const { response } = input
    let result
    try {
      result = await verifyRegistrationResponse({
        response, expectedChallenge: ceremony.challenge, expectedOrigin: url.origin,
        expectedRPID: rpID, requireUserVerification: true,
      })
    } catch {
      reject('passkey_invalid', 401)
    }
    if (!result.verified || !result.registrationInfo) reject('passkey_invalid', 401)
    const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo
    requireSupport()
    return transaction(() => {
      const current = sessionBinding(principal)
      if (current.sessionId !== ceremony.sessionId || current.subjectId !== ceremony.subjectId) reject('forbidden', 403)
      if (credentials(current.subjectId).length >= maxKeys) reject('passkey_limit_reached', 409)
      const id = randomUUID()
      const createdAt = Date.now()
      const insert = sql(`INSERT INTO passkey_credentials
        (id, subject_id, rp_id, credential_id, name, public_key, counter, transports, device_type, backed_up, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (rp_id, credential_id) DO NOTHING`)
        .run(id, current.subjectId, rpID, credential.id, ceremony.name, credential.publicKey, credential.counter,
          JSON.stringify(transportsFor(response)), credentialDeviceType, Number(credentialBackedUp), createdAt)
      if (insert.changes !== 1) reject('passkey_exists', 409)
      return credentialView(sql('SELECT * FROM passkey_credentials WHERE id = ?').get(id))
    })
  }

  function remove(principal, input) {
    requireSupport()
    validateInput(input, ['id'])
    if (typeof input.id !== 'string' || !managementId.test(input.id)) reject('invalid_id', 400)
    return transaction(() => {
      const { subjectId } = sessionBinding(principal)
      const result = sql('DELETE FROM passkey_credentials WHERE subject_id = ? AND rp_id = ? AND id = ?')
        .run(subjectId, rpID, input.id)
      if (result.changes !== 1) reject('passkey_not_found', 404)
      return { ok: true }
    })
  }

  async function startLogin(input = {}) {
    requireSupport()
    validateInput(input, ['rememberDevice'])
    if (input.rememberDevice !== undefined && typeof input.rememberDevice !== 'boolean') reject('invalid_input', 400)
    const options = await generateAuthenticationOptions({ rpID, timeout: ceremonyLifetime, userVerification: 'required' })
    return remember('login', options, { rememberDevice: input.rememberDevice === true })
  }

  async function startVerification(principal, binding) {
    requireSupport()
    if (typeof binding !== 'string' || !binding) throw new TypeError('A verification binding is required')
    const { subjectId, sessionId } = sessionBinding(principal)
    const rows = credentials(subjectId)
    if (rows.length === 0) reject('passkey_required', 409)
    const options = await generateAuthenticationOptions({
      rpID, timeout: ceremonyLifetime, userVerification: 'required',
      allowCredentials: rows.map(row => ({ id: row.credential_id, transports: JSON.parse(row.transports) })),
    })
    return remember('verification', options, { subjectId, sessionId, binding })
  }

  async function finishAuthentication(kind, input, actor, commit) {
    const ceremony = consume(kind, input, actor)
    const { response } = input
    const row = activeCredential(response.id)
    const providedHandle = response.response.userHandle
    if (!row || (ceremony.subjectId && ceremony.subjectId !== row.subject_id) ||
        (kind === 'login' && !providedHandle) ||
        (providedHandle != null && providedHandle !== userHandle(row.subject_id))) reject('passkey_invalid', 401)
    let verification
    try {
      verification = await verifyAuthenticationResponse({
        response, expectedChallenge: ceremony.challenge, expectedOrigin: url.origin,
        expectedRPID: rpID, requireUserVerification: true,
        credential: { id: row.credential_id, publicKey: row.public_key, counter: row.counter },
      })
    } catch {
      reject('passkey_invalid', 401)
    }
    if (!verification.verified) reject('passkey_invalid', 401)
    const { newCounter, credentialBackedUp, credentialDeviceType } = verification.authenticationInfo
    requireSupport()
    return transaction(() => {
      const latest = activeCredential(response.id)
      if (!latest || latest.id !== row.id || (latest.counter !== 0 && newCounter <= latest.counter) ||
          credentialDeviceType !== latest.device_type) reject('passkey_invalid', 401)
      sql('UPDATE passkey_credentials SET counter = ?, backed_up = ?, last_used_at = ? WHERE id = ?')
        .run(newCounter, Number(credentialBackedUp), Date.now(), latest.id)
      return commit(latest.subject_id, ceremony)
    })
  }

  function finishLogin(input) {
    requireSupport()
    return finishAuthentication('login', input, {}, (subjectId, ceremony) =>
      issueSession(subjectId, 'passkey', ceremony.rememberDevice))
  }

  function finishVerification(principal, binding, input) {
    requireSupport()
    if (typeof binding !== 'string' || !binding) throw new TypeError('A verification binding is required')
    const actor = sessionBinding(principal)
    return finishAuthentication('verification', input, { ...actor, binding }, subjectId => {
      const current = sessionBinding(principal)
      if (current.subjectId !== subjectId || current.sessionId !== actor.sessionId) reject('forbidden', 403)
      return { verified: true }
    })
  }

  return {
    enabled, list, startRegistration, finishRegistration, remove, startLogin, finishLogin, startVerification, finishVerification,
    close() {
      closed = true
      pending.clear()
    },
  }
}
