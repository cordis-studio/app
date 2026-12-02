import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { registerGatewayExtras } from './gateway-extra.js'
import { createManagedProxy } from './managed-proxy.js'
import { createUpstreamFetch, isManagedUpstream } from './upstream-fetch.js'
import { createManagedOAuthRelay } from './managed-oauth-relay.js'
import { fishAudioModels } from './speech-providers.js'
import { configuredFor, discoverProviderModels, officialSource, pixaiImageType, pixaiVersion } from './provider-discovery.js'
import { pixaiReferenceVideoModels } from './pixai.js'
import { createFishMcpAuth } from './fish-mcp-auth.js'
import { permitsTrustedTransport } from '@cordiss/plugin-sdk/server'
import { probeFishMcp, routeFishMcpFetch } from './fish-mcp-egress.js'
import { providerBrand } from './provider-brand.js'
import { readProviderBalance } from './provider-balance.js'
import { addPixaiCatalogItems, startPixaiCatalogSync, startPixaiLoraCountSync } from './pixai-sync.js'
import { startProviderCatalogSync } from './provider-sync.js'
import { deepseekToolIds } from './deepseek-catalog.js'
import { usagePage } from './usage-history.js'
import { createModelCredentialAdapter } from './model-credentials.js'
import { createModelAuthorizationSnapshot } from './model-authorization-snapshot.js'
import { createAuditedModelRoute } from './model-credential-audit.js'
import { ModelEntitlementError, resolveModelEntitlements, modelEntitlementAllows, modelExplicitScopeAllows, modelHasExplicitScope, modelQuotaDecision, MODEL_QUOTA_FIELDS } from './model-entitlements.js'
import { registerModelGroupManagement } from './model-group-management.js'
import { createModelCredentialUsage } from './model-personal-usage.js'
import { PixaiLoraPolicyError, initializePixaiLoraPolicy, pixaiLoraRegistered, registerVerifiedPixaiLora } from './pixai-lora-policy.js'
import { modelGroups } from './model-catalog.js'

const permission = 'device:read'
const endpoint = '/v1/plugins/model-services/v1'
const maxResponseBytes = 32 * 1024 * 1024
const maxRequestBytes = 4 * 1024 * 1024
const maxRecords = 10000
const maxOutstanding = 100
const maxOutputTokens = 32768
const staleRequestMs = 11 * 60 * 1000
const control = /[\p{Cc}\p{Cf}\p{Cs}]/u
const upstreamProviders = new Set(['openai-compatible', 'anthropic', 'gemini', 'cli-proxy', 'fish-audio', 'pixai'])
const capabilities = new Set(['chat', 'responses', 'messages', 'gemini', 'images', 'videos', 'audio', 'embeddings'])

class GatewayError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code }
}

function fail(status, code) { throw new GatewayError(status, code) }
function cleanString(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !control.test(value)
}
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function validateFields(value, allowed) {
  if (!isRecord(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'invalid_input')
}
function state(root) {
  if (!isRecord(root)) throw new Error('Invalid gateway state')
  if (root.version === undefined) Object.assign(root, { version: 1, upstreams: [], keys: [], records: [],
    totals: { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 } })
  if (root.version !== 1 || !Array.isArray(root.upstreams) || !Array.isArray(root.keys) ||
      !Array.isArray(root.records) || !isRecord(root.totals)) throw new Error('Invalid gateway state')
  // A partially migrated managed source must never be reinterpreted by the
  // ordinary provider sync or discovery paths. Refuse inconsistent state
  // rather than send its saved credentials to an unverified endpoint.
  if (root.upstreams.some(source => !isRecord(source) || Object.hasOwn(source, 'managed') &&
      source.managed !== true && source.managed !== false)) fail(503, 'managed_proxy_state_invalid')
  const managedRows = root.upstreams.filter(source => source.managed === true)
  if (root.managedProxy != null) {
    const settings = root.managedProxy
    const matches = root.upstreams.filter(source => source?.id === settings?.sourceId)
    if (!isRecord(settings) || typeof settings.sourceId !== 'string' || !settings.sourceId ||
        matches.length !== 1 || matches[0]?.managed !== true || matches[0]?.provider !== 'cli-proxy' ||
        managedRows.length !== 1 || managedRows[0] !== matches[0]) fail(503, 'managed_proxy_state_invalid')
  } else if (managedRows.length) fail(503, 'managed_proxy_state_invalid')
  // New fields are additive so existing encrypted state and outstanding requests remain valid.
  if (root.accounts === undefined) root.accounts = []
  if (root.jobs === undefined) root.jobs = []
  if (root.oauthSessions === undefined) root.oauthSessions = []
  if (root.modelScopes === undefined) root.modelScopes = []
  if (root.modelGroupPolicies === undefined) root.modelGroupPolicies = []
  if (!Array.isArray(root.accounts) || !Array.isArray(root.jobs) || !Array.isArray(root.oauthSessions) ||
      !Array.isArray(root.modelScopes) || !Array.isArray(root.modelGroupPolicies)) {
    throw new Error('Invalid gateway state')
  }
  return root
}
export { state as ensureGatewayState }
function manager(principal) {
  return principal?.kind === 'user' && principal.credential?.kind === 'session' &&
    new Set(principal.permissions ?? []).has('plugins:develop')
}
function checkManager(principal) { if (!manager(principal)) fail(403, 'forbidden') }
function sanitizeUpstream(source, root) {
  const connection = source.provider === 'fish-mcp' && root?.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)
  const connected = Boolean(connection?.status === 'ready' && connection.accessToken &&
    (connection.expiresAt > Date.now() + 60000 || connection.refreshToken))
  return { id: source.id, name: source.name, routingKey: source.routingKey ?? source.id, provider: source.provider ?? 'openai-compatible', baseUrl: source.baseUrl,
    hasCredential: source.provider === 'fish-mcp' ? connected : Boolean(source.credential),
    ...(source.provider === 'fish-mcp' && { authStatus: connected ? 'connected' : 'reauthorization_required',
      hasLocalAuthorization: Boolean(connection?.accessToken || connection?.refreshToken) }),
    models: [...source.models], enabled: source.enabled, createdAt: source.createdAt,
    ...(source.provider === 'fish-mcp' && { fishTtsModels: source.fishTtsModels ?? [], fishAsrModels: source.fishAsrModels ?? [],
      fishMediaModels: source.fishMediaModels ?? [], hasFishWorkspace: Boolean(source.fishWorkspaceId) }),
    modelNames: source.modelNames ?? {}, modelDescriptions: source.modelDescriptions ?? {},
    ...(source.provider === 'pixai' && { pixaiSync: source.pixaiSync ?? null,
      pixaiLoraCount: source.pixaiLoraCount?.value === 10000 ? { ...source.pixaiLoraCount, exact: false } : source.pixaiLoraCount ?? null,
      pixaiLoraVersions: (Array.isArray(source.pixaiLoraVersions) ? source.pixaiLoraVersions : []).filter(item => isRecord(item) && typeof item.id === 'string')
        .map(item => ({ id: item.id, modelId: item.modelId ?? null, name: item.name ?? item.id, available: pixaiLoraRegistered(source, item.id) })) }),
    capabilities: source.capabilities ?? ['chat'], modelCapabilities: source.modelCapabilities ?? {}, managementUrl: source.managementUrl ?? null,
    hasManagementCredential: Boolean(source.managementCredential), hasBalanceCredential: Boolean(source.balanceCredential), managed: source.managed === true,
    ...(source.localModelService === true && { localModelService: true }) }
}
function summarizeUpstream(source, root) {
  const { models, modelNames, modelDescriptions, modelCapabilities, fishTtsModels, fishAsrModels,
    fishMediaModels, pixaiLoraVersions, ...summary } = sanitizeUpstream(source, root)
  return { ...summary, modelGroupCounts: modelGroups(source).map(({ category, ids }) => ({ category, count: ids.length })) }
}
function sanitizeKey(key) {
  return { id: key.id, name: key.name, enabled: key.enabled, quotaTokens: key.quotaTokens,
    usedTokens: key.usedTokens, reservedTokens: key.reservedTokens, createdAt: key.createdAt,
    ownerId: key.ownerId ?? null, models: key.models ?? null, ownerLocked: Boolean(key.ownerLocked) }
}
function sanitizeRecord(record) {
  return { id: record.id, keyId: record.keyId, model: record.model, status: record.status,
    promptTokens: record.promptTokens, completionTokens: record.completionTokens, totalTokens: record.totalTokens,
    reservedTokens: record.reservedTokens, createdAt: record.createdAt,
    ownerId: record.ownerId ?? null, service: record.service ?? 'chat', imageUnits: record.imageUnits ?? null,
    videoSeconds: record.videoSeconds ?? null, audioRequests: record.audioRequests ?? null, toolRequests: record.toolRequests ?? null }
}
function normalizeUrl(value, credential) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/u.test(value)) fail(400, 'invalid_input')
  let url
  try { url = new URL(value) } catch { fail(400, 'invalid_input') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      /%(?:2f|5c)/i.test(url.pathname)) fail(400, 'invalid_input')
  if (credential && url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    fail(400, 'credential_requires_https')
  }
  // Providers may use /v1 or the origin root; retain their documented path.
  url.pathname = url.pathname.replace(/\/+$/, '') + '/'
  return url.href
}
function upstreamInput(input, existing) {
  validateFields(input, ['name', 'baseUrl', 'credential', 'models', 'enabled', 'provider', 'capabilities', 'modelCapabilities', 'routingKey', 'balanceCredential',
    'managementUrl', 'managementCredential'])
  const { name, models, enabled } = input
  if (!cleanString(name, 100) || !Array.isArray(models) ||
      !models.every(model => cleanString(model, 256)) || new Set(models).size !== models.length || typeof enabled !== 'boolean') {
    fail(400, 'invalid_input')
  }
  const credential = input.credential === undefined && existing ? existing.credential : input.credential
  if (credential != null && (typeof credential !== 'string' || credential.length > 4096 || control.test(credential))) {
    fail(400, 'invalid_input')
  }
  const provider = input.provider ?? existing?.provider ?? 'openai-compatible'
  const routingKey = input.routingKey === undefined ? existing?.routingKey : input.routingKey
  if (routingKey !== undefined && (typeof routingKey !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(routingKey))) fail(400, 'invalid_input')
  const selected = input.capabilities ?? existing?.capabilities ?? ['chat']
  if (!upstreamProviders.has(provider) || !Array.isArray(selected) || !selected.length ||
      selected.some(value => !capabilities.has(value)) || new Set(selected).size !== selected.length ||
      provider === 'anthropic' && selected.some(value => value !== 'messages') ||
      provider === 'gemini' && selected.some(value => value !== 'gemini') ||
      provider === 'fish-audio' && (selected.some(value => value !== 'audio') || models.some(model => !fishAudioModels.has(model))) ||
      provider === 'pixai' && selected.some(value => !['images', 'videos'].includes(value))) fail(400, 'invalid_input')
  const requestedModelCapabilities = input.modelCapabilities ?? Object.fromEntries(
    Object.entries(existing?.modelCapabilities ?? {}).filter(([model]) => models.includes(model))
      .map(([model, list]) => [model, list.filter(value => selected.includes(value))]))
  if (!isRecord(requestedModelCapabilities) ||
      Object.entries(requestedModelCapabilities).some(([model, list]) => !models.includes(model) || !Array.isArray(list) ||
        list.some(value => !selected.includes(value)) || new Set(list).size !== list.length)) fail(400, 'invalid_input')
  const modelCapabilities = Object.fromEntries(Object.entries(requestedModelCapabilities).map(([model, list]) => [model, [...list]]))
  const managementCredential = input.managementCredential === undefined && existing
    ? existing.managementCredential : input.managementCredential
  if (managementCredential != null && (typeof managementCredential !== 'string' || managementCredential.length > 4096 ||
      control.test(managementCredential))) fail(400, 'invalid_input')
  const managementValue = input.managementUrl === undefined ? existing?.managementUrl : input.managementUrl
  const managementUrl = provider === 'cli-proxy' && managementValue
    ? normalizeUrl(managementValue, managementCredential) : null
  if (provider === 'cli-proxy' && Boolean(managementUrl) !== Boolean(managementCredential)) fail(400, 'invalid_input')
  const baseUrl = normalizeUrl(input.baseUrl, credential)
  if (provider === 'pixai' && !new URL(baseUrl).pathname.endsWith('/v2/')) fail(400, 'invalid_input')
  const isOpenRouter = providerBrand({ provider, baseUrl }) === 'openrouter'
  const balanceCredential = input.balanceCredential === undefined && existing ? existing.balanceCredential : input.balanceCredential
  if (balanceCredential != null && (typeof balanceCredential !== 'string' || balanceCredential.length > 4096 || control.test(balanceCredential))) fail(400, 'invalid_input')
  if (!isOpenRouter && input.balanceCredential) fail(400, 'invalid_input')
  return { name, provider, baseUrl, credential: credential || null, ...(routingKey !== undefined && { routingKey }),
    models: [...models], enabled, capabilities: [...selected], modelCapabilities, managementUrl,
    managementCredential: provider === 'cli-proxy' ? managementCredential || null : null,
    balanceCredential: isOpenRouter ? balanceCredential || null : null }
}
function validateModelList(models) {
  return models === null || Array.isArray(models) &&
    models.every(model => cleanString(model, 512)) && new Set(models).size === models.length
}
function keyInput(input, creating, existing) {
  validateFields(input, creating ? ['name', 'quotaTokens', 'ownerId', 'models'] :
    ['name', 'quotaTokens', 'enabled', 'ownerId', 'models'])
  if (!cleanString(input.name, 100) || !(input.quotaTokens === null || Number.isSafeInteger(input.quotaTokens) && input.quotaTokens >= 0) ||
      (!creating && typeof input.enabled !== 'boolean')) fail(400, 'invalid_input')
  const ownerId = input.ownerId === undefined ? existing?.ownerId ?? null : input.ownerId
  const models = input.models === undefined ? existing?.models ?? null : input.models
  if (!(ownerId === null || typeof ownerId === 'string' && /^[a-f0-9-]{36}$/.test(ownerId)) || !validateModelList(models)) {
    fail(400, 'invalid_input')
  }
  return { name: input.name, quotaTokens: input.quotaTokens, ownerId, models,
    ...(creating ? {} : { enabled: input.enabled }) }
}
function accountInput(input, existing) {
  validateFields(input, ['userId', 'enabled', 'models', 'quotaTokens', 'quotaImages', 'quotaVideoSeconds', 'quotaAudioRequests', 'quotaToolRequests', 'period', 'timeZone', 'quotaOverrides'])
  const timeZone = input.timeZone ?? existing?.timeZone ?? 'UTC'
  const quotaAudioRequests = input.quotaAudioRequests === undefined ? existing?.quotaAudioRequests ?? null : input.quotaAudioRequests
  const quotaToolRequests = input.quotaToolRequests === undefined ? existing?.quotaToolRequests ?? null : input.quotaToolRequests
  if (typeof input.userId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.userId) ||
      typeof input.enabled !== 'boolean' || !validateModelList(input.models) ||
      !['monthly', 'lifetime'].includes(input.period) ||
      typeof timeZone !== 'string' || timeZone.length > 128 ||
      ![input.quotaTokens, input.quotaImages, input.quotaVideoSeconds, quotaAudioRequests, quotaToolRequests].every(value =>
        value === null || Number.isSafeInteger(value) && value >= 0)) fail(400, 'invalid_input')
  try { new Intl.DateTimeFormat('en', { timeZone }).format() } catch { fail(400, 'invalid_input') }
  // An old editor cannot silently turn inherited limits into unlimited ones.
  const supplied = { quotaTokens: input.quotaTokens, quotaImages: input.quotaImages, quotaVideoSeconds: input.quotaVideoSeconds,
    quotaAudioRequests, quotaToolRequests }
  if (existing && Object.hasOwn(existing, 'quotaOverrides') && input.quotaOverrides === undefined &&
      MODEL_QUOTA_FIELDS.some(key => (existing[key] ?? null) !== supplied[key])) fail(409, 'quota_mode_required')
  const quotaOverrides = input.quotaOverrides === undefined ? existing?.quotaOverrides : input.quotaOverrides
  if (quotaOverrides !== undefined && (!isRecord(quotaOverrides) || Object.keys(quotaOverrides).some(key => !MODEL_QUOTA_FIELDS.includes(key)) ||
      Object.values(quotaOverrides).some(value => !(value === null || Number.isSafeInteger(value) && value >= 0)))) fail(400, 'invalid_input')
  return { userId: input.userId, enabled: input.enabled, models: input.models, period: input.period,
    quotaTokens: input.quotaTokens, quotaImages: input.quotaImages, quotaVideoSeconds: input.quotaVideoSeconds, quotaAudioRequests, quotaToolRequests, timeZone,
    ...(quotaOverrides !== undefined && { quotaOverrides: { ...quotaOverrides } }) }
}
function periodKey(account, now = new Date()) {
  if (account.period !== 'monthly') return 'lifetime'
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: account.timeZone ?? 'UTC', year: 'numeric', month: '2-digit' }).formatToParts(now)
  return `${parts.find(part => part.type === 'year').value}-${parts.find(part => part.type === 'month').value}`
}
function ledger(account, period = periodKey(account)) {
  account.periods ??= {}
  account.periods[period] ??= { usedTokens: 0, reservedTokens: 0, images: 0, reservedImages: 0,
    videoSeconds: 0, reservedVideoSeconds: 0, audioRequests: 0, reservedAudioRequests: 0 }
  account.periods[period].audioRequests ??= 0
  account.periods[period].reservedAudioRequests ??= 0
  account.periods[period].toolRequests ??= 0
  account.periods[period].reservedToolRequests ??= 0
  return account.periods[period]
}
function sanitizeAccount(account) {
  return { userId: account.userId, enabled: account.enabled, models: account.models,
    scopeIds: account.scopeIds ?? null,
    period: account.period, timeZone: account.timeZone ?? 'UTC', quotaTokens: account.quotaTokens, quotaImages: account.quotaImages,
    quotaVideoSeconds: account.quotaVideoSeconds, quotaAudioRequests: account.quotaAudioRequests ?? null,
    quotaToolRequests: account.quotaToolRequests ?? null, ...(Object.hasOwn(account, 'quotaOverrides') && { quotaOverrides: { ...account.quotaOverrides } }),
    usage: { ...ledger(account) } }
}
function routingKey(source) { return source.routingKey ?? source.id }
function qualifiedModel(source, model) { return `cordiss:${routingKey(source)}:${model}` }
function resolveModel(root, model) {
  if (typeof model !== 'string' || !model.startsWith('cordiss:')) return { model, routingKey: null }
  const separator = model.indexOf(':', 8)
  if (separator < 0) return { model, routingKey: null }
  const key = model.slice(8, separator), actual = model.slice(separator + 1)
  return actual && root.upstreams.some(source => routingKey(source) === key) ? { model: actual, routingKey: key } : { model, routingKey: null }
}
function ensureRoutingKey(root, source) {
  if (root.upstreams.some(item => item.id !== source.id && routingKey(item) === routingKey(source))) fail(409, 'upstream_identifier_conflict')
}
function modelAclAllowed(root, key, model) {
  const actual = resolveModel(root, model).model
  const allowed = list => !Array.isArray(list) || list.includes(model) || (actual !== model && list.includes(actual))
  if (!allowed(key.models)) return false
  const account = key.ownerId && root.accounts.find(row => row.userId === key.ownerId)
  return !account || allowed(account.models)
}
// A root and its credential-bound key are stable for one read/transaction.
// Cache the resolved source/model sets so large catalogs remain linear.
const entitlementCache = new WeakMap()
function policyFor(root, key) {
  let cache = entitlementCache.get(root)
  if (!cache) { cache = new WeakMap(); entitlementCache.set(root, cache) }
  if (cache.has(key)) return cache.get(key)
  try {
    const policy = resolveModelEntitlements({ root, key, subject: key.credentialSubject })
    cache.set(key, policy)
    return policy
  } catch (error) {
    if (error instanceof ModelEntitlementError) {
      if (['subject_unavailable', 'account_disabled', 'group_account_unavailable'].includes(error.code)) fail(403, 'account_disabled')
      if (['quota_calendar_conflict', 'quota_calendar_invalid'].includes(error.code)) fail(409, 'quota_policy_conflict')
      fail(503, 'gateway_unavailable')
    }
    throw error
  }
}
function provisionModelAccount(root, key) {
  let policy = policyFor(root, key)
  if (policy.provision) {
    if (root.accounts.length >= 1000) fail(503, 'account_capacity_exceeded')
    if (!root.accounts.some(account => account.userId === key.ownerId)) root.accounts.push(policy.provision)
    entitlementCache.delete(root)
    policy = policyFor(root, key)
  }
  return policy
}
function checkModelQuota(policy, key, accountLedger, requested) {
  let result
  try { result = modelQuotaDecision(policy, key, { ledger: accountLedger, requested }) }
  catch (error) { if (error instanceof ModelEntitlementError) fail(503, 'gateway_unavailable'); throw error }
  if (!result.allowed) fail(429, result.reason)
}
/*
 * Keep the raw account/key model filters for PixAI LoRA dependencies; actual
 * routed models additionally require the source-scoped entitlement below.
 */
function sourceAllowed(root, key, source, model) {
  const actual = resolveModel(root, model).model
  try {
    return modelEntitlementAllows(policyFor(root, key), key, {
      sourceId: source.id, model: actual, requested: model, routingKey: routingKey(source),
    })
  } catch (error) {
    // A user without an account or group grant has an empty discovery list.
    if (error instanceof GatewayError && error.code === 'account_disabled' && key.ownerId &&
        !root.accounts.some(account => account.userId === key.ownerId)) return false
    throw error
  }
}
function sourceExplicitAllowed(root, key, source, model) {
  const actual = resolveModel(root, model).model
  return modelExplicitScopeAllows(policyFor(root, key), key, {
    root, subject: key.credentialSubject, sourceId: source.id, model: actual, requested: model, routingKey: routingKey(source),
  })
}
function modelAllowed(root, key, model) {
  if (!modelAclAllowed(root, key, model)) return false
  if (!key.ownerId) return true
  const resolved = resolveModel(root, model)
  return root.upstreams.some(source => (!resolved.routingKey || routingKey(source) === resolved.routingKey) && sourceAllowed(root, key, source, model))
}
function sourceSupports(source, model, capability) {
  if (capability === 'tool') return source.enabled && Boolean(source.credential) && providerBrand(source) === 'deepseek' && deepseekToolIds.has(model)
  if (capability === 'audio' && ['deepseek-tool-tts', 'deepseek-tool-asr'].includes(model))
    return source.enabled && Boolean(source.credential) && providerBrand(source) === 'deepseek'
  const selected = source.modelCapabilities && Object.hasOwn(source.modelCapabilities, model)
    ? source.modelCapabilities[model] : source.capabilities ?? ['chat']
  return source.enabled && source.models.includes(model) && selected.includes(capability)
}
function usageFrom(payload) {
  if (payload?.usageMetadata) {
    const usage = payload.usageMetadata
    const promptTokens = usage.promptTokenCount
    const completionTokens = usage.candidatesTokenCount ?? (Number.isSafeInteger(usage.totalTokenCount) && Number.isSafeInteger(promptTokens)
      ? usage.totalTokenCount - promptTokens : undefined)
    const totalTokens = usage.totalTokenCount
    return [promptTokens, completionTokens, totalTokens].every(value => Number.isSafeInteger(value) && value >= 0) &&
      totalTokens >= promptTokens + completionTokens ? { promptTokens, completionTokens, totalTokens } : null
  }
  const usage = payload?.usage ?? payload?.response?.usage
  const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens
  const completionTokens = usage?.completion_tokens ?? usage?.output_tokens ??
    (Number.isSafeInteger(usage?.total_tokens) && Number.isSafeInteger(promptTokens) ? usage.total_tokens - promptTokens : undefined)
  const totalTokens = usage?.total_tokens ?? (Number.isSafeInteger(promptTokens) && Number.isSafeInteger(completionTokens)
    ? promptTokens + completionTokens : undefined)
  return [promptTokens, completionTokens, totalTokens].every(v => Number.isSafeInteger(v) && v >= 0) &&
    totalTokens >= promptTokens + completionTokens ? { promptTokens, completionTokens, totalTokens } : null
}
function applyUsage(root, record, usage, status) {
  if (record.status !== 'pending' && record.status !== 'unknown') return
  const key = root.keys.find(row => row.id === record.keyId)
  if (usage && (![root.totals.promptTokens + usage.promptTokens, root.totals.completionTokens + usage.completionTokens,
    root.totals.totalTokens + usage.totalTokens, ...(key ? [key.usedTokens + usage.totalTokens] : [])].every(Number.isSafeInteger))) {
    throw new Error('Usage exceeds supported range')
  }
  if (key) {
    key.reservedTokens = Math.max(0, key.reservedTokens - record.reservedTokens)
    if (usage) key.usedTokens += usage.totalTokens
  }
  const account = record.ownerId && root.accounts.find(row => row.userId === record.ownerId)
  if (account && record.accountPeriod) {
    const totals = ledger(account, record.accountPeriod)
    totals.reservedTokens = Math.max(0, totals.reservedTokens - record.reservedTokens)
    if (usage) totals.usedTokens += usage.totalTokens
  }
  if (record.reservedImages || record.reservedVideoSeconds || record.reservedAudioRequests || record.reservedToolRequests) settleMedia(root, record)
  record.reservedTokens = 0
  record.status = status
  if (usage) {
    Object.assign(record, usage)
    root.totals.promptTokens += usage.promptTokens
    root.totals.completionTokens += usage.completionTokens
    root.totals.totalTokens += usage.totalTokens
  }
}
function asUnknown(root, id) {
  const record = root.records.find(row => row.id === id)
  if (record?.status === 'pending') record.status = 'unknown'
}
function reserveRequestWithCredential(root, token, { model, capability, operation, prepareSource, sourceFilter, sourceFilterError, reserveTokens = 0, images = 0, videoSeconds = 0, audioRequests = 0, toolRequests = 0 }, requireKey, assertManagedReady) {
  const key = requireKey(root, token)
  const policy = provisionModelAccount(root, key)
  if (!modelAllowed(root, key, model)) fail(403, 'model_forbidden')
  const route = resolveModel(root, model)
  const sources = root.upstreams.filter(row => (!route.routingKey || routingKey(row) === route.routingKey) && sourceAllowed(root, key, row, model) && sourceSupports(row, route.model, capability) &&
    !(capability === 'audio' && route.model === 'deepseek-tool-tts' && operation !== 'speech') &&
    !(capability === 'audio' && route.model === 'deepseek-tool-asr' && operation !== 'transcription') &&
    !(capability === 'audio' && operation === 'transcription' && row.provider === 'fish-audio') &&
    !(capability === 'audio' && operation === 'fish-native' && row.provider !== 'fish-audio') &&
    !(row.provider === 'fish-mcp' && !['fish-mcp', 'fish-mcp-asr', 'fish-mcp-media'].includes(operation)) &&
    !(['fish-mcp', 'fish-mcp-asr', 'fish-mcp-media'].includes(operation) && row.provider !== 'fish-mcp') &&
    !(['images', 'videos'].includes(capability) && row.provider === 'pixai' && operation !== 'pixai') &&
    !(operation === 'pixai' && row.provider !== 'pixai'))
  const source = sourceFilter ? sources.find(item => sourceFilter(item, root, key)) : sources[0]
  if (!source && sources.length && sourceFilter) fail(sourceFilterError === 'model_forbidden' ? 403 : 400, sourceFilterError ?? 'adapter_mismatch')
  if (!source) fail(404, 'model_not_found')
  // Check the selected managed generation inside the same transaction, before
  // creating any quota reservation or usage record. This check must not do I/O.
  if (isManagedUpstream(source, root)) assertManagedReady(source, root)
  prepareSource?.(source, root, key, route.model)
  const createsJob = capability === 'videos' || operation === 'pixai' || operation === 'fish-mcp' || operation === 'fish-mcp-media'
  if (createsJob && root.jobs.length + root.records.filter(row => row.jobReserved &&
      (row.status === 'pending' || row.status === 'unknown')).length >= 10000) fail(503, 'job_capacity_exceeded')
  const account = key.ownerId && root.accounts.find(row => row.userId === key.ownerId)
  const accountPeriod = account && periodKey(account)
  const totals = account && ledger(account, accountPeriod)
  checkModelQuota(policy, key, totals || undefined, { tokens: reserveTokens, images, videoSeconds, audioRequests, toolRequests })
  if (root.records.filter(row => row.status === 'pending' || row.status === 'unknown').length >= maxOutstanding) {
    fail(503, 'unresolved_requests_limit')
  }
  if (root.records.length >= maxRecords) {
    const index = root.records.findIndex(row => row.status !== 'unknown' && row.status !== 'pending')
    if (index < 0) fail(503, 'usage_capacity_exceeded')
    root.records.splice(index, 1)
  }
  const record = { id: randomUUID(), keyId: key.id, sourceId: source.id, model, service: capability, status: 'pending',
    promptTokens: null, completionTokens: null, totalTokens: null, reservedTokens: reserveTokens,
    reservedImages: images, reservedVideoSeconds: videoSeconds, reservedAudioRequests: audioRequests, reservedToolRequests: toolRequests,
    ...(createsJob && { jobReserved: true }),
    ...(account && { ownerId: account.userId, accountPeriod }), createdAt: new Date().toISOString() }
  root.records.push(record)
  root.totals.requests++
  key.reservedTokens += reserveTokens
  key.ownerLocked = true
  if (totals) {
    totals.reservedTokens += reserveTokens
    totals.reservedImages += images
    totals.reservedVideoSeconds += videoSeconds
    totals.reservedAudioRequests += audioRequests
    totals.reservedToolRequests += toolRequests
  }
  return { source: { ...source }, upstreamModel: route.model, recordId: record.id, keyId: key.id, ownerId: key.ownerId ?? null }
}
function settleMedia(root, record, actualImages = undefined) {
  const imageUnits = Number.isSafeInteger(actualImages) && actualImages >= 0 ? actualImages : record.reservedImages ?? 0
  const account = record.ownerId && root.accounts.find(row => row.userId === record.ownerId)
  if (account && record.accountPeriod) {
    const totals = ledger(account, record.accountPeriod)
    totals.reservedImages = Math.max(0, totals.reservedImages - (record.reservedImages ?? 0))
    totals.reservedVideoSeconds = Math.max(0, totals.reservedVideoSeconds - (record.reservedVideoSeconds ?? 0))
    totals.reservedAudioRequests = Math.max(0, totals.reservedAudioRequests - (record.reservedAudioRequests ?? 0))
    totals.reservedToolRequests = Math.max(0, totals.reservedToolRequests - (record.reservedToolRequests ?? 0))
    totals.images += imageUnits
    totals.videoSeconds += record.reservedVideoSeconds ?? 0
    totals.audioRequests += record.reservedAudioRequests ?? 0
    totals.toolRequests += record.reservedToolRequests ?? 0
  }
  record.imageUnits = imageUnits
  record.videoSeconds = record.reservedVideoSeconds ?? 0
  record.audioRequests = record.reservedAudioRequests ?? 0
  record.toolRequests = record.reservedToolRequests ?? 0
  record.reservedImages = 0
  record.reservedVideoSeconds = 0
  record.reservedAudioRequests = 0
  record.reservedToolRequests = 0
}
function requestHeaders(source, stream = false) {
  const headers = { Accept: stream ? 'text/event-stream' : 'application/json' }
  if (source.credential) {
    if (source.provider === 'gemini') headers['x-goog-api-key'] = source.credential
    else headers.Authorization = 'Bearer ' + source.credential
  }
  if (source.provider === 'anthropic') headers['anthropic-version'] = '2023-06-01'
  return headers
}
function estimateTokens(input, maxTokens) {
  return Buffer.byteLength(JSON.stringify(input)) * 2 + 3072 + maxTokens
}
function validateChat(input) {
  if (!isRecord(input) || !cleanString(input.model, 512) || !Array.isArray(input.messages) ||
      input.messages.length < 1 || input.messages.length > 100 || input.messages.some(message => !isRecord(message) ||
        !cleanString(message.role, 32) || !(typeof message.content === 'string' || message.content === null ||
          Array.isArray(message.content) && message.content.length <= 100 && message.content.every(part => isRecord(part) &&
            (part.type === 'text' && typeof part.text === 'string' || part.type === 'image_url' &&
              isRecord(part.image_url) && typeof part.image_url.url === 'string'))))) fail(400, 'invalid_request')
  if (input.n !== undefined && input.n !== 1) fail(400, 'invalid_request')
  if (input.stream !== undefined && typeof input.stream !== 'boolean') fail(400, 'invalid_request')
  if (input.max_tokens !== undefined && input.max_completion_tokens !== undefined) fail(400, 'invalid_request')
  const maxTokens = input.max_completion_tokens ?? input.max_tokens ?? 1024
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > maxOutputTokens) fail(400, 'invalid_request')
  // The conservative reservation covers text plus model-specific message overhead.
  // It is held for uncertain responses instead of fabricating a usage charge.
  const bytes = Buffer.byteLength(JSON.stringify(input))
  if (bytes > maxRequestBytes) fail(413, 'request_too_large')
  const reserve = bytes * 2 + input.messages.length * 1024 + 2048 + maxTokens
  const outgoing = { ...input }
  if (input.max_tokens === undefined && input.max_completion_tokens === undefined) outgoing.max_tokens = maxTokens
  if (input.stream) outgoing.stream_options = { ...(isRecord(input.stream_options) ? input.stream_options : {}), include_usage: true }
  return { outgoing, reserve }
}
async function readResponse(response) {
  if (!response.body) throw new Error('Missing upstream body')
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > maxResponseBytes) throw new Error('Upstream response too large')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}
function errorPayload(code) { return { error: { message: code, type: 'gateway_error', code } } }

export function registerModelGateway(ctx, { fetcher = fetch, fishMcpFetcher, isActiveUser, dataDirectory, authorizationNow, managedProxyFactory = createManagedProxy, managedOAuthRelayFactory = createManagedOAuthRelay } = {}) {
  fetcher = routeFishMcpFetch(fetcher, fishMcpFetcher)
  const { route: registerRoute, effect, pluginState, respond } = ctx
  const available = Boolean(pluginState && typeof pluginState.read === 'function' &&
    typeof pluginState.update === 'function' && typeof respond === 'function')
  const responseDetails = new WeakMap()
  const send = (status, body, headers) => {
    const result = typeof respond === 'function' ? respond(status, body, headers) : body
    if (result && typeof result === 'object') responseDetails.set(result, { status, body })
    return result
  }
  const active = new AbortController()
  effect(() => () => active.abort())
  const rawRead = () => state(pluginState.read())
  const rawUpdate = fn => pluginState.update(root => fn(state(root)))
  const credentials = createModelCredentialAdapter({ getCredentials: () => ctx.credentials, read: rawRead, update: rawUpdate, fail, isActiveUser, sanitizeKey })
  const route = createAuditedModelRoute({ register: registerRoute, identify: token => credentials.auditCredentialId(token),
    getCredentials: () => ctx.credentials, responseDetails })
  let loraPolicyReady = false
  const initializeModelState = () => {
    credentials.initialize()
    if (!loraPolicyReady) {
      try { rawUpdate(root => initializePixaiLoraPolicy(root)) }
      catch (error) { if (error instanceof PixaiLoraPolicyError) fail(503, 'gateway_unavailable'); throw error }
      loraPolicyReady = true
    }
  }
  const read = () => { initializeModelState(); return rawRead() }
  const update = fn => { initializeModelState(); return rawUpdate(fn) }
  const managed = available && dataDirectory ? managedProxyFactory({ dataDirectory, read, update }) : null
  const managedOAuthRelay = managed ? managedOAuthRelayFactory() : null
  if (managedOAuthRelay) effect(() => () => managedOAuthRelay.close())
  const assertManagedReady = (source, root) => {
    if (!isManagedUpstream(source, root)) return null
    if (!managed || typeof managed.assertReady !== 'function' || typeof managed.fetchFor !== 'function') fail(503, 'managed_proxy_unavailable')
    let generation
    try { generation = managed.assertReady(source, root) } catch { fail(503, 'managed_proxy_unavailable') }
    if (generation && typeof generation.then === 'function') {
      Promise.resolve(generation).catch(() => {})
      fail(503, 'managed_proxy_unavailable')
    }
    if (typeof generation !== 'string' || !generation || generation.length > 256) fail(503, 'managed_proxy_unavailable')
    return generation
  }
  const fetchUpstream = createUpstreamFetch(fetcher, managed, read)
  const requireKey = (root, token) => {
    const key = credentials.requireKey(root, token)
    // A repeated central resolution can reflect a changed group snapshot even
    // within one draft; never reuse a policy built for the previous subject.
    entitlementCache.get(root)?.delete(key)
    return key
  }
  const authorizationPolicies = []
  function clearAuthorizationPolicies() {
    for (const entry of authorizationPolicies) entitlementCache.get(entry.root)?.delete(entry.key)
    authorizationPolicies.length = 0
  }
  const authorizationSnapshot = createModelAuthorizationSnapshot({ pluginState, initialize: initializeModelState,
    read, normalize: state, fail, onInvalidate: clearAuthorizationPolicies, now: authorizationNow })
  const subjectSignature = subject => {
    if (subject === null) return 'ownerless'
    if (!isRecord(subject) || !Array.isArray(subject.groupIds) || !Array.isArray(subject.permissions)) return null
    try { return JSON.stringify([subject.id, subject.kind, subject.disabled === true, subject.active === false,
      subject.groupIds, subject.permissions]) } catch { return null }
  }
  // Bound retained compiled policies across concurrent keys. Subject is
  // resolved anew on every check; only an identical subject can reuse one.
  function authorizationKey(root, token, versioned) {
    if (!versioned) {
      clearAuthorizationPolicies()
      return requireKey(root, token)
    }
    const key = credentials.requireKey(root, token)
    const signature = subjectSignature(key.credentialSubject)
    const index = authorizationPolicies.findIndex(entry => entry.root === root && entry.key === key)
    const previous = index < 0 ? null : authorizationPolicies.splice(index, 1)[0]
    const same = signature !== null && previous?.signature === signature
    if (!same) {
      entitlementCache.get(root)?.delete(key)
    }
    authorizationPolicies.push({ root, key, signature })
    if (authorizationPolicies.length > 4) {
      const removed = authorizationPolicies.shift()
      entitlementCache.get(removed.root)?.delete(removed.key)
    }
    return key
  }
  const authorize = check => authorizationSnapshot((root, versioned) =>
    check(root, token => authorizationKey(root, token, versioned)))
  const reserveRequest = (root, token, input) => reserveRequestWithCredential(root, token, input, requireKey, assertManagedReady)
  const withErrors = handler => async (...args) => {
    try { return await handler(...args) } catch (error) {
      if (error instanceof GatewayError) return send(error.status, { error: error.code })
      if (error?.code === 'managed_proxy_protected_field') return send(409, { error: error.code })
      if (['managed_proxy_unavailable', 'managed_proxy_recovery_required', 'managed_proxy_shutdown_unconfirmed'].includes(error?.code)) {
        return send(503, { error: error.code })
      }
      return send(500, { error: 'gateway_unavailable' })
    }
  }
  function activeSubject(userId) {
    let subject
    try {
      if (!ctx.credentials || typeof ctx.credentials.subject !== 'function') fail(503, 'credentials_unavailable')
      subject = ctx.credentials.subject(userId)
    } catch (error) { if (error instanceof GatewayError) throw error; fail(503, 'credentials_unavailable') }
    if (subject !== null && (!isRecord(subject) || subject.id !== userId || !['user', 'service'].includes(subject.kind) ||
        !Array.isArray(subject.permissions) || !Array.isArray(subject.groupIds))) fail(503, 'credentials_unavailable')
    return subject
  }
  function subjectPolicy(root, subject) {
    const key = { ownerId: subject.id, models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0 }
    Object.defineProperty(key, 'credentialSubject', { value: subject, enumerable: false })
    return policyFor(root, key)
  }
  function effectiveAccount(root, userId) {
    const account = root.accounts.find(item => item.userId === userId)
    if (account) return account
    const subject = activeSubject(userId)
    if (!subject) return null
    try { return subjectPolicy(root, subject).provision }
    catch (error) {
      if (error instanceof GatewayError && error.code === 'account_disabled') return null
      throw error
    }
  }
  function provisionAccount(root, subject, fields = {}) {
    const key = { ownerId: subject.id, models: fields.models ?? null, quotaTokens: fields.quotaTokens ?? null, usedTokens: 0, reservedTokens: 0 }
    Object.defineProperty(key, 'credentialSubject', { value: subject, enumerable: false })
    const policy = provisionModelAccount(root, key)
    if (!modelHasExplicitScope(policy, key, { root, subject })) fail(403, 'model_entitlement_required')
    return true
  }
  function accountView(root, account) {
    const result = sanitizeAccount(account)
    try {
      const subject = activeSubject(account.userId)
      if (!subject) return { ...result, effectiveQuotas: {}, quotaPolicyStatus: 'unavailable' }
      const policy = subjectPolicy(root, subject)
      return { ...result, effectiveQuotas: Object.fromEntries(MODEL_QUOTA_FIELDS.flatMap(field =>
        policy.limits[field] === undefined ? [] : [[field, policy.limits[field]]])), quotaPolicyStatus: 'ready' }
    } catch (error) {
      return { ...result, effectiveQuotas: {}, quotaPolicyStatus:
        error instanceof GatewayError && error.code === 'quota_policy_conflict' ? 'conflict' : 'unavailable' }
    }
  }
  const overview = (root, canManage) => {
    const keys = root ? credentials.viewKeys(root) : []
    const visibleUpstreams = root?.upstreams.filter(source => source.localModelService !== true && !(source.managed === true && !source.enabled)) ?? []
    return { available, canManage, endpoint, managedAvailable: Boolean(dataDirectory),
    ...(available && canManage && { upstreamSummaryVersion: 1 }),
    counts: { upstreams: root?.upstreams.length ?? 0, enabledUpstreams: root?.upstreams.filter(row => row.enabled).length ?? 0,
      visibleUpstreams: visibleUpstreams.length, enabledVisibleUpstreams: visibleUpstreams.filter(row => row.enabled).length,
      keys: keys.length,
      enabledKeys: keys.filter(row => row.enabled).length, requests: root?.totals.requests ?? 0 },
    usage: { promptTokens: root?.totals.promptTokens ?? 0, completionTokens: root?.totals.completionTokens ?? 0,
      totalTokens: root?.totals.totalTokens ?? 0,
      uncertainRequests: root?.records.filter(row => row.status === 'unknown' || row.status === 'pending').length ?? 0,
      reservedTokens: root?.keys.reduce((sum, key) => sum + key.reservedTokens, 0) ?? 0 },
    }
  }
  route('gateway/overview', { permission }, withErrors((_request, { principal, trustedOrigin, trustedTransport }) => {
    const canManage = manager(principal)
    const fishMcpAutomaticAvailable = permitsTrustedTransport(trustedOrigin, trustedTransport, { allowLoopbackHttp: true })
    if (!available || canManage) return { ...overview(available ? read() : null, canManage), fishMcpAutomaticAvailable }
    const root = read()
    const account = principal?.kind === 'user' && principal.credential?.kind === 'session'
      ? effectiveAccount(root, principal.id) : null
    const own = account ? { upstreams: [], keys: root.keys.filter(key => key.ownerId === principal.id),
      records: root.records.filter(row => row.ownerId === principal.id), totals: {
        promptTokens: 0, completionTokens: 0, totalTokens: ledger(account).usedTokens,
        requests: root.records.filter(row => row.ownerId === principal.id).length,
      } } : null
    return { ...overview(own, false), fishMcpAutomaticAvailable, account: account ? accountView(root, account) : null }
  }))
  if (!available) return

  const mutation = fn => withErrors(async (request, context) => {
    checkManager(context.principal)
    if (!await context.reauthorize()) fail(403, 'forbidden')
    return fn(request, context)
  })
  registerModelGroupManagement({ route, read, update, withErrors, mutation, checkManager, fail,
    credentials: { group: id => ctx.credentials.group(id) }, maxRequestBytes })
  const fishMcpAuth = createFishMcpAuth({ read, update, fetcher, fail,
    ...(fishMcpFetcher && { probe: signal => probeFishMcp(fishMcpFetcher, signal) }) })
  const startFish = mode => mutation(async (_request, context) => {
    validateFields(context.input, ['mode', 'sourceId'])
    // Older HTTPS clients used the automatic endpoint for manual flows too.
    const selectedMode = mode === 'automatic' && context.input.mode === 'manual' ? 'manual' : mode
    if(context.input.mode!==selectedMode)fail(400,'invalid_input')
    return fishMcpAuth.start({ origin: context.trustedOrigin, trustedTransport: context.trustedTransport, mode: selectedMode,
      principalId: context.principal.id, reauthorize: context.reauthorize, signal: context.signal, sourceId: context.input.sourceId })
  })
  route('gateway/fish-mcp/authorize/start', { permission, method: 'POST', body: 'json', requireHttps: true, allowLoopbackHttp: true }, startFish('automatic'))
  route('gateway/fish-mcp/authorize/manual', { permission, method: 'POST', body: 'json' }, startFish('manual'))
  const finishFish = manual => mutation(async (_request, context) => {
    validateFields(context.input, ['flowId', 'callbackUrl'])
    if(manual && context.input.callbackUrl===undefined)fail(400,'invalid_callback')
    if(!manual&&!permitsTrustedTransport(context.trustedOrigin,context.trustedTransport,{allowLoopbackHttp:true}))fail(400,'invalid_callback')
    return fishMcpAuth.finish({ ...context.input, principalId: context.principal.id, reauthorize: context.reauthorize, signal: context.signal,
      trustedOrigin: context.trustedOrigin, trustedTransport: context.trustedTransport })
  })
  route('gateway/fish-mcp/authorize/finish', { permission, method: 'POST', body: 'json', requireHttps: true, allowLoopbackHttp: true }, finishFish(false))
  route('gateway/fish-mcp/authorize/finish-manual', { permission, method: 'POST', body: 'json' }, finishFish(true))
  route('gateway/fish-mcp/:id/disconnect', { permission, method: 'POST', body: 'json' }, mutation((_request, context) => {
    validateFields(context.input, [])
    return update(root => {
      const source = root.upstreams.find(item => item.id === context.params.id && item.provider === 'fish-mcp')
      const connection = root.fishMcpAuth?.connections?.find(item => item.id === source?.fishMcpConnectionId)
      if (!source || !connection) fail(404, 'not_found')
      connection.clientId = null; connection.accessToken = null; connection.refreshToken = null; connection.grantId = randomUUID()
      connection.status = 'reauthorization_required'; connection.reauthGeneration = randomUUID()
      return { ok: true }
    })
  }))
  route('gateway/fish-mcp/callback', { public: true, requireHttps: true, allowLoopbackHttp: true }, async (request, { trustedOrigin, trustedTransport } = {}) => {
    try {
      fishMcpAuth.receive(request.url, trustedOrigin, trustedTransport)
      const html = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><script>history.replaceState(null,"",location.pathname)</script><p>已返回 CordisS，请回到原页面。</p>'
      return send(200, Buffer.from(html), { 'content-type': 'text/html; charset=utf-8' })
    } catch { return send(400, { error: 'invalid_callback' }) }
  })
  const sourceSnapshot = id => {
    const source = read().upstreams.find(item => item.id === id)
    if (!source) fail(404, 'not_found')
    return source
  }
  const sameSource = (first, second) => Boolean(second) && first.provider === second.provider &&
    first.baseUrl === second.baseUrl && first.credential === second.credential && first.balanceCredential === second.balanceCredential
  // Preserve existing user access to the catalog at upgrade time without
  // granting models subsequently discovered from an upstream automatically.
  effect(() => {
    update(root => {
      if (!root.legacyModelSnapshot) root.legacyModelSnapshot = Object.fromEntries(root.upstreams.map(source => [source.id,
        [...new Set([...source.models, ...(providerBrand(source) === 'deepseek' ? [...deepseekToolIds] : [])])]]))
    })
    return () => {}
  })
  // Bind a cached balance to the exact credentials and OAuth grant used to read it.
  const balanceFingerprint = (root, source) => createHash('sha256').update(JSON.stringify([
    source.id, source.provider, source.baseUrl, source.credential, source.balanceCredential,
    source.fishMcpConnectionId, root.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)?.grantId,
  ])).digest('hex')
  const discoverySignal = signal => AbortSignal.any([active.signal, signal, AbortSignal.timeout(15_000)].filter(Boolean))
  effect(() => startPixaiCatalogSync({ read, update, fetcher, fail, sameSource, signal: active.signal }))
  effect(() => startPixaiLoraCountSync({ read, update, fetcher, fail, sameSource, signal: active.signal }))
  effect(() => startProviderCatalogSync({ read, update, fetcher, fishMcpAuth, signal: active.signal }))
  route('gateway/upstreams/:id/balance', { permission }, withErrors((_request, { principal, params }) => {
    checkManager(principal)
    const root = read(), source = root.upstreams.find(item => item.id === params.id)
    if (!source) fail(404, 'not_found')
    const cache = source.balanceCache
    return cache?.fingerprint === balanceFingerprint(root, source) ? { ...cache.value, observedAt: cache.observedAt } : { status: 'empty' }
  }))
  // This reads only the current API wallet; it never exposes account metadata,
  // subscription credits, provider error bodies, or a stored credential.
  route('gateway/upstreams/:id/balance', { permission, method: 'POST', body: 'json' }, mutation(async (_request, context) => {
    validateFields(context.input, [])
    const source = sourceSnapshot(context.params.id)
    const grant = source.provider === 'fish-mcp' ? read().fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)?.grantId : null
    const signal = source.provider === 'fish-mcp'
      ? AbortSignal.any([active.signal, context.signal, AbortSignal.timeout(30000)].filter(Boolean)) : discoverySignal(context.signal)
    const result = await readProviderBalance(source, { fetcher, signal, fail, fishMcpAuth })
    if (!await context.reauthorize()) fail(403, 'forbidden')
    return update(root => {
      const current = root.upstreams.find(item => item.id === source.id)
      if (!sameSource(source, current) || source.enabled !== current.enabled || source.fishMcpConnectionId !== current.fishMcpConnectionId ||
          source.provider === 'fish-mcp' && root.fishMcpAuth?.connections?.find(item => item.id === current.fishMcpConnectionId)?.grantId !== grant) fail(409, 'upstream_changed')
      if (result.status !== 'available') return result
      const observedAt = new Date().toISOString()
      current.balanceCache = { fingerprint: balanceFingerprint(root, current), value: result, observedAt }
      return { ...result, observedAt }
    })
  }))
  route('gateway/upstreams/:id/discover', { permission, method: 'POST', body: 'json' }, mutation(async (_request, context) => {
    const source = sourceSnapshot(context.params.id)
    const result = await discoverProviderModels(source, context.input, { fetcher, signal: discoverySignal(context.signal), fail })
    if (!await context.reauthorize()) fail(403, 'forbidden')
    if (!sameSource(source, read().upstreams.find(item => item.id === source.id))) fail(409, 'upstream_changed')
    if (officialSource(source, 'pixai') && source.enabled && source.capabilities?.includes('images') && ['models', 'versions'].includes(result.kind)) {
      const target = update(root => {
        const item = root.upstreams.find(row => row.id === source.id)
        if (!sameSource(source, item) || !item.enabled || !item.capabilities?.includes('images')) fail(409, 'upstream_changed')
        addPixaiCatalogItems(item, result.kind === 'models' ? result.items : result.items.map(row => ({
          supported: row.supported, latestVersionId: row.id, title: row.name,
        })))
        return sanitizeUpstream(item)
      })
      result.items = result.items.map(row => ({ ...row, configured: configuredFor(target,
        result.kind === 'models' ? row.latestVersionId : row.id, 'images') }))
    }
    return result
  }))
  route('gateway/upstreams/:id/lora-versions', { permission, method: 'POST', body: 'json' }, mutation(async (_request, context) => {
    validateFields(context.input, ['versionId'])
    if (typeof context.input.versionId !== 'string' || !/^\d{1,32}$/.test(context.input.versionId)) fail(400, 'invalid_input')
    const source = sourceSnapshot(context.params.id)
    if (!officialSource(source, 'pixai') || !source.enabled || !source.capabilities?.includes('images')) fail(400, 'invalid_input')
    const version = await pixaiVersion(source, context.input.versionId, { fetcher, signal: discoverySignal(context.signal), fail })
    if (!await context.reauthorize()) fail(403, 'forbidden')
    return update(root => {
      const current = root.upstreams.find(item => item.id === source.id)
      if (!sameSource(source, current) || !current.enabled || !current.capabilities?.includes('images')) fail(409, 'upstream_changed')
      try { return { lora: registerVerifiedPixaiLora(current, version) } }
      catch (error) { if (error instanceof PixaiLoraPolicyError) fail(400, error.code); throw error }
    })
  }))
  route('gateway/upstreams/:id/models', { permission, method: 'POST', body: 'json' }, mutation(async (_request, context) => {
    validateFields(context.input, ['model', 'capability'])
    const model = context.input.model
    if (!cleanString(model, 256)) fail(400, 'invalid_input')
    const source = sourceSnapshot(context.params.id)
    if (source.managed || !['fish-audio', 'pixai'].includes(source.provider)) fail(400, 'invalid_input')
    const capability = context.input.capability ?? (source.provider === 'fish-audio' ? 'audio' : 'images')
    if (source.provider === 'fish-audio' && capability !== 'audio' || source.provider === 'pixai' && !['images', 'videos'].includes(capability)) fail(400, 'invalid_input')
    if (!officialSource(source, source.provider) || !source.capabilities?.includes(capability)) fail(400, 'invalid_input')
    if (source.provider === 'fish-audio' && !fishAudioModels.has(model)) fail(400, 'unsupported_model')
    if (source.provider === 'pixai' && capability === 'videos' && !pixaiReferenceVideoModels.includes(model)) fail(400, 'unsupported_model')
    if (source.provider === 'pixai' && capability === 'images' && !configuredFor(source, model, capability)) {
      const version = await pixaiVersion(source, model, { fetcher, signal: discoverySignal(context.signal), fail })
      if (!pixaiImageType(version.modelType) || version.status !== 'available') fail(400, 'unsupported_model')
    }
    if (!await context.reauthorize()) fail(403, 'forbidden')
    return update(root => {
      const target = root.upstreams.find(item => item.id === source.id)
      if (!sameSource(source, target) || !target.capabilities?.includes(capability)) fail(409, 'upstream_changed')
      if (!target.models.includes(model)) {
        target.models.push(model)
        target.modelCapabilities ??= {}
        target.modelCapabilities[model] = [capability]
      } else if (!configuredFor(target, model, capability)) {
        const existing = target.modelCapabilities?.[model] ?? target.capabilities ?? []
        target.modelCapabilities ??= {}
        target.modelCapabilities[model] = [...new Set([...existing, capability])]
      }
      return { upstream: sanitizeUpstream(target) }
    })
  }))
  route('gateway/upstreams/:id/model-description', { permission, method: 'POST', body: 'json' }, mutation((_request, { input, params }) => update(root => {
    validateFields(input, ['model', 'description'])
    const source = root.upstreams.find(item => item.id === params.id)
    if (!source || !cleanString(input.model, 256) || !source.models.includes(input.model) || typeof input.description !== 'string' ||
        input.description.length > 1000 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(input.description.replace(/\n/g, '')) ||
        [source.credential, source.balanceCredential].some(secret => secret && input.description.includes(secret))) fail(400, 'invalid_input')
    source.modelDescriptions ??= {}
    const description = input.description.trim()
    if (description) source.modelDescriptions[input.model] = description
    else delete source.modelDescriptions[input.model]
    return { ok: true }
  })))
  if (managed) {
    effect(() => {
      managed.restore().catch(() => {})
      return () => managed.close()
    })
    route('gateway/managed-proxy', { permission, method: 'POST', body: 'json' }, mutation(async (_request, context) => {
      validateFields(context.input, [])
      const source = await managed.enable(context.reauthorize, context.signal)
      return { upstream: sanitizeUpstream(source) }
    }))
    route('gateway/managed-proxy', { permission, method: 'DELETE' }, mutation(async (_request, context) => {
      await managed.disable(context.reauthorize)
      managedOAuthRelay?.cancelAll()
      return { ok: true }
    }))
  }
  route('gateway/upstreams', { permission }, withErrors((_request, { principal }) => {
    checkManager(principal)
    const root = read()
    return { canManage: true, upstreams: root.upstreams.map(source => sanitizeUpstream(source, root)) }
  }))
  route('gateway/upstreams-summary', { permission }, withErrors((_request, { principal }) => {
    checkManager(principal)
    const root = read()
    return { canManage: true, upstreams: root.upstreams.map(source => summarizeUpstream(source, root)) }
  }))
  route('gateway/upstreams/:id/detail', { permission }, withErrors((_request, { principal, params }) => {
    checkManager(principal)
    const root = read(), source = root.upstreams.find(item => item.id === params.id)
    if (!source) fail(404, 'not_found')
    const selected = new Set(source.models), owners = new Map()
    for (const item of root.upstreams) if (item.enabled) for (const model of new Set(item.models)) {
      if (selected.has(model)) owners.set(model, (owners.get(model) ?? 0) + 1)
    }
    return { canManage: true, upstreams: [sanitizeUpstream(source, root)],
      duplicateModels: [...owners].filter(([, count]) => count > 1).map(([model]) => model) }
  }))
  // A saved API credential is returned only for an explicit, reauthorized
  // manager action; OAuth tokens and managed proxy secrets are never exposed.
  route('gateway/upstreams/:id/credential/reveal', { permission, method: 'POST', body: 'json' }, mutation((_request, { input, params }) => {
    validateFields(input, [])
    const source = sourceSnapshot(params.id)
    if (source.managed || source.provider === 'fish-mcp' || typeof source.credential !== 'string' || !source.credential) fail(404, 'not_found')
    return { credential: source.credential }
  }))
  route('gateway/upstreams/:id/balance-credential/reveal', { permission, method: 'POST', body: 'json' }, mutation((_request, { input, params }) => {
    validateFields(input, [])
    const source = sourceSnapshot(params.id)
    if (providerBrand(source) !== 'openrouter' || !source.balanceCredential) fail(404, 'not_found')
    return { credential: source.balanceCredential }
  }))
  route('gateway/upstreams/:id/usage', { permission }, withErrors((request, { principal, params }) => {
    checkManager(principal)
    const root = read()
    if (!root.upstreams.some(source => source.id === params.id)) fail(404, 'not_found')
    const query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams
    if ([...query.keys()].some(key => !['before', 'limit'].includes(key)) ||
        query.getAll('before').length > 1 || query.getAll('limit').length > 1) fail(400, 'invalid_input')
    const before = query.get('before'), rawLimit = query.get('limit')
    if (before !== null && !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(before) ||
        rawLimit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit)) fail(400, 'invalid_input')
    const limit = rawLimit === null ? 80 : Number(rawLimit)
    // Legacy task records have a reliable link through the job; older ordinary
    // calls do not. Never infer an upstream from a shared model identifier.
    const jobSources = new Map()
    for (const job of root.jobs) {
      if (typeof job.recordId !== 'string' || typeof job.sourceId !== 'string') continue
      if (!jobSources.has(job.recordId)) jobSources.set(job.recordId, job.sourceId)
      else if (jobSources.get(job.recordId) !== job.sourceId) jobSources.set(job.recordId, null)
    }
    const sourceFor = row => row.sourceId ?? jobSources.get(row.id) ?? null
    const matching = root.records.filter(row => sourceFor(row) === params.id)
    const end = before === null ? matching.length : matching.findIndex(row => row.id === before)
    if (end < 0) fail(400, 'invalid_cursor')
    const selected = matching.slice(Math.max(0, end - limit), end).reverse()
    return { records: selected.map(sanitizeRecord), hasMore: end > limit,
      nextCursor: end > limit ? selected.at(-1)?.id ?? null : null,
      hasUnattributedHistory: root.records.some(row => !sourceFor(row)) }
  }))
  route('gateway/upstreams', { permission, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input }) => update(root => {
    const source = { id: randomUUID(), ...upstreamInput(input), createdAt: new Date().toISOString() }
    ensureRoutingKey(root, source)
    root.upstreams.push(source)
    return { upstream: sanitizeUpstream(source) }
  })))
  route('gateway/upstreams/:id', { permission, method: 'PUT', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input, params }) => update(root => {
    const source = root.upstreams.find(row => row.id === params.id)
    if (!source) fail(404, 'not_found')
    if (source.localModelService) fail(409, 'local_model_service')
    if (source.provider === 'fish-mcp') fail(409, 'oauth_upstream')
    const next = upstreamInput(input, source)
    ensureRoutingKey(root, { ...next, id: source.id })
    if (source.managed && (next.provider !== source.provider || next.baseUrl !== source.baseUrl ||
        next.managementUrl !== source.managementUrl || next.credential !== source.credential ||
        next.managementCredential !== source.managementCredential || next.enabled !== source.enabled)) fail(409, 'managed_proxy')
    Object.assign(source, next)
    return { upstream: sanitizeUpstream(source) }
  })))
  route('gateway/upstreams/:id', { permission, method: 'DELETE' }, mutation((_request, { params }) => update(root => {
    const index = root.upstreams.findIndex(row => row.id === params.id)
    if (index < 0) fail(404, 'not_found')
    if (root.upstreams[index].localModelService) fail(409, 'local_model_service')
    if (root.upstreams[index].managed) fail(409, 'managed_proxy')
    if (root.upstreams[index].provider === 'fish-mcp') fail(409, 'oauth_upstream')
    root.upstreams.splice(index, 1)
    return { ok: true }
  })))
  const scopeView = (root, scope) => ({ ...scope, groupIds: scope.groupIds ?? [],
    userIds: root.accounts.filter(account => account.scopeIds?.includes(scope.id)).map(account => account.userId) })
  function saveScope(root, input, existing) {
    validateFields(input, ['name', 'items', 'userIds', 'groupIds'])
    const groupIds = input.groupIds === undefined ? existing?.groupIds ?? [] : input.groupIds
    if (!cleanString(input.name, 100) || !Array.isArray(input.items) || input.items.length > 20000 ||
        !Array.isArray(input.userIds) || new Set(input.userIds).size !== input.userIds.length ||
        input.userIds.some(id => !root.accounts.some(account => account.userId === id)) ||
        !Array.isArray(groupIds) || groupIds.length > 1000 || new Set(groupIds).size !== groupIds.length ||
        groupIds.some(id => !cleanString(id, 128))) fail(400, 'invalid_input')
    if (input.groupIds !== undefined) for (const id of groupIds) {
      let group
      try {
        if (!ctx.credentials || typeof ctx.credentials.group !== 'function') fail(503, 'credentials_unavailable')
        group = ctx.credentials.group(id)
      } catch (error) { if (error instanceof GatewayError) throw error; fail(503, 'credentials_unavailable') }
      if (group !== null && (!isRecord(group) || group.id !== id || typeof group.name !== 'string')) fail(503, 'credentials_unavailable')
      if (!group && !existing?.groupIds?.includes(id)) fail(400, 'invalid_group')
    }
    const seen = new Set()
    for (const item of input.items) {
      if (!isRecord(item) || Object.keys(item).some(key => !['sourceId', 'model'].includes(key)) ||
          !cleanString(item.sourceId, 128) || !cleanString(item.model, 256)) fail(400, 'invalid_input')
      const source = root.upstreams.find(row => row.id === item.sourceId)
      const stillConfigured = source && (source.models.includes(item.model) || providerBrand(source) === 'deepseek' && deepseekToolIds.has(item.model) ||
        source.provider === 'pixai' && pixaiLoraRegistered(source, item.model))
      if (!stillConfigured && !existing?.items.some(row => row.sourceId === item.sourceId && row.model === item.model)) fail(400, 'invalid_input')
      const identity = JSON.stringify([item.sourceId, item.model])
      if (seen.has(identity)) fail(400, 'invalid_input')
      seen.add(identity)
    }
    const scope = existing ?? { id: randomUUID(), createdAt: new Date().toISOString() }
    scope.name = input.name
    scope.items = input.items.map(item => ({ sourceId: item.sourceId, model: item.model }))
    scope.groupIds = [...groupIds]
    scope.updatedAt = new Date().toISOString()
    if (!existing) root.modelScopes.push(scope)
    for (const account of root.accounts) {
      if (input.userIds.includes(account.userId)) account.scopeIds = [...new Set([...(account.scopeIds ?? []), scope.id])]
      else if (Array.isArray(account.scopeIds)) account.scopeIds = account.scopeIds.filter(id => id !== scope.id)
    }
    return scopeView(root, scope)
  }
  route('gateway/scopes', { permission }, withErrors((_request, { principal }) => {
    checkManager(principal)
    const root = read()
    return { scopes: root.modelScopes.map(scope => scopeView(root, scope)) }
  }))
  route('gateway/scopes', { permission, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input }) => update(root => {
    if (root.modelScopes.length >= 1000) fail(400, 'limit_reached')
    return { scope: saveScope(root, input) }
  })))
  route('gateway/scopes/:id', { permission, method: 'PUT', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input, params }) => update(root => {
    const scope = root.modelScopes.find(item => item.id === params.id)
    if (!scope) fail(404, 'not_found')
    return { scope: saveScope(root, input, scope) }
  })))
  route('gateway/scopes/:id', { permission, method: 'DELETE' }, mutation((_request, { params }) => update(root => {
    const index = root.modelScopes.findIndex(item => item.id === params.id)
    if (index < 0) fail(404, 'not_found')
    root.modelScopes.splice(index, 1)
    for (const account of root.accounts) if (Array.isArray(account.scopeIds)) account.scopeIds = account.scopeIds.filter(id => id !== params.id)
    return { ok: true }
  })))

  route('gateway/accounts', { permission }, withErrors((_request, { principal }) => {
    checkManager(principal)
    const root = read()
    return { accounts: root.accounts.map(account => accountView(root, account)) }
  }))
  route('gateway/accounts', { permission, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input }) => update(root => {
    const account = accountInput(input)
    if (root.accounts.length >= 1000 || root.accounts.some(row => row.userId === account.userId)) fail(400, 'invalid_input')
    if (!activeSubject(account.userId)) fail(400, 'invalid_user')
    root.accounts.push({ ...account, scopeIds: [], periods: {} })
    return { account: accountView(root, root.accounts.at(-1)) }
  })))
  route('gateway/accounts/:id', { permission, method: 'PUT', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input, params }) => update(root => {
    const account = root.accounts.find(row => row.userId === params.id)
    if (!account) fail(404, 'not_found')
    const next = accountInput(input, account)
    if (next.userId !== account.userId) fail(400, 'invalid_input')
    if (next.enabled && !activeSubject(account.userId)) fail(400, 'invalid_user')
    const changingCalendar = next.period !== account.period || next.timeZone !== (account.timeZone ?? 'UTC')
    const hasRecordedUsage = Object.values(account.periods ?? {}).some(period => isRecord(period) &&
      ['usedTokens', 'reservedTokens', 'images', 'reservedImages', 'videoSeconds', 'reservedVideoSeconds',
        'audioRequests', 'reservedAudioRequests', 'toolRequests', 'reservedToolRequests'].some(field => Number(period[field] ?? 0) > 0))
    if (changingCalendar && (hasRecordedUsage ||
        root.records.some(record => record.ownerId === account.userId && ['pending', 'unknown'].includes(record.status)))) {
      fail(409, 'quota_period_in_use')
    }
    Object.assign(account, next)
    return { account: accountView(root, account) }
  })))
  route('gateway/accounts/:id', { permission, method: 'DELETE' }, mutation((_request, { params }) => update(root => {
    const account = root.accounts.find(row => row.userId === params.id)
    if (!account) fail(404, 'not_found')
    // Keep the ledger and key bindings for audit/reconciliation; never transfer them to another user.
    account.enabled = false
    return { ok: true }
  })))
  function sessionUser(principal) {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') fail(403, 'forbidden')
    return principal.id
  }
  function pagedUsage(request, root, ownerId, canManage) {
    try {
      return usagePage(root, new URL(request.url ?? '/', 'http://127.0.0.1').searchParams,
        { ownerId, canManage, sanitizeRecord })
    } catch (error) {
      if (error?.message === 'invalid_usage_query') fail(400, 'invalid_input')
      throw error
    }
  }
  route('gateway/my/keys', { permission }, withErrors((_request, { principal }) => {
    const ownerId = sessionUser(principal)
    const root = read()
    const account = effectiveAccount(root, ownerId)
    return { account: account ? accountView(root, account) : null,
      keys: credentials.viewKeys(root, ownerId) }
  }))
  route('gateway/my/usage', { permission }, withErrors((request, { principal }) => {
    const ownerId = sessionUser(principal)
    const root = read()
    const account = effectiveAccount(root, ownerId)
    if (!account?.enabled || !activeSubject(ownerId)) fail(403, 'account_disabled')
    if (new URL(request.url ?? '/', 'http://127.0.0.1').search) return pagedUsage(request, root, ownerId, false)
    return { canManage: false, records: root.records.filter(row => row.ownerId === ownerId).slice().reverse().slice(0, 200).map(sanitizeRecord) }
  }))
  // The gateway records request start times, not token arrival times. Report
  // only retained, settled usage and keep missing or unresolved usage distinct.
  route('gateway/usage/timeseries', { permission }, withErrors((_request, { principal }) => {
    const canManage = manager(principal)
    const ownerId = canManage ? null : sessionUser(principal)
    const root = read()
    if (!canManage) {
      const account = effectiveAccount(root, ownerId)
      if (!account?.enabled || !activeSubject(ownerId)) fail(403, 'account_disabled')
    }
    const now = Date.now(), bucketMs = 60 * 1000, bucketCount = 60
    const start = Math.floor(now / bucketMs) * bucketMs - (bucketCount - 1) * bucketMs
    const buckets = Array.from({ length: bucketCount }, (_, index) => {
      const from = start + index * bucketMs
      return { at: new Date(from).toISOString(), tokens: null, hasUnsettled: false, hasUnmeasured: false, hasReconciled: false }
    })
    for (const record of root.records) {
      if (!canManage && record.ownerId !== ownerId) continue
      const timestamp = Date.parse(record.createdAt)
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp > now) continue
      const bucket = buckets[Math.floor((timestamp - start) / bucketMs)]
      if (!bucket) continue
      if (record.status === 'pending' || record.status === 'unknown') {
        bucket.hasUnsettled = true
      } else if (record.status === 'completed' || record.status === 'reconciled') {
        if (Number.isSafeInteger(record.totalTokens) && record.totalTokens >= 0) {
          const total = (bucket.tokens ?? 0) + record.totalTokens
          if (!Number.isSafeInteger(total)) fail(503, 'usage_unavailable')
          bucket.tokens = total
          if (record.status === 'reconciled') bucket.hasReconciled = true
        } else bucket.hasUnmeasured = true
      }
    }
    return { canManage, windowStart: new Date(start).toISOString(), windowEnd: new Date(now).toISOString(),
      bucketSeconds: bucketMs / 1000, timeBasis: 'request_start', coverage: 'bounded_records',
      hasRecordedUsage: buckets.some(bucket => bucket.tokens !== null),
      hasUnsettled: buckets.some(bucket => bucket.hasUnsettled),
      hasUnmeasured: buckets.some(bucket => bucket.hasUnmeasured),
      hasReconciled: buckets.some(bucket => bucket.hasReconciled),
      points: buckets.filter(bucket => bucket.tokens !== null).map(bucket => ({ at: bucket.at, tokens: bucket.tokens,
        incomplete: bucket.hasUnsettled || bucket.hasUnmeasured, reconciled: bucket.hasReconciled })) }
  }))
  route('gateway/my/keys', { permission, method: 'POST', body: 'json' }, withErrors(async (_request, context) => {
    const ownerId = sessionUser(context.principal)
    if (!await context.reauthorize()) fail(403, 'forbidden')
    validateFields(context.input, ['name'])
    if (!cleanString(context.input.name, 100)) fail(400, 'invalid_input')
    return credentials.create({ name: context.input.name, quotaTokens: null, ownerId, models: null }, { provisionAccount })
  }))
  route('gateway/my/keys/:id', { permission, method: 'DELETE' }, withErrors(async (_request, context) => {
    const ownerId = sessionUser(context.principal)
    if (!await context.reauthorize()) fail(403, 'forbidden')
    return credentials.revoke(context.params.id, ownerId)
  }))
  route('gateway/keys', { permission }, withErrors((_request, { principal }) => {
    checkManager(principal)
    const root = read()
    return { canManage: true, keys: credentials.viewKeys(root) }
  }))
  route('gateway/keys', { permission, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input }) => {
    const fields = keyInput(input, true)
    return credentials.create(fields, { provisionAccount: (root, subject) => provisionAccount(root, subject, fields) })
  }))
  route('gateway/keys/:id', { permission, method: 'PUT', body: 'json', maxBodyBytes: maxRequestBytes }, mutation((_request, { input, params }) => {
    const key = read().keys.find(row => row.id === params.id)
    if (!key) fail(404, 'not_found')
    return { key: credentials.change(params.id, keyInput(input, false, key)) }
  }))
  route('gateway/keys/:id', { permission, method: 'DELETE' }, mutation((_request, { params }) => credentials.revoke(params.id)))
  route('gateway/usage', { permission }, withErrors((request, { principal }) => {
    checkManager(principal)
    const root = read()
    if (new URL(request.url ?? '/', 'http://127.0.0.1').search) return pagedUsage(request, root, null, true)
    const records = root.records.slice().reverse()
    // Keep every unresolved reservation visible even with a long history.
    const outstanding = records.filter(row => row.status === 'pending' || row.status === 'unknown')
    const settled = records.filter(row => row.status !== 'pending' && row.status !== 'unknown')
    return { canManage: true, records: [...outstanding, ...settled].slice(0, 200).map(sanitizeRecord) }
  }))
  route('gateway/usage/:id/reconcile', { permission, method: 'POST', body: 'json' }, mutation((_request, { input, params }) => update(root => {
    validateFields(input, ['promptTokens', 'completionTokens', 'totalTokens'])
    const usage = usageFrom({ usage: { prompt_tokens: input.promptTokens, completion_tokens: input.completionTokens, total_tokens: input.totalTokens } })
    if (!usage) fail(400, 'invalid_input')
    const record = root.records.find(row => row.id === params.id)
    const stale = record?.status === 'pending' && Number.isFinite(Date.parse(record.createdAt)) &&
      Date.now() - Date.parse(record.createdAt) >= staleRequestMs
    if (!record || record.status !== 'unknown' && !stale) fail(404, 'not_found')
    applyUsage(root, record, usage, 'reconciled')
    return { record: sanitizeRecord(record) }
  })))

  route('v1/models', { public: true, bearer: true }, (request) => {
    try {
      const root = read()
      const key = requireKey(root, request.bearerToken, isActiveUser)
      const owners = new Map()
      for (const source of root.upstreams.filter(row => row.enabled && !['pixai', 'fish-mcp'].includes(row.provider))) {
        for (const model of source.models) {
          if (!owners.has(model)) owners.set(model, [])
          owners.get(model).push(source)
        }
      }
      const models = []
      for (const [model, sources] of owners) {
        if (modelAllowed(root, key, model) && sources.some(source => sourceAllowed(root, key, source, model))) models.push({ id: model, object: 'model', created: 0, owned_by: 'model-services' })
        if (sources.length > 1) for (const source of sources) {
          const id = qualifiedModel(source, model)
          if (modelAllowed(root, key, id) && sourceAllowed(root, key, source, id)) models.push({ id, object: 'model', created: 0, owned_by: source.name })
        }
      }
      models.sort((a, b) => a.id.localeCompare(b.id))
      return { object: 'list', data: models }
    } catch (error) {
      if (error instanceof GatewayError) return send(error.status, errorPayload(error.code),
        error.status === 401 ? { 'www-authenticate': 'Bearer' } : {})
      return send(503, errorPayload('gateway_unavailable'))
    }
  })
  route('v1/chat/completions', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes },
    async (request, { input, signal }) => {
      let reservation
      try {
        requireKey(read(), request.bearerToken, isActiveUser)
        const { outgoing, reserve } = validateChat(input)
        reservation = update(root => {
          const prepared = reserveRequest(root, request.bearerToken, { model: input.model, capability: 'chat', reserveTokens: reserve })
          return { ...prepared, outgoing: { ...outgoing, model: prepared.upstreamModel } }
        })
        const timeout = AbortSignal.timeout(10 * 60 * 1000)
        const controller = AbortSignal.any([active.signal, signal, timeout])
        const headers = { 'Content-Type': 'application/json', Accept: input.stream ? 'text/event-stream' : 'application/json' }
        if (reservation.source.credential) headers.Authorization = 'Bearer ' + reservation.source.credential
        const response = await fetchUpstream(reservation.source, new URL('chat/completions', reservation.source.baseUrl), {
          method: 'POST', headers, body: JSON.stringify(reservation.outgoing), redirect: 'error', signal: controller,
        })
        if (!response.ok) {
          await response.body?.cancel()
          // An upstream error does not prove that the provider charged zero.
          update(root => asUnknown(root, reservation.recordId))
          return send(502, errorPayload('upstream_error'))
        }
        const recheck = () => {
          authorize((root, keyFor) => {
            const key = keyFor(request.bearerToken)
            const source = root.upstreams.find(item => item.id === reservation.source.id)
            const resolved = resolveModel(root, input.model)
            if (!source || !source.enabled || !modelAllowed(root, key, input.model) ||
                !sourceAllowed(root, key, source, input.model) || resolved.model !== reservation.upstreamModel ||
                !sourceSupports(source, resolved.model, 'chat') || source.baseUrl !== reservation.source.baseUrl ||
                source.provider !== reservation.source.provider || source.credential !== reservation.source.credential) {
              fail(403, 'model_forbidden')
            }
          })
        }
        if (!input.stream) {
          const payload = await readResponse(response)
          const usage = usageFrom(payload)
          update(root => {
            const row = root.records.find(item => item.id === reservation.recordId)
            if (row) usage ? applyUsage(root, row, usage, 'completed') : asUnknown(root, row.id)
          })
          recheck()
          return payload
        }
        if (!response.body) throw new Error('Missing upstream stream')
        try { recheck() }
        catch (error) {
          try { await response.body.cancel() } catch { /* retain the authorization error */ }
          throw error
        }
        const stream = Readable.from((async function * () {
          let usage = null
          let text = ''
          let ended = false
          let terminal = false
          const decoder = new TextDecoder()
          try {
            for await (const chunk of response.body) {
              recheck()
              text += decoder.decode(chunk, { stream: true })
              if (text.length > maxResponseBytes) text = text.slice(-1024 * 1024)
              const lines = text.split(/\r?\n/)
              text = lines.pop()
              for (const line of lines) {
                if (!line.startsWith('data:')) continue
                if (line.slice(5).trim() === '[DONE]') terminal = true
                try { usage = usageFrom(JSON.parse(line.slice(5).trim())) ?? usage } catch { /* non-JSON SSE event */ }
              }
              yield Buffer.from(chunk)
            }
            ended = true
          } finally {
            update(root => {
              const row = root.records.find(item => item.id === reservation.recordId)
              if (row) ended && terminal && usage ? applyUsage(root, row, usage, 'completed') : asUnknown(root, row.id)
            })
          }
        })())
        return send(200, stream, { 'content-type': 'text/event-stream; charset=utf-8' })
      } catch (error) {
        if (reservation) {
          try { update(root => asUnknown(root, reservation.recordId)) } catch { /* retain reservation for reconciliation */ }
        }
        if (error instanceof GatewayError) return send(error.status, errorPayload(error.code),
          error.status === 401 ? { 'www-authenticate': 'Bearer' } : {})
        return send(502, errorPayload('upstream_unavailable'))
      }
    })
  registerGatewayExtras({ ...ctx, route }, { fetcher, fetchUpstream, managedOAuthRelay, assertManagedReady, active, read, update, authorize, send, mutation, checkManager, isActiveUser, fishMcpAuth,
    GatewayError, fail, errorPayload, requireKey, modelAllowed, modelAclAllowed, sourceAllowed, sourceExplicitAllowed, sourceSupports, reserveRequest, requestHeaders, resolveModel, routingKey,
    estimateTokens, usageFrom, applyUsage, asUnknown, settleMedia, ledger, readResponse, maxRequestBytes })
  if (ctx.credentials && typeof ctx.credentials.registerPersonal === 'function') {
    const usage = createModelCredentialUsage({ read, activeSubject })
    const canIssue = ({ principal } = {}) => {
      if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return false
      try {
        const root = read(), subject = activeSubject(principal.id)
        if (!subject || subject.kind !== 'user') return false
        const key = { ownerId: subject.id, models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0 }
        Object.defineProperty(key, 'credentialSubject', { value: subject, enumerable: false })
        const policy = policyFor(root, key), account = policy.account ?? policy.provision
        return Boolean(account?.enabled && modelHasExplicitScope(policy, key, { root, subject }))
      } catch { return false }
    }
    ctx.credentials.registerPersonal('model-api', {
      actions: ['rotate', 'disable', 'enable', 'revoke'],
      canIssue,
      issue({ principal, input }) {
        if (!canIssue({ principal })) fail(403, 'forbidden')
        if (!isRecord(input) || !cleanString(input.name, 100) ||
            input.permissions !== undefined && (!Array.isArray(input.permissions) || input.permissions.length) ||
            input.resourceId !== undefined || ![undefined, 0, 7, 30, 90].includes(input.expiresInDays)) fail(400, 'invalid_input')
        const expiresAt = input.expiresInDays ? Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000 : null
        const issued = credentials.create({ name: input.name, quotaTokens: null, ownerId: principal.id, models: null }, { provisionAccount, expiresAt })
        return { credential: credentials.getCredential(issued.key.id, principal.id), token: issued.token }
      },
      usage,
      manage({ principal, credential, input }) {
        const ownerId = sessionUser(principal)
        if (!credential || credential.type !== 'model-api' || credential.subjectId !== ownerId ||
            !isRecord(input) || typeof input.operation !== 'string') fail(404, 'not_found')
        if (input.operation === 'rotate') return credentials.rotate(credential.id, ownerId)
        if (input.operation === 'disable' || input.operation === 'enable') {
          return { credential: credentials.setDisabled(credential.id, input.operation === 'disable', ownerId) }
        }
        if (input.operation === 'revoke') {
          credentials.revoke(credential.id, ownerId)
          return { credential: credentials.getCredential(credential.id, ownerId) }
        }
        fail(403, 'forbidden')
      },
    })
  }
  return Object.freeze({ credentialAdapter: credentials })
}
