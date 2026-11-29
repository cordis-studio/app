import { Resolver } from 'node:dns/promises'
import { allowedAddress } from './gateway-resolver-v2.js'
import { canonical, startWireBridge, trustedResolverFamily } from './google-dns-tcp-wire.js'

const hosts = new Set(['oauth2.googleapis.com', 'www.googleapis.com'])
const slots = 2
const queueLimit = 8
const answerLimit = 128
const queryTimeout = 3_000
const operationTimeout = 5_000
const key = Symbol.for('@personal-platform/proxy-services/explicit-google-dns-tcp-v1')
const pool = globalThis[key] ??= { active: 0, waiting: [] }

const fail = code => Object.assign(new Error(code), { code })

function acquire(signal) {
  signal.throwIfAborted()
  if (pool.active < slots && pool.waiting.length === 0) {
    pool.active++
    return
  }
  if (pool.waiting.length >= queueLimit) throw fail('explicit_google_dns_saturated')
  return new Promise((resolve, reject) => {
    const entry = {
      start() {
        signal.removeEventListener('abort', abort)
        pool.active++
        resolve()
      },
    }
    function abort() {
      const i = pool.waiting.indexOf(entry)
      if (i >= 0) pool.waiting.splice(i, 1)
      reject(signal.reason)
    }
    pool.waiting.push(entry)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function release() {
  pool.active--
  pool.waiting.shift()?.start()
}

function validateServer(address, port) {
  if (!trustedResolverFamily(address) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw fail('invalid_explicit_google_dns_config')
  }
}

export function parseGoogleDnsTcp(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 70 || value !== value.trim()) {
    throw fail('invalid_explicit_google_dns_config')
  }
  if (trustedResolverFamily(value)) return { address: value, port: 53 }
  const match = /^(?:([0-9.]+)|\[([a-fA-F0-9:.]+)\]):([1-9][0-9]{0,4})$/.exec(value)
  if (!match || trustedResolverFamily(match[1] ?? match[2]) !== (match[1] ? 4 : 6)) {
    throw fail('invalid_explicit_google_dns_config')
  }
  const address = match[1] ?? match[2], port = Number(match[3])
  validateServer(address, port)
  return { address, port }
}

function requireCurrent(signal, expiresAt) {
  signal.throwIfAborted()
  if (performance.now() >= expiresAt) throw new DOMException('Google DNS deadline exceeded', 'TimeoutError')
}

export function createGoogleDnsTcpResolver(value) {
  const { address, port } = parseGoogleDnsTcp(value)
  return async (host, signal) => {
    if (!hosts.has(host)) throw fail('explicit_google_dns_target_denied')
    const expiresAt = performance.now() + operationTimeout
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(operationTimeout)])
    await acquire(deadline)
    let bridge, selected
    let operation = deadline
    try {
      requireCurrent(deadline, expiresAt)
      bridge = await startWireBridge({ address, port, host, signal: deadline, allowedAddress })
      operation = AbortSignal.any([deadline, bridge.signal])
      requireCurrent(operation, expiresAt)
      const resolver = new Resolver({ timeout: queryTimeout, tries: 1 })
      resolver.setServers([bridge.server])
      const cancel = () => resolver.cancel()
      operation.addEventListener('abort', cancel, { once: true })
      try {
        let failed
        const query = method => Promise.resolve().then(() => {
          operation.throwIfAborted()
          if (failed) throw failed
          return resolver[method](host + '.')
        }).catch(error => {
          if (error?.code !== 'ENODATA' && !operation.aborted && !failed) {
            failed = error
            cancel()
          }
          throw error
        })
        const families = await Promise.allSettled([query('resolve4'), query('resolve6')])
        operation.throwIfAborted()
        const addresses = []
        for (const [index, result] of families.entries()) {
          const family = index === 0 ? 4 : 6
          const proof = bridge.result(family)
          if (result.status === 'rejected') {
            if (result.reason?.code === 'ENODATA' && proof?.kind === 'nodata') continue
            throw fail('explicit_google_dns_lookup_failed')
          }
          const values = result.value
          if (!Array.isArray(values) || values.length === 0 || addresses.length + values.length > answerLimit ||
              !values.every(address => allowedAddress({ address, family })) || proof?.kind !== 'address') {
            throw fail('explicit_google_dns_answer_denied')
          }
          const decoded = new Set(values.map(canonical))
          const proven = new Set(proof.addresses.map(canonical))
          if (decoded.size !== proven.size || ![...decoded].every(address => proven.has(address))) {
            throw fail('explicit_google_dns_answer_denied')
          }
          addresses.push(...values)
        }
        if (addresses.length === 0) throw fail('explicit_google_dns_answer_denied')
        selected = addresses[0]
      } finally { operation.removeEventListener('abort', cancel) }
    } finally {
      try { await bridge?.close() }
      catch {
        // The bridge may still own resources. Do not admit another operation
        // against an unconfirmed close or publish the selected address.
        throw fail('explicit_google_dns_cleanup_failed')
      }
      release()
    }
    // Cleanup can suspend past the caller's or this resolver's own deadline.
    // Check the monotonic clock even if the timeout event has not run yet.
    requireCurrent(operation, expiresAt)
    return selected
  }
}
