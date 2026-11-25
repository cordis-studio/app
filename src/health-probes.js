const identifier = /^[a-z][a-z0-9-]{0,39}$/
const environmentKey = /^[A-Z][A-Z0-9_]{0,127}$/
const subjectId = /^[a-zA-Z0-9_-]{1,128}$/
const requestTimeout = 4_000
const localId = 'local-service'
const loopback = new Set(['127.0.0.1', '[::1]', 'localhost'])

function safeText(value, limit) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !/\p{Cc}/u.test(value)
}

function targetUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/u.test(value)) throw new TypeError('Invalid service URL')
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))) {
    throw new TypeError('Use HTTPS or a loopback HTTP URL without credentials, query parameters, or a fragment.')
  }
  return url.href
}

export function normalizeHealthConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['services', 'localEnabled', 'localLabel', 'localPort', 'localPath', 'intervalSeconds'].includes(key))) {
    throw new TypeError('Invalid service health configuration')
  }
  const { services = [], localEnabled = false, localLabel = 'Local service', localPort = 11434, localPath = '/', intervalSeconds = 30 } = value
  if (typeof localEnabled !== 'boolean' || !safeText(localLabel, 60) || !Number.isInteger(localPort) ||
      localPort < 1 || localPort > 65535 || typeof localPath !== 'string' || localPath.length > 160 ||
      !/^\/(?!\/)[a-zA-Z0-9_./~-]*$/u.test(localPath) || localPath.split('/').some(part => part === '.' || part === '..') ||
      !Number.isInteger(intervalSeconds) || intervalSeconds < 15 || intervalSeconds > 300 ||
      !Array.isArray(services) || services.length > 12) throw new TypeError('Invalid local service or refresh interval')
  const ids = new Set([localId])
  const targets = services.map(service => {
    if (!service || typeof service !== 'object' || Array.isArray(service) ||
        Object.keys(service).some(key => !['id', 'label', 'url', 'subjects', 'tokenEnv'].includes(key))) {
      throw new TypeError('Invalid service entry')
    }
    const { id, label, url, subjects, tokenEnv } = service
    if (typeof id !== 'string' || !identifier.test(id) || ids.has(id) || !safeText(label, 80) ||
        (subjects !== undefined && (!Array.isArray(subjects) || !subjects.length ||
          subjects.length > 256 || !subjects.every(subject => typeof subject === 'string' && subjectId.test(subject)))) ||
        (tokenEnv !== undefined && (typeof tokenEnv !== 'string' || !environmentKey.test(tokenEnv)))) {
      throw new TypeError('Invalid service identity or access list')
    }
    ids.add(id)
    return { id, label: label.trim(), url: targetUrl(url), subjects, tokenEnv }
  })
  if (localEnabled) targets.unshift({ id: localId, label: localLabel.trim(), url: `http://127.0.0.1:${localPort}${localPath}` })
  return { targets, intervalSeconds }
}

export async function sampleService(target, lifecycle, fetcher = fetch, environment = process.env) {
  const checkedAt = new Date().toISOString()
  const token = target.tokenEnv && environment[target.tokenEnv]
  const empty = { id: target.id, label: target.label, checkedAt, latencyMs: null, httpStatus: null }
  if (target.tokenEnv && !token) return { ...empty, status: 'credentials' }
  const timeout = AbortSignal.timeout(requestTimeout)
  const signal = AbortSignal.any([lifecycle, timeout])
  const started = performance.now()
  try {
    const response = await fetcher(target.url, {
      method: 'GET', signal, redirect: 'manual', headers: token ? { Authorization: 'Bearer ' + token } : undefined,
    })
    const observed = Math.round(performance.now() - started)
    const status = response.status
    await response.body?.cancel().catch(() => {})
    const health = status >= 200 && status < 300 ? 'healthy'
      : status >= 300 && status < 400 ? 'redirect'
      : status === 401 || status === 403 ? 'restricted'
      : 'unhealthy'
    return { ...empty, status: health, httpStatus: status, latencyMs: observed }
  } catch {
    return { ...empty, status: timeout.aborted ? 'timeout' : 'offline' }
  }
}

