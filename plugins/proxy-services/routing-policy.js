import { BlockList, isIP } from 'node:net'
import { domainToASCII } from 'node:url'

export const maxRoutingRules = 1024
export const routingKinds = ['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'IP-CIDR6', 'GEOIP']
export const routingTargets = ['proxy', 'direct', 'reject']
const domainPattern = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

export function normalizeRoutingRules(rules) {
  if (!Array.isArray(rules) || rules.length > maxRoutingRules) throw new TypeError('Invalid routing rules')
  return rules.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) ||
        Object.keys(rule).some(key => !['kind', 'value', 'target', 'noResolve'].includes(key)) ||
        !routingKinds.includes(rule.kind) || !routingTargets.includes(rule.target) ||
        typeof rule.value !== 'string' || rule.value !== rule.value.trim() || rule.value.length > 253 ||
        rule.noResolve !== undefined && (typeof rule.noResolve !== 'boolean' || !['IP-CIDR', 'IP-CIDR6', 'GEOIP'].includes(rule.kind))) throw new TypeError('Invalid routing rule')
    let value = rule.value.toLowerCase()
    if (rule.kind.startsWith('IP-CIDR')) {
      const parts = /^([^/]+)\/(\d{1,3})$/.exec(value)
      const version = rule.kind === 'IP-CIDR' ? 4 : 6
      const prefix = Number(parts?.[2])
      if (!parts || isIP(parts[1]) !== version || !Number.isInteger(prefix) || prefix > (version === 4 ? 32 : 128)) throw new TypeError('Invalid subnet')
      try { new BlockList().addSubnet(parts[1], prefix, version === 4 ? 'ipv4' : 'ipv6') } catch { throw new TypeError('Invalid subnet') }
      value = `${parts[1]}/${prefix}`
    } else if (rule.kind === 'DOMAIN-KEYWORD') {
      if (!/^[a-z0-9.-]{1,100}$/.test(value)) throw new TypeError('Invalid domain keyword')
    } else if (rule.kind === 'GEOIP') {
      if (!/^[a-z0-9_-]{1,32}$/.test(value)) throw new TypeError('Invalid country code')
      value = value.toUpperCase()
    } else {
      value = domainToASCII(value).replace(/\.$/, '')
      if (!domainPattern.test(value) || isIP(value)) throw new TypeError('Invalid domain')
    }
    return { kind: rule.kind, value, target: rule.target, ...(rule.noResolve && { noResolve: true }) }
  })
}

export function mihomoRoutingRules(rules, fallback = 'proxy') {
  if (!routingTargets.includes(fallback)) throw new TypeError('Invalid fallback')
  const target = { proxy: 'CordisS', direct: 'DIRECT', reject: 'REJECT' }
  return [...normalizeRoutingRules(rules).map(rule => `${rule.kind},${rule.value},${target[rule.target]}${rule.noResolve ? ',no-resolve' : ''}`), `MATCH,${target[fallback]}`]
}

export function prepareRoutingPolicy(policy, lookupCountry) {
  if (!policy || !['rule', 'global', 'direct'].includes(policy.mode) || !routingTargets.includes(policy.fallback)) throw new TypeError('Invalid routing policy')
  const rules = normalizeRoutingRules(policy.rules).map(rule => {
    if (!rule.kind.startsWith('IP-CIDR')) return rule
    const [network, rawPrefix] = rule.value.split('/')
    const family = isIP(network)
    const list = new BlockList()
    list.addSubnet(network, Number(rawPrefix), family === 4 ? 'ipv4' : 'ipv6')
    return { ...rule, family, list }
  })
  if (rules.some(rule => rule.kind === 'GEOIP') && typeof lookupCountry !== 'function') throw new TypeError('GeoIP database unavailable')
  return (hostname, address) => {
    if (policy.mode === 'global') return 'proxy'
    if (policy.mode === 'direct') return 'direct'
    const rawHost = hostname.replace(/^\[|\]$/g, '')
    const host = domainToASCII(rawHost).toLowerCase().replace(/\.$/, '')
    let resolved = Boolean(isIP(rawHost))
    for (const rule of rules) {
      let matched = false
      if (rule.kind === 'DOMAIN') matched = host === rule.value
      else if (rule.kind === 'DOMAIN-SUFFIX') matched = host === rule.value || host.endsWith('.' + rule.value)
      else if (rule.kind === 'DOMAIN-KEYWORD') matched = host.includes(rule.value)
      else {
        if (!rule.noResolve) resolved = true
        if (!resolved) continue
        if (rule.kind === 'GEOIP') matched = lookupCountry(address) === rule.value
        else if (isIP(address) === rule.family) matched = rule.list.check(address, rule.family === 4 ? 'ipv4' : 'ipv6')
      }
      if (matched) return rule.target
    }
    return policy.fallback
  }
}

export function routeDecision(policy, hostname, address, lookupCountry) {
  return prepareRoutingPolicy(policy, lookupCountry)(hostname, address)
}
