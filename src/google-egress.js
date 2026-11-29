import { isIP } from 'node:net'
import { types } from 'node:util'

// A launch-scoped capability; it is never persisted or included in errors.
const requiredKey = 'CORDISS_GOOGLE_EGRESS_REQUIRED'
const capabilityKey = 'CORDISS_GOOGLE_EGRESS_PROXY'
const resolutionKey = 'CORDISS_GOOGLE_EGRESS_API_RESOLUTION'
const guardContractKey = 'CORDISS_GOOGLE_EGRESS_GUARD_RESOLUTION_CONTRACT'
const imageResolutionKey = 'CORDISS_GOOGLE_EGRESS_IMAGE_RESOLUTION'
const guardImageContractKey = 'CORDISS_GOOGLE_EGRESS_GUARD_IMAGE_RESOLUTION_CONTRACT'
const keys = ['version', 'host', 'port', 'username', 'password']
const invalid = () => new Error('Invalid internal egress configuration')

function googleDnsFamily(address) {
  const family = typeof address === 'string' && !address.includes('%') ? isIP(address) : 0
  if (family === 4) return address === '0.0.0.0' ? 0 : 4
  if (family !== 6 || ['[::]', '[::ffff:0:0]'].includes(new URL(`http://[${address}]`).hostname)) return 0
  return 6
}

// Keep an invalid opt-in selected so an older backend cannot ignore the mode.
export function normalizeGoogleGatewayDnsTcp(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.length || value.length > 70 || value !== value.trim()) return '!'
  if (googleDnsFamily(value)) return value
  const match = /^(?:([0-9.]+)|\[([a-fA-F0-9:.]+)\]):([1-9][0-9]{0,4})$/.exec(value)
  if (!match || googleDnsFamily(match[1] ?? match[2]) !== (match[1] ? 4 : 6) || Number(match[3]) > 65535) return '!'
  return value
}

export function validateGoogleEgress(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length ||
      Object.keys(value).join(',') !== keys.join(',')) throw invalid()
  const fields = Object.getOwnPropertyDescriptors(value)
  if (keys.some(key => !fields[key] || !Object.hasOwn(fields[key], 'value') || !fields[key].enumerable) ||
      value.version !== 1 || value.host !== '127.0.0.1' || !Number.isSafeInteger(value.port) ||
      value.port < 1 || value.port > 65535 || typeof value.username !== 'string' ||
      !/^internal-[0-9a-f]{24}$/.test(value.username) || typeof value.password !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.password)) throw invalid()
  const decoded = Buffer.from(value.password, 'base64url')
  try {
    if (decoded.length !== 32 || decoded.toString('base64url') !== value.password) throw invalid()
  } finally { decoded.fill(0) }
  return Object.freeze({ version: 1, host: value.host, port: value.port,
    username: value.username, password: value.password })
}

export function consumeGoogleEgress(environment) {
  const required = environment[requiredKey]
  const raw = environment[capabilityKey]
  delete environment[requiredKey]
  delete environment[capabilityKey]
  if (required === undefined && raw === undefined) return undefined
  if (required !== '1' || typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > 512) throw invalid()
  try {
    const decoded = JSON.parse(raw)
    const capability = validateGoogleEgress(decoded)
    if (JSON.stringify(capability) !== raw) throw invalid()
    return capability
  } catch { throw invalid() }
}

// The caller is the trusted launcher, not HTTP or user configuration. Keep
// the v1 egress capability unchanged: the DNS mode and guard contract are
// separate, launch-scoped assertions and are consumed before other imports.
export function consumeGoogleEgressLaunch(environment) {
  const resolution = environment[resolutionKey]
  const guardContract = environment[guardContractKey]
  const imageResolution = environment[imageResolutionKey]
  const guardImageContract = environment[guardImageContractKey]
  delete environment[resolutionKey]
  delete environment[guardContractKey]
  delete environment[imageResolutionKey]
  delete environment[guardImageContractKey]
  const internalEgress = consumeGoogleEgress(environment)
  if (resolution === undefined && guardContract === undefined && imageResolution === undefined && guardImageContract === undefined) {
    return { internalEgress }
  }
  if (!internalEgress || (resolution !== undefined || guardContract !== undefined) &&
      (resolution !== 'gateway-v1' || guardContract !== '1') ||
      (imageResolution !== undefined || guardImageContract !== undefined) &&
      (imageResolution !== 'gateway-image-v1' || guardImageContract !== '1')) throw invalid()
  const policy = { version: 1,
    ...(resolution !== undefined && { googleApi: { resolution } }),
    ...(imageResolution !== undefined && { googleImage: { resolution: imageResolution } }) }
  return { internalEgress, serviceEgressPolicy: validateServiceEgressPolicy(policy),
    ...(resolution !== undefined && { guardGatewayResolutionContractVersion: 1 }),
    ...(imageResolution !== undefined && { guardGatewayImageResolutionContractVersion: 1 }) }
}

function strictPolicyRecord(value, allowed, required) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) throw invalid()
  const keys = Reflect.ownKeys(value)
  const fields = Object.getOwnPropertyDescriptors(value)
  if (keys.some(key => typeof key !== 'string' || !allowed.includes(key) ||
      !fields[key].enumerable || !Object.hasOwn(fields[key], 'value')) ||
      required.some(key => !Object.hasOwn(fields, key))) throw invalid()
  return fields
}

export function validateServiceEgressPolicy(value) {
  if (value === undefined) return undefined
  const policy = strictPolicyRecord(value, ['version', 'googleApi', 'googleImage'], ['version'])
  if (policy.version.value !== 1) throw invalid()
  const result = { version: 1 }
  for (const [name, expected] of [['googleApi', 'gateway-v1'], ['googleImage', 'gateway-image-v1']]) {
    if (!Object.hasOwn(policy, name) || policy[name].value === undefined) continue
    const entry = strictPolicyRecord(policy[name].value, ['resolution'], ['resolution'])
    if (entry.resolution.value !== expected) throw invalid()
    result[name] = Object.freeze({ resolution: expected })
  }
  return Object.freeze(result)
}

export function requireGoogleApiResolution({ serviceEgressPolicy, internalEgress,
  guardGatewayResolutionContractVersion, externalStorageGatewayResolutionContractVersion }) {
  const policy = validateServiceEgressPolicy(serviceEgressPolicy)
  const googleApiResolution = policy?.googleApi?.resolution
  if (googleApiResolution === undefined) {
    if (guardGatewayResolutionContractVersion !== undefined) throw invalid()
    return undefined
  }
  if (googleApiResolution !== 'gateway-v1' || guardGatewayResolutionContractVersion !== 1 ||
      externalStorageGatewayResolutionContractVersion !== 1 || internalEgress === undefined) throw invalid()
  validateGoogleEgress(internalEgress)
  return googleApiResolution
}

export function requireGoogleImageResolution({ serviceEgressPolicy, internalEgress,
  guardGatewayImageResolutionContractVersion, externalStorageGatewayImageResolutionContractVersion }) {
  const policy = validateServiceEgressPolicy(serviceEgressPolicy)
  const googleImageResolution = policy?.googleImage?.resolution
  if (googleImageResolution === undefined) {
    if (guardGatewayImageResolutionContractVersion !== undefined) throw invalid()
    return undefined
  }
  if (googleImageResolution !== 'gateway-image-v1' || guardGatewayImageResolutionContractVersion !== 1 ||
      externalStorageGatewayImageResolutionContractVersion !== 1 || internalEgress === undefined) throw invalid()
  validateGoogleEgress(internalEgress)
  return googleImageResolution
}

// These checks attest to the verified guard implementation and its enabled
// mode only. Gateway runtime capability is checked later by the guard on an
// authenticated TLS connection; waiting for it before spawning Host would
// deadlock when the gateway is a Host plugin.
export function googleGatewayGuardOptions(googleApiResolution, guardModule, googleImageResolution) {
  const result = {}
  if (googleApiResolution !== undefined) {
    if (googleApiResolution !== 'gateway-v1' || guardModule?.googleGatewayResolutionGuardContractVersion !== 1) throw invalid()
    result.gatewayResolveEnabled = true
  }
  if (googleImageResolution !== undefined) {
    if (googleImageResolution !== 'gateway-image-v1' || guardModule?.googleGatewayImageResolutionGuardContractVersion !== 1) throw invalid()
    result.gatewayImageResolveEnabled = true
  }
  return result
}

export function googleEgressChildEnvironment(environment, guard, googleApiResolution, googleImageResolution) {
  if (!environment || typeof environment !== 'object' || !guard || typeof guard !== 'object' ||
      typeof guard.close !== 'function' ||
      Object.keys(environment).some(key => key.startsWith('CORDISS_GOOGLE_EGRESS_'))) throw invalid()
  if (googleApiResolution !== undefined &&
      (googleApiResolution !== 'gateway-v1' || guard.gatewayResolveContractVersion !== 1)) throw invalid()
  if (googleImageResolution !== undefined &&
      (googleImageResolution !== 'gateway-image-v1' || guard.gatewayImageResolveContractVersion !== 1)) throw invalid()
  const endpoint = validateGoogleEgress(guard.endpoint)
  const child = { ...environment, [requiredKey]: '1', [capabilityKey]: JSON.stringify(endpoint) }
  for (const key of ['CORDISS_GOOGLE_GUARD_PORT', 'CORDISS_GOOGLE_GUARD_CERT_FILE',
    'CORDISS_GOOGLE_GUARD_CREDENTIAL_FILE', 'CORDISS_GOOGLE_GUARD_API_RESOLUTION',
    'CORDISS_GOOGLE_GUARD_IMAGE_RESOLUTION']) delete child[key]
  if (googleApiResolution === 'gateway-v1') {
    child[resolutionKey] = googleApiResolution
    child[guardContractKey] = '1'
  }
  if (googleImageResolution === 'gateway-image-v1') {
    child[imageResolutionKey] = googleImageResolution
    child[guardImageContractKey] = '1'
  }
  return child
}
