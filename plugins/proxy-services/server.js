import { defineServerPlugin } from '@cordiss/plugin-sdk/server'
import { isIP } from 'node:net'
import { createHash } from 'node:crypto'
import { createProxyGateway, proxyDeploymentFromEnv } from './gateway.js'
import { loadGeoIpDatabase } from './geoip.js'
import { createLocalProxyPlatformFromEnv } from './local-platform.js'
import { isManagedChainHop, managedAggregateName } from './managed-config.js'
import { createManagedProxyRuntime, managedProxyDeploymentFromEnv } from './managed-runtime.js'
import { attachManagedProxy } from './managed-service.js'
import { readPrivateProfile } from './proxy-source.js'
import { registerProxySubscriptions } from './subscriptions.js'

const idPattern = /^[a-z][a-z0-9-]{0,39}$/
const subjectPattern = /^[A-Za-z0-9_-]{1,128}$/
const envPattern = /^[A-Z][A-Z0-9_]{0,127}$/
const groupTypes = ['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay']
const internalNodeTypes = new Set(['Direct', 'Reject', 'RejectDrop', 'Pass', 'Compatible'])
const modes = ['rule', 'global', 'direct']
const logLevels = ['debug', 'info', 'warning', 'error']
const runtimeSettings = {
  httpPort: 'port', socksPort: 'socks-port', mixedPort: 'mixed-port',
  allowLan: 'allow-lan', ipv6: 'ipv6', tun: 'tun', logLevel: 'log-level',
}
const latencyUrl = 'https://www.gstatic.com/generate_204'
const logKinds = ['tcp', 'udp', 'dns', 'configuration', 'health-check', 'general']
const logCategories = new Map([
  ['tcp', 'tcp'], ['udp', 'udp'], ['dns', 'dns'], ['config', 'configuration'],
  ['configuration', 'configuration'], ['health check', 'health-check'], ['health-check', 'health-check'],
])
const controllerStates = [
  'ready', 'unreachable', 'unauthorized', 'secret_missing', 'invalid_response',
  'managed_setup_required', 'managed_unsupported',
]
const connectionIdPattern = /^[A-Za-z0-9_-]{1,128}$/
const hostnamePattern = /^(?=.{1,200}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?$/i
const maxGroups = 80
const maxMembers = 240
const maxNodes = 500
const maxRules = 1025
const maxConnections = 100
const maxChains = 8
const maxLogEvents = 80
const maxLogLine = 16 * 1024
const logIdleMs = 55_000
const logRetryMs = 10_000
const logRetentionMs = 5 * 60_000
const maximumProjectedGroups = 900_000
const maximumResponse = 4 * 1024 * 1024
const requestTimeout = 4_000
const localServiceId = 'local-mihomo'
const localSecretEnv = 'CORDISS_MIHOMO_SECRET'

const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const text = (maxLength = 200) => ({ type: 'string', minLength: 1, maxLength })
const serviceId = { type: 'string', pattern: idPattern.source }
const boolean = { type: 'boolean' }
const array = (items, maxItems) => ({ type: 'array', items, maxItems })
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] })
const counter = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const portSchema = nullable({ type: 'integer', minimum: 0, maximum: 65535 })
const modeSchema = { enum: modes }
const connectionId = { type: 'string', pattern: connectionIdPattern.source }
const serviceInput = object({ service: serviceId })

function isRecord(value) {
  return value !== null && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))
}

function displayText(value, limit = 200) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

function switchableName(value) {
  return value !== '.' && value !== '..' && !/[/\\%]/.test(value)
}

const asText = (value, limit) => displayText(value, limit) ? value : null
const asBoolean = value => typeof value === 'boolean' ? value : null
const asCounter = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const asPort = value => Number.isInteger(value) && value >= 0 && value <= 65535 ? value : null

function runtimeMode(value) {
  const normalized = typeof value === 'string' ? value.toLowerCase() : null
  return modes.includes(normalized) ? normalized : null
}

export function normalizeProxyServices(services = []) {
  if (!Array.isArray(services) || services.length > 24) throw new TypeError('Invalid proxy services')
  const seen = new Set()
  return services.map(fields => {
    if (!isRecord(fields) || Object.keys(fields).some(key => !['id', 'label', 'url', 'secretEnv', 'subjects', 'managed'].includes(key))) {
      throw new TypeError('Invalid proxy service fields')
    }
    const { id, label, url, secretEnv, subjects, managed = false } = fields
    if (typeof id !== 'string' || !idPattern.test(id) || seen.has(id) || !displayText(label, 100) ||
        typeof managed !== 'boolean' || (managed && secretEnv === undefined) ||
        (secretEnv !== undefined && (typeof secretEnv !== 'string' || !envPattern.test(secretEnv))) ||
        (subjects !== undefined && (!Array.isArray(subjects) || !subjects.length || subjects.length > 256 ||
          !subjects.every(subject => typeof subject === 'string' && subjectPattern.test(subject))))) {
      throw new TypeError('Invalid proxy service configuration')
    }
    let endpoint
    if (typeof url !== 'string' || url.length > 2048 || url !== url.trim()) throw new TypeError('Invalid proxy controller URL')
    try { endpoint = new URL(url) } catch { throw new TypeError('Invalid proxy controller URL') }
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
    if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)) || endpoint.username ||
        endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname.startsWith('//')) {
      throw new TypeError('Invalid proxy controller URL')
    }
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/'
    seen.add(id)
    return { id, label: label.trim(), url: endpoint.href, secretEnv, subjects: subjects && [...new Set(subjects)], managed }
  })
}

class ControllerError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code, status) {
  throw Object.assign(new Error(code), { code, status })
}

function permissionsOf(principal) {
  return new Set(principal?.permissions ?? [])
}

function canSee(principal, service) {
  const permissions = permissionsOf(principal)
  return principal?.kind === 'user' && ['session', 'api-key'].includes(principal.credential?.kind) &&
    permissions.has('device:read') && (!service.owned || permissions.has('plugins:develop')) &&
    (!service.subjects || service.subjects.includes(principal.id))
}

function canManage(principal, service) {
  return (principal?.credential?.kind === 'session' ||
    principal?.credential?.kind === 'api-key' && service.agentSelectEnabled === true) &&
    service.managed && permissionsOf(principal).has('plugins:develop')
}

async function readBody(response) {
  if (!response.body) throw new ControllerError('invalid_response')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maximumResponse) throw new ControllerError('invalid_response')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new ControllerError('invalid_response') }
}

const controllerSecret = service => service.secret ?? (service.secretEnv && process.env[service.secretEnv])

async function openController(service, path, { signal, fetcher, method = 'GET', body }) {
  if (service.unavailableReason) throw new ControllerError(service.unavailableReason)
  const secret = controllerSecret(service)
  if (service.secretEnv && !(service.local && secret === undefined) &&
      (typeof secret !== 'string' || !/^[!-~]{1,1024}$/.test(secret))) {
    throw new ControllerError('secret_missing')
  }
  const headers = {
    Accept: 'application/json',
    ...(secret && { Authorization: 'Bearer ' + secret }),
    ...(body !== undefined && { 'Content-Type': 'application/json' }),
  }
  const response = await fetcher(new URL(path, service.url), {
    method, headers, signal, redirect: 'error',
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw new ControllerError('unauthorized')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new ControllerError('unreachable')
  }
  return response
}

async function controllerRequest(service, path, options) {
  const response = await openController(service, path, options)
  if (options.method && options.method !== 'GET') {
    await response.body?.cancel()
    if (response.status !== 204) throw new ControllerError('invalid_response')
    return
  }
  return readBody(response)
}

async function servicesFromFile(path, services) {
  try {
    const additional = normalizeProxyServices(JSON.parse(await readPrivateProfile(path)))
    const combined = [...services, ...additional]
    if (combined.length > 25 || new Set(combined.map(service => service.id)).size !== combined.length) throw new Error()
    return combined
  } catch {
    throw new TypeError('Invalid proxy controller settings file')
  }
}

function groupData(payload) {
  if (!isRecord(payload?.proxies)) throw new ControllerError('invalid_response')
  return Object.entries(payload.proxies).flatMap(([key, entry]) => {
    if (!isRecord(entry) || !groupTypes.includes(entry.type) || !Array.isArray(entry.all) || entry.hidden === true ||
        !displayText(key) || entry.name !== key) return []
    return [{
      name: key,
      type: entry.type,
      current: displayText(entry.now) ? entry.now : null,
      members: [...new Set(entry.all.filter(name => displayText(name)))],
    }]
  }).sort((left, right) => left.name.localeCompare(right.name))
}

function projectGroups(groups, manageable) {
  let bytes = 0
  const visible = []
  for (const group of groups.slice(0, maxGroups)) {
    const projected = {
      ...group, members: group.members.slice(0, maxMembers),
      switchable: manageable && group.type === 'Selector' && switchableName(group.name) && group.members.length > 0,
    }
    bytes += Buffer.byteLength(JSON.stringify(projected)) + 1
    if (bytes > maximumProjectedGroups) break
    visible.push(projected)
  }
  return {
    groups: visible,
    truncated: groups.length > visible.length || groups.some(group => group.members.length > maxMembers),
  }
}

function nodeData(payload, providers, owned, includeSystem = false) {
  if (!isRecord(payload?.proxies)) throw new ControllerError('invalid_response')
  const nodes = new Map()
  function add(node, provider) {
    if (!isRecord(node) || !displayText(node.name) || !displayText(node.type, 50) ||
        Array.isArray(node.all) || groupTypes.includes(node.type) || (!includeSystem && internalNodeTypes.has(node.type)) || node.hidden === true ||
        (owned && isManagedChainHop(node.name))) return
    const source = internalNodeTypes.has(node.type) ? null : asText(node['provider-name'], 100) ?? asText(provider, 100)
    const sourceInfo = source ? { sourceId: 'pv-' + createHash('sha256').update(source).digest('hex').slice(0, 24), sourceLabel: source } : {}
    if (nodes.has(node.name)) {
      if (!nodes.get(node.name).sourceId && source) Object.assign(nodes.get(node.name), sourceInfo)
      return
    }
    const sample = Array.isArray(node.history) ? node.history.at(-1) : null
    const delay = sample?.delay
    const observedAt = typeof sample?.time === 'string' ? Date.parse(sample.time) : NaN
    nodes.set(node.name, {
      name: node.name, type: node.type, alive: asBoolean(node.alive), udp: asBoolean(node.udp), ...sourceInfo,
      ...(internalNodeTypes.has(node.type) && { builtIn: true }),
      ...Object.fromEntries(['xudp', 'uot', 'tfo', 'mptcp', 'smux'].filter(key => node[key] === true).map(key => [key, true])),
      delay: Number.isInteger(delay) && delay > 0 && delay <= 65535 ? delay : null,
      ...(Number.isSafeInteger(observedAt) && observedAt >= 0 && { delayObservedAt: observedAt }),
    })
  }
  Object.values(payload.proxies).forEach(add)
  for (const [providerName, provider] of Object.entries(providers ?? {})) {
    if (Array.isArray(provider?.proxies)) provider.proxies.forEach(node => add(node, providerName))
  }
  return {
    nodes: [...nodes.values()].sort((left, right) => left.name.localeCompare(right.name)).slice(0, maxNodes),
    truncated: nodes.size > maxNodes,
    providersAvailable: Boolean(providers),
  }
}

function runtimeData(payload, manageable) {
  if (!isRecord(payload)) throw new ControllerError('invalid_response')
  const mode = runtimeMode(payload.mode)
  return {
    mode, httpPort: asPort(payload.port), socksPort: asPort(payload['socks-port']), mixedPort: asPort(payload['mixed-port']),
    allowLan: asBoolean(payload['allow-lan']), ipv6: asBoolean(payload.ipv6), tun: asBoolean(payload.tun?.enable),
    logLevel: payload['log-level'] === 'silent' || logLevels.includes(payload['log-level']) ? payload['log-level'] : null,
    manageable: manageable && mode !== null,
  }
}

function connectionData(payload) {
  const uploadTotal = asCounter(payload?.uploadTotal), downloadTotal = asCounter(payload?.downloadTotal)
  if (uploadTotal === null || downloadTotal === null ||
      (payload.connections !== null && !Array.isArray(payload.connections))) throw new ControllerError('invalid_response')
  return { uploadTotal, downloadTotal, connections: payload.connections ?? [] }
}

function projectConnections(payload, manageable, sensitive) {
  const { uploadTotal, downloadTotal, connections } = connectionData(payload)
  const visible = []
  const seen = new Set()
  for (const connection of connections) {
    if (!isRecord(connection) || typeof connection.id !== 'string' || !connectionIdPattern.test(connection.id) ||
        seen.has(connection.id)) continue
    const upload = asCounter(connection.upload), download = asCounter(connection.download)
    if (upload === null || download === null) continue
    const host = sensitive && connection.metadata?.host
    const destination = typeof host === 'string' && hostnamePattern.test(host) && !isIP(host.replace(/\.$/, '')) ? host : null
    const port = connection.metadata?.destinationPort
    const start = typeof connection.start === 'string' && /^\d{4}-\d\d-\d\dT/.test(connection.start)
      ? Date.parse(connection.start) : NaN
    seen.add(connection.id)
    visible.push({
      id: connection.id, network: asText(connection.metadata?.network, 20), destination,
      port: asPort(typeof port === 'string' && /^\d{1,5}$/.test(port) ? Number(port) : port),
      upload, download, start: Number.isFinite(start) ? new Date(start).toISOString() : null,
      chains: Array.isArray(connection.chains) ? connection.chains.filter(name => displayText(name)).slice(0, maxChains) : [],
      rule: asText(connection.rule, 80),
    })
    if (visible.length === maxConnections) break
  }
  return { uploadTotal, downloadTotal, connections: visible, truncated: connections.length > visible.length, manageable }
}

function ruleData(payload, sensitive) {
  if (!Array.isArray(payload?.rules)) throw new ControllerError('invalid_response')
  const rules = []
  for (const [position, rule] of payload.rules.entries()) {
    if (!isRecord(rule) || !displayText(rule.type, 80)) continue
    const match = asText(rule.payload)
    rules.push({
      index: asCounter(rule.index) ?? position,
      type: rule.type,
      payload: sensitive && match && !/[@\s]|:\/\//.test(match) ? match : null,
      proxy: asText(rule.proxy),
      disabled: rule.extra?.disabled === true,
    })
    if (rules.length === maxRules) break
  }
  return { rules, truncated: rules.length < payload.rules.length }
}

function logDetail(payload, service) {
  let value = payload.slice(0, 2048).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
  const secret = controllerSecret(service)
  if (typeof secret === 'string' && secret) value = value.split(secret).join('[redacted]')
  return value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s'"<>]+/gi, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/\b(password|passwd|secret|token|authorization|api[-_]?key|uuid)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[address]')
    .replace(/\b(?:[a-f\d]{0,4}:){2,}[a-f\d:]{0,4}\b/gi, '[address]')
    .trim().slice(0, 1024) || null
}

function classifyLog(line, service) {
  let event
  try { event = JSON.parse(line.toString('utf8')) } catch { return null }
  const { type, payload } = event ?? {}
  if (!logLevels.includes(type) || typeof payload !== 'string') return null
  const category = payload.match(/^\[([a-z -]{1,30})\]/i)?.[1]?.toLowerCase()
  return { level: type, kind: logCategories.get(category) ?? 'general', time: new Date().toISOString(),
    message: logDetail(payload, service) }
}

function logWatchers(fetcher, lifetime, refreshSeconds) {
  const watches = new Map()
  const idleMs = Math.max(logIdleMs, (refreshSeconds + 15) * 1000)
  async function stream(service, watch) {
    try {
      const response = await openController(service, 'logs?level=info', {
        fetcher, signal: AbortSignal.any([watch.controller.signal, lifetime]),
      })
      if (!response.body) throw new ControllerError('invalid_response')
      watch.state = 'ready'
      let pending = Buffer.alloc(0)
      for await (const chunk of response.body) {
        let offset = 0
        for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, offset)) {
          if (pending.length + end - offset > maxLogLine) throw new ControllerError('invalid_response')
          const event = classifyLog(Buffer.concat([pending, chunk.subarray(offset, end)]), service)
          if (event) {
            watch.events.unshift(event)
            if (watch.events.length > maxLogEvents) watch.events.pop()
          }
          pending = Buffer.alloc(0)
          offset = end + 1
        }
        if (pending.length + chunk.length - offset > maxLogLine) throw new ControllerError('invalid_response')
        pending = Buffer.concat([pending, chunk.subarray(offset)])
      }
      watch.state = 'unreachable'
    } catch (error) {
      watch.state = error instanceof ControllerError ? error.code : 'unreachable'
    } finally {
      watch.controller = undefined
      watch.nextTry = Date.now() + logRetryMs
    }
  }

  lifetime.addEventListener('abort', () => {
    for (const watch of watches.values()) clearTimeout(watch.idle)
    watches.clear()
  }, { once: true })

  return async (service, options) => {
    let watch = watches.get(service.id)
    if (!watch) {
      watch = { events: [], state: 'unreachable', nextTry: 0 }
      watches.set(service.id, watch)
    }
    clearTimeout(watch.idle)
    watch.idle = setTimeout(() => {
      watch.controller?.abort()
      watches.delete(service.id)
    }, idleMs)
    watch.idle.unref()
    if (!watch.starting && !watch.controller && Date.now() >= watch.nextTry) {
      watch.starting = (async () => {
        try {
          // The controller can defer sending stream headers until the first log event.
          const version = await controllerRequest(service, 'version', { ...options, signal: AbortSignal.any([
            lifetime, AbortSignal.timeout(requestTimeout),
          ]) })
          if (!displayText(version?.version, 100)) throw new ControllerError('invalid_response')
          if (lifetime.aborted || watches.get(service.id) !== watch) return
          watch.state = 'ready'
          watch.controller = new AbortController()
          void stream(service, watch)
        } catch (error) {
          watch.state = error instanceof ControllerError ? error.code : 'unreachable'
          watch.nextTry = Date.now() + logRetryMs
        }
      })().finally(() => { watch.starting = undefined })
    }
    await watch.starting
    options.signal.throwIfAborted()
    const cutoff = Date.now() - logRetentionMs
    return { state: watch.state, events: watch.events.filter(event => Date.parse(event.time) >= cutoff) }
  }
}

function requestOptions(fetcher, lifetime, signal) {
  return { fetcher, signal: AbortSignal.any([lifetime, signal, AbortSignal.timeout(requestTimeout)]) }
}

const serviceSchema = object({
  id: serviceId, label: text(100), manageable: boolean, owned: boolean, localPlatform: boolean,
  lockedSettings: array({ enum: Object.keys(runtimeSettings) }, Object.keys(runtimeSettings).length),
}, ['id', 'label', 'manageable'])
const groupSchema = object({ name: text(), type: { enum: groupTypes }, current: nullable(text()), members: array(text(), maxMembers), switchable: boolean })
const nodeSchema = object({
  name: text(), type: text(50), alive: nullable(boolean), udp: nullable(boolean),
  delay: nullable({ type: 'integer', minimum: 1, maximum: 65535 }),
  delayObservedAt: counter,
  configuredOnly: boolean, builtIn: boolean, aggregate: boolean, blocked: boolean,
  nodeId: { type: 'string', pattern: '^(?:n-[a-f0-9]{32}|a-[a-f0-9]{24})$' },
  xudp: boolean, uot: boolean, tfo: boolean, mptcp: boolean, smux: boolean,
  sourceId: text(40), sourceLabel: text(100),
}, ['name', 'type', 'alive', 'udp', 'delay'])
const nodeViewGroupId = { type: 'string', pattern: '^vg-[a-f0-9]{24}$' }
const nodeViewGroup = object({ id: nodeViewGroupId, label: text(60), nodes: array(text(), maxNodes) })
const nodeViewSchema = object({ subjectId: text(128), revision: counter, persistent: boolean,
  pinned: array(text(), maxNodes), favorites: array(text(), maxNodes), hidden: array(text(), maxNodes),
  groups: array(nodeViewGroup, 24), collapsed: array(text(40), maxNodes + 26) })
const nodeViewEmpty = () => ({ revision: 0, pinned: [], favorites: [], hidden: [], groups: [], collapsed: [] })
const runtimeDefaultSchema = object({
  mode: modeSchema, httpPort: counter, socksPort: counter, mixedPort: counter,
  allowLan: boolean, ipv6: boolean, tun: boolean, logLevel: text(20),
})
const runtimeSchema = object({
  mode: nullable(modeSchema), httpPort: portSchema, socksPort: portSchema, mixedPort: portSchema,
  allowLan: nullable(boolean), ipv6: nullable(boolean), tun: nullable(boolean), logLevel: nullable(text(20)), manageable: boolean,
  defaults: runtimeDefaultSchema,
}, ['mode', 'httpPort', 'socksPort', 'mixedPort', 'allowLan', 'ipv6', 'tun', 'logLevel', 'manageable'])
const connectionSchema = object({
  id: connectionId, network: nullable(text(20)), destination: nullable(text()), port: portSchema,
  upload: counter, download: counter, start: nullable(text(40)), chains: array(text(), maxChains), rule: nullable(text(80)),
})
const ruleSchema = object({ index: counter, type: text(80), payload: nullable(text()), proxy: nullable(text()), disabled: boolean })
const logSchema = object({ level: { enum: logLevels }, kind: { enum: logKinds }, time: text(40), message: nullable(text(1024)) })

function registerActions(ctx, { services, refreshSeconds, fetcher, owned, agentSelectionEnabled, probeUrl = latencyUrl }) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const mutating = new Set()
  const readLogs = logWatchers(fetcher, lifetime.signal, refreshSeconds)
  const actions = ctx.platformActions
  const agentReadable = new Set(['services', 'status', 'nodes', 'runtime', 'node-view', 'select'])
  const lockedSettings = owned ? ['tun', ...(owned.fixedMixedPort ? ['mixedPort'] : [])] : []
  function register(name, permission, title, description, inputSchema, outputSchema, handler, readOnly = true) {
    actions.register(name, { exposeToAi: agentReadable.has(name), permission, title, description, inputSchema, outputSchema, readOnly }, handler)
  }
  function find(principal, id) {
    const service = services.find(item => item.id === id)
    if (!service || !canSee(principal, service)) fail('forbidden', 403)
    return service
  }
  async function authorizeRequest({ reauthorize, signal }) {
    if (await reauthorize?.() !== true) fail('forbidden', 403)
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
  }
  function requireSessionManager(call) {
    if (call.principal?.kind !== 'user' || call.principal.credential?.kind !== 'session' ||
        !permissionsOf(call.principal).has('plugins:develop')) fail('forbidden', 403)
  }
  const agentSelectionSchema = object({ enabled: boolean, persistent: boolean })
  register('agent-selection', 'plugins:develop', 'Read agent proxy selection access',
    'Read whether authorized agents may select a proxy node.', object({}), agentSelectionSchema, async call => {
      requireSessionManager(call)
      await authorizeRequest(call)
      return { enabled: agentSelectionEnabled(), persistent: Boolean(ctx.pluginState) }
    })
  register('agent-selection-set', 'plugins:develop', 'Set agent proxy selection access',
    'Allow or prevent authorized agents from selecting a proxy node.',
    object({ enabled: boolean, expected: boolean }), agentSelectionSchema, async call => {
      requireSessionManager(call)
      if (!ctx.pluginState) fail('unavailable', 503)
      await authorizeRequest(call)
      const enabled = ctx.pluginState.update(root => {
        if ((root.agentProxySelection === true) !== call.input.expected) fail('engine_conflict', 409)
        root.agentProxySelection = call.input.enabled
        return root.agentProxySelection
      })
      return { enabled, persistent: true }
    }, false)
  function query(name, title, description, outputSchema, read) {
    register(name, 'device:read', title, description, serviceInput, outputSchema, async call => {
      const service = find(call.principal, call.input.service)
      let result
      try {
        result = await read(service, requestOptions(fetcher, lifetime.signal, call.signal), call.principal)
      } catch {
        fail('engine_unavailable', 503)
      }
      await authorizeRequest(call)
      return result
    })
  }
  function mutate(name, title, description, inputSchema, outputSchema, change) {
    register(name, 'plugins:develop', title, description, inputSchema, outputSchema, async call => {
      const service = find(call.principal, call.input.service)
      if (!canManage(call.principal, service)) fail('forbidden', 403)
      if (mutating.has(service.url)) fail('engine_conflict', 409)
      mutating.add(service.url)
      try {
        const run = () => {
          call.signal.throwIfAborted()
          return change(service, requestOptions(fetcher, lifetime.signal, call.signal), {
            ...call, authorize: () => authorizeRequest(call),
          })
        }
        return await (service.owned ? owned.exclusive(run) : run())
      } finally {
        mutating.delete(service.url)
      }
    }, false)
  }
  async function preflight(read) {
    try { return await read() } catch { fail('engine_unavailable', 503) }
  }
  async function verifiedMutation(write, verify) {
    let confirmed
    try {
      await write()
      confirmed = await verify()
    } catch {
      fail('engine_operation_failed', 502)
    }
    if (!confirmed) fail('engine_operation_failed', 502)
  }
  register('services', 'device:read', 'Available proxy services', 'List the configured proxy services accessible in this session.', object({}),
    object({ services: array(serviceSchema, 26), canConfigure: boolean, refreshSeconds: { type: 'integer', minimum: 10, maximum: 120 } }),
    ({ principal }) => ({
      services: services.filter(service => canSee(principal, service)).map(service => ({
        id: service.id, label: service.label, manageable: canManage(principal, service),
        ...(service.owned && canManage(principal, service) && { owned: true, localPlatform: owned.hasLocalPlatform, lockedSettings }),
      })),
      canConfigure: principal.credential?.kind === 'session' && permissionsOf(principal).has('plugins:develop'),
      refreshSeconds,
    }))
  function storedNodeView(root, subject, service) {
    const users = isRecord(root.nodeViewPreferences) ? root.nodeViewPreferences : {}
    const own = Object.hasOwn(users, subject) && isRecord(users[subject]) ? users[subject] : {}
    const saved = Object.hasOwn(own, service) && isRecord(own[service]) ? own[service] : nodeViewEmpty()
    return { ...saved, favorites: saved.favorites ?? [], hidden: saved.hidden ?? [] }
  }
  register('node-view', 'device:read', 'Read node view preferences', 'Read the current user’s pin and display-group preferences.',
    serviceInput, nodeViewSchema, async call => {
      const service = find(call.principal, call.input.service)
      await authorizeRequest(call)
      const saved = ctx.pluginState ? storedNodeView(ctx.pluginState.read(), call.principal.id, service.id) : nodeViewEmpty()
      return { subjectId: call.principal.id, persistent: Boolean(ctx.pluginState), ...saved }
    })
  register('node-view-save', 'device:read', 'Save node view preferences', 'Save the current user’s pin and display-group preferences.',
    object({ service: serviceId, expectedRevision: counter, pinned: array(text(), maxNodes), favorites: array(text(), maxNodes), hidden: array(text(), maxNodes),
      groups: array(nodeViewGroup, 24), collapsed: array(text(40), maxNodes + 26) }, ['service', 'expectedRevision', 'pinned', 'groups', 'collapsed']), nodeViewSchema, async call => {
      const service = find(call.principal, call.input.service)
      if (!ctx.pluginState) fail('unavailable', 503)
      const { pinned, favorites, hidden, groups, collapsed, expectedRevision } = call.input
      const validNames = list => list.every(name => displayText(name)) && new Set(list).size === list.length
      const ids = new Set(groups.map(group => group.id))
      const members = groups.flatMap(group => group.nodes)
      if (!validNames(pinned) || !validNames(favorites ?? []) || !validNames(hidden ?? []) || groups.some(group => !displayText(group.label, 60) || !validNames(group.nodes)) ||
          ids.size !== groups.length || members.length > maxNodes || new Set(members).size !== members.length ||
          new Set(collapsed).size !== collapsed.length || collapsed.some(id => !['pinned', 'ungrouped', 'builtin', 'aggregates'].includes(id) && !ids.has(id) &&
            !/^source:(?:s-[a-f0-9]{24}|pv-[a-f0-9]{24})$/.test(id))) {
        fail('invalid_input', 400)
      }
      await authorizeRequest(call)
      const saved = ctx.pluginState.update(root => {
        const previous = storedNodeView(root, call.principal.id, service.id)
        if (previous.revision !== expectedRevision) fail('engine_conflict', 409)
        if (!isRecord(root.nodeViewPreferences)) root.nodeViewPreferences = {}
        if (!Object.hasOwn(root.nodeViewPreferences, call.principal.id) || !isRecord(root.nodeViewPreferences[call.principal.id])) {
          Object.defineProperty(root.nodeViewPreferences, call.principal.id, { value: {}, enumerable: true, configurable: true, writable: true })
        }
        const next = { revision: previous.revision + 1, pinned, favorites: favorites ?? previous.favorites, hidden: hidden ?? previous.hidden, groups, collapsed }
        Object.defineProperty(root.nodeViewPreferences[call.principal.id], service.id,
          { value: next, enumerable: true, configurable: true, writable: true })
        return next
      })
      return { subjectId: call.principal.id, persistent: true, ...saved }
    }, false)
  register('status', 'device:read', 'Proxy service status', 'Read the controller version and visible policy groups for one configured proxy service.',
    serviceInput,
    object({
      state: { enum: controllerStates },
      version: nullable(text(100)), implementation: nullable({ enum: ['mihomo', 'clash'] }),
      groups: array(groupSchema, maxGroups), truncated: boolean,
    }),
    async call => {
      const { input, principal, signal } = call
      const service = find(principal, input.service)
      const options = requestOptions(fetcher, lifetime.signal, signal)
      let result
      try {
        const [version, proxies] = await Promise.all([
          controllerRequest(service, 'version', options), controllerRequest(service, 'proxies', options),
        ])
        if (!displayText(version?.version, 100)) throw new ControllerError('invalid_response')
        result = {
          state: 'ready', version: version.version, implementation: version.meta === true ? 'mihomo' : 'clash',
          ...projectGroups(groupData(proxies), canManage(principal, service)),
        }
      } catch (error) {
        result = {
          state: error instanceof ControllerError ? error.code : 'unreachable',
          version: null, implementation: null, groups: [], truncated: false,
        }
      }
      await authorizeRequest(call)
      return result
    })
  mutate('select', 'Switch a selector group', 'Change an explicitly managed selector group to one of its existing members.',
    object({ service: serviceId, group: text(), node: text(), expectedCurrent: nullable(text()) }),
    object({ group: text(), current: text() }),
    async (service, options, call) => {
      const { input } = call
      if (!displayText(input.group) || !switchableName(input.group) || !displayText(input.node)) fail('invalid_input', 400)
      const group = await preflight(async () =>
        groupData(await controllerRequest(service, 'proxies', options)).find(group => group.name === input.group))
      if (!group || group.type !== 'Selector' || !group.members.includes(input.node)) fail('invalid_input', 400)
      if (group.current !== input.expectedCurrent) fail('engine_conflict', 409)
      await authorizeRequest(call)
      if (!canManage(call.principal, service)) fail('forbidden', 403)
      const path = 'proxies/' + encodeURIComponent(group.name)
      if (group.current !== input.node) {
        await verifiedMutation(
          () => controllerRequest(service, path, { ...options, method: 'PUT', body: { name: input.node } }),
          async () => {
            const updated = await controllerRequest(service, path, options)
            return updated?.name === group.name && updated.type === 'Selector' && updated.now === input.node
          },
        )
      }
      return { group: group.name, current: input.node }
    })

  query('nodes', 'Proxy nodes', 'Read configured nodes and provider nodes from the controller.',
    object({ nodes: array(nodeSchema, maxNodes), truncated: boolean, providersAvailable: boolean }),
    async (service, options) => {
      let proxies, providers
      try {
        ;[proxies, providers] = await Promise.all([
          controllerRequest(service, 'proxies', options),
          controllerRequest(service, 'providers/proxies', options).catch(() => null),
        ])
      } catch (error) {
        if (!service.owned || !owned?.inventory) throw error
      }
      const result = proxies ? nodeData(proxies, isRecord(providers?.providers) ? providers.providers : null, service.owned, true)
        : { nodes: [], truncated: false, providersAvailable: false }
      if (service.owned && owned?.inventory && !result.truncated) {
        const inventory = owned.inventory()
        const byId = new Map(inventory.map(node => [node.id, node]))
        for (const node of result.nodes) {
          const id = /\[(n-[a-f0-9]{32})\]$/.exec(node.name)?.[1]
          const entry = byId.get(id)
          if (entry) Object.assign(node, { nodeId: entry.id, blocked: entry.blocked === true,
            ...(entry.sourceId && entry.sourceLabel && { sourceId: entry.sourceId, sourceLabel: entry.sourceLabel }) })
        }
        const running = new Set(result.nodes.flatMap(node => /\[(n-[a-f0-9]{32})\]$/.exec(node.name)?.[1] ?? []))
        const missing = inventory.filter(node => !running.has(node.id)).map(node => ({
          name: `${node.label.replace(/[/\\%]/g, '·')} [${node.id}]`, type: node.type,
          ...(node.sourceId && node.sourceLabel && { sourceId: node.sourceId, sourceLabel: node.sourceLabel }),
          alive: null, udp: null, delay: null, configuredOnly: true, nodeId: node.id, blocked: node.blocked === true,
        }))
        const aggregateNodes = (owned.aggregateInventory?.() ?? []).map(item => {
          const name = managedAggregateName(item)
          const current = proxies?.proxies?.[name]
          return { name, type: 'LoadBalance', aggregate: true, nodeId: item.id, blocked: item.blocked === true, alive: asBoolean(current?.alive), udp: false, delay: null,
            ...(!current && { configuredOnly: true }) }
        })
        const combined = [...result.nodes, ...missing, ...aggregateNodes].sort((left, right) => left.name.localeCompare(right.name))
        result.nodes = combined.slice(0, maxNodes)
        result.truncated = combined.length > maxNodes
      }
      return result
    })
  mutate('measure', 'Measure node latency', 'Test the latency of an existing node on an explicitly managed controller.',
    object({ service: serviceId, node: text() }), object({ node: text(), delay: { type: 'integer', minimum: 1, maximum: 65535 } }),
    async (service, options, call) => {
      const { node } = call.input
      if (!displayText(node) || !switchableName(node)) fail('invalid_input', 400)
      const available = await preflight(async () => {
        const [proxies, providers] = await Promise.all([
          controllerRequest(service, 'proxies', options),
          controllerRequest(service, 'providers/proxies', options).catch(() => null),
        ])
        return nodeData(proxies, isRecord(providers?.providers) ? providers.providers : null, service.owned, true).nodes.some(item => item.name === node)
      })
      if (!available) fail('invalid_input', 400)
      await authorizeRequest(call)
      const params = new URLSearchParams({ timeout: '5000', url: probeUrl })
      let delay
      try {
        const signal = AbortSignal.any([lifetime.signal, call.signal, AbortSignal.timeout(8_000)])
        delay = (await controllerRequest(service, 'proxies/' + encodeURIComponent(node) + '/delay?' + params,
          { ...options, signal }))?.delay
      } catch { fail('engine_operation_failed', 502) }
      if (!Number.isInteger(delay) || delay < 1 || delay > 65535) fail('engine_operation_failed', 502)
      return { node, delay }
    })
  mutate('measure-batch', 'Measure node latencies', 'Measure a bounded set of existing nodes on a managed controller.',
    object({ service: serviceId, nodes: array(text(), 8) }),
    object({ results: array(object({ node: text(), delay: nullable({ type: 'integer', minimum: 1, maximum: 65535 }) }), 8) }),
    async (service, options, call) => {
      const { nodes } = call.input
      if (!nodes.length || new Set(nodes).size !== nodes.length || nodes.some(node => !displayText(node) || !switchableName(node))) fail('invalid_input', 400)
      const available = await preflight(async () => {
        const [proxies, providers] = await Promise.all([
          controllerRequest(service, 'proxies', options),
          controllerRequest(service, 'providers/proxies', options).catch(() => null),
        ])
        return new Set(nodeData(proxies, isRecord(providers?.providers) ? providers.providers : null, service.owned, true).nodes.map(item => item.name))
      })
      if (nodes.some(node => !available.has(node))) fail('invalid_input', 400)
      const results = new Array(nodes.length)
      const params = new URLSearchParams({ timeout: '5000', url: probeUrl })
      let cursor = 0
      async function worker() {
        while (cursor < nodes.length) {
          const index = cursor++, node = nodes[index]
          await authorizeRequest(call)
          let delay = null
          try {
            const signal = AbortSignal.any([lifetime.signal, call.signal, AbortSignal.timeout(8_000)])
            const measured = (await controllerRequest(service, 'proxies/' + encodeURIComponent(node) + '/delay?' + params,
              { ...options, signal }))?.delay
            if (Number.isInteger(measured) && measured >= 1 && measured <= 65535) delay = measured
          } catch { call.signal.throwIfAborted(); lifetime.signal.throwIfAborted() }
          results[index] = { node, delay }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, nodes.length) }, worker))
      await authorizeRequest(call)
      return { results }
    })
  query('runtime', 'Proxy runtime settings', 'Read active mode and listener settings from the controller.', runtimeSchema,
    async (service, options, principal) => ({ ...runtimeData(await controllerRequest(service, 'configs', options), canManage(principal, service)),
      ...(service.owned && { defaults: owned.runtimeDefaults }) }))
  mutate('mode', 'Change proxy mode', 'Switch routing mode for an explicitly managed controller.',
    object({ service: serviceId, mode: modeSchema, expectedMode: modeSchema }), object({ mode: modeSchema }),
    async (service, options, call) => {
      const { mode, expectedMode } = call.input
      const readMode = async () => runtimeMode((await controllerRequest(service, 'configs', options))?.mode)
      const current = await preflight(readMode)
      if (!current) fail('engine_unavailable', 503)
      if (current !== expectedMode) fail('engine_conflict', 409)
      await authorizeRequest(call)
      if (current !== mode && service.owned) await owned.setRuntime('mode', mode, call)
      else if (current !== mode) {
        await verifiedMutation(
          () => controllerRequest(service, 'configs', { ...options, method: 'PATCH', body: { mode } }),
          async () => await readMode() === mode,
        )
      }
      return { mode }
    })
  const settingValue = { anyOf: [{ type: 'integer', minimum: 0, maximum: 65535 }, boolean, { enum: [...logLevels, 'silent'] }] }
  mutate('runtime-setting', 'Change proxy runtime setting', 'Change one setting on an explicitly managed controller.',
    object({ service: serviceId, field: { enum: Object.keys(runtimeSettings) }, value: settingValue, expected: settingValue }),
    object({ field: { enum: Object.keys(runtimeSettings) }, value: settingValue }), async (service, options, call) => {
      const { field, value, expected } = call.input
      const valid = entry => ['httpPort', 'socksPort', 'mixedPort'].includes(field)
        ? Number.isInteger(entry) && entry >= 0 && entry <= 65535
        : ['allowLan', 'ipv6', 'tun'].includes(field) ? typeof entry === 'boolean'
          : [...logLevels, 'silent'].includes(entry)
      if (!valid(value) || !valid(expected)) fail('invalid_input', 400)
      if (service.owned && lockedSettings.includes(field)) fail('forbidden', 403)
      if (service.owned && typeof value === 'number' && value > 0 && value < 1024) fail('invalid_input', 400)
      const read = async () => runtimeData(await controllerRequest(service, 'configs', options), true)[field]
      const current = await preflight(read)
      if (current === null) fail('engine_unavailable', 503)
      if (current !== expected) fail('engine_conflict', 409)
      await authorizeRequest(call)
      if (current !== value && service.owned) await owned.setRuntime(runtimeSettings[field], value, call)
      else if (current !== value) {
        const body = { [runtimeSettings[field]]: field === 'tun' ? { enable: value } : value }
        await verifiedMutation(() => controllerRequest(service, 'configs', { ...options, method: 'PATCH', body }),
          async () => await read() === value)
      }
      return { field, value }
    })
  const settingField = { enum: ['mode', ...Object.keys(runtimeSettings)] }
  const draftValue = { anyOf: [settingValue, modeSchema] }
  const policyInput = object({ enabled: boolean, nameservers: array(text(256), 8), unifiedDelay: boolean })
  mutate('runtime-save', 'Save proxy settings', 'Apply the edited controller settings together.',
    object({ service: serviceId, expectedRevision: nullable(counter), policy: nullable(policyInput),
      changes: array(object({ field: settingField, expected: draftValue, value: draftValue }), 8) }),
    object({ saved: boolean }), async (service, options, call) => {
      const { changes, policy, expectedRevision } = call.input
      if (!changes.length && !policy || new Set(changes.map(change => change.field)).size !== changes.length) fail('invalid_input', 400)
      if ((!service.owned && (policy || expectedRevision !== null)) || (service.owned && expectedRevision === null)) fail('invalid_input', 400)
      const valid = (field, value) => field === 'mode' ? modes.includes(value)
        : ['httpPort', 'socksPort', 'mixedPort'].includes(field) ? Number.isInteger(value) && value >= 0 && value <= 65535
          : ['allowLan', 'ipv6', 'tun'].includes(field) ? typeof value === 'boolean' : [...logLevels, 'silent'].includes(value)
      for (const change of changes) {
        if (!valid(change.field, change.value) || !valid(change.field, change.expected) ||
            service.owned && lockedSettings.includes(change.field) ||
            service.owned && typeof change.value === 'number' && change.value > 0 && change.value < 1024) fail('invalid_input', 400)
      }
      const read = async () => runtimeData(await controllerRequest(service, 'configs', options), true)
      const current = await preflight(read)
      if (changes.some(change => current[change.field] !== change.expected)) fail('engine_conflict', 409)
      await authorizeRequest(call)
      if (service.owned) {
        const mapped = Object.fromEntries(changes.map(({ field, value }) => [field === 'mode' ? 'mode' : runtimeSettings[field], value]))
        await owned.saveSettings(expectedRevision, mapped, policy, call)
      } else if (changes.length) {
        const body = Object.fromEntries(changes.map(({ field, value }) => [field === 'mode' ? 'mode' : runtimeSettings[field],
          field === 'tun' ? { enable: value } : value]))
        await verifiedMutation(() => controllerRequest(service, 'configs', { ...options, method: 'PATCH', body }),
          async () => { const latest = await read(); return changes.every(change => latest[change.field] === change.value) })
      }
      return { saved: true }
    })
  query('connections', 'Active proxy connections', 'Read the limited active-connection snapshot and total transferred bytes.',
    object({ uploadTotal: counter, downloadTotal: counter, connections: array(connectionSchema, maxConnections), truncated: boolean, manageable: boolean }),
    async (service, options, principal) => projectConnections(await controllerRequest(service, 'connections', options),
      canManage(principal, service), permissionsOf(principal).has('plugins:develop')))
  mutate('disconnect', 'Close an active connection', 'Close one live connection on an explicitly managed controller.',
    object({ service: serviceId, id: connectionId }), object({ id: connectionId }),
    async (service, options, call) => {
      const { id } = call.input
      const isActive = async () => connectionData(await controllerRequest(service, 'connections', options))
        .connections.some(connection => connection?.id === id)
      if (!await preflight(isActive)) fail('engine_conflict', 409)
      await authorizeRequest(call)
      await verifiedMutation(
        () => controllerRequest(service, 'connections/' + encodeURIComponent(id), { ...options, method: 'DELETE' }),
        async () => !await isActive(),
      )
      return { id }
    })
  mutate('disconnect-all', 'Close all active connections', 'Close current connections on an explicitly managed controller.',
    serviceInput, object({ closed: counter }), async (service, options, call) => {
      const current = await preflight(async () => connectionData(await controllerRequest(service, 'connections', options)).connections)
      const ids = current.map(connection => connection?.id).filter(id => typeof id === 'string' && connectionIdPattern.test(id))
      await authorizeRequest(call)
      if (ids.length) await verifiedMutation(
        () => controllerRequest(service, 'connections', { ...options, method: 'DELETE' }),
        async () => {
          const remaining = connectionData(await controllerRequest(service, 'connections', options)).connections
          return !remaining.some(connection => ids.includes(connection?.id))
        },
      )
      return { closed: ids.length }
    })
  query('rules', 'Proxy routing rules', 'Read the runtime routing rules in matching order.',
    object({ rules: array(ruleSchema, maxRules), truncated: boolean }),
    async (service, options, principal) => ruleData(await controllerRequest(service, 'rules', options),
      permissionsOf(principal).has('plugins:develop')))
  query('logs', 'Proxy runtime logs', 'Read a bounded stream of categorized controller events.',
    object({ state: { enum: controllerStates }, events: array(logSchema, maxLogEvents) }), async (service, options, principal) => {
      const result = await readLogs(service, options)
      if (permissionsOf(principal).has('plugins:develop')) return result
      return { ...result, events: result.events.map(event => ({ ...event, message: null })) }
    })
  owned?.register({
    read(name, title, inputSchema, outputSchema, read) {
      register(name, 'plugins:develop', title, title, inputSchema, outputSchema, async call => {
        const service = find(call.principal, call.input.service)
        if (!service.owned || !canManage(call.principal, service)) fail('forbidden', 403)
        const result = await preflight(read)
        await authorizeRequest(call)
        return result
      })
    },
    write(name, title, inputSchema, outputSchema, change) {
      mutate(name, title, title, inputSchema, outputSchema, async (service, _options, call) => {
        if (!service.owned) fail('forbidden', 403)
        await authorizeRequest(call)
        return change(call)
      })
    },
  })
}

export function createProxyServicesPlugin({
  services = [], fetcher = fetch, canAssignAccount, canAssignCredentialAccount, probeUrl = latencyUrl,
  dataDirectory, managedDeployment, localPlatform: providedPlatform, managedTestOptions, googleGatewayDnsTcp,
  googleGatewayImageResolveEnabled = false, fishMcpGatewayResolveEnabled = false,
} = {}) {
  if (typeof googleGatewayImageResolveEnabled !== 'boolean') throw new Error('invalid_google_image_resolution')
  if (typeof fishMcpGatewayResolveEnabled !== 'boolean') throw new Error('invalid_fish_mcp_resolution')
  return defineServerPlugin({
    id: 'proxy-services',
    actions: true,
    Config: {
      '~standard': {
        version: 1,
        vendor: 'cordiss',
        validate(config = {}) {
          try {
            if (!isRecord(config) || Object.keys(config).some(key => !['services', 'refreshSeconds', 'localEnabled', 'localPort'].includes(key))) throw new Error()
            const { refreshSeconds = 20, localEnabled = false, localPort = 9090 } = config
            if (!Number.isSafeInteger(refreshSeconds) || refreshSeconds < 10 || refreshSeconds > 120 ||
                typeof localEnabled !== 'boolean' || !Number.isSafeInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error()
            const configured = normalizeProxyServices(config.services ?? services)
            if (localEnabled) {
              if (configured.some(service => service.id === localServiceId)) throw new Error()
              configured.unshift({
                id: localServiceId, label: 'Mihomo · 127.0.0.1', url: `http://127.0.0.1:${localPort}/`,
                secretEnv: localSecretEnv, local: true, managed: false,
              })
            }
            return { value: { services: configured, refreshSeconds } }
          } catch {
            return { issues: [{ message: 'Invalid proxy service settings' }] }
          }
        },
      },
    },
    async setup(ctx, config) {
      const path = process.env.CORDISS_PROXY_CONTROLLERS_FILE
      const configured = path ? await servicesFromFile(path, config.services) : config.services
      let owned
      let unavailable
      if (ctx.pluginState) {
        const { gatewayConfig, publicOrigin, bootstrapFiles } = proxyDeploymentFromEnv(process.env)
        const geoip = await loadGeoIpDatabase(dataDirectory).catch(() => null)
        const saved = ctx.pluginState.read().managedProxy
        const startupPolicy = { mode: 'rule', rules: saved?.profile?.rules ?? [], fallback: saved?.profile?.fallback ?? 'proxy' }
        const gateway = gatewayConfig && createProxyGateway({ ...gatewayConfig, googleGatewayDnsTcp,
          fishMcpResolveEnabled: fishMcpGatewayResolveEnabled,
          ...(googleGatewayImageResolveEnabled && gatewayConfig.internalListener && {
            internalListener: { ...gatewayConfig.internalListener, imageResolveEnabled: true },
          }), lookupCountry: geoip?.lookupCountry,
          readPolicy: () => owned?.routingPolicy() ?? startupPolicy })
        const subscriptions = await registerProxySubscriptions(ctx, {
          gateway, publicOrigin, bootstrapFiles, canAssign: canAssignCredentialAccount ?? canAssignAccount,
          allowPrivateNodes: managedTestOptions?.allowLoopback === true, canBlock: () => Boolean(owned),
          onBlockChange: () => owned?.reconcileNow(),
        })
        await gateway?.attach(ctx, subscriptions)
        if (!configured.some(service => service.id === 'cordiss-mihomo')) {
          let runtime
          try {
            const deployment = managedDeployment ?? managedProxyDeploymentFromEnv(process.env)
            if (deployment) {
              const localPlatform = providedPlatform ?? (process.env.CORDISS_PROXY_MACOS_HELPER
                ? createLocalProxyPlatformFromEnv({ dataDirectory }) : undefined)
              runtime = await createManagedProxyRuntime({ ...deployment, geoDatabase: geoip?.bytes })
              owned = await attachManagedProxy(ctx, { ...managedTestOptions, runtime, subscriptions, localPlatform,
                geoipReady: Boolean(geoip), onPolicyChange: () => gateway?.policyChanged() })
            }
          } catch (error) {
            await runtime?.close()
            unavailable = {
              id: 'cordiss-mihomo', label: 'CordisS · Mihomo', owned: true, managed: false,
              unavailableReason: error?.code === 'managed_engine_platform_unsupported' ? 'managed_unsupported' : 'managed_setup_required',
            }
          }
        }
      }
      const managed = owned?.service ?? unavailable
      // Keep this optional setting in namespaced plugin state, not in the
      // installed manifest settings: previous releases can then still load
      // their unchanged configuration when a rollback is necessary.
      const agentSelectionEnabled = () => {
        try { return ctx.pluginState?.read().agentProxySelection === true } catch { return false }
      }
      const services = (managed ? [managed, ...configured] : configured).map(service => ({
        ...service, get agentSelectEnabled() { return agentSelectionEnabled() },
      }))
      registerActions(ctx, { ...config, services, fetcher, probeUrl, owned, agentSelectionEnabled })
    },
  })
}

export default createProxyServicesPlugin()
