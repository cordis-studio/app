import { spawn, spawnSync } from 'node:child_process'
import { constants, accessSync, chmodSync, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startPrivateEgressGuard } from './private-egress-guard.mjs'

function privateCredential(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid')
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(descriptor)
    if (!info.isFile() || info.size < 1 || info.size > 2048 ||
        (info.mode & 0o077) !== 0 || typeof process.geteuid !== 'function' || info.uid !== process.geteuid()) throw new Error('invalid')
    const contents = Buffer.alloc(info.size)
    if (readSync(descriptor, contents, 0, contents.length, 0) !== contents.length ||
        fstatSync(descriptor).size !== info.size) throw new Error('invalid')
    const credential = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(contents))
    if (!credential || typeof credential !== 'object' || Array.isArray(credential) ||
        Object.keys(credential).sort().join(',') !== 'password,username' ||
        typeof credential.username !== 'string' || typeof credential.password !== 'string' ||
        !/^[A-Za-z0-9_.-]{1,192}$/.test(credential.username) || !/^[A-Za-z0-9_-]{43}$/.test(credential.password) ||
        Buffer.from(credential.password, 'base64url').toString('base64url') !== credential.password) throw new Error('invalid')
    return credential
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function origin(value, localHttp = false) {
  const url = new URL(value)
  if ((url.protocol !== 'https:' && !(localHttp && url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('invalid')
  return url
}

function configuredGateway(environment) {
  if (environment.CORDISS_PROXY_BIND_HOST !== '127.0.0.1' ||
      !/^[1-9][0-9]{3,4}$/.test(environment.CORDISS_PROXY_BIND_PORT ?? '') ||
      !isAbsolute(environment.CORDISS_PROXY_ENGINE ?? '') ||
      environment.CORDISS_PROXY_TLS_CERT_FILE || environment.CORDISS_PROXY_TLS_KEY_FILE) throw new Error('invalid')
  const port = Number(environment.CORDISS_PROXY_BIND_PORT)
  const endpoint = origin(environment.CORDISS_PROXY_GATEWAY_URL)
  origin(environment.CORDISS_PROXY_SUBSCRIPTION_ORIGIN, true)
  if (port < 1024 || port > 65535 || endpoint.hostname !== '127.0.0.1' || Number(endpoint.port || 443) !== port) {
    throw new Error('invalid')
  }
  return port
}

function noProxy(environment) {
  const tokens = ['localhost', '127.0.0.1', '::1', '[::1]']
  for (const value of [environment.NO_PROXY, environment.no_proxy, environment.CORDISS_EGRESS_NO_PROXY]) {
    if (value === undefined || value === '') continue
    if (value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) throw new Error('invalid')
    for (const token of value.split(',')) {
      if (!token || token.includes('*')) throw new Error('invalid')
      if (!tokens.includes(token)) tokens.push(token)
    }
  }
  return tokens.join(',')
}

function applicationEntry(environment) {
  const preflight = environment.CORDISS_INTERNAL_EGRESS_PREFLIGHT
  if (preflight === undefined) return resolve(fileURLToPath(new URL('../src/main.js', import.meta.url)))
  // Keep the application's storage root on the exact path checked by the NAS entrypoint.
  const dataRoot = '/data'
  if (preflight !== '1' || environment.CORDISS_DATA_DIR !== dataRoot || !lstatSync(dataRoot).isDirectory()) {
    throw new Error('invalid')
  }
  const run = '/run'
  const entry = '/run/cordiss-preflight.mjs'
  const directory = lstatSync(run), script = lstatSync(entry)
  if (!directory.isDirectory() || !script.isFile() || directory.uid !== 0 || script.uid !== 0 ||
      ((directory.mode | script.mode) & 0o022) !== 0) throw new Error('invalid')
  accessSync(entry, constants.R_OK)
  return entry
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 21) || process.execArgv.length ||
      ['NODE_OPTIONS', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'DEBUG', 'SSLKEYLOGFILE'].some(key => process.env[key]) ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('invalid')
  const app = applicationEntry(process.env)
  const port = configuredGateway(process.env)
  const exceptions = noProxy(process.env)
  const credentials = privateCredential(process.env.CORDISS_INTERNAL_EGRESS_FILE)
  let directory, guard, child, termination, shutdownTimer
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
    directory = mkdtempSync(join(tmpdir(), 'cordiss-private-egress-'))
    chmodSync(directory, 0o700)
    const certFile = join(directory, 'gateway-cert.pem'), keyFile = join(directory, 'gateway-key.pem')
    const generated = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '3650', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-out', certFile, '-keyout', keyFile], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' }, timeout: 10_000 })
    if (generated.error || generated.status !== 0) throw new Error('invalid')
    chmodSync(certFile, 0o600)
    chmodSync(keyFile, 0o600)
    guard = await startPrivateEgressGuard({ port, certificate: readFileSync(certFile), ...credentials })
    if (termination) throw new Error('stopped')
    const environment = { ...process.env,
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: guard.url, HTTPS_PROXY: guard.url, NO_PROXY: exceptions,
      CORDISS_PROXY_SUBSCRIPTION_EGRESS: 'loopback', CORDISS_INTERNAL_PROXY_CAPABILITY: '1',
      CORDISS_PROXY_TLS_CERT_FILE: certFile, CORDISS_PROXY_TLS_KEY_FILE: keyFile,
    }
    for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'CORDISS_INTERNAL_EGRESS_FILE']) {
      delete environment[key]
    }
    child = spawn(process.execPath, [app], { env: environment, stdio: 'inherit' })
    const result = await new Promise((resolveExit, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolveExit({ code, signal }))
    })
    process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 143)
  } finally {
    clearTimeout(shutdownTimer)
    try { await guard?.close() }
    finally {
      try { if (directory) rmSync(directory, { recursive: true, force: true }) }
      finally { process.off('SIGINT', onInterrupt); process.off('SIGTERM', onTerminate) }
    }
  }
}

main().catch(() => {
  // Never print exception text, which may contain credentials or private paths.
  process.stderr.write('Private egress setup failed.\n')
  process.exitCode = 1
})
