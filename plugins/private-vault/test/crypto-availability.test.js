import assert from 'node:assert/strict'
import test from 'node:test'
import { createVaultClient } from '../client.js'
import { createEnvelope, openEnvelope, recoverEnvelope, vaultCryptoIssue } from '../crypto.js'
import { moveIntoVault } from '../file-transfer.js'

const credentials = 'a synthetic passphrase'
const storedCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
const storedContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
const nativeCrypto = globalThis.crypto

function setEnvironment(t, crypto, secureContext) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: crypto })
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: secureContext })
  t.after(() => {
    if (storedCrypto) Object.defineProperty(globalThis, 'crypto', storedCrypto)
    else delete globalThis.crypto
    if (storedContext) Object.defineProperty(globalThis, 'isSecureContext', storedContext)
    else delete globalThis.isSecureContext
  })
}

function partialCrypto(missing) {
  const subtle = Object.fromEntries(['importKey', 'deriveKey', 'deriveBits', 'encrypt', 'decrypt']
    .filter(name => name !== missing)
    .map(name => [name, nativeCrypto.subtle[name].bind(nativeCrypto.subtle)]))
  return { getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto), subtle }
}

test('unsupported browser contexts reject all private-space operations before requests or transfer callbacks', async t => {
  const cases = [
    { name: 'insecure browser with crypto present', crypto: nativeCrypto, secure: false, code: 'insecure_context' },
    { name: 'secure browser without crypto', crypto: undefined, secure: true, code: 'crypto_unavailable' },
    { name: 'secure browser without subtle', crypto: { getRandomValues() {} }, secure: true, code: 'crypto_unavailable' },
    { name: 'secure browser missing decrypt', crypto: partialCrypto('decrypt'), secure: true, code: 'crypto_unavailable' },
    { name: 'secure browser missing random generator', crypto: { subtle: nativeCrypto.subtle }, secure: true, code: 'crypto_unavailable' },
  ]
  for (const scenario of cases) {
    await t.test(scenario.name, async t => {
      setEnvironment(t, scenario.crypto, scenario.secure)
      let requests = 0
      const client = createVaultClient({ request() { requests++; throw new Error('Unexpected request') } })
      for (const action of [
        () => client.inspect(),
        () => client.createOuter(credentials),
        () => client.unlockOuter(credentials),
        () => client.unlockSpace(credentials),
        () => client.recoverOuter('CV1-synthetic', credentials),
        () => moveIntoVault({ context: {}, checkAuthorization() { requests++ } }),
      ]) {
        await assert.rejects(action, { name: 'VaultError', code: scenario.code })
      }
      assert.equal(requests, 0)
    })
  }
})

test('loss of browser crypto still permits a staged transaction to be aborted', async t => {
  setEnvironment(t, nativeCrypto, true)
  const requests = []
  const client = createVaultClient({
    async request({ op }) {
      requests.push(op)
      if (op === 'begin') {
        Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false })
        return { transaction: 'synthetic-transaction' }
      }
      if (op === 'abort') return {}
      throw new Error('Unexpected operation')
    },
  })
  await assert.rejects(client.createOuter(credentials), { code: 'insecure_context' })
  assert.deepEqual(requests, ['begin', 'abort'])
})

test('a delayed vault read rejects if crypto disappears before the response', async t => {
  setEnvironment(t, nativeCrypto, true)
  const client = createVaultClient({ async request() {
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false })
    return { object: null }
  } })
  await assert.rejects(client.inspect(), { code: 'insecure_context' })
})

test('a disappearing derivation method is reported as unavailable', async t => {
  const crypto = partialCrypto()
  const importKey = crypto.subtle.importKey
  crypto.subtle.importKey = async (format, key, algorithm, ...rest) => {
    const imported = await importKey(format, key, algorithm, ...rest)
    if (algorithm === 'PBKDF2') delete crypto.subtle.deriveKey
    return imported
  }
  setEnvironment(t, crypto, true)
  await assert.rejects(createEnvelope('root', credentials), { code: 'crypto_unavailable' })
})

test('an unclassifiable browser context fails closed', async t => {
  setEnvironment(t, nativeCrypto, undefined)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else delete globalThis.window
  })
  assert.equal(vaultCryptoIssue(), 'crypto_unavailable')
})

test('unavailable crypto algorithms are not reported as incorrect passwords or recovery codes', async t => {
  const created = await createEnvelope('root', credentials)
  const crypto = partialCrypto()
  crypto.subtle.decrypt = async () => { throw new DOMException('unavailable', 'NotSupportedError') }
  setEnvironment(t, crypto, true)
  await assert.rejects(openEnvelope('root', created.envelope, credentials), { code: 'crypto_unavailable' })

  const importKey = crypto.subtle.importKey
  crypto.subtle.importKey = async (format, key, algorithm, ...rest) => {
    if (algorithm?.name === 'AES-GCM') throw new DOMException('unavailable', 'NotSupportedError')
    return importKey(format, key, algorithm, ...rest)
  }
  await assert.rejects(recoverEnvelope('root', created.envelope, created.recoveryCode, credentials),
    { code: 'crypto_unavailable' })
})

test('supported browser and Node contexts retain normal client operation', async t => {
  setEnvironment(t, nativeCrypto, true)
  let requests = 0
  const client = createVaultClient({ async request(input) {
    requests++
    assert.deepEqual(input, { op: 'get', id: 'root' })
    return { object: null }
  } })
  assert.equal(vaultCryptoIssue(), undefined)
  assert.equal(await client.inspect(), false)
  assert.equal(requests, 1)
})
