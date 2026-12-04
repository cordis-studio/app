import { decodeBytes, encodeBytes } from './protocol.js'

const version = 1
const saltLength = 16
const ivLength = 12
const tagLength = 16
const materialLength = 64
const sealedMaterialLength = ivLength + tagLength + materialLength
const recoveryOffset = 1 + saltLength + sealedMaterialLength
const envelopeLength = recoveryOffset + sealedMaterialLength
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const aes = { name: 'AES-GCM', length: 256 }
const hkdfSalt = encoder.encode('CordisS private vault v1')
const recoveryPrefix = 'CV1-'

export class VaultError extends Error {
  constructor(code) {
    super(code)
    this.name = 'VaultError'
    this.code = code
  }
}

export function vaultCryptoIssue() {
  if (globalThis.isSecureContext === false) return 'insecure_context'
  if (typeof window !== 'undefined' && globalThis.isSecureContext !== true) return 'crypto_unavailable'
  const crypto = globalThis.crypto
  const subtle = crypto?.subtle
  if (typeof crypto?.getRandomValues !== 'function' ||
      !['importKey', 'deriveKey', 'deriveBits', 'encrypt', 'decrypt']
        .every(method => typeof subtle?.[method] === 'function')) {
    return 'crypto_unavailable'
  }
}

export function requireVaultCrypto() {
  const issue = vaultCryptoIssue()
  if (issue) throw new VaultError(issue)
}

export function bytesToId(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function idToBytes(id) {
  const bytes = new Uint8Array(32)
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(id.slice(index * 2, index * 2 + 2), 16)
  return bytes
}

function randomBytes(length) {
  requireVaultCrypto()
  return globalThis.crypto.getRandomValues(new Uint8Array(length))
}

export function randomId() {
  return bytesToId(randomBytes(32))
}

function domain(...labels) {
  return encoder.encode(JSON.stringify(['cordiss-private-vault', version, ...labels]))
}

function passwordBytes(password) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 1024 || /[\uD800-\uDFFF]/u.test(password)) {
    throw new VaultError('credentials')
  }
  const bytes = encoder.encode(password)
  if (bytes.length > 1024) throw new VaultError('credentials')
  return bytes
}

export function validateNewPassword(password) {
  try {
    passwordBytes(password).fill(0)
  } catch {
    throw new VaultError('password')
  }
  const isPin = password.length === 6 && /^[0-9]{6}$/.test(password)
  if (!isPin && Array.from(password).length < 12) throw new VaultError('password')
}

async function passwordKey(password, salt) {
  requireVaultCrypto()
  const bytes = passwordBytes(password)
  try {
    const imported = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    return await crypto.subtle.deriveKey({
      name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000,
    }, imported, aes, false, ['encrypt', 'decrypt'])
  } catch (error) {
    const issue = vaultCryptoIssue()
    if (issue) throw new VaultError(issue)
    if (error?.name === 'NotSupportedError') throw new VaultError('crypto_unavailable')
    throw error
  } finally {
    bytes.fill(0)
  }
}

export function importMaster(raw) {
  requireVaultCrypto()
  return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits', 'deriveKey'])
}

function derive(...labels) {
  return { name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: domain(...labels) }
}

function deriveAes(master, ...labels) {
  requireVaultCrypto()
  return crypto.subtle.deriveKey(derive(...labels), master, aes, false, ['encrypt', 'decrypt'])
}

export async function uploadMailboxProof(master) {
  return new Uint8Array(await crypto.subtle.deriveBits(derive('agent-upload-mailbox-proof'), master, 256))
}

export async function mailboxFromProof(proof) {
  return bytesToId(new Uint8Array(await crypto.subtle.deriveBits(derive('agent-upload-mailbox-id'), await importMaster(proof), 256)))
}

export async function uploadMailbox(master) {
  const proof = await uploadMailboxProof(master)
  try { return await mailboxFromProof(proof) } finally { proof.fill(0) }
}

export async function uploadWriter(master, grant) {
  return new Uint8Array(await crypto.subtle.deriveBits(derive('agent-upload-writer', grant), master, 256))
}

export function uploadBindingKey(master, grant) {
  return deriveAes(master, 'agent-upload-owner-binding', grant)
}

export async function nextHead(master) {
  requireVaultCrypto()
  const output = await crypto.subtle.deriveBits(derive('next-head'), master, 256)
  return bytesToId(new Uint8Array(output))
}

export async function derivedChunkId(master, fileId, ordinal) {
  requireVaultCrypto()
  const output = await crypto.subtle.deriveBits(derive('file-chunk-id', fileId, ordinal), master, 256)
  return bytesToId(new Uint8Array(output))
}

export function indexKey(master, indexId) {
  return deriveAes(master, 'index-key', indexId)
}

export function fileKey(master, fileId) {
  return deriveAes(master, 'file-key', fileId)
}

export async function seal(key, plaintext, ...identity) {
  requireVaultCrypto()
  const iv = randomBytes(ivLength)
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: domain(...identity), tagLength: 128,
  }, key, plaintext)
  const result = new Uint8Array(iv.length + ciphertext.byteLength)
  result.set(iv)
  result.set(new Uint8Array(ciphertext), iv.length)
  return result
}

export async function unseal(key, ciphertext, ...identity) {
  requireVaultCrypto()
  if (ciphertext.byteLength < ivLength + tagLength) throw new VaultError('integrity')
  try {
    const bytes = await crypto.subtle.decrypt({
      name: 'AES-GCM',
      iv: ciphertext.subarray(0, ivLength),
      additionalData: domain(...identity),
      tagLength: 128,
    }, key, ciphertext.subarray(ivLength))
    return new Uint8Array(bytes)
  } catch (error) {
    const issue = vaultCryptoIssue()
    if (issue) throw new VaultError(issue)
    if (error?.name === 'NotSupportedError') throw new VaultError('crypto_unavailable')
    throw new VaultError('integrity')
  }
}

export function encodeJson(value) {
  return encoder.encode(JSON.stringify(value))
}

export function decodeJson(bytes) {
  try {
    return JSON.parse(decoder.decode(bytes))
  } catch {
    throw new VaultError('integrity')
  }
}

function assertEnvelope(bytes) {
  if (bytes.length !== envelopeLength || bytes[0] !== version) throw new VaultError('integrity')
}

// The original root's random recovery slot stays byte-identical on password
// rotation. It supplies a namespace salt across devices without a list of spaces.
export async function spaceRoute(root, credential, purpose) {
  requireVaultCrypto()
  assertEnvelope(root)
  if (purpose !== 'password' && purpose !== 'recovery') throw new TypeError('Invalid space route')
  const bytes = passwordBytes(credential)
  let derived
  try {
    const base = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveBits'])
    derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'PBKDF2', hash: 'SHA-256', salt: root.subarray(recoveryOffset), iterations: 600_000,
    }, base, 256))
    const key = await importMaster(derived)
    const address = await crypto.subtle.deriveBits(derive('space-route-id', purpose), key, 256)
    return { id: bytesToId(new Uint8Array(address)), key: await deriveAes(key, 'space-route-key', purpose) }
  } finally {
    bytes.fill(0)
    derived?.fill(0)
  }
}

// A revision-specific companion lets rotation stage its new pointer and retire
// the old one in the same compare-and-swap as the canonical, v1-readable envelope.
export async function spaceRouteRevision(master, head, envelope) {
  requireVaultCrypto()
  const revision = encodeBytes(envelope)
  const address = await crypto.subtle.deriveBits(derive('space-route-revision', head, revision), master, 256)
  return { id: bytesToId(new Uint8Array(address)), key: await deriveAes(master, 'space-route-history', head) }
}

async function importRecovery(raw) {
  requireVaultCrypto()
  return crypto.subtle.importKey('raw', raw, aes, false, ['encrypt', 'decrypt'])
}

async function parseRecovery(code) {
  if (typeof code !== 'string' || !code.startsWith(recoveryPrefix)) throw new VaultError('credentials')
  let raw
  try {
    raw = decodeBytes(code.slice(recoveryPrefix.length), 32)
    if (raw.length !== 32) throw new VaultError('credentials')
    return await importRecovery(raw)
  } catch (error) {
    if (['insecure_context', 'crypto_unavailable'].includes(error?.code)) throw error
    if (error?.name === 'NotSupportedError') throw new VaultError('crypto_unavailable')
    throw new VaultError('credentials')
  } finally {
    raw?.fill(0)
  }
}

async function packEnvelope(headId, password, material, recovery) {
  const salt = randomBytes(saltLength)
  const key = await passwordKey(password, salt)
  const passwordSlot = await seal(key, material, 'password', headId)
  const envelope = new Uint8Array(envelopeLength)
  envelope[0] = version
  envelope.set(salt, 1)
  envelope.set(passwordSlot, 1 + saltLength)
  envelope.set(recovery, recoveryOffset)
  return envelope
}

async function unpackMaterial(material) {
  if (material.length !== materialLength) throw new VaultError('integrity')
  return { master: await importMaster(material.subarray(0, 32)), indexId: bytesToId(material.subarray(32)) }
}

export async function createEnvelope(headId, password) {
  requireVaultCrypto()
  validateNewPassword(password)
  const material = new Uint8Array(materialLength)
  const rawMaster = randomBytes(32)
  const rawCode = randomBytes(32)
  const indexId = randomId()
  material.set(rawMaster)
  rawMaster.fill(0)
  material.set(idToBytes(indexId), 32)
  try {
    const key = await importRecovery(rawCode)
    const recovery = await seal(key, material, 'recovery', headId)
    const envelope = await packEnvelope(headId, password, material, recovery)
    return {
      ...(await unpackMaterial(material)),
      envelope,
      recoveryCode: recoveryPrefix + encodeBytes(rawCode),
    }
  } finally {
    material.fill(0)
    rawCode.fill(0)
  }
}

async function openSlot(key, slot, purpose, headId) {
  try {
    return await unseal(key, slot, purpose, headId)
  } catch (error) {
    if (['insecure_context', 'crypto_unavailable'].includes(error?.code)) throw error
    throw new VaultError('credentials')
  }
}

export async function openEnvelope(headId, envelope, password) {
  assertEnvelope(envelope)
  const key = await passwordKey(password, envelope.subarray(1, 1 + saltLength))
  const material = await openSlot(key, envelope.subarray(1 + saltLength, recoveryOffset), 'password', headId)
  try {
    return await unpackMaterial(material)
  } finally {
    material.fill(0)
  }
}

export async function matchingEnvelope(head, envelope, password) {
  try {
    return await openEnvelope(head, envelope, password)
  } catch (error) {
    if (error.code === 'credentials') return null
    throw error
  }
}

export async function requireDifferentPassword(head, envelope, password) {
  if (await matchingEnvelope(head, envelope, password)) throw new VaultError('password_reused')
}

export async function recoverEnvelope(headId, envelope, recoveryCode, password) {
  assertEnvelope(envelope)
  validateNewPassword(password)
  const key = await parseRecovery(recoveryCode)
  const recovery = envelope.subarray(recoveryOffset)
  const material = await openSlot(key, recovery, 'recovery', headId)
  try {
    return {
      ...(await unpackMaterial(material)),
      envelope: await packEnvelope(headId, password, material, recovery),
    }
  } finally {
    material.fill(0)
  }
}
