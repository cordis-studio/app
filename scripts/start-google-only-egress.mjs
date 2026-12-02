import { spawn } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { constants, accessSync, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

// Verifier is intentionally supplied by the device release owner, never by an
// environment-provided module or digest. Its absence is a startup failure.
const launcherKeys = ['CORDISS_GOOGLE_GUARD_PORT', 'CORDISS_GOOGLE_GUARD_CERT_FILE', 'CORDISS_GOOGLE_GUARD_CREDENTIAL_FILE',
  'CORDISS_GOOGLE_GUARD_API_RESOLUTION', 'CORDISS_GOOGLE_GUARD_IMAGE_RESOLUTION']
const conflictKeys = ['CORDISS_GOOGLE_EGRESS_REQUIRED', 'CORDISS_GOOGLE_EGRESS_PROXY',
  'CORDISS_INTERNAL_EGRESS_REQUIRED', 'CORDISS_INTERNAL_EGRESS_PROXY']

function readRegular(path, { limit, privateFile = false } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid')
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(descriptor)
    if (!info.isFile() || info.size < 1 || info.size > limit || typeof process.geteuid !== 'function' ||
        (privateFile ? info.uid !== process.geteuid() || (info.mode & 0o077) !== 0
          : ![0, process.geteuid()].includes(info.uid) || (info.mode & 0o022) !== 0)) throw new Error('invalid')
    const bytes = Buffer.alloc(info.size)
    if (readSync(descriptor, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error('invalid')
    const after = fstatSync(descriptor)
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error('invalid')
    return bytes
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function privateCredential(path) {
  const bytes = readRegular(path, { limit: 2048, privateFile: true })
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join(',') !== 'password,username' ||
        typeof value.username !== 'string' || !/^[A-Za-z0-9_.-]{1,192}$/.test(value.username) ||
        typeof value.password !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.password) ||
        Buffer.from(value.password, 'base64url').length !== 32 ||
        Buffer.from(value.password, 'base64url').toString('base64url') !== value.password) throw new Error('invalid')
    return value
  } finally { bytes.fill(0) }
}

function applicationEntry(environment) {
  const preflight = environment.CORDISS_INTERNAL_EGRESS_PREFLIGHT
  const dataRoot = '/data'
  if (preflight !== '1' || environment.CORDISS_DATA_DIR !== dataRoot || !lstatSync(dataRoot).isDirectory()) throw new Error('invalid')
  const run = '/run'
  const entry = '/run/cordiss-preflight.mjs'
  const directory = lstatSync(run), script = lstatSync(entry)
  if (!directory.isDirectory() || !script.isFile() || directory.uid !== 0 || script.uid !== 0 ||
      ((directory.mode | script.mode) & 0o022) !== 0) throw new Error('invalid')
  accessSync(entry, constants.R_OK)
  return entry
}

function gatewayPort(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,4}$/.test(value)) throw new Error('invalid')
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port > 65535) throw new Error('invalid')
  return port
}

async function main() {
  const googleGatewayDnsTcp = process.env.CORDISS_GOOGLE_GATEWAY_DNS_TCP
  delete process.env.CORDISS_GOOGLE_GATEWAY_DNS_TCP
  const googleApiResolution = process.env.CORDISS_GOOGLE_GUARD_API_RESOLUTION
  const googleImageResolution = process.env.CORDISS_GOOGLE_GUARD_IMAGE_RESOLUTION
  const fishMcpEgress = process.env.CORDISS_FISH_MCP_EGRESS
  if (googleGatewayDnsTcp !== undefined && googleApiResolution !== 'gateway-v1') throw new Error('invalid')
  if (fishMcpEgress !== undefined && (fishMcpEgress !== '1' || googleApiResolution !== 'gateway-v1')) throw new Error('invalid')
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 21) || process.execArgv.length || process.argv.length !== 2 ||
      ['NODE_OPTIONS', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'DEBUG', 'SSLKEYLOGFILE'].some(key => process.env[key]) ||
      process.env.NODE_USE_ENV_PROXY === '1' || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      conflictKeys.some(key => Object.hasOwn(process.env, key)) ||
      Object.keys(process.env).some(key => key.startsWith('CORDISS_GOOGLE_EGRESS_') ||
        key.startsWith('CORDISS_GOOGLE_GUARD_') && !launcherKeys.includes(key))) throw new Error('invalid')
  const app = applicationEntry(process.env)
  const releaseRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
  const preflightPath = app
  const port = gatewayPort(process.env.CORDISS_GOOGLE_GUARD_PORT)
  const { verifyGoogleOnlyRelease } = await import('./verify-google-only-release.mjs')
  if (typeof verifyGoogleOnlyRelease !== 'function') throw new Error('invalid')
  const verified = await verifyGoogleOnlyRelease({ releaseRoot, preflightPath })
  if (!verified || !Number.isSafeInteger(verified.gatewayPort) || verified.gatewayPort !== port ||
      typeof verified.gatewayCertificateSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(verified.gatewayCertificateSha256)) {
    throw new Error('invalid')
  }
  const certificate = readRegular(process.env.CORDISS_GOOGLE_GUARD_CERT_FILE, { limit: 128 * 1024 })
  const identity = new X509Certificate(certificate)
  const fingerprint = createHash('sha256').update(identity.raw).digest('hex')
  if (identity.checkIP('127.0.0.1') !== '127.0.0.1' || fingerprint !== verified.gatewayCertificateSha256) throw new Error('invalid')
  // Do not evaluate the guard module before the independent release and
  // certificate checks; the verifier must cover it on an immutable release.
  const guardModule = await import('./google-private-egress-guard.mjs')
  const { startPrivateEgressGuard } = guardModule
  if (typeof startPrivateEgressGuard !== 'function') throw new Error('invalid')
  if (fishMcpEgress === '1' && guardModule.fishMcpGatewayResolutionGuardContractVersion !== 1) throw new Error('invalid')
  const { googleGatewayGuardOptions, googleEgressChildEnvironment, normalizeGoogleGatewayDnsTcp } = await import('../src/google-egress.js')
  const resolutionOptions = googleGatewayGuardOptions(googleApiResolution, guardModule, googleImageResolution)
  const credentials = privateCredential(process.env.CORDISS_GOOGLE_GUARD_CREDENTIAL_FILE)
  let guard, child, termination, shutdownTimer
  const forwardSignal = signal => {
    const repeated = Boolean(termination)
    termination ??= signal
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(repeated ? 'SIGKILL' : signal)
      shutdownTimer ??= setTimeout(() => child.kill('SIGKILL'), 8_000)
    }
  }
  const onInterrupt = () => forwardSignal('SIGINT')
  const onTerminate = () => forwardSignal('SIGTERM')
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  try {
    guard = await startPrivateEgressGuard({ port, certificate, ...credentials, ...resolutionOptions,
      ...(fishMcpEgress === '1' && { fishMcpResolveEnabled: true }) })
    if (termination) throw new Error('stopped')
    const environment = googleEgressChildEnvironment(process.env, guard, googleApiResolution, googleImageResolution)
    if (googleGatewayDnsTcp !== undefined) environment.CORDISS_GOOGLE_GATEWAY_DNS_TCP = normalizeGoogleGatewayDnsTcp(googleGatewayDnsTcp)
    child = spawn(process.execPath, [app], { env: environment, stdio: 'inherit' })
    const result = await new Promise((resolveExit, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolveExit({ code, signal }))
    })
    process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 143)
  } finally {
    clearTimeout(shutdownTimer)
    try { await guard?.close() }
    finally { process.off('SIGINT', onInterrupt); process.off('SIGTERM', onTerminate) }
  }
}

main().catch(() => {
  // Errors can carry private paths or authorization data; never print them.
  process.stderr.write('Google egress setup failed.\n')
  process.exitCode = 1
})
