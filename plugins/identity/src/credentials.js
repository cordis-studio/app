import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback)
const scryptOptions = { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 }
const tokenShape = /^[A-Za-z0-9_-]{43}$/
const verifierShape = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{64})$/
const dummyVerifier = `scrypt-v1$${'0'.repeat(32)}$${'0'.repeat(64)}`

export function passwordAcceptable(password) {
  return typeof password === 'string' && Array.from(password).length >= 12 &&
    Buffer.byteLength(password, 'utf8') <= 1024
}

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt, 32, scryptOptions)
  return `scrypt-v1$${salt.toString('hex')}$${key.toString('hex')}`
}

export async function verifyPassword(password, verifier) {
  if (typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 1024) return false
  const [, salt, expected] = verifierShape.exec(verifier ?? dummyVerifier) ?? []
  if (salt === undefined) throw new Error('Invalid password verifier')
  const actual = await scrypt(password, Buffer.from(salt, 'hex'), 32, scryptOptions)
  return timingSafeEqual(actual, Buffer.from(expected, 'hex')) && verifier !== undefined
}

export function newToken(prefix) {
  return `${prefix}${randomBytes(32).toString('base64url')}`
}

export function tokenDigest(token, prefix) {
  if (typeof token !== 'string' || !token.startsWith(prefix) || !tokenShape.test(token.slice(prefix.length))) {
    return null
  }
  return createHash('sha256').update(token).digest('hex')
}
