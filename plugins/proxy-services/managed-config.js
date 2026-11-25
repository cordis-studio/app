import { isIP } from 'node:net'
import { pinnedAddress, withoutBrackets } from './gateway-network.js'
import { isPublicProxyAddress, proxyError, safeProxyText } from './proxy-source.js'
import { maxRoutingRules, mihomoRoutingRules, normalizeRoutingRules, routingKinds, routingTargets } from './routing-policy.js'

export const managedGroupName = 'CordisS'
export const managedNodeId = /^n-[a-f0-9]{32}$/
export const managedChainId = /^c-[a-f0-9]{24}$/
export const managedCustomGroupId = /^pg-[a-f0-9]{24}$/

const maxChains = 24
const maxHops = 6
const maxResolvers = 8
const maxNameLength = 100
const maxGroupNodes = 200
const maxCustomGroups = 24
const resolveConcurrency = 16
const lookupTimeoutMs = 1_500
const resolveBudgetMs = 8_000
// Keep successful lookups across several one-minute reconciliations so a large
// subscription can make progress without repeatedly resolving the same hosts.
const positiveCacheMs = 5 * 60_000
const negativeCacheMs = 15_000
const loopback = new Set(['127.0.0.1', '::1'])
const supportedChainHops = new Set(['http', 'socks5', 'ss', 'vless', 'vmess', 'trojan'])

const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const text = maxLength => ({ type: 'string', minLength: 1, maxLength })
const pattern = expression => ({ type: 'string', pattern: expression.source })
const boolean = { type: 'boolean' }
export const managedProfileSchema = { ...object({
  dns: object({ enabled: boolean, nameservers: { type: 'array', items: text(maxNameLength), maxItems: maxResolvers } }),
  unifiedDelay: boolean,
  chains: {
    type: 'array', maxItems: maxChains, items: object({
      id: pattern(managedChainId), label: text(maxNameLength),
      nodeIds: { type: 'array', items: pattern(managedNodeId), minItems: 2, maxItems: maxHops },
    }),
  },
  groups: {
    type: 'array', maxItems: maxCustomGroups, items: object({
      id: pattern(managedCustomGroupId), label: text(maxNameLength),
      nodeIds: { type: 'array', items: pattern(managedNodeId), maxItems: maxGroupNodes },
    }),
  },
  rules: { type: 'array', maxItems: maxRoutingRules, items: object({
    kind: { enum: routingKinds }, value: text(253), target: { enum: routingTargets }, noResolve: boolean,
  }) },
  fallback: { enum: routingTargets },
}), required: ['dns', 'unifiedDelay', 'chains'] }
managedProfileSchema.properties.rules.items.required = ['kind', 'value', 'target']

export function defaultManagedProfile() {
  return { dns: { enabled: false, nameservers: [] }, unifiedDelay: false, chains: [], groups: [] }
}

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function addressAllowed(address, allowLoopback) {
  return isPublicProxyAddress(address) || allowLoopback && loopback.has(address)
}

function canonicalIP(value) {
  if (value.includes('%')) return null
  if (isIP(value) === 6) return withoutBrackets(new URL(`http://[${value}]`).hostname)
  return isIP(value) === 4 ? value : null
}

function normalizeNameserver(value, allowLoopback) {
  if (!safeProxyText(value, maxNameLength) || value !== value.trim()) throw proxyError('invalid_input', 400)
  const bare = canonicalIP(value)
  if (bare && addressAllowed(bare, allowLoopback)) return bare
  // Keep the bootstrap transport literal. No URL fragments, hostnames or HTTP redirects.
  const parts = /^(udp|tcp|tls):\/\/(\[[0-9a-f:.]+\]|[0-9.]+)(?::([1-9][0-9]{0,4}))?$/i.exec(value)
  if (!parts || Number(parts[3]) > 65535) throw proxyError('invalid_input', 400)
  const [, transport, host, port] = parts
  const address = canonicalIP(withoutBrackets(host))
  if (!address || !addressAllowed(address, allowLoopback)) throw proxyError('invalid_input', 400)
  const authority = isIP(address) === 6 ? `[${address}]` : address
  return `${transport.toLowerCase()}://${authority}${port ? `:${port}` : ''}`
}

export function normalizeManagedProfile(profile, { allowLoopback = false } = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
      Object.keys(profile).some(key => !['dns', 'unifiedDelay', 'chains', 'groups', 'rules', 'fallback'].includes(key)) ||
      !['dns', 'unifiedDelay', 'chains'].every(key => Object.hasOwn(profile, key)) || typeof profile.unifiedDelay !== 'boolean' ||
      !hasFields(profile.dns, ['enabled', 'nameservers']) || typeof profile.dns.enabled !== 'boolean' ||
      !Array.isArray(profile.dns.nameservers) || profile.dns.nameservers.length > maxResolvers ||
      profile.dns.enabled && !profile.dns.nameservers.length ||
      !Array.isArray(profile.chains) || profile.chains.length > maxChains ||
      profile.groups !== undefined && (!Array.isArray(profile.groups) || profile.groups.length > maxCustomGroups)) throw proxyError('invalid_input', 400)
  const nameservers = [...new Set(profile.dns.nameservers.map(server => normalizeNameserver(server, allowLoopback)))]
  const ids = new Set()
  const chains = profile.chains.map(chain => {
    if (!hasFields(chain, ['id', 'label', 'nodeIds']) || typeof chain.id !== 'string' || !managedChainId.test(chain.id) ||
        ids.has(chain.id) || !safeProxyText(chain.label, maxNameLength) || !Array.isArray(chain.nodeIds) ||
        chain.nodeIds.length < 2 || chain.nodeIds.length > maxHops || new Set(chain.nodeIds).size !== chain.nodeIds.length ||
        !chain.nodeIds.every(id => typeof id === 'string' && managedNodeId.test(id))) throw proxyError('invalid_input', 400)
    ids.add(chain.id)
    return { id: chain.id, label: chain.label.trim(), nodeIds: [...chain.nodeIds] }
  })
  const groupIds = new Set()
  const groups = (profile.groups ?? []).map(group => {
    if (!hasFields(group, ['id', 'label', 'nodeIds']) || typeof group.id !== 'string' || !managedCustomGroupId.test(group.id) ||
        groupIds.has(group.id) || !safeProxyText(group.label, maxNameLength) || !Array.isArray(group.nodeIds) ||
        group.nodeIds.length > maxGroupNodes || new Set(group.nodeIds).size !== group.nodeIds.length ||
        !group.nodeIds.every(id => typeof id === 'string' && managedNodeId.test(id))) throw proxyError('invalid_input', 400)
    groupIds.add(group.id)
    return { id: group.id, label: group.label.trim(), nodeIds: [...group.nodeIds] }
  })
  let rules
  try { rules = normalizeRoutingRules(profile.rules ?? []) } catch { throw proxyError('invalid_input', 400) }
  const fallback = profile.fallback ?? 'proxy'
  if (!routingTargets.includes(fallback)) throw proxyError('invalid_input', 400)
  return { dns: { enabled: profile.dns.enabled, nameservers }, unifiedDelay: profile.unifiedDelay, chains, groups, rules, fallback }
}

export function isManagedChainCompatible(chain, nodes) {
  const inventory = new Map(nodes.map(({ id, proxy }) => [id, proxy]))
  return chain.nodeIds.every((id, index) => {
    const proxy = inventory.get(id)
    return proxy && (index === 0 || supportedChainHops.has(proxy.type))
  })
}

export function isManagedChainHop(name) {
  return /^CordisS Hop \[c-[a-f0-9]{24}:\d\]$/.test(name)
}

function routeName(label, id) {
  return `${label.replace(/[/\\%]/g, '·')} [${id}]`
}

export function managedAggregateName(item) { return routeName(item.label, item.id) }

function configuredProxy(proxy, address, name) {
  const { 'dialer-proxy': _dialer, mport, ...settings } = proxy
  const result = { ...settings, name, server: address, udp: false, 'udp-over-tcp': false }
  if (proxy.type === 'hysteria2' && mport !== undefined) result.ports ??= mport
  const host = withoutBrackets(proxy.server)
  if (isIP(host)) return result
  const websocket = proxy.network === 'ws'
  const headers = proxy['ws-opts']?.headers
  const websocketHost = headers?.Host ?? headers?.host
  if (websocket && !websocketHost && (proxy.type !== 'vless' || proxy.tls)) {
    const originalHost = proxy.type === 'trojan' ? proxy.sni ?? host : host
    result['ws-opts'] = { ...proxy['ws-opts'], headers: { ...headers, Host: originalHost } }
  }
  if (proxy.type === 'trojan' || proxy.type === 'hysteria2' ||
      proxy.tls && ['http', 'socks5'].includes(proxy.type)) result.sni ??= host
  if (['vless', 'vmess'].includes(proxy.type) && (proxy.tls || proxy.network === 'grpc')) {
    result.servername ??= (websocket ? websocketHost : undefined) ?? host
  }
  return result
}

function compileRoutes(profile, inventory, addresses, aggregates) {
  const available = new Map()
  const nodes = inventory.map(({ id, proxy }) => {
    const address = addresses.get(proxy.server)
    const name = routeName(proxy.name, id)
    if (address) available.set(id, configuredProxy(proxy, address, name))
    return { id, label: proxy.name, type: proxy.type, available: Boolean(address) }
  })
  const proxies = [...available.values()]
  const routes = proxies.map(proxy => proxy.name)
  const chainRoutes = []
  const chains = profile.chains.map(chain => {
    const hops = chain.nodeIds.map(id => available.get(id))
    if (hops.some((proxy, index) => !proxy || index > 0 && !supportedChainHops.has(proxy.type))) {
      return { ...chain, available: false }
    }
    let previous = hops[0].name
    const exit = routeName(`Chain ${chain.label}`, chain.id)
    for (let index = 1; index < hops.length; index++) {
      const name = index === hops.length - 1 ? exit : `CordisS Hop [${chain.id}:${index + 1}]`
      proxies.push({ ...hops[index], name, 'dialer-proxy': previous })
      previous = name
    }
    chainRoutes.push(exit)
    return { ...chain, available: true }
  })

  const groups = []
  const aggregateGroups = aggregates.flatMap(item => {
    if ((item.configuredCount ?? item.nodeIds.length) < 2) return []
    const members = item.nodeIds.flatMap(id => available.has(id) ? [available.get(id).name] : [])
    if (!members.length) return []
    const name = managedAggregateName(item)
    groups.push({ name, type: 'load-balance', strategy: 'round-robin', proxies: members,
      url: 'https://www.gstatic.com/generate_204', interval: 300, lazy: true, 'disable-udp': true })
    return [name]
  })
  let choices = routes
  if (routes.length > maxGroupNodes) {
    const chunks = []
    for (let start = 0; start < routes.length; start += maxGroupNodes) {
      const name = `CordisS Nodes ${chunks.length + 1}`
      groups.push({
        name, type: 'select',
        proxies: ['REJECT', ...routes.slice(start, start + maxGroupNodes)],
      })
      chunks.push(name)
    }
    choices = chunks
  }
  const customGroups = profile.groups.map(group => {
    const name = routeName(group.label, group.id)
    const members = group.nodeIds.flatMap(id => available.has(id) ? [available.get(id).name] : [])
    groups.push({ name, type: 'select', proxies: ['REJECT', ...members, 'DIRECT'] })
    return name
  })
  // An unselected group or a group whose previous route vanished must fail closed.
  groups.unshift({ name: managedGroupName, type: 'select', proxies: ['REJECT', ...customGroups, ...aggregateGroups, ...chainRoutes, ...choices, 'DIRECT'] })
  groups.push({ name: 'GLOBAL', type: 'select', hidden: true, proxies: [managedGroupName] })
  return { nodes, chains, proxies, groups }
}

export function createManagedConfigBuilder({ allowLoopback = false, dnsPort, resolveAddress = pinnedAddress, clock = Date.now } = {}) {
  if (dnsPort !== undefined && (!Number.isInteger(dnsPort) || dnsPort < 1024 || dnsPort > 65535)) {
    throw new TypeError('Invalid managed DNS listener port')
  }
  const cache = new Map()

  return async function build({ profile, nodes, aggregates = [], mixedPort, signal }) {
    profile = normalizeManagedProfile(profile, { allowLoopback })
    signal?.throwIfAborted()
    const hosts = new Set(nodes.map(({ proxy }) => proxy.server))
    const addresses = new Map()
    const queue = []
    const now = clock()
    for (const [host, saved] of cache) {
      if (!hosts.has(host) || saved.expires <= now) cache.delete(host)
    }
    for (const host of hosts) {
      const literal = canonicalIP(host)
      if (literal) {
        if (addressAllowed(literal, allowLoopback)) addresses.set(host, literal)
      } else if (cache.has(host)) {
        addresses.set(host, cache.get(host).address)
      } else queue.push(host)
    }

    const budget = AbortSignal.timeout(resolveBudgetMs)
    const deadline = signal ? AbortSignal.any([signal, budget]) : budget
    let cursor = 0
    async function resolveQueuedHosts() {
      while (!deadline.aborted && cursor < queue.length) {
        const host = queue[cursor++]
        const lookupSignal = AbortSignal.any([deadline, AbortSignal.timeout(lookupTimeoutMs)])
        const resolved = await resolveAddress(host, lookupSignal, allowLoopback).catch(() => undefined)
        if (deadline.aborted) break
        const address = resolved && addressAllowed(resolved, allowLoopback) ? resolved : undefined
        cache.set(host, { address, expires: clock() + (address ? positiveCacheMs : negativeCacheMs) })
        if (address) addresses.set(host, address)
      }
    }
    await Promise.all(Array.from({ length: Math.min(queue.length, resolveConcurrency) }, resolveQueuedHosts))
    signal?.throwIfAborted()

    const resolved = compileRoutes(profile, nodes, addresses, aggregates)
    const dns = profile.dns.enabled ? {
      enable: true,
      ...(dnsPort !== undefined && { listen: `127.0.0.1:${dnsPort}` }),
      'enhanced-mode': 'redir-host',
      'default-nameserver': profile.dns.nameservers,
      nameserver: profile.dns.nameservers,
      'use-system-hosts': false,
      'respect-rules': false,
    } : { enable: false }
    return {
      config: {
        'mixed-port': mixedPort,
        mode: 'rule',
        'log-level': 'info',
        'unified-delay': profile.unifiedDelay,
        profile: { 'store-selected': true },
        dns,
        sniffer: { enable: false },
        proxies: resolved.proxies,
        'proxy-groups': resolved.groups,
        rules: mihomoRoutingRules(profile.rules, profile.fallback),
      },
      nodes: resolved.nodes,
      chains: resolved.chains,
    }
  }
}
