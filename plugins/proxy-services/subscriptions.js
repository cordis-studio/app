import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createProxyCredentialAdapter } from './proxy-credentials.js'
import { permitsTrustedTransport } from '@cordiss/plugin-sdk/server'
import {
  fetchSourceBody, maxSourceBytes, normalizeSourceUrl, parseProxySource, proxyError, readPrivateProfile, safeProxyText,
} from './proxy-source.js'

const storeKey = 'proxySubscriptions'
const sourceMax = 24
const totalNodesMax = 960
const grantMax = 128
const grantNodesMax = 120
const nodeGroupMax = 128
const aggregateMax = 128
const maxInlineBytes = 48 * 1024
const maxUploadChunkBytes = 32 * 1024
const uploadLifetime = 2 * 60_000
const maxUploads = 8
const intervalRange = { anyOf: [{ const: 0 }, { type: 'integer', minimum: 5, maximum: 1440 }] }
const tickMs = 15_000
const maxConcurrentRefreshes = 4
const sourceType = { enum: ['url', 'inline', 'local'] }
const sourcePattern = /^s-[a-z0-9]{24}$/
const nodePattern = /^n-[a-z0-9]{32}$/
const grantPattern = /^g-[a-z0-9]{24}$/
const nodeGroupPattern = /^ng-[a-z0-9]{24}$/
const aggregatePattern = /^a-[a-z0-9]{24}$/
const routePattern = /^(?:n-[a-z0-9]{32}|a-[a-z0-9]{24})$/
const accountPattern = /^[A-Za-z0-9_-]{1,128}$/
const downloadPath = '/v1/plugins/proxy-services/subscription/'

const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const text = maxLength => ({ type: 'string', minLength: 1, maxLength })
const array = (items, maxItems) => ({ type: 'array', items, maxItems })
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] })
const matches = pattern => ({ type: 'string', pattern: pattern.source })
const bool = { type: 'boolean' }
const count = { type: 'integer', minimum: 0 }
const sourceId = matches(sourcePattern)
const nodeId = matches(nodePattern)
const grantId = matches(grantPattern)
const nodeGroupId = matches(nodeGroupPattern)
const aggregateId = matches(aggregatePattern)
const routeId = matches(routePattern)

const id = prefix => prefix + randomBytes(12).toString('hex')
const newRouteSeed = () => randomBytes(32).toString('base64url')
const hash = value => createHash('sha256').update(value).digest('hex')
const keyedAlias = (seed, node) => createHmac('sha256', seed).update(node).digest('hex').slice(0, 32)
const routeAlias = (grant, node) => grant.legacyAliases?.find(entry => entry.id === node)?.alias ?? keyedAlias(grant.routeSeed, node)

function hasLegacyCredentials(grant) {
  return Object.hasOwn(grant, 'token') || Object.hasOwn(grant, 'password')
}

function scrubLegacyGrant(record, grant) {
  const { token, password, routeSeed, ...metadata } = grant
  metadata.legacyDeviceReadRequired = true
  if (typeof routeSeed === 'string' && routeSeed && routeSeed !== password) return { ...metadata, routeSeed }
  // Early grants derived pinned usernames from the password itself.
  return {
    ...metadata, routeSeed: newRouteSeed(),
    legacyAliases: assignedNodes(record, grant).map(id => ({ id, alias: keyedAlias(password, id) })),
  }
}

function stored(draft) {
  const state = draft[storeKey] ?? { sources: [], grants: [], imported: [] }
  return { ...state, nodeGroups: state.nodeGroups ?? [], aggregates: state.aggregates ?? [], blocked: state.blocked ?? [] }
}

function assignedNodes(record, grant) {
  if (grant?.groupId) return record.nodeGroups.find(group => group.id === grant.groupId)?.nodeIds ?? []
  return grant?.nodeIds ?? []
}

function removeNodes(record, removed, { purgeBlocked = false } = {}) {
  for (const group of record.nodeGroups) {
    group.nodeIds = group.nodeIds.filter(node => !removed.has(node))
    if (group.nodeNames) group.nodeNames = group.nodeNames.filter(entry => !removed.has(entry.id))
  }
  for (const aggregate of record.aggregates) aggregate.nodeIds = aggregate.nodeIds.filter(node => !removed.has(node))
  if (purgeBlocked) record.blocked = record.blocked.filter(node => !removed.has(node))
  for (const grant of record.grants) if (!grant.groupId) grant.nodeIds = (grant.nodeIds ?? []).filter(node => !removed.has(node))
}

function sourceEntry(id, label, kind, parsed, now, extra = {}) {
  return {
    id, label, kind, nodes: parsed.nodes.map(({ name, type, proxy }) => ({
      id: 'n-' + hash(id + '\0' + name).slice(0, 32), label: name, type, ...(proxy ? { proxy } : {}),
    })),
    skipped: parsed.skipped, insecureSkipped: parsed.insecureSkipped ?? 0, updatedAt: now, attemptedAt: now, error: null, ...extra,
  }
}

function replaceSource(record, entry) {
  const index = record.sources.findIndex(item => item.id === entry.id)
  const before = index === -1 ? [] : record.sources[index].nodes
  const remaining = new Set(entry.nodes.map(node => node.id))
  const dropped = new Set(before.filter(node => !remaining.has(node.id)).map(node => node.id))
  const nodeCount = record.sources.reduce((count, source) => count + source.nodes.length, 0) - before.length + entry.nodes.length
  if (nodeCount > totalNodesMax || (index === -1 && record.sources.length >= sourceMax)) throw proxyError('invalid_input', 400)
  if (index === -1) record.sources.push(entry)
  else record.sources[index] = entry
  if (dropped.size) removeNodes(record, dropped)
}

function removeSource(record, source) {
  const removed = new Set(source.nodes.map(node => node.id))
  record.sources = record.sources.filter(item => item.id !== source.id)
  removeNodes(record, removed, { purgeBlocked: true })
}

function normalizeOrigin(value) {
  if (!value) return null
  try {
    const url = new URL(value)
    if (value.length <= 300 && !url.username && !url.password && url.href === url.origin + '/' &&
        (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
      return url.origin
    }
  } catch {
    // Link issuance below remains unavailable when the origin is invalid.
  }
  return null
}

function sourceSummary(source) {
  return {
    id: source.id, label: source.label, kind: source.kind,
    intervalMinutes: source.intervalMinutes ?? 0, updatedAt: source.updatedAt,
    error: source.error, skipped: source.skipped, nodeCount: source.nodes.length,
    allowInsecureTls: source.allowInsecureTls === true, insecureSkipped: source.insecureSkipped ?? 0,
  }
}

function grantSummary(record, grant, showAccount) {
  return { id: grant.id, ...(showAccount && { accountId: grant.accountId }), label: grant.label,
    ...(grant.groupId && { groupId: grant.groupId }), nodeIds: assignedNodes(record, grant) }
}

function session(principal, permission) {
  return principal?.kind === 'user' && principal.credential?.kind === 'session' &&
    (permission === undefined || new Set(principal.permissions ?? []).has(permission))
}

async function recheck(context, lifetime) {
  context.signal.throwIfAborted()
  lifetime.throwIfAborted()
  if (await context.reauthorize?.() !== true) throw proxyError('forbidden', 403)
  context.signal.throwIfAborted()
  lifetime.throwIfAborted()
}

const noRuntime = Object.freeze({
  authorize: () => null,
  internalGrantMatches: () => false,
  managedNodes: () => [],
  managedAggregates: () => [],
  nodeInventory: () => [],
  aggregateInventory: () => [],
  snapshot: () => ({ nodes: [], pools: [] }),
  subscribe: () => () => {},
})

export async function registerProxySubscriptions(ctx, {
  gateway, publicOrigin, canAssign, bootstrapFiles = [], allowPrivateNodes = false,
  fetcher = fetchSourceBody, clock = Date.now, refreshCheckMs = tickMs, canBlock, onBlockChange,
} = {}) {
  if (!ctx.pluginState) return noRuntime
  const store = ctx.pluginState
  const credentials = createProxyCredentialAdapter(ctx.credentials)
  const origin = normalizeOrigin(publicOrigin)
  const lifetime = new AbortController()
  const listeners = new Set()
  const refreshing = new Set()
  const uploads = new Map()
  let numberFetching = 0
  let state = stored(store.read())
  let activeGrants = new Map()
  let nodes = new Map()
  let routes = new Map()
  let aggregates = new Map()
  let blocked = new Set()

  function reindex() {
    activeGrants = new Map(state.grants.map(grant => [grant.id, grant]))
    nodes = new Map(state.sources.flatMap(source => source.nodes.filter(node => node.proxy).map(node => [node.id, node.proxy])))
    aggregates = new Map(state.aggregates.map(aggregate => [aggregate.id, aggregate]))
    blocked = new Set(state.blocked)
    routes = new Map(state.grants.filter(grant => !hasLegacyCredentials(grant))
      .map(grant => [grant.id, new Map(activeAssigned(grant).map(id => [routeAlias(grant, id), id]))]))
  }
  reindex()

  function assignable(principal, accountId) {
    try {
      if (typeof canAssign !== 'function') throw new Error('Authorization is unavailable')
      return canAssign(principal, accountId) === true
    } catch {
      throw proxyError('forbidden', 403)
    }
  }

  function canViewAccounts(principal) {
    try { return assignable(principal) } catch { return false }
  }

  function notify() {
    for (const listener of listeners) {
      try { Promise.resolve(listener()).catch(() => {}) } catch {}
    }
  }

  function update(transaction) {
    lifetime.signal.throwIfAborted()
    const saved = store.update(draft => {
      const record = stored(draft)
      const result = transaction(record)
      draft[storeKey] = record
      return { result, record }
    })
    state = saved.record
    reindex()
    notify()
    return saved.result
  }

  function migrateLegacyCredentials() {
    if (!credentials || !state.grants.some(hasLegacyCredentials)) return
    try {
      update(record => {
        let changed = false
        record.grants = record.grants.map(grant => {
          if (!hasLegacyCredentials(grant)) return grant
          try {
            const migrated = scrubLegacyGrant(record, grant)
            credentials.adopt([grant])
            changed = true
            return migrated
          } catch { return grant }
        })
        if (!changed) throw proxyError('authorization_unavailable', 503)
      })
    } catch { /* Legacy grants stay inactive until adoption can complete. */ }
  }

  function readCredential(read) {
    if (!credentials) return null
    try { return read(credentials) } catch { return null }
  }

  function changeCredential(change) {
    if (credentials) {
      try {
        return change(credentials)
      } catch (error) {
        if (error?.status === 409) throw proxyError('engine_conflict', 409)
      }
    }
    throw proxyError('authorization_unavailable', 503)
  }

  function revokeCredentials(grant) {
    changeCredential(adapter => {
      if (hasLegacyCredentials(grant)) adapter.adopt([grant])
      adapter.revoke(grant)
    })
  }

  function refreshable(record, id) {
    const source = record.sources.find(source => source.id === id)
    if (!source) throw proxyError('external_source_not_found', 404)
    return source
  }

  function lookupGrant(record, id) {
    const grant = record.grants.find(grant => grant.id === id)
    if (!grant) throw proxyError('forbidden', 403)
    return grant
  }

  function activeReceiver(accountId) {
    return readCredential(adapter => adapter.activeUser(accountId))
  }

  function eligible(grant) {
    if (!grant || hasLegacyCredentials(grant) || !assignedNodes(state, grant).some(routeAvailable)) return false
    const account = activeReceiver(grant.accountId)
    return Boolean(account && (grant.legacyDeviceReadRequired === false || account.permissions.includes('device:read')))
  }

  function routeAvailable(id) {
    return routeMembers(id).length > 0
  }

  function routeMembers(id) {
    if (blocked.has(id)) return []
    if (nodes.has(id)) return [id]
    const aggregate = aggregates.get(id)
    return aggregate && aggregate.nodeIds.length >= 2 ? aggregate.nodeIds.filter(node => nodes.has(node) && !blocked.has(node)) : []
  }

  function activeAssigned(grant) { return assignedNodes(state, grant).filter(routeAvailable) }

  function expandedRoutes(ids) { return [...new Set(ids.flatMap(routeMembers))] }

  function gatewayReady(ids) {
    return !lifetime.signal.aborted && Boolean(credentials && origin && gateway?.ready(ids))
  }

  function routesReady(ids) {
    return gatewayReady() && ids.every(id => routeMembers(id).some(node => gatewayReady([node])))
  }

  function authorize(username, password, options) {
    const startedAt = options?.audit ? Date.now() : undefined
    if (lifetime.signal.aborted || typeof username !== 'string' || username.length > 59 ||
        typeof password !== 'string' || password.length > 128) return null
    const grant = activeGrants.get(username.slice(0, 26))
    if (!grant || hasLegacyCredentials(grant) ||
        !readCredential(adapter => adapter.verifyConnection(grant, password)) || !eligible(grant)) return null
    let selected
    if (username === grant.id) selected = expandedRoutes(activeAssigned(grant))
    else if (username[26] === '.') {
      const id = routes.get(grant.id)?.get(username.slice(27))
      if (id) selected = routeMembers(id)
    }
    if (!selected?.length) return null
    if (startedAt !== undefined) readCredential(adapter => adapter.recordConnection(grant, startedAt))
    return { id: grant.id, routes: selected }
  }

  function snapshot() {
    if (lifetime.signal.aborted) return { nodes: [], pools: [] }
    const grants = state.grants.filter(grant => eligible(grant) && readCredential(adapter => adapter.canConnect(grant)))
    const used = new Set(grants.flatMap(grant => expandedRoutes(activeAssigned(grant))))
    return {
      nodes: [...used].map(id => ({ id, proxy: nodes.get(id) })),
      pools: grants.filter(grant => expandedRoutes(activeAssigned(grant)).length > 1).map(grant => ({ id: grant.id, nodes: expandedRoutes(activeAssigned(grant)) })),
    }
  }

  function internalGrantMatches(grantId, nodeId) {
    if (lifetime.signal.aborted) return false
    const grant = activeGrants.get(grantId)
    const assigned = assignedNodes(state, grant)
    return Boolean(eligible(grant) && assigned.length === 1 && assigned[0] === nodeId &&
      nodes.has(nodeId) && !blocked.has(nodeId))
  }

  const parse = (content, allowInsecureTls = false) => parseProxySource(content, { allowPrivateNodes, allowInsecureTls })
  async function retrieve(url, signal, allowInsecureTls = false) {
    if (numberFetching >= maxConcurrentRefreshes) throw proxyError('external_source_conflict', 409)
    numberFetching += 1
    try {
      return parseProxySource(await fetcher(url, AbortSignal.any([signal, lifetime.signal])), {
        allowPrivateNodes, allowEmpty: true, allowInsecureTls,
      })
    } finally {
      numberFetching -= 1
    }
  }

  async function refresh(source, context) {
    if (source.kind !== 'url') throw proxyError('invalid_input', 400)
    if (refreshing.has(source.id)) throw proxyError('external_source_conflict', 409)
    refreshing.add(source.id)
    try {
      if (context) await recheck(context, lifetime.signal)
      let parsed
      let error
      try { parsed = await retrieve(source.url, context?.signal ?? lifetime.signal, source.allowInsecureTls === true) }
      catch (failure) {
        if (failure?.code === 'external_source_conflict') throw failure
        error = failure?.code === 'source_invalid' ? 'source_invalid' : 'source_unavailable'
      }
      if (context) await recheck(context, lifetime.signal)
      const time = clock()
      update(record => {
        const current = refreshable(record, source.id)
        if (current.revision !== source.revision) throw proxyError('external_source_conflict', 409)
        const revision = id('r-')
        if (!error) {
          try {
            replaceSource(record, sourceEntry(current.id, current.label, current.kind, parsed, time, {
              url: current.url, intervalMinutes: current.intervalMinutes, allowInsecureTls: current.allowInsecureTls === true, revision,
            }))
          } catch (err) {
            if (err?.code !== 'invalid_input') throw err
            error = 'source_invalid'
          }
        }
        if (error) Object.assign(current, { error, attemptedAt: time, revision })
      })
      if (error && context) throw proxyError(error === 'source_invalid' ? 'invalid_input' : 'external_source_unavailable', error === 'source_invalid' ? 400 : 503)
      return { id: source.id }
    } finally {
      refreshing.delete(source.id)
    }
  }

  migrateLegacyCredentials()
  ctx.effect(() => {
    const timer = setInterval(() => {
      migrateLegacyCredentials()
      cleanUploads()
      const now = clock()
      const due = state.sources.find(source => source.intervalMinutes > 0 &&
        !refreshing.has(source.id) && now - source.attemptedAt >= source.intervalMinutes * 60_000)
      if (due) refresh(due).catch(() => {})
    }, refreshCheckMs)
    timer.unref()
    return () => {
      lifetime.abort()
      clearInterval(timer)
      uploads.clear()
      notify()
      listeners.clear()
    }
  })

  for (const { label, path } of bootstrapFiles) {
    if (!safeProxyText(label, 100) || typeof path !== 'string') throw new Error('Invalid local proxy profile settings')
    const key = hash(path)
    if (state.imported.includes(key)) continue
    const parsed = parseProxySource(await readPrivateProfile(path), { previewOnly: true })
    update(record => {
      if (record.imported.includes(key)) return
      if (record.imported.length >= sourceMax * 4) throw new Error('Local proxy profile limit reached')
      replaceSource(record, sourceEntry(id('s-'), label, 'local', parsed, clock()))
      record.imported.push(key)
    })
  }

  function register(name, permission, title, inputSchema, outputSchema, handler, readOnly = true) {
    ctx.platformActions.register(name, {
      exposeToAi: false, permission, title, description: title, inputSchema, outputSchema, readOnly,
    }, context => {
      if (!session(context.principal, permission)) throw proxyError('forbidden', 403)
      return handler(context)
    })
  }
  const admin = 'plugins:develop'
  const reader = 'device:read'
  const selectSource = object({ id: sourceId })
  const selectGrant = object({ id: grantId })
  const sourceOutput = object({
    id: sourceId, label: text(100), kind: sourceType, intervalMinutes: intervalRange,
    updatedAt: nullable(count), error: nullable({ enum: ['source_invalid', 'source_unavailable'] }), nodeCount: count, skipped: count,
    allowInsecureTls: bool, insecureSkipped: count,
  })
  const nodeOutput = object({
    id: nodeId, label: text(160), type: text(24), sourceId, assignable: bool, insecureTls: bool, blocked: bool,
  })
  const grantOutput = object({
    id: grantId, accountId: matches(accountPattern), label: text(100), groupId: nodeGroupId, nodeIds: array(routeId, grantNodesMax),
  }, ['id', 'label', 'nodeIds'])
  const nodeNames = array(object({ id: routeId, name: text(160) }), grantNodesMax)
  const groupOutput = object({ id: nodeGroupId, label: text(100), nodeIds: array(routeId, grantNodesMax), nodeNames }, ['id', 'label', 'nodeIds'])
  const selectNodeGroup = object({ id: nodeGroupId })
  const selectAggregate = object({ id: aggregateId })
  const aggregateOutput = object({ id: aggregateId, label: text(100), nodeIds: array(nodeId, grantNodesMax), blocked: bool })

  register('sources', admin, 'List upstream proxy subscriptions', object({}), object({
    canManage: bool, sources: array(sourceOutput, sourceMax), nodes: array(nodeOutput, totalNodesMax),
  }), () => ({
    canManage: true,
    sources: state.sources.map(sourceSummary),
    nodes: state.sources.flatMap(source => source.nodes.map(node => ({
      id: node.id, label: node.label, type: node.type, sourceId: source.id, assignable: Boolean(node.proxy),
      insecureTls: node.proxy?.['skip-cert-verify'] === true, blocked: blocked.has(node.id),
    }))),
  }))

  async function saveSource(context) {
    const { id: inputId, label, kind, url: suppliedUrl, content, intervalMinutes, allowInsecureTls } = context.input
    if (!safeProxyText(label, 100) || kind === 'inline' && (suppliedUrl !== undefined || intervalMinutes > 0) ||
        content !== undefined && (typeof content !== 'string' || Buffer.byteLength(content) > maxSourceBytes)) {
      throw proxyError('invalid_input', 400)
    }
    const previous = inputId ? refreshable(state, inputId) : undefined
    if (previous && previous.kind !== kind || !previous && kind === 'inline' && content === undefined ||
        !previous && kind === 'url' && suppliedUrl === undefined) throw proxyError('invalid_input', 400)
    const insecurePolicy = allowInsecureTls ?? previous?.allowInsecureTls ?? false
    if (kind === 'inline' && insecurePolicy && !previous?.allowInsecureTls && previous && content === undefined) {
      throw proxyError('invalid_input', 400)
    }
    await recheck(context, lifetime.signal)
    const source = inputId ?? id('s-')
    const url = suppliedUrl === undefined ? previous?.url : normalizeSourceUrl(suppliedUrl).href
    if (!inputId && kind === 'url' && url) {
      const existing = state.sources.find(item => item.kind === 'url' && item.url === url)
      if (existing) return { id: existing.id }
    }
    let parsed
    if (content !== undefined || suppliedUrl !== undefined) {
      try { parsed = content !== undefined ? parse(content, insecurePolicy) : await retrieve(url, context.signal, insecurePolicy) }
      catch (failure) {
        if (failure?.code === 'source_invalid') throw proxyError('invalid_input', 400)
        if (failure?.code === 'external_source_conflict') throw failure
        throw proxyError('external_source_unavailable', 503)
      }
    }
    await recheck(context, lifetime.signal)
    let savedId = source
    update(record => {
      if (!inputId && kind === 'url' && url) {
        const existing = record.sources.find(item => item.kind === 'url' && item.url === url)
        if (existing) { savedId = existing.id; return }
      }
      if (previous && refreshable(record, source).revision !== previous.revision) throw proxyError('external_source_conflict', 409)
      const revision = id('r-')
      const refreshInterval = kind === 'inline' ? 0 : intervalMinutes ?? previous?.intervalMinutes ?? 60
      const entry = parsed
        ? sourceEntry(source, label.trim(), kind, parsed, clock(), { url, intervalMinutes: refreshInterval, allowInsecureTls: insecurePolicy, revision })
        : { ...previous, label: label.trim(), intervalMinutes: refreshInterval, allowInsecureTls: insecurePolicy, revision }
      if (!insecurePolicy && !parsed && previous?.allowInsecureTls) {
        const unsafe = entry.nodes.filter(node => node.proxy?.['skip-cert-verify'] === true)
        entry.nodes = entry.nodes.filter(node => node.proxy?.['skip-cert-verify'] !== true)
        entry.skipped += unsafe.length
        entry.insecureSkipped = (entry.insecureSkipped ?? 0) + unsafe.length
      }
      if (kind === 'url' && content !== undefined && refreshInterval > 0) entry.attemptedAt = 0
      if (kind === 'url' && insecurePolicy && !previous?.allowInsecureTls && refreshInterval > 0) entry.attemptedAt = 0
      replaceSource(record, entry)
    })
    return { id: savedId }
  }

  register('source-save', admin, 'Import or update an upstream proxy subscription', object({
    id: sourceId, label: text(100), kind: { enum: ['url', 'inline'] },
    url: text(2048), content: text(maxInlineBytes), intervalMinutes: intervalRange, allowInsecureTls: bool,
  }, ['label', 'kind']), selectSource, saveSource, false)

  const uploadId = matches(/^u-[a-f0-9]{24}$/)
  const uploadSchema = object({ id: sourceId, label: text(100), kind: { enum: ['url', 'inline'] },
    url: text(2048), intervalMinutes: intervalRange, allowInsecureTls: bool }, ['label', 'kind'])
  function cleanUploads() {
    const cutoff = Date.now() - uploadLifetime
    for (const [key, upload] of uploads) if (upload.touchedAt < cutoff) uploads.delete(key)
  }
  function getUpload(context) {
    cleanUploads()
    const upload = uploads.get(context.input.upload)
    if (!upload || upload.owner !== context.principal.id) throw proxyError('external_source_not_found', 404)
    upload.touchedAt = Date.now()
    return upload
  }
  register('source-upload-start', admin, 'Start a proxy subscription upload', uploadSchema,
    object({ upload: uploadId }), async context => {
      await recheck(context, lifetime.signal)
      const { label, kind, id: source, url, intervalMinutes } = context.input
      if (!safeProxyText(label, 100) || kind === 'inline' && (url !== undefined || intervalMinutes > 0) ||
          kind === 'url' && !url && !source) throw proxyError('invalid_input', 400)
      if (url !== undefined) normalizeSourceUrl(url)
      const previous = source ? refreshable(state, source) : undefined
      if (previous && previous.kind !== kind) throw proxyError('invalid_input', 400)
      cleanUploads()
      if (uploads.size >= maxUploads || [...uploads.values()].filter(item => item.owner === context.principal.id).length >= 2) {
        throw proxyError('external_source_conflict', 409)
      }
      const upload = id('u-')
      uploads.set(upload, { owner: context.principal.id, input: { ...context.input }, previousRevision: previous?.revision,
        chunks: [], size: 0, touchedAt: Date.now() })
      return { upload }
    }, false)
  register('source-upload-part', admin, 'Upload a proxy subscription segment',
    object({ upload: uploadId, part: { type: 'integer', minimum: 0, maximum: 32 },
      data: text(Math.ceil(maxUploadChunkBytes / 3) * 4) }), object({ part: count }), async context => {
      await recheck(context, lifetime.signal)
      const upload = getUpload(context)
      const { part, data } = context.input
      if (part !== upload.chunks.length || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
        throw proxyError('invalid_input', 400)
      }
      const bytes = Buffer.from(data, 'base64')
      if (!bytes.length || bytes.length > maxUploadChunkBytes || bytes.toString('base64') !== data ||
          upload.size + bytes.length > maxSourceBytes) throw proxyError('invalid_input', 400)
      upload.chunks.push(bytes)
      upload.size += bytes.length
      return { part }
    }, false)
  register('source-upload-finish', admin, 'Complete a proxy subscription upload', object({ upload: uploadId }),
    selectSource, async context => {
      await recheck(context, lifetime.signal)
      const upload = getUpload(context)
      uploads.delete(context.input.upload)
      if (!upload.size) throw proxyError('invalid_input', 400)
      if (upload.input.id && refreshable(state, upload.input.id).revision !== upload.previousRevision) {
        throw proxyError('external_source_conflict', 409)
      }
      let content
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(upload.chunks, upload.size)) }
      catch { throw proxyError('invalid_input', 400) }
      return saveSource({ ...context, input: { ...upload.input, content } })
    }, false)
  register('source-upload-cancel', admin, 'Cancel a proxy subscription upload', object({ upload: uploadId }),
    object({ cancelled: bool }), async context => {
      await recheck(context, lifetime.signal)
      getUpload(context)
      uploads.delete(context.input.upload)
      return { cancelled: true }
    }, false)

  register('source-refresh', admin, 'Refresh an upstream proxy subscription', selectSource, selectSource,
    context => refresh(refreshable(state, context.input.id), context), false)
  register('source-remove', admin, 'Remove an upstream proxy subscription', selectSource, selectSource, async context => {
    await recheck(context, lifetime.signal)
    const { id } = context.input
    update(record => removeSource(record, refreshable(record, id)))
    return { id }
  }, false)

  register('aggregates', admin, 'List load-balanced proxy aggregates', object({}), object({
    aggregates: array(aggregateOutput, aggregateMax),
  }), () => ({ aggregates: state.aggregates.map(item => ({ id: item.id, label: item.label, nodeIds: [...item.nodeIds], blocked: blocked.has(item.id) })) }))

  register('aggregate-save', admin, 'Save a load-balanced proxy aggregate', object({
    id: aggregateId, label: text(100), nodeIds: { ...array(nodeId, grantNodesMax), minItems: 2, uniqueItems: true },
  }, ['label', 'nodeIds']), selectAggregate, async context => {
    const { id: inputId, label, nodeIds } = context.input
    if (!safeProxyText(label, 100) || !nodeIds.every(node => nodes.has(node))) throw proxyError('invalid_input', 400)
    await recheck(context, lifetime.signal)
    const aggregateId = inputId ?? id('a-')
    update(record => {
      const existing = record.aggregates.find(item => item.id === aggregateId)
      if (inputId && !existing || !existing && record.aggregates.length >= aggregateMax) throw proxyError('invalid_input', 400)
      const available = new Set(record.sources.flatMap(source => source.nodes.filter(node => node.proxy).map(node => node.id)))
      if (!nodeIds.every(node => available.has(node))) throw proxyError('invalid_input', 400)
      const entry = { id: aggregateId, label: label.trim(), nodeIds: [...nodeIds] }
      if (existing) record.aggregates[record.aggregates.indexOf(existing)] = entry
      else record.aggregates.push(entry)
    })
    return { id: aggregateId }
  }, false)

  register('aggregate-remove', admin, 'Remove a load-balanced proxy aggregate', selectAggregate, selectAggregate, async context => {
    await recheck(context, lifetime.signal)
    const { id } = context.input
    update(record => {
      const index = record.aggregates.findIndex(item => item.id === id)
      if (index < 0) throw proxyError('invalid_input', 400)
      if (record.nodeGroups.some(group => group.nodeIds.includes(id))) throw proxyError('aggregate_in_use', 409)
      record.aggregates.splice(index, 1)
      record.blocked = record.blocked.filter(item => item !== id)
    })
    return { id }
  }, false)

  register('node-groups', admin, 'List shared proxy node groups', object({}), object({
    groups: array(groupOutput, nodeGroupMax),
  }), () => ({ groups: state.nodeGroups.map(group => ({ id: group.id, label: group.label, nodeIds: [...group.nodeIds],
    ...(group.nodeNames?.length && { nodeNames: group.nodeNames }) })) }))

  register('node-group-save', admin, 'Save a shared proxy node group', object({
    id: nodeGroupId, label: text(100), nodeIds: { ...array(routeId, grantNodesMax), minItems: 1, uniqueItems: true }, nodeNames,
  }, ['label', 'nodeIds']), selectNodeGroup, async context => {
    const { id: inputId, label, nodeIds, nodeNames: names } = context.input
    if (!safeProxyText(label, 100) || !nodeIds.every(node => nodes.has(node) || aggregates.has(node)) || names &&
        (new Set(names.map(entry => entry.id)).size !== names.length || names.some(entry => !nodeIds.includes(entry.id) || !safeProxyText(entry.name, 160)))) throw proxyError('invalid_input', 400)
    await recheck(context, lifetime.signal)
    const groupId = inputId ?? id('ng-')
    update(record => {
      const existing = record.nodeGroups.find(group => group.id === groupId)
      if (inputId && !existing) throw proxyError('invalid_input', 400)
      if (!existing && record.nodeGroups.length >= nodeGroupMax) throw proxyError('invalid_input', 400)
      const available = new Set(record.sources.flatMap(source => source.nodes.filter(node => node.proxy).map(node => node.id)))
      const valid = node => available.has(node) || record.aggregates.some(item => item.id === node && item.nodeIds.length >= 2 && item.nodeIds.every(id => available.has(id)))
      if (!nodeIds.every(valid)) throw proxyError('invalid_input', 400)
      const aliases = (names ?? existing?.nodeNames ?? []).filter(entry => nodeIds.includes(entry.id)).map(entry => ({ id: entry.id, name: entry.name.trim() }))
      const entry = { id: groupId, label: label.trim(), nodeIds: [...nodeIds], ...(aliases.length && { nodeNames: aliases }) }
      if (existing) record.nodeGroups[record.nodeGroups.indexOf(existing)] = entry
      else record.nodeGroups.push(entry)
    })
    return { id: groupId }
  }, false)

  register('node-block', admin, 'Block or restore a proxy node for local and shared traffic', object({
    id: routeId, blocked: bool, expectedBlocked: bool,
  }), object({ id: routeId, blocked: bool, localReady: bool }), async context => {
    const { id, blocked: value, expectedBlocked } = context.input
    if (canBlock?.() !== true || !nodes.has(id) && !aggregates.has(id)) throw proxyError('engine_unavailable', 503)
    await recheck(context, lifetime.signal)
    update(record => {
      const exists = record.sources.some(source => source.nodes.some(node => node.id === id && node.proxy)) || record.aggregates.some(item => item.id === id)
      if (!exists) throw proxyError('invalid_input', 400)
      const current = new Set(record.blocked)
      if (current.has(id) !== expectedBlocked) throw proxyError('engine_conflict', 409)
      if (value) current.add(id); else current.delete(id)
      record.blocked = [...current]
    })
    let localReady = false
    try { localReady = await onBlockChange?.() === true } catch { /* The changed restriction remains active. */ }
    if (blocked.has(id) !== value) throw proxyError('engine_conflict', 409)
    return { id, blocked: value, localReady }
  }, false)

  register('node-group-remove', admin, 'Remove a shared proxy node group', selectNodeGroup, selectNodeGroup, async context => {
    await recheck(context, lifetime.signal)
    const { id } = context.input
    update(record => {
      const index = record.nodeGroups.findIndex(group => group.id === id)
      if (index < 0) throw proxyError('invalid_input', 400)
      if (record.grants.some(grant => grant.groupId === id)) throw proxyError('node_group_in_use', 409)
      record.nodeGroups.splice(index, 1)
    })
    return { id }
  }, false)

  register('sharing', admin, 'List per-account proxy access grants', object({}), object({
    ready: bool, grants: array(grantOutput, grantMax),
  }), ({ principal }) => {
    const showAccount = canViewAccounts(principal)
    return { ready: gatewayReady(), grants: state.grants.map(grant => grantSummary(state, grant, showAccount)) }
  })

  register('share-save', admin, 'Assign proxy access to a CordisS account', object({
    id: grantId, accountId: matches(accountPattern), label: text(100),
    groupId: nodeGroupId, nodeIds: { ...array(nodeId, grantNodesMax), minItems: 1, uniqueItems: true },
  }, ['accountId', 'label']), selectGrant, async context => {
    const { id: inputId, accountId, label, groupId, nodeIds } = context.input
    if (!gatewayReady()) throw proxyError('engine_unavailable', 503)
    if (!safeProxyText(label, 100) || Boolean(groupId) === Boolean(nodeIds)) throw proxyError('invalid_input', 400)
    if (!assignable(context.principal, accountId) || !activeReceiver(accountId)) throw proxyError('invalid_input', 400)
    await recheck(context, lifetime.signal)
    let issued
    let retired = false
    try {
      return update(record => {
        if (!assignable(context.principal, accountId) || !activeReceiver(accountId)) throw proxyError('invalid_input', 400)
        const chosen = groupId ? record.nodeGroups.find(group => group.id === groupId)?.nodeIds : nodeIds
        const available = new Set(record.sources.flatMap(source => source.nodes.filter(node => node.proxy).map(node => node.id)))
        const valid = node => available.has(node) || record.aggregates.some(item => item.id === node && item.nodeIds.length >= 2 && item.nodeIds.every(id => available.has(id)))
        if (!chosen?.length || !chosen.every(valid)) throw proxyError('invalid_input', 400)
        const existing = inputId ? lookupGrant(record, inputId) : undefined
        if (!existing && record.grants.length >= grantMax) throw proxyError('invalid_input', 400)
        const sameAccount = existing?.accountId === accountId
        const { groupId: oldGroup, nodeIds: oldNodes, ...prior } = sameAccount ? existing : {}
        const entry = {
          ...prior, id: sameAccount ? existing.id : id('g-'), accountId, label: label.trim(),
          legacyDeviceReadRequired: false,
          ...(groupId ? { groupId } : { nodeIds: [...nodeIds] }),
        }
        if (!sameAccount) {
          entry.routeSeed = newRouteSeed()
          changeCredential(adapter => adapter.issue(entry))
          issued = entry
          if (existing) {
            revokeCredentials(existing)
            retired = true
          }
        }
        if (existing) record.grants[record.grants.indexOf(existing)] = entry
        else record.grants.push(entry)
        return { id: entry.id }
      })
    } catch (error) {
      // Until metadata commits, an issued pair cannot authenticate to the gateway.
      if (issued && !state.grants.some(grant => grant.id === issued.id)) {
        readCredential(adapter => adapter.revoke(issued))
      }
      if (retired) notify()
      throw error
    }
  }, false)

  register('share-rotate', admin, 'Rotate access credentials for a proxy subscription', selectGrant, selectGrant, async context => {
    await recheck(context, lifetime.signal)
    const { id } = context.input
    migrateLegacyCredentials()
    const grant = lookupGrant(state, id)
    if (hasLegacyCredentials(grant)) throw proxyError('authorization_unavailable', 503)
    changeCredential(adapter => adapter.rotate(grant))
    notify()
    return { id }
  }, false)

  register('share-revoke', admin, 'Revoke proxy access for an account', selectGrant, selectGrant, async context => {
    await recheck(context, lifetime.signal)
    const { id } = context.input
    let revoked = false
    try {
      update(record => {
        const grant = lookupGrant(record, id)
        // Revoke centrally before deleting metadata so an older plugin-state
        // backup cannot restore the credentials.
        revokeCredentials(grant)
        revoked = true
        record.grants.splice(record.grants.indexOf(grant), 1)
      })
    } catch (error) {
      if (revoked) notify()
      throw error
    }
    return { id }
  }, false)

  register('subscriptions', reader, 'List my proxy subscriptions', object({}), object({
    ready: bool, subscriptions: array(object({ id: grantId, label: text(100), nodeCount: count, ready: bool }), grantMax),
  }), ({ principal }) => ({
    ready: gatewayReady(),
    subscriptions: state.grants.filter(grant => grant.accountId === principal.id && eligible(grant)).map(grant => ({
      id: grant.id, label: grant.label, nodeCount: activeAssigned(grant).length,
      ready: routesReady(activeAssigned(grant)) && readCredential(adapter => adapter.canDownload(grant)) === true,
    })),
  }))

  function issueSubscriptionLink(principal, id) {
    const grant = activeGrants.get(id)
    if (lifetime.signal.aborted || !session(principal) || grant?.accountId !== principal.id ||
        !eligible(grant) || !readCredential(adapter => adapter.canDownload(grant))) throw proxyError('forbidden', 403)
    if (!routesReady(activeAssigned(grant))) throw proxyError('engine_unavailable', 503)
    const token = readCredential(adapter => adapter.revealLink(grant))
    if (!token) throw proxyError('forbidden', 403)
    return { url: origin + downloadPath + token }
  }

  register('subscription', reader, 'Get my proxy subscription link', selectGrant, object({ url: text(512) }), async context => {
    await recheck(context, lifetime.signal)
    return issueSubscriptionLink(context.principal, context.input.id)
  })
  ctx.credentials?.registerPersonal?.('proxy-subscription', {
    actions: ['reveal'], canIssue: () => false,
    manage: ({ principal, credential }) => issueSubscriptionLink(principal, credential.id),
  })

  ctx.route('subscription/:token', { method: 'GET', public: true, requireHttps: true, allowLoopbackHttp: true },
    (_request, { params, auditCredential, trustedOrigin, trustedTransport }) => {
    const startedAt = Date.now()
    if (lifetime.signal.aborted || trustedOrigin !== origin ||
        !permitsTrustedTransport(trustedOrigin, trustedTransport, { allowLoopbackHttp: true })) return ctx.respond(404)
    const match = readCredential(adapter => adapter.resolveLink(params.token))
    const requestAudit = match && auditCredential?.('proxy-subscription', match.id, 'download') === true
    const grant = match && activeGrants.get(match.id)
    if (!eligible(grant) || grant.accountId !== match.accountId ||
        !readCredential(adapter => adapter.canConnect(grant))) return ctx.respond(404)
    const assigned = activeAssigned(grant)
    if (!routesReady(assigned)) return ctx.respond(503)
    const password = readCredential(adapter => adapter.revealPassword(grant))
    if (!password) return ctx.respond(404)
    const custom = new Map(state.nodeGroups.find(group => group.id === grant.groupId)?.nodeNames?.map(entry => [entry.id, entry.name]) ?? [])
    const usedNames = new Set(['DIRECT', 'REJECT', 'GLOBAL', ...(assigned.length > 1 ? ['Load balance'] : [])])
    const proxies = assigned.map(id => {
      const alias = routeAlias(grant, id)
      const requested = custom.get(id) ?? 'Proxy ' + alias.slice(0, 10)
      let name = requested, suffix = 2
      while (usedNames.has(name)) name = `${requested} (${suffix++})`
      usedNames.add(name)
      return gateway.describe({
        id, label: name, username: grant.id + '.' + alias, password,
      })
    })
    if (assigned.length > 1) proxies.unshift(gateway.describe({
      id: grant.id, label: 'Load balance', username: grant.id, password,
    }))
    let group = grant.groupId ? 'CordisS · ' + (state.nodeGroups.find(item => item.id === grant.groupId)?.label ?? 'Proxy').replace(/,/g, '，') : 'CordisS Proxy'
    while (proxies.some(proxy => proxy.name === group)) group += ' (group)'
    const payload = {
      'mixed-port': 7890, 'allow-lan': false, mode: 'rule',
      proxies, 'proxy-groups': [{ name: group, type: 'select', proxies: proxies.map(proxy => proxy.name) }],
      rules: ['MATCH,' + group],
    }
    const response = ctx.respond(200, Buffer.from(JSON.stringify(payload)), { 'Content-Type': 'text/yaml; charset=utf-8' })
    if (!requestAudit) readCredential(adapter => adapter.recordDownload(grant, startedAt))
    return response
  })

  return Object.freeze({
    authorize,
    internalGrantMatches,
    managedNodes() {
      return lifetime.signal.aborted ? [] : state.sources.flatMap(source =>
        source.nodes.filter(node => node.proxy && !blocked.has(node.id)).map(({ id, label, type, proxy }) => ({
          id, label, type, proxy, sourceId: source.id, sourceLabel: source.label,
        })))
    },
    managedAggregates() { return lifetime.signal.aborted ? [] : state.aggregates.filter(item => !blocked.has(item.id)).map(item => ({
      ...item, configuredCount: item.nodeIds.length, nodeIds: item.nodeIds.filter(id => !blocked.has(id)),
    })) },
    nodeInventory() { return lifetime.signal.aborted ? [] : state.sources.flatMap(source => source.nodes.filter(node => node.proxy)
      .map(({ id, label, type }) => ({ id, label, type, sourceId: source.id, sourceLabel: source.label, blocked: blocked.has(id) }))) },
    aggregateInventory() { return lifetime.signal.aborted ? [] : state.aggregates.map(item => ({ ...item, nodeIds: [...item.nodeIds], blocked: blocked.has(item.id) })) },
    snapshot,
    subscribe(listener) {
      if (lifetime.signal.aborted) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
}
