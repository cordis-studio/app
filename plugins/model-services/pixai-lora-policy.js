import { createHash } from 'node:crypto'

const policyVersion = 1
const legacy = 'legacy-v1'
const scoped = 'scoped-v1'
const pixaiKinds = new Set(['pixai_image', 'pixai_video'])
const versionId = value => typeof value === 'string' && /^\d{1,32}$/.test(value)
const legacyId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(value)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const control = /[\p{Cc}\p{Cf}\p{Cs}]/u
const sourceFingerprint = source => createHash('sha256').update(source.baseUrl).update('\0').update(source.credential).digest('hex')

export class PixaiLoraPolicyError extends Error {
  constructor(code) { super(code); this.code = code }
}
const fail = code => { throw new PixaiLoraPolicyError(code) }

function officialPixai(source) {
  if (!isRecord(source) || source.provider !== 'pixai' || source.enabled !== true ||
      !Array.isArray(source.capabilities) || !source.capabilities.includes('images') ||
      typeof source.credential !== 'string' || !source.credential) return false
  try {
    const url = new URL(source.baseUrl)
    return url.protocol === 'https:' && url.hostname === 'api.pixai.art' && !url.port && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname.replace(/\/+$/, '') === '/v2'
  } catch { return false }
}

/** Call only inside the plugin's synchronous state transaction. The caller
 * must obtain `version` from the official pixaiVersion API and reauthorize and
 * recheck the source/credential after the asynchronous provider response. */
export function registerVerifiedPixaiLora(source, version) {
  if (!officialPixai(source)) fail('upstream_unconfigured')
  if (!isRecord(version) || !versionId(version.id) ||
      !(version.modelId == null || versionId(version.modelId)) ||
      typeof version.modelType !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(version.modelType) ||
      !/(?:^|_)LORA(?:_|$)/.test(version.modelType) || version.status !== 'available' ||
      !(version.name == null || typeof version.name === 'string' && version.name.length <= 160 && !control.test(version.name)) ||
      version.name && version.name.includes(source.credential)) fail('unsupported_lora')
  if (source.pixaiLoraVersions === undefined) source.pixaiLoraVersions = []
  if (!Array.isArray(source.pixaiLoraVersions)) fail('lora_catalog_invalid')
  const matches = source.pixaiLoraVersions.filter(item => isRecord(item) && item.id === version.id)
  if (matches.length > 1) fail('lora_catalog_invalid')
  const result = { id: version.id, modelId: version.modelId ?? null, name: version.name?.trim() || version.id }
  const stored = { ...result, sourceFingerprint: sourceFingerprint(source) }
  if (matches.length) Object.assign(matches[0], stored)
  else source.pixaiLoraVersions.push(stored)
  return result
}

export function pixaiLoraRegistered(source, id) {
  if (!officialPixai(source) || !versionId(id) || !Array.isArray(source.pixaiLoraVersions)) return false
  const matches = source.pixaiLoraVersions.filter(item => isRecord(item) && item.id === id)
  return matches.length === 1 && matches[0].sourceFingerprint === sourceFingerprint(source)
}

/** Snapshot existing PixAI jobs exactly once before enforcing the new policy.
 * Call within pluginState.update. Unmarked jobs inserted after this transition
 * are not interpreted as legacy, including after an unsafe downgrade. */
export function initializePixaiLoraPolicy(root) {
  if (!isRecord(root) || !Array.isArray(root.jobs)) fail('lora_state_invalid')
  if (root.pixaiLoraPolicyVersion === undefined) {
    const existing = root.jobs.filter(job => isRecord(job) && pixaiKinds.has(job.kind))
    if (existing.some(job => Object.hasOwn(job, 'pixaiLoraAccess'))) fail('lora_state_invalid')
    for (const job of existing) job.pixaiLoraAccess = legacy
    root.pixaiLoraPolicyVersion = policyVersion
  } else if (root.pixaiLoraPolicyVersion !== policyVersion) fail('lora_state_invalid')
}

/** Construct a new strict-policy job without mutating the input. */
export function scopedPixaiJob(root, job) {
  if (!isRecord(root) || root.pixaiLoraPolicyVersion !== policyVersion || !isRecord(job) || !pixaiKinds.has(job.kind) ||
      !Array.isArray(job.modelDependencies) || job.modelDependencies.length > 15 || !job.modelDependencies.every(legacyId) ||
      Object.hasOwn(job, 'pixaiLoraAccess')) fail('lora_state_invalid')
  return { ...job, pixaiLoraAccess: scoped }
}

/** Strict dependency checks for new generation and references. Both callbacks
 * are the model service's normal ACL and source+version collection checks. */
export function pixaiLoraDependenciesAllowed({ root, key, source, dependencies, modelAclAllowed, sourceAllowed, sourceExplicitAllowed }) {
  if (!isRecord(root) || root.pixaiLoraPolicyVersion !== policyVersion || !isRecord(key) || !isRecord(source) || typeof source.id !== 'string' || !source.id ||
      source.provider !== 'pixai' || source.enabled !== true || !Array.isArray(dependencies) || dependencies.length > 15 ||
      !dependencies.every(legacyId) || typeof modelAclAllowed !== 'function' || typeof sourceAllowed !== 'function' ||
      typeof sourceExplicitAllowed !== 'function') return false
  return dependencies.every(id => pixaiLoraRegistered(source, id) && modelAclAllowed(root, key, id) === true &&
    sourceAllowed(root, key, source, id) === true && sourceExplicitAllowed(root, key, source, id) === true)
}

/** Additional dependency gate only: the caller must ALSO enforce current
 * credential/owner, base-model, source enablement and source fingerprint. */
export function pixaiJobDependenciesAllowed({ root, key, source, job, mode, modelAclAllowed, sourceAllowed, sourceExplicitAllowed }) {
  if (!isRecord(root) || root.pixaiLoraPolicyVersion !== policyVersion || !isRecord(key) || typeof key.id !== 'string' || !key.id ||
      !isRecord(source) || typeof source.id !== 'string' || !source.id || source.provider !== 'pixai' || source.enabled !== true ||
      !isRecord(job) || !pixaiKinds.has(job.kind) || job.sourceId !== source.id || !['read', 'reuse'].includes(mode) ||
      !(job.keyId === key.id || job.ownerId && key.ownerId === job.ownerId) ||
      typeof modelAclAllowed !== 'function' || typeof sourceAllowed !== 'function') return false
  const dependencies = job.modelDependencies
  if (job.pixaiLoraAccess === legacy && mode === 'read') {
    // The old implementation treated a missing/null dependency field as an
    // empty list. Preserve access to the existing output without claiming the
    // unknown field proves that no LoRA was used or granting future creation.
    if (dependencies == null) return true
    return Array.isArray(dependencies) && dependencies.length <= 15 && dependencies.every(id => legacyId(id) && modelAclAllowed(root, key, id) === true)
  }
  if (job.pixaiLoraAccess !== legacy && job.pixaiLoraAccess !== scoped) return false
  // Unknown legacy dependencies can be read but never reused for generation.
  if (!Array.isArray(dependencies)) return false
  return pixaiLoraDependenciesAllowed({ root, key, source, dependencies, modelAclAllowed, sourceAllowed, sourceExplicitAllowed })
}

