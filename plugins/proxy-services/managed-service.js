import { createHash, randomBytes } from 'node:crypto'
import {
  createManagedConfigBuilder, defaultManagedProfile, isManagedChainCompatible, managedGroupName,
  managedNodeId, managedProfileSchema, normalizeManagedProfile,
} from './managed-config.js'

const stateKey = 'managedProxy'
const refreshMs = 60_000
const failure = (code, status) => Object.assign(new Error(code), { code, status })
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const nodeId = { type: 'string', pattern: managedNodeId.source }
const revision = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const boolean = { type: 'boolean' }
const text = maxLength => ({ type: 'string', minLength: 1, maxLength })
const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})
const serviceInput = object({ service: { const: 'cordiss-mihomo' } })
const platformFeature = { enum: ['systemProxy', 'loginStartup'] }
const platformEntry = object({
  available: boolean, enabled: boolean,
  state: { enum: ['unsupported', 'disabled', 'enabled', 'conflict', 'unavailable', 'pending', 'permissionDenied'] },
})
const platformStatus = object({ systemProxy: platformEntry, loginStartup: platformEntry })
const profileView = object({
  revision, profile: managedProfileSchema, ready: boolean,
  availableChains: { type: 'array', items: text(26), maxItems: managedProfileSchema.properties.chains.maxItems },
  nodes: { type: 'array', maxItems: 960, items: object({ id: nodeId, label: text(200), type: text(50) }) },
})
const platformErrors = {
  localUnsupported: ['forbidden', 403],
  localUnavailable: ['engine_unavailable', 503],
  localConflict: ['engine_conflict', 409],
  localPermissionDenied: ['forbidden', 403],
  localProxyNotReady: ['engine_unavailable', 503],
}

export async function attachManagedProxy(ctx, { runtime, subscriptions, localPlatform, allowLoopback = false, dnsPort, resolveAddress, onPolicyChange, geoipReady = false }) {
  const store = ctx.pluginState
  const lifetime = new AbortController()
  const compile = createManagedConfigBuilder({ allowLoopback, dnsPort, resolveAddress })
  const defaults = { revision: 0, profile: defaultManagedProfile(), runtimeSettings: {} }
  const readState = root => root[stateKey] ?? defaults
  let committed = readState(store.read())
  let lastInventory
  let applied
  let availableChains = []
  let tail = Promise.resolve()
  let reconcileQueued = false
  const managedAggregates = () => subscriptions.managedAggregates?.() ?? []
  function routingPolicy() {
    return { mode: 'rule', rules: committed.profile.rules ?? [], fallback: committed.profile.fallback ?? 'proxy' }
  }

  function exclusive(action) {
    const result = tail.then(() => {
      lifetime.signal.throwIfAborted()
      return action()
    })
    tail = result.catch(() => {})
    return result
  }

  async function apply(candidate, nodes, { call, persist = false, aggregates = managedAggregates() } = {}) {
    if (candidate.profile.rules?.some(rule => rule.kind === 'GEOIP') && !geoipReady) throw failure('engine_unavailable', 503)
    const signal = call ? AbortSignal.any([lifetime.signal, call.signal]) : lifetime.signal
    const previousRevision = committed.revision
    const compiled = await compile({ profile: candidate.profile, nodes, aggregates, mixedPort: runtime.mixedPort, signal })
    const config = { ...compiled.config, ...candidate.runtimeSettings }
    const next = signature(config)
    const commit = persist ? () => store.update(root => {
      if (readState(root).revision !== previousRevision) throw failure('engine_conflict', 409)
      root[stateKey] = candidate
    }) : undefined
    if (!persist && runtime.running && next === applied) return
    await runtime.apply(config, { signal, authorize: call?.authorize, commit })
    applied = next
    const previousPolicy = signature(routingPolicy())
    committed = candidate
    if (signature(routingPolicy()) !== previousPolicy) onPolicyChange?.()
    availableChains = compiled.chains.filter(chain => chain.available).map(chain => chain.id)
  }

  async function reconcile(force = false) {
    const nodes = subscriptions.managedNodes()
    const aggregates = managedAggregates()
    const inventory = signature([nodes, aggregates])
    if (!force && runtime.running && lastInventory === inventory) return true
    try {
      await apply(committed, nodes, { aggregates })
      lastInventory = inventory
      return runtime.running
    } catch {
      if (lifetime.signal.aborted) return
      try { await localPlatform?.restoreSystemProxy() } catch {}
      await runtime.stop()
      applied = undefined
      availableChains = []
      return false
    }
  }

  function schedule(force = false) {
    if (reconcileQueued || lifetime.signal.aborted) return
    reconcileQueued = true
    void exclusive(() => {
      reconcileQueued = false
      return reconcile(force)
    }).catch(() => {})
  }
  const unsubscribe = subscriptions.subscribe(() => schedule())
  let closing
  let interval
  function close() {
    closing ??= (async () => {
      lifetime.abort()
      unsubscribe()
      clearInterval(interval)
      await tail
      try { await localPlatform?.restoreSystemProxy() }
      finally { await runtime.close() }
    })()
    return closing
  }
  ctx.effect(() => {
    interval = setInterval(() => schedule(true), refreshMs)
    interval.unref()
    return close
  })
  try { await exclusive(() => reconcile()) }
  catch (error) {
    await close()
    throw error
  }

  async function save(candidate, nodes, call) {
    try {
      const aggregates = managedAggregates()
      await apply({ ...candidate, revision: committed.revision + 1 }, nodes, { call, persist: true, aggregates })
      lastInventory = signature([nodes, aggregates])
    } catch (error) {
      if (error?.status === 403) throw failure('forbidden', 403)
      if (error?.status === 409) throw failure('engine_conflict', 409)
      throw failure('engine_operation_failed', 502)
    }
  }

  async function setRuntime(field, value, call) {
    await save({ ...committed, runtimeSettings: { ...committed.runtimeSettings, [field]: value } },
      subscriptions.managedNodes(), call)
  }

  async function saveSettings(expectedRevision, changes, policy, call) {
    if (committed.revision !== expectedRevision) throw failure('engine_conflict', 409)
    let profile = committed.profile
    if (policy) {
      try {
        profile = normalizeManagedProfile({ ...committed.profile,
          dns: { enabled: policy.enabled, nameservers: policy.nameservers }, unifiedDelay: policy.unifiedDelay }, { allowLoopback })
      } catch { throw failure('invalid_input', 400) }
    }
    await save({ ...committed, profile, runtimeSettings: { ...committed.runtimeSettings, ...changes } },
      subscriptions.managedNodes(), call)
    return { revision: committed.revision }
  }

  function view() {
    return {
      revision: committed.revision, profile: committed.profile, ready: runtime.running,
      availableChains: runtime.running ? availableChains : [],
      nodes: subscriptions.managedNodes().map(({ id, label, type }) => ({ id, label, type })),
    }
  }

  function register({ read, write }) {
    read('managed-profile', 'Read CordisS proxy configuration', serviceInput, profileView, () => view())
    write('managed-restart', 'Restart CordisS proxy service', serviceInput, object({ ready: boolean }), async call => {
      try {
        await call.authorize()
        if (runtime.running) await runtime.restart({ signal: call.signal, authorize: call.authorize, group: managedGroupName })
        else {
          applied = undefined
          const nodes = subscriptions.managedNodes()
          const aggregates = managedAggregates()
          await apply(committed, nodes, { call, aggregates })
          lastInventory = signature([nodes, aggregates])
        }
        if (!runtime.running) throw failure('engine_unavailable', 503)
        return { ready: true }
      } catch (error) {
        if (!runtime.running) try { await localPlatform?.restoreSystemProxy() } catch { /* retain the original failure */ }
        if (error?.status === 403) throw failure('forbidden', 403)
        throw failure('engine_operation_failed', 502)
      }
    })
    write('managed-profile-save', 'Save CordisS proxy configuration', object({
      service: serviceInput.properties.service, expectedRevision: revision, profile: managedProfileSchema,
    }), object({ revision }), async call => {
      if (committed.revision !== call.input.expectedRevision) throw failure('engine_conflict', 409)
      let profile
      try { profile = normalizeManagedProfile(call.input.profile.groups === undefined
        ? { ...call.input.profile, groups: committed.profile.groups ?? [] } : call.input.profile, { allowLoopback }) }
      catch { throw failure('invalid_input', 400) }
      const nodes = subscriptions.managedNodes()
      const nodeIds = new Set(nodes.map(node => node.id))
      for (const group of profile.groups) {
        const former = (committed.profile.groups ?? []).find(item => item.id === group.id)
        const previouslySelected = new Set(former?.nodeIds ?? [])
        if (!group.nodeIds.every(id => nodeIds.has(id) || previouslySelected.has(id))) {
          throw failure('invalid_input', 400)
        }
      }
      for (const chain of profile.chains) {
        const former = committed.profile.chains.find(item => item.id === chain.id)
        if (signature(former?.nodeIds ?? []) !== signature(chain.nodeIds) && !isManagedChainCompatible(chain, nodes)) {
          throw failure('invalid_input', 400)
        }
      }
      await save({ ...committed, profile }, nodes, call)
      return { revision: committed.revision }
    })
    if (!localPlatform) return
    const getEndpoint = () => runtime.fixedMixedPort ? runtime.localProxy({ routingGroup: managedGroupName }) : null
    read('local-platform', 'Read this Mac’s proxy and login settings', serviceInput, platformStatus,
      async () => localPlatform.status({ endpoint: await getEndpoint() }))
    write('local-platform-set', 'Change this Mac’s proxy or login settings', object({
      service: serviceInput.properties.service, feature: platformFeature, enabled: boolean, expected: boolean,
    }), platformStatus, async call => {
      const { feature, enabled, expected } = call.input
      const endpoint = await getEndpoint()
      try {
        const current = await localPlatform.status({ endpoint })
        if (current[feature].enabled !== expected) throw failure('engine_conflict', 409)
        await call.authorize()
        return await localPlatform.set({
          feature, enabled, endpoint, async authorize() {
            if (feature === 'systemProxy' && enabled && !await getEndpoint()) throw failure('engine_unavailable', 503)
            await call.authorize()
          },
        })
      } catch (error) {
        if (error?.status) throw error
        const [code, status] = platformErrors[error?.code] ?? platformErrors.localUnavailable
        throw failure(code, status)
      }
    })
  }

  return { service: runtime.service, fixedMixedPort: runtime.fixedMixedPort, hasLocalPlatform: Boolean(localPlatform), exclusive, register, setRuntime, saveSettings, routingPolicy,
    runtimeDefaults: { mode: 'rule', httpPort: 0, socksPort: 0, mixedPort: runtime.mixedPort, allowLan: false, ipv6: false, tun: false, logLevel: 'info' },
    inventory: () => subscriptions.nodeInventory?.() ?? subscriptions.managedNodes().map(({ id, label, type, sourceId, sourceLabel }) => ({ id, label, type, sourceId, sourceLabel })),
    aggregateInventory: () => subscriptions.aggregateInventory?.() ?? managedAggregates(),
    reconcileNow: () => exclusive(() => reconcile(true)) }
}
