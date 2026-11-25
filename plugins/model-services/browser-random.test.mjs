import assert from 'node:assert/strict'
import test from 'node:test'
import { browserUuid } from './browser-random.js'

function replaceCrypto(t, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value })
  t.after(() => original ? Object.defineProperty(globalThis, 'crypto', original) : delete globalThis.crypto)
}

test('secure context keeps native randomUUID behavior', t => {
  const expected = '12345678-1234-4abc-8def-123456789abc'
  let calls = 0
  const source = { randomUUID() { assert.equal(this, source); calls++; return expected },
    getRandomValues() { throw new Error('unexpected fallback') } }
  replaceCrypto(t, source)
  assert.equal(browserUuid(), expected); assert.equal(calls, 1)
})

test('getRandomValues generates the RFC 4122 version and variant bits', t => {
  const input = Uint8Array.from({ length: 16 }, (_, i) => i)
  let calls = 0
  const source = { getRandomValues(bytes) { assert.equal(this, source); assert.equal(bytes.length, 16); bytes.set(input); calls++; return bytes } }
  replaceCrypto(t, source)
  assert.equal(browserUuid(), '00010203-0405-4607-8809-0a0b0c0d0e0f')
  assert.equal(calls, 1)
})

test('missing or failing secure randomness fails closed without weak fallback', t => {
  const originalRandom = Math.random, originalNow = Date.now
  Math.random = () => { throw new Error('weak random was used') }
  Date.now = () => { throw new Error('time fallback was used') }
  t.after(() => { Math.random = originalRandom; Date.now = originalNow })
  replaceCrypto(t, undefined)
  assert.throws(() => browserUuid(), /secure_random_unavailable/)
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} })
  assert.throws(() => browserUuid(), /secure_random_unavailable/)
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues() { throw new Error('synthetic RNG failure') } } })
  assert.throws(() => browserUuid(), /synthetic RNG failure/)
})

test('native randomUUID failures remain failures instead of changing HTTPS behavior', t => {
  let fallback = false
  replaceCrypto(t, { randomUUID() { throw new Error('synthetic native failure') }, getRandomValues() { fallback = true } })
  assert.throws(() => browserUuid(), /synthetic native failure/)
  assert.equal(fallback, false)
})
