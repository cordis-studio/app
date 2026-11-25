import { randomUUID } from 'node:crypto'
import { ensureGatewayState } from './gateway.js'

const permission = 'device:read'
const providers = new Set(['ollama', 'openai-compatible'])
const localCapabilities = new Set(['chat', 'responses', 'embeddings'])
const localId = 'local'
const maxJsonBytes = 1024 * 1024
const timeoutMs = 3500
const notFound = Object.freeze({ error: 'not_found' })
const invalid = Object.freeze({ error: 'invalid_input' })
const control = /[\p{Cc}\p{Cf}\p{Cs}]/u

function string(value, limit = 160) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || control.test(value)) return null
  return value.trim()
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function date(value) {
  if (typeof value !== 'string') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
}

function record(value) {
  return value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

function baseURL(input, provider) {
  if (typeof input !== 'string' || input.length > 2048 || /[\s\\]/u.test(input)) throw new TypeError('Invalid model service URL')
  let url
  try { url = new URL(input) } catch { throw new TypeError('Invalid model service URL') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Invalid model service URL')
  }
  if (/%(?:2f|5c)/i.test(url.pathname)) throw new TypeError('Invalid model service base path')
  let path = url.pathname.replace(/\/+$/, '')
  if (provider === 'openai-compatible' && !path.endsWith('/v1')) path += '/v1'
  url.pathname = path + '/'
  return url
}

export function normalizeModelServices(services = []) {
  if (!Array.isArray(services)) throw new TypeError('Invalid model services list')
  const seen = new Set([localId])
  return services.map(source => {
    if (!record(source) || Object.keys(source).some(key => !['id', 'label', 'provider', 'url', 'subjects', 'tokenEnv'].includes(key))) {
      throw new TypeError('Invalid model service fields')
    }
    const { id, provider, subjects, tokenEnv } = source
    const label = string(source.label, 100)
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(id) || seen.has(id) || !label || !providers.has(provider)) {
      throw new TypeError('Invalid model service identity')
    }
    if (subjects !== undefined && (!Array.isArray(subjects) || !subjects.length || subjects.length > 256 ||
        !subjects.every(subject => typeof subject === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(subject)))) {
      throw new TypeError('Invalid model service subjects')
    }
    const url = baseURL(source.url, provider)
    if (tokenEnv !== undefined && (typeof tokenEnv !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(tokenEnv) ||
        (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
      throw new TypeError('Bearer credentials require HTTPS or a loopback model service')
    }
    seen.add(id)
    return { id, label, provider, url: url.href, ...(subjects !== undefined && { subjects: [...new Set(subjects)] }),
      ...(tokenEnv !== undefined && { tokenEnv }) }
  })
}

export function normalizeModelServiceConfig(config = {}) {
  if (!record(config) || Object.keys(config).some(key => !['localEnabled', 'localProvider', 'localPort', 'services'].includes(key))) {
    throw new TypeError('Invalid model service settings')
  }
  const { localEnabled = false, localProvider = 'ollama', localPort = 11434, services = [] } = config
  if (typeof localEnabled !== 'boolean' || !providers.has(localProvider) || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new TypeError('Invalid local model service settings')
  }
  return { localEnabled, localProvider, localPort, services: normalizeModelServices(services) }
}

class ServiceFailure extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

async function readJson(response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    throw new ServiceFailure(response.status === 401 || response.status === 403 ? 'authorization' : 'unreachable')
  }
  const length = Number(response.headers.get('content-length'))
  if (length > maxJsonBytes) {
    await response.body.cancel()
    throw new ServiceFailure('invalid_response')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxJsonBytes) throw new ServiceFailure('invalid_response')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new ServiceFailure('invalid_response')
  }
}

function remote(fetcher, service, signal) {
  const headers = { Accept: 'application/json' }
  if (service.tokenEnv) {
    const token = process.env[service.tokenEnv]
    if (!token) throw new ServiceFailure('credentials')
    headers.Authorization = 'Bearer ' + token
  }
  return async (path, input) => {
    const response = await fetcher(new URL(path, service.url), {
      signal, redirect: 'error', cache: 'no-store', method: input ? 'POST' : 'GET',
      headers: input ? { ...headers, 'Content-Type': 'application/json' } : headers,
      ...(input && { body: JSON.stringify(input) }),
    })
    return readJson(response)
  }
}

function ollamaId(row) {
  return string(row?.model, 320) ?? string(row?.name, 320)
}

function basicFields(details) {
  return {
    family: string(details?.family), format: string(details?.format), parameters: string(details?.parameter_size),
    quantization: string(details?.quantization_level),
  }
}

function boundedModels(rows, identify, project) {
  if (!Array.isArray(rows)) throw new ServiceFailure('invalid_response')
  const result = new Map()
  for (const row of rows) {
    const id = identify(row)
    if (id && !result.has(id)) result.set(id, project(row, id))
  }
  const models = [...result.values()].sort((first, second) => Number(second.runtime !== null) - Number(first.runtime !== null) ||
    first.id.localeCompare(second.id))
  return { models, truncated: false }
}

async function inventory(read, provider) {
  if (provider === 'openai-compatible') {
    const list = await read('models')
    return { ...boundedModels(list?.data, row => string(row?.id, 320), (row, id) => ({
      id, owner: string(row.owned_by), size: null, updatedAt: null, ...basicFields(), runtime: null,
    })), version: null, runtimeAvailable: false }
  }
  const [tags, running, version] = await Promise.allSettled([read('api/tags'), read('api/ps'), read('api/version')])
  if (tags.status !== 'fulfilled') throw tags.reason
  const runtimeAvailable = running.status === 'fulfilled' && Array.isArray(running.value?.models)
  const runtimes = new Map()
  if (runtimeAvailable) {
    for (const row of running.value.models) {
      const id = ollamaId(row)
      if (id && !runtimes.has(id)) runtimes.set(id, {
        size: count(row.size), vram: count(row.size_vram), contextLength: count(row.context_length), expiresAt: date(row.expires_at),
      })
    }
  }
  return { ...boundedModels(tags.value?.models, ollamaId, (row, id) => ({
    id, owner: null, size: count(row.size), updatedAt: date(row.modified_at), ...basicFields(row.details), runtime: runtimes.get(id) ?? null,
  })), version: version.status === 'fulfilled' ? string(version.value?.version, 64) : null, runtimeAvailable }
}

function parseQuery(request, names) {
  const query = new URL(request.url, 'http://localhost').searchParams
  if (query.size !== names.length || !names.every(name => query.getAll(name).length === 1)) return null
  return Object.fromEntries(names.map(name => [name, query.get(name)]))
}

export function registerModelServices({ route, effect, pluginState }, input, { respond = (_status, body) => body, fetcher = fetch } = {}) {
  const config = normalizeModelServiceConfig(input)
  const { services } = config
  const legacy = { enabled: config.localEnabled, provider: config.localProvider, port: config.localPort }
  const legacyFingerprint = JSON.stringify(legacy)
  const hasState = Boolean(pluginState && typeof pluginState.read === 'function' && typeof pluginState.update === 'function')
  function savedLocal(root) {
    const entry = root?.localModelUpstreamV1
    if (entry === undefined) return null
    if (!record(entry) || entry.version !== 1 || typeof entry.active !== 'boolean' || typeof entry.enabled !== 'boolean' ||
        !providers.has(entry.provider) || !Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535 ||
        typeof entry.gatewayEnabled !== 'boolean' || !Array.isArray(entry.models) || !Array.isArray(entry.capabilities) ||
        !record(entry.modelCapabilities) || !(entry.gatewaySourceId === null || typeof entry.gatewaySourceId === 'string') ||
        !Number.isSafeInteger(entry.revision) || entry.revision < 1 || typeof entry.legacyFingerprint !== 'string') {
      throw new Error('Invalid local model settings')
    }
    return entry
  }
  // A later explicit edit of the legacy plugin settings supersedes the new
  // override. Mark it inactive once so reverting legacy settings cannot
  // unexpectedly reactivate an old override on a future plugin reload.
  if (hasState) {
    const previous = savedLocal(pluginState.read())
    if (previous?.active && previous.legacyFingerprint !== legacyFingerprint) pluginState.update(root => {
      const current = savedLocal(root)
      if (current?.active && current.legacyFingerprint !== legacyFingerprint) {
        if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error('Local settings revision exhausted')
        current.active = false; current.revision++
        if (current.gatewaySourceId) {
          const source = ensureGatewayState(root).upstreams.find(item => item.id === current.gatewaySourceId && item.localModelService)
          if (!source) throw new Error('Missing local gateway source')
          source.enabled = false
        }
      }
    })
  }
  function localSettings(root) {
    const entry = savedLocal(root)
    const current = entry?.active && entry.legacyFingerprint === legacyFingerprint ? entry : legacy
    const fromOverride = current === entry
    return { enabled: current.enabled, provider: current.provider, port: current.port, revision: entry?.revision ?? 0,
      gatewayEnabled: fromOverride && current.gatewayEnabled, models: fromOverride ? [...current.models] : [],
      capabilities: fromOverride ? [...current.capabilities] : [],
      modelCapabilities: fromOverride ? structuredClone(current.modelCapabilities) : {},
      gatewaySourceId: fromOverride ? current.gatewaySourceId : null }
  }
  function currentServices() {
    const local = localSettings(hasState ? pluginState.read() : {})
    return local.enabled ? [{ id: localId, label: null, provider: local.provider,
      url: baseURL('http://127.0.0.1:' + local.port, local.provider).href,
      clientEndpoint: 'http://127.0.0.1:' + local.port + '/v1' }, ...services] : services
  }
  const active = new AbortController()
  effect(() => () => active.abort())

  function visible(principal) {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return []
    return currentServices().filter(service => !service.subjects || service.subjects.includes(principal.id))
  }

  function canConfigure(principal) {
    return principal?.kind === 'user' && principal.credential?.kind === 'session' &&
      new Set(principal.permissions ?? []).has('plugins:develop')
  }

  route('services', { permission }, (request, { principal }) => {
    if (!parseQuery(request, [])) return respond(400, invalid)
    return {
      services: visible(principal).map(({ id, label, provider, clientEndpoint }) => ({
        id, label, provider, ...(clientEndpoint && { clientEndpoint }),
      })),
      canConfigure: canConfigure(principal),
    }
  })
  if (hasState) {
    route('local-settings', { permission }, (_request, { principal }) => {
      if (!canConfigure(principal)) return respond(403, { error: 'forbidden' })
      try { return { settings: localSettings(pluginState.read()) } } catch { return respond(503, { error: 'unavailable' }) }
    })
    route('local-settings', { permission, method: 'PUT', body: 'json', maxBodyBytes: 4 * 1024 * 1024 }, async (_request, context) => {
      if (!canConfigure(context.principal) || !await context.reauthorize()) return respond(403, { error: 'forbidden' })
      const input = context.input
      if (!record(input) || Object.keys(input).some(key => !['enabled', 'provider', 'port', 'revision', 'gatewayEnabled', 'models', 'capabilities', 'modelCapabilities'].includes(key)) ||
          Object.keys(input).length !== 8 || typeof input.enabled !== 'boolean' || !providers.has(input.provider) ||
          !Number.isInteger(input.port) || input.port < 1 || input.port > 65535 ||
          !Number.isSafeInteger(input.revision) || input.revision < 0 || input.revision === Number.MAX_SAFE_INTEGER ||
          typeof input.gatewayEnabled !== 'boolean' || !Array.isArray(input.models) ||
          !input.models.every(model => string(model, 256) === model) || new Set(input.models).size !== input.models.length ||
          !Array.isArray(input.capabilities) || input.capabilities.some(value => !localCapabilities.has(value)) ||
          new Set(input.capabilities).size !== input.capabilities.length || !record(input.modelCapabilities) ||
          Object.entries(input.modelCapabilities).some(([id, values]) => !input.models.includes(id) || !Array.isArray(values) ||
            values.some(value => !input.capabilities.includes(value)) || new Set(values).size !== values.length) ||
          input.gatewayEnabled && (!input.models.length || !input.capabilities.length)) return respond(400, invalid)
      try {
        const result = pluginState.update(root => {
          const existing = savedLocal(root)
          if ((existing?.revision ?? 0) !== input.revision) throw new ServiceFailure('conflict')
          let gatewaySourceId = existing?.gatewaySourceId ?? null
          if (gatewaySourceId || input.gatewayEnabled) {
            const gateway = ensureGatewayState(root)
            let source = gatewaySourceId && gateway.upstreams.find(item => item.id === gatewaySourceId && item.localModelService)
            if (gatewaySourceId && !source) throw new ServiceFailure('conflict')
            if (!source && input.gatewayEnabled) {
              gatewaySourceId = randomUUID()
              source = { id: gatewaySourceId, name: '本机模型服务', provider: 'openai-compatible',
                localModelService: true, credential: null, managementUrl: null, managementCredential: null,
                createdAt: new Date().toISOString() }
              gateway.upstreams.push(source)
            }
            if (source) Object.assign(source, { baseUrl: 'http://127.0.0.1:' + input.port + '/v1/',
              enabled: input.enabled && input.gatewayEnabled, models: [...input.models], capabilities: [...input.capabilities],
              modelCapabilities: structuredClone(input.modelCapabilities) })
          }
          root.localModelUpstreamV1 = { version: 1, active: true, enabled: input.enabled, provider: input.provider,
            port: input.port, gatewayEnabled: input.gatewayEnabled, models: [...input.models], capabilities: [...input.capabilities],
            modelCapabilities: structuredClone(input.modelCapabilities), gatewaySourceId, revision: input.revision + 1, legacyFingerprint }
          return localSettings(root)
        })
        return { settings: result }
      } catch (error) {
        return respond(error instanceof ServiceFailure && error.code === 'conflict' ? 409 : 503,
          { error: error instanceof ServiceFailure && error.code === 'conflict' ? 'conflict' : 'unavailable' })
      }
    })
  }

  function handler(details) {
    return async (request, { principal, signal: requestSignal }) => {
      const query = parseQuery(request, details ? ['service', 'model'] : ['service'])
      if (!query || details && string(query.model, 320) !== query.model) return respond(400, invalid)
      const service = visible(principal).find(entry => entry.id === query.service)
      if (!service || details && service.provider !== 'ollama') return respond(404, notFound)
      const timeout = AbortSignal.timeout(timeoutMs)
      const signal = AbortSignal.any([active.signal, timeout, ...(requestSignal ? [requestSignal] : [])])
      try {
        const read = remote(fetcher, service, signal)
        if (!details) return await inventory(read, service.provider)
        const tags = await read('api/tags')
        if (!Array.isArray(tags?.models)) throw new ServiceFailure('invalid_response')
        if (!tags.models.some(row => ollamaId(row) === query.model)) return respond(404, notFound)
        const model = await read('api/show', { model: query.model })
        if (!record(model)) throw new ServiceFailure('invalid_response')
        return {
          ...basicFields(model.details),
          capabilities: [...new Set((Array.isArray(model.capabilities) ? model.capabilities : [])
            .map(value => string(value, 64)).filter(Boolean))].slice(0, 12),
        }
      } catch (error) {
        return respond(502, { error: timeout.aborted ? 'timeout' :
          error instanceof ServiceFailure ? error.code : 'unreachable' })
      }
    }
  }
  route('inventory', { permission }, handler(false))
  route('details', { permission }, handler(true))
}

export function createModelServicesPlugin({ services, respond, fetcher } = {}) {
  return {
    name: 'model-services',
    inject: ['platformRoutes'],
    apply(ctx) {
      registerModelServices({
        route: (path, options, handler) => ctx.platformRoutes.register(path, options, handler),
        effect: setup => ctx.effect(setup),
      }, { services }, { respond, fetcher })
    },
  }
}
