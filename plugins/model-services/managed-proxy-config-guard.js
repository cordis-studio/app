import { isDeepStrictEqual } from 'node:util'
import { compare } from 'bcryptjs'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { managedProxyError } from './managed-proxy-errors.js'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const has = (object, key) => record(object) && Object.hasOwn(object, key)
const protectedError = () => managedProxyError('managed_proxy_protected_field', 'Managed listener and internal credentials are controlled by CordisS')
const safeHash = /^\$2[aby]\$(0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}$/

function checkYamlNode(node) {
  if (isMap(node)) for (const pair of node.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string' ||
        ['__proto__', 'prototype', 'constructor'].includes(pair.key.value)) throw protectedError()
    checkYamlNode(pair.value)
  }
  else if (isSeq(node)) for (const item of node.items) checkYamlNode(item)
}
function parseYaml(text) {
  const document = parseDocument(text)
  if (document.errors.length) throw protectedError()
  checkYamlNode(document.contents)
  const value = document.toJS({ maxAliasCount: 100 })
  checkKeys(value)
  return value
}
function parseConfig(text) {
  const value = parseYaml(text)
  if (!record(value)) throw protectedError()
  return value
}
function effective(config) {
  const server = record(config.server) ? config.server : {}
  const oldTls = record(config.tls) ? config.tls : {}
  const newTls = record(server.tls) ? server.tls : {}
  const tls = key => has(newTls, key) ? newTls[key] : has(server, 'tls') && !record(server.tls) ? undefined : oldTls[key]
  return {
    host: has(server, 'host') ? server.host : config.host,
    port: has(server, 'port') ? server.port : config.port,
    tls: { enable: tls('enable'), cert: tls('cert'), key: tls('key') },
    managementKey: has(config.management, 'secret-key') ? config.management['secret-key'] : config['remote-management']?.['secret-key'],
    apiKeys: has(config.access, 'api-keys') ? config.access['api-keys'] : Array.isArray(config['api-keys']) ? config['api-keys'] : undefined,
  }
}
function canonicalV8(config) {
  const result = structuredClone(config), value = effective(config)
  if (!record(result.server)) result.server = {}
  result.server.host = value.host; result.server.port = value.port; result.server.tls = structuredClone(value.tls)
  if (!record(result.management)) result.management = {}
  result.management['secret-key'] = value.managementKey
  if (!record(result.access)) result.access = {}
  result.access['api-keys'] = structuredClone(value.apiKeys)
  delete result.host; delete result.port; delete result.tls
  if (Array.isArray(result['api-keys'])) delete result['api-keys']
  return result
}
function checkKeys(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) throw protectedError()
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) checkKeys(item, seen)
    seen.delete(value)
    return
  }
  for (const [key, child] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw protectedError()
    checkKeys(child, seen)
  }
  seen.delete(value)
}
function merge(base, patch) {
  if (!record(base) || !record(patch)) return structuredClone(patch)
  const result = structuredClone(base)
  for (const [key, value] of Object.entries(patch)) result[key] = has(result, key) ? merge(result[key], value) : structuredClone(value)
  return result
}
function applyMutation(root, path, method, value) {
  if (!path.length) return method === 'DELETE' ? null : method === 'PATCH' ? merge(root, value) : structuredClone(value)
  let node = root
  for (const part of path.slice(0, -1)) {
    if (!record(node)) throw protectedError()
    if (!has(node, part)) node[part] = {}
    node = node[part]
  }
  if (!record(node)) throw protectedError()
  const key = path.at(-1)
  if (method === 'DELETE') delete node[key]
  else node[key] = method === 'PATCH' ? merge(node[key], value) : structuredClone(value)
  return root
}

export async function managedConfigSnapshot(text, { port, certificatePath, privateKeyPath, apiKey, managementKey }) {
  const config = parseConfig(text), snapshot = effective(config)
  if (snapshot.host !== '127.0.0.1' || snapshot.port !== port || snapshot.tls.enable !== true ||
      snapshot.tls.cert !== certificatePath || snapshot.tls.key !== privateKeyPath ||
      !Array.isArray(snapshot.apiKeys) || !snapshot.apiKeys.includes(apiKey)) throw protectedError()
  if (snapshot.managementKey !== managementKey) {
    if (typeof managementKey !== 'string' || Buffer.byteLength(managementKey, 'utf8') > 72 ||
        typeof snapshot.managementKey !== 'string' || !safeHash.test(snapshot.managementKey) ||
        !await compare(managementKey, snapshot.managementKey)) throw protectedError()
  }
  return snapshot
}

export function sameManagedConfig(text, snapshot) {
  return isDeepStrictEqual(effective(parseConfig(text)), snapshot)
}

export async function assertManagedConfigMutation(request, text, snapshot) {
  const url = new URL(request.url)
  let path
  try { path = decodeURIComponent(url.pathname) } catch { throw protectedError() }
  if (path.includes('%') || path.includes('\\')) {
    if (/\/v[08]\//i.test(path)) throw protectedError()
    return
  }
  const match = /^\/v([08])\/management\/(.*)$/.exec(path)
  if (!match || ['GET', 'HEAD'].includes(request.method)) return
  const [, version, resource] = match
  if (version === '0' && /^(?:host|port|tls|api-keys|remote-management)(?:\/|$)/.test(resource)) throw protectedError()
  const yaml = resource === 'config.yaml'
  if (!yaml && resource !== 'config' && !resource.startsWith('config/')) return
  if (!['PUT', 'PATCH', 'DELETE'].includes(request.method)) throw protectedError()
  if (version === '0' && !yaml) throw protectedError()
  const segments = yaml || resource === 'config' ? [] : resource.slice('config/'.length).split('/')
  if (segments.some(part => !part || ['__proto__', 'prototype', 'constructor'].includes(part))) throw protectedError()
  let value
  if (request.method !== 'DELETE') {
    const body = await request.clone().text()
    if (!body || Buffer.byteLength(body, 'utf8') > 4 * 1024 * 1024) throw protectedError()
    try {
      if (yaml) value = parseConfig(body)
      else {
        const json = JSON.parse(body)
        value = parseYaml(body)
        if (!isDeepStrictEqual(json, value)) throw protectedError()
      }
    } catch { throw protectedError() }
    checkKeys(value)
  }
  // The v8 handler first projects v0 aliases into the v8 tree before applying
  // the selected mutation; raw config.yaml replacement uses its own layout.
  const prior = parseConfig(text)
  const root = version === '8' && !yaml ? canonicalV8(prior) : structuredClone(prior)
  const next = applyMutation(root, segments, request.method, value)
  if (version === '0' && yaml && record(next)) {
    for (const key of ['host', 'port', 'tls']) {
      if (has(prior, key) !== has(next, key) || !isDeepStrictEqual(prior[key], next[key])) throw protectedError()
    }
    if (!isDeepStrictEqual(prior['remote-management']?.['secret-key'], next['remote-management']?.['secret-key']) ||
        (Array.isArray(prior['api-keys']) || Array.isArray(next['api-keys'])) &&
        !isDeepStrictEqual(prior['api-keys'], next['api-keys'])) throw protectedError()
  }
  if (!record(next) || !isDeepStrictEqual(effective(next), snapshot)) throw protectedError()
}
