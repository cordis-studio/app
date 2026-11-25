import { request as httpRequest } from 'node:http'
import { isIPv4 } from 'node:net'
import { pathToFileURL } from 'node:url'

export const unixProbePaths = Object.freeze({
  http: '/run/cordiss-ipc/http/app.sock',
  https: '/run/cordiss-ipc/https/https.sock',
})
const probePath = '/v1/status'
const probeAddress = '127.0.0.1'
const maxResponseBytes = 512
const expectedBody = /^[ \t\r\n]*\{[ \t\r\n]*"status"[ \t\r\n]*:[ \t\r\n]*"ok"[ \t\r\n]*\}[ \t\r\n]*$/
const defaultTimeoutMs = 1800
const entrypoints = ['http', 'https']

class ProbeConfigurationError extends Error {
  constructor() {
    super('invalid_probe_configuration')
    this.name = 'ProbeConfigurationError'
  }
}

function isLanHost(host) {
  if (isIPv4(host)) {
    const [first, second] = host.split('.').map(Number)
    return first === 10 || first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168
  }
  return host.endsWith('.local') && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(host)
}

function originAuthority(value, scheme) {
  let parsed
  try { parsed = typeof value === 'string' ? new URL(value) : null } catch { throw new ProbeConfigurationError() }
  if (!parsed || parsed.origin !== value || parsed.protocol !== scheme + ':' ||
      !isLanHost(parsed.hostname) || Number(parsed.port) < 1024) {
    throw new ProbeConfigurationError()
  }
  return { host: parsed.host, port: parsed.port }
}

function failureFor(signal) {
  return signal.aborted ? 'timeout' : 'unavailable'
}

async function responseStatus(response, signal) {
  if (response.statusCode !== 200) {
    response.destroy()
    return response.statusCode === 503 ? 'not_ready' : 'unexpected_status'
  }
  const contentType = response.headers['content-type']
  if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    response.destroy()
    return 'unexpected_body'
  }
  const chunks = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += chunk.length
      if (size > maxResponseBytes) {
        response.destroy()
        return 'unexpected_body'
      }
      chunks.push(chunk)
    }
  } catch {
    return failureFor(signal)
  }
  if (signal.aborted) return 'timeout'
  const body = Buffer.concat(chunks).toString('utf8')
  return body.match(expectedBody)?.[0] === body ? 'ok' : 'unexpected_body'
}

function probeListener(entrypoint, authority, request, signal) {
  return new Promise(resolve => {
    try {
      const client = request({
        method: 'GET',
        path: probePath,
        socketPath: unixProbePaths[entrypoint],
        setHost: false,
        headers: { Host: authority.host, 'X-Cordiss-Client-IP': probeAddress },
        agent: false,
        signal,
      }, response => {
        void responseStatus(response, signal).then(resolve, () => resolve(failureFor(signal)))
      })
      client.once('error', () => resolve(failureFor(signal)))
      client.end()
    } catch {
      resolve(failureFor(signal))
    }
  })
}

// The request dependency is for isolated tests. The CLI always uses node:http
// and its two fixed Host-side Unix paths, irrespective of deployment variables.
export async function probeUnixListeners({ httpOrigin, httpsOrigin } = {},
  { request = httpRequest, timeoutMs = defaultTimeoutMs } = {}) {
  const authorities = [originAuthority(httpOrigin, 'http'), originAuthority(httpsOrigin, 'https')]
  if (authorities[0].port === authorities[1].port || typeof request !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2500) {
    throw new ProbeConfigurationError()
  }
  const signal = AbortSignal.timeout(timeoutMs)
  const outcomes = await Promise.all(entrypoints.map((entrypoint, index) =>
    probeListener(entrypoint, authorities[index], request, signal)))
  const listeners = Object.freeze(Object.fromEntries(entrypoints.map((entrypoint, index) => [entrypoint, outcomes[index]])))
  return Object.freeze({ ok: outcomes.every(outcome => outcome === 'ok'), listeners })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.geteuid?.() !== 1000) {
    console.error('unix_probe_unexpected_uid')
    process.exitCode = 1
  } else {
    try {
      const { ok, listeners } = await probeUnixListeners({
        httpOrigin: process.env.CORDISS_HEALTH_HTTP_ORIGIN,
        httpsOrigin: process.env.CORDISS_HEALTH_HTTPS_ORIGIN,
      })
      if (!ok) {
        console.error('unix_probe_unsuccessful http=' + listeners.http + ' https=' + listeners.https)
        process.exitCode = 1
      }
    } catch {
      console.error('unix_probe_configuration_error')
      process.exitCode = 1
    }
  }
}
