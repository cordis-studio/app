import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { arch, cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

// All databases, passwords, credentials, models and uploads are synthetic.
// The request transport is replaced before any DNS or network access.
const here = dirname(fileURLToPath(import.meta.url))
const candidate = resolve(process.env.CORDISS_BENCH_CANDIDATE ?? process.cwd())
const fromCandidate = file => import(pathToFileURL(join(candidate, file)).href)
const fingerprintFiles = ['src/plugin-state.js', 'plugins/model-services/gateway.js',
  'plugins/model-services/model-authorization-snapshot.js', 'plugins/model-services/model-entitlements.js',
  'plugins/model-services/model-credentials.js', 'plugins/model-services/fish-mcp-upload.js']
const sourceDigests = Object.fromEntries(await Promise.all(fingerprintFiles.map(async file =>
  [file, createHash('sha256').update(await readFile(join(candidate, file))).digest('hex')])))
const [{ openPluginState }, { openIdentityStore }, { createModelCredentialAdapter },
  { resolveModelEntitlements, modelEntitlementAllows }, { uploadAuthorizedFishInput, uploadFishInput },
  { createModelAuthorizationSnapshot }, { ensureGatewayState }] = await Promise.all([
  fromCandidate('src/plugin-state.js'), fromCandidate('plugins/identity/src/store.js'),
  fromCandidate('plugins/model-services/model-credentials.js'), fromCandidate('plugins/model-services/model-entitlements.js'),
  fromCandidate('plugins/model-services/fish-mcp-upload.js'),
  fromCandidate('plugins/model-services/model-authorization-snapshot.js'), fromCandidate('plugins/model-services/gateway.js'),
])

const streams = Number(process.env.BENCH_STREAMS ?? 4)
const streamMiB = Number(process.env.BENCH_STREAM_MIB ?? 2)
const rounds = Number(process.env.BENCH_ROUNDS ?? 3)
const delayMs = Number(process.env.BENCH_DRAIN_MS ?? 2)
const modes = (process.env.BENCH_MODES ?? 'current,candidate').split(',')
const allowedModes = ['current', 'candidate', 'candidate-ttl', 'snapshot', 'snapshot-single', 'snapshot-policy']
assert(modes.length && new Set(modes).size === modes.length && modes.every(mode => allowedModes.includes(mode)))
for (const value of [streams, streamMiB, rounds, delayMs]) assert(Number.isInteger(value) && value >= 0)
assert(streams >= 1 && streams <= 16 && streamMiB >= 1 && streamMiB <= 20 && rounds >= 1 && rounds <= 10 && delayMs <= 1000)

const temp = await mkdtemp(join(here, 'tmp-fixture-'))
let host, identity
try {
  host = await openPluginState(join(temp, 'host'))
  const state = host.forPlugin('model-services')
  identity = openIdentityStore({ databasePath: join(temp, 'identity', 'identity.sqlite') })
  const password = randomBytes(24).toString('base64url')
  const adminLogin = { username: 'bench-admin', password }
  await identity.bootstrapAdministrator({ ...adminLogin, permissions: ['dashboard:manage'] })
  const { principal: admin } = await identity.login(adminLogin)
  const group = identity.createGroup(admin, { name: 'Synthetic model users', permissions: [] })
  const users = [], credentials = []
  const center = identity.credentialCenter.forPlugin('model-services')
  for (let i = 0; i < streams; i++) {
    const user = await identity.createSubject(admin, { kind: 'user', username: `synthetic-${i}`, password, groupIds: [group.id] })
    const id = `synthetic-key-${i}`
    const issued = center.issue({ type: 'model-api', id, subjectId: user.id, resourceId: id,
      name: `Synthetic key ${i}`, permissions: [], expiresAt: null })
    users.push(user)
    credentials.push({ id, token: issued.token })
  }
  const modelCount = 12000
  const target = 'synthetic-target-model'
  const models = Array.from({ length: modelCount - 1 }, (_, i) => `synthetic-model-${String(i).padStart(5, '0')}-${'x'.repeat(43)}`)
  models.push(target)
  const recordCount = 9900
  const records = Array.from({ length: recordCount }, (_, i) => ({
    id: `synthetic-record-${i}`, keyId: credentials[i % credentials.length].id, sourceId: 'fish',
    model: models[i % models.length], service: 'audio', status: 'completed',
    promptTokens: 1, completionTokens: 1, totalTokens: 2, reservedTokens: 0, reservedImages: 0,
    reservedVideoSeconds: 0, reservedAudioRequests: 0, reservedToolRequests: 0,
    ownerId: users[i % users.length].id, accountPeriod: '2026-11', createdAt: '2026-11-01T00:00:00.000Z',
    imageUnits: 0, videoSeconds: 0, audioRequests: 1, toolRequests: 0,
  }))
  const root = {
    version: 1, modelCredentialsVersion: 1, modelCredentialPending: [], records, jobs: [], oauthSessions: [],
    totals: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    keys: credentials.map((item, i) => ({ id: item.id, ownerId: users[i].id, name: `Synthetic key ${i}`,
      enabled: true, models: null, quotaTokens: null, usedTokens: 0, reservedTokens: 0,
      legacyDeviceReadRequired: false, createdAt: '2026-11-01T00:00:00.000Z' })),
    accounts: users.map(user => ({ userId: user.id, enabled: true, models: null, scopeIds: [],
      quotaOverrides: {}, period: 'monthly', timeZone: 'UTC', periods: {} })),
    upstreams: [{ id: 'fish', provider: 'fish-mcp', enabled: true, models, capabilities: ['audio'],
      fishAsrModels: [{ id: target, upstream: 'synthetic-asr' }], fishMcpConnectionId: 'synthetic-connection',
      fishWorkspaceId: 'synthetic-workspace' }],
    fishMcpAuth: { connections: [{ id: 'synthetic-connection', grantId: 'synthetic-grant' }] },
    modelScopes: [{ id: 'synthetic-scope', name: 'Synthetic catalog', groupIds: [group.id],
      items: models.map(model => ({ sourceId: 'fish', model })) }],
    modelGroupPolicies: [{ groupId: group.id, enabled: true, priority: 1, period: 'monthly', timeZone: 'UTC',
      quotaTokens: null, quotaImages: null, quotaVideoSeconds: null, quotaAudioRequests: null, quotaToolRequests: null }],
    syntheticPadding: '',
  }
  const goalBytes = 7 * 1024 * 1024
  const baseBytes = Buffer.byteLength(JSON.stringify(root))
  assert(baseBytes <= goalBytes, `Fixture unexpectedly exceeds target: ${baseBytes}`)
  root.syntheticPadding = 'x'.repeat(goalBytes - baseBytes)
  assert.equal(Buffer.byteLength(JSON.stringify(root)), goalBytes)
  const paddingBytes = root.syntheticPadding.length
  state.update(value => Object.assign(value, root))

  let metrics = null, lastResolved = null
  const measuredCenter = { ...center, resolve(...args) {
    const started = performance.now()
    try { return lastResolved = center.resolve(...args) }
    finally { if (metrics) { metrics.centralResolves++; metrics.centralMs += performance.now() - started } }
  } }
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  const adapter = createModelCredentialAdapter({ getCredentials: () => measuredCenter, read: () => state.read(),
    update: fn => state.update(fn), fail, isActiveUser: () => true, sanitizeKey: value => value })
  adapter.initialize()

  const timed = (kind, operation) => {
    const started = performance.now()
    try { return operation() }
    finally { if (metrics) { metrics[kind + 'Count']++; metrics[kind + 'Ms'] += performance.now() - started } }
  }
  const fingerprint = item => JSON.stringify([item.id, item.type, item.issuer, item.subjectId, item.resourceId,
    item.generation, item.expiresAt, [...item.permissions].sort(), item.subject?.id, item.subject?.kind,
    [...(item.subject?.permissions ?? [])].sort(), [...(item.subject?.groupIds ?? [])].sort()])
  const buildPolicy = (currentRoot, key) => timed('policy', () => resolveModelEntitlements({
    root: currentRoot, key, subject: key.credentialSubject,
  }))
  const validate = (currentRoot, key, policy) => {
    const source = currentRoot.upstreams.find(item => item.id === 'fish')
    const allowed = () => modelEntitlementAllows(policy, key, { sourceId: 'fish', model: target })
    const connection = currentRoot.fishMcpAuth?.connections?.find(item => item.id === source?.fishMcpConnectionId)
    if (!source || !allowed() || !allowed() || !source.enabled || !source.models.includes(target) ||
      !source.capabilities.includes('audio') || !source.fishAsrModels?.some(item => item.id === target && item.upstream === 'synthetic-asr') ||
      connection?.grantId !== 'synthetic-grant' || source.fishWorkspaceId !== 'synthetic-workspace') fail(403, 'model_forbidden')
  }

  // Prototype: one shared immutable revision snapshot, and either the current
  // patch's one-entry eviction rule or a bounded per-credential policy map.
  // Each snapshot is detached as in the patch. Every check still resolves.
  // Recheck the revision after resolution/policy to reject concurrent writes.
  function makeAuthorizer(mode, stateApi = state, now = () => performance.now()) {
    if (mode === 'candidate' || mode === 'candidate-ttl') {
      let auth, verifiedAt = -Infinity, entries = [], policyCache = new WeakMap()
      const invalidate = () => { entries = []; policyCache = new WeakMap() }
      const pluginState = {
        revision: () => timed('revision', () => stateApi.revision()),
        readWithRevision: () => {
          const result = timed('snapshot', () => stateApi.readWithRevision())
          verifiedAt = now()
          return result
        },
      }
      const construct = () => createModelAuthorizationSnapshot({ pluginState, initialize: () => {},
        read: () => timed('read', () => stateApi.read()), normalize: ensureGatewayState, fail, onInvalidate: invalidate, now })
      return credential => {
        const started = performance.now()
        try {
          if (!auth || mode === 'candidate-ttl' && now() - verifiedAt >= 1000) {
            invalidate()
            auth = construct()
          }
          auth(currentRoot => {
            const key = adapter.requireKey(currentRoot, credential.token)
            const subject = key.credentialSubject
            const signature = subject === null ? 'ownerless' : JSON.stringify([subject.id, subject.kind,
              subject.disabled === true, subject.active === false, subject.groupIds, subject.permissions])
            const index = entries.findIndex(entry => entry.root === currentRoot && entry.key === key)
            const previous = index < 0 ? null : entries.splice(index, 1)[0]
            if (previous?.signature !== signature) policyCache.delete(key)
            entries.push({ root: currentRoot, key, signature })
            if (entries.length > 4) policyCache.delete(entries.shift().key)
            let policy = policyCache.get(key)
            if (!policy) { policy = buildPolicy(currentRoot, key); policyCache.set(key, policy) }
            validate(currentRoot, key, policy)
          })
        } finally {
          if (metrics) { metrics.guards++; metrics.guardDurations.push(performance.now() - started) }
        }
      }
    }
    let snapshot = null
    let policies = new Map()
    return credential => {
      const started = performance.now()
      try {
        if (mode === 'current') {
          const currentRoot = timed('read', () => stateApi.read())
          const key = adapter.requireKey(currentRoot, credential.token)
          validate(currentRoot, key, buildPolicy(currentRoot, key))
          return
        }
        for (let retry = 0; retry < 3; retry++) {
          const version = timed('revision', () => stateApi.revision())
          if (!snapshot || snapshot.revision !== version) {
            snapshot = timed('snapshot', () => {
              const current = stateApi.readWithRevision()
              return { ...current, state: structuredClone(current.state) }
            })
            policies = new Map()
          }
          const key = adapter.requireKey(snapshot.state, credential.token)
          const binding = fingerprint(lastResolved)
          let policy = (mode === 'snapshot-policy' || mode === 'snapshot-single') && policies.get(key.id)?.binding === binding
            ? policies.get(key.id).policy : null
          if (!policy) {
            policy = buildPolicy(snapshot.state, key)
            if (mode === 'snapshot-single') {
              policies.clear()
              policies.set(key.id, { binding, policy })
            } else if (mode === 'snapshot-policy') {
              if (policies.size >= 64 && !policies.has(key.id)) policies.delete(policies.keys().next().value)
              policies.set(key.id, { binding, policy })
            }
          }
          validate(snapshot.state, key, policy)
          if (timed('revision', () => stateApi.revision()) === snapshot.revision) return
          snapshot = null
          policies.clear()
        }
        fail(503, 'model_state_changing')
      } finally {
        if (metrics) { metrics.guards++; metrics.guardDurations.push(performance.now() - started) }
      }
    }
  }

  // Regression checks are bounded and act only on temporary databases.
  for (const safetyMode of ['snapshot-policy', 'candidate', 'candidate-ttl']) {
    const safety = makeAuthorizer(safetyMode)
    safety(credentials[0])
    const beforeGroupChange = state.revision()
    await identity.updateSubject(admin, { id: users[0].id, groupIds: [] })
    assert.equal(state.revision(), beforeGroupChange)
    assert.throws(() => safety(credentials[0]), /model_forbidden/)
    await identity.updateSubject(admin, { id: users[0].id, groupIds: [group.id] })
    safety(credentials[0])
    state.update(value => { value.modelScopes[0].items = value.modelScopes[0].items.filter(item => item.model !== target) })
    assert.throws(() => safety(credentials[0]), /model_forbidden/)
    state.update(value => { value.modelScopes[0].items.push({ sourceId: 'fish', model: target }) })
    safety(credentials[0])
    center.setDisabled('model-api', credentials[0].id, true)
    assert.throws(() => safety(credentials[0]), /invalid_api_key/)
    center.setDisabled('model-api', credentials[0].id, false)
    safety(credentials[0])
    let revisionUnavailable = false
    const throwingState = { read: () => state.read(), readWithRevision: () => state.readWithRevision(),
      revision: () => { if (revisionUnavailable) throw new Error('revision unavailable'); return state.revision() } }
    const unavailable = makeAuthorizer(safetyMode, throwingState)
    unavailable(credentials[0])
    revisionUnavailable = true
    assert.throws(() => unavailable(credentials[0]), safetyMode === 'snapshot-policy' ? /revision unavailable/ : /authorization_state_unavailable/)
  }

  // Simulate silent bad ciphertext with an unchanged revision in the
  // synthetic database. Detection occurs on the first check after the TTL.
  let clock = 10_000
  const ttlSafety = makeAuthorizer('candidate', state, () => clock)
  ttlSafety(credentials[0])
  const stableRevision = state.revision()
  const db = new DatabaseSync(join(temp, 'host', 'plugin-state', 'state.sqlite'))
  const original = Buffer.from(db.prepare('SELECT value FROM plugin_state WHERE id = ?').get('model-services').value)
  try {
    const corrupt = Buffer.from(original)
    corrupt[Math.floor(corrupt.length / 2)] ^= 1
    db.prepare('UPDATE plugin_state SET value = ? WHERE id = ?').run(corrupt, 'model-services')
    assert.equal(state.revision(), stableRevision)
    clock += 999
    ttlSafety(credentials[0])
    clock += 2
    assert.throws(() => ttlSafety(credentials[0]), /authorization_state_unavailable/)
  } finally {
    db.prepare('UPDATE plugin_state SET value = ? WHERE id = ?').run(original, 'model-services')
    db.close()
  }
  ttlSafety(credentials[0])

  const byteCount = streamMiB * 1024 * 1024
  const body = Buffer.alloc(byteCount, 0x5a)
  function fakeRequest(_url, _options, callback) {
    const request = new EventEmitter()
    let timer = null, destroyed = false
    request.write = chunk => {
      metrics.chunks++
      metrics.bytes += chunk.length
      timer = setTimeout(() => { timer = null; if (!destroyed) request.emit('drain') }, delayMs)
      return false
    }
    request.end = () => {
      const response = new EventEmitter()
      response.statusCode = 200
      response.resume = () => {}
      callback(response)
      queueMicrotask(() => response.emit('end'))
    }
    request.destroy = () => { destroyed = true; if (timer) clearTimeout(timer) }
    return request
  }
  const upload = (url, bytes, type, options) => uploadFishInput(url, bytes, type, {
    ...options, socketPath: '', resolve: async () => [{ address: '8.8.8.8', family: 4 }], request: fakeRequest,
  })
  const percentile = (array, p) => {
    const sorted = [...array].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]
  }
  const round = async (mode, subjects, warmup = false) => {
    metrics = { guards: 0, guardDurations: [], centralResolves: 0, centralMs: 0,
      readCount: 0, readMs: 0, snapshotCount: 0, snapshotMs: 0, revisionCount: 0, revisionMs: 0,
      policyCount: 0, policyMs: 0, chunks: 0, bytes: 0 }
    const authorize = makeAuthorizer(mode)
    const loop = monitorEventLoopDelay({ resolution: 10 })
    loop.enable()
    await sleep(30)
    const utilizationStart = performance.eventLoopUtilization()
    const start = performance.now()
    await Promise.all(Array.from({ length: streams }, (_, i) => uploadAuthorizedFishInput(upload,
      'https://synthetic.r2.cloudflarestorage.com/upload', body, 'application/octet-stream',
      { authorize: () => authorize(credentials[subjects === 'same-key' ? 0 : i]) })))
    const elapsedMs = performance.now() - start
    const utilization = performance.eventLoopUtilization(utilizationStart)
    await sleep(20)
    loop.disable()
    const result = { mode, subjects, warmup, elapsedMs, mibPerSecond: metrics.bytes / 1048576 / (elapsedMs / 1000),
      guardP50Ms: percentile(metrics.guardDurations, .5), guardP95Ms: percentile(metrics.guardDurations, .95),
      guardMaxMs: Math.max(...metrics.guardDurations), eventLoopP95Ms: loop.percentile(95) / 1e6,
      eventLoopMaxMs: loop.max / 1e6, eventLoopUtilization: utilization.utilization,
      ...Object.fromEntries(Object.entries(metrics).filter(([key]) => key !== 'guardDurations')) }
    assert.equal(result.bytes, byteCount * streams)
    assert.equal(result.chunks, streamMiB * 16 * streams)
    assert.equal(result.centralResolves, result.guards)
    if (mode === 'snapshot-policy' || mode === 'candidate' && result.snapshotCount === 1 && streams <= 4)
      assert.equal(result.policyCount, subjects === 'same-key' ? 1 : streams)
    if (mode === 'candidate-ttl') assert(result.policyCount >= (subjects === 'same-key' ? 1 : streams))
    if (mode === 'snapshot-single' && subjects === 'same-key') assert.equal(result.policyCount, 1)
    if (mode === 'snapshot-single' && subjects === 'different-keys' && streams > 1) assert(result.policyCount > streams)
    metrics = null
    return result
  }

  // Warm all paths once, then report each raw run: no hidden averaging.
  for (const mode of modes) await round(mode, 'same-key', true)
  const runs = []
  for (const subjects of ['same-key', 'different-keys']) {
    for (let i = 0; i < rounds; i++) {
      // Rotate order across rounds to reduce order/thermal bias.
      const roundModes = [...modes]
      roundModes.push(...roundModes.splice(0, i % roundModes.length))
      for (const mode of roundModes) runs.push({ iteration: i + 1, ...await round(mode, subjects) })
    }
  }
  const summary = []
  for (const subjects of ['same-key', 'different-keys']) for (const mode of modes) {
    const selected = runs.filter(item => item.subjects === subjects && item.mode === mode)
    const median = key => percentile(selected.map(item => item[key]), .5)
    summary.push({ subjects, mode, elapsedMs: median('elapsedMs'), mibPerSecond: median('mibPerSecond'),
      guardP50Ms: median('guardP50Ms'), guardP95Ms: median('guardP95Ms'), eventLoopP95Ms: median('eventLoopP95Ms'),
      eventLoopMaxMs: Math.max(...selected.map(item => item.eventLoopMaxMs)), eventLoopUtilization: median('eventLoopUtilization'),
      guards: median('guards'), centralResolves: median('centralResolves'), readCount: median('readCount'),
      snapshotCount: median('snapshotCount'), revisionCount: median('revisionCount'), policyCount: median('policyCount'),
      readMs: median('readMs'), snapshotMs: median('snapshotMs'), revisionMs: median('revisionMs'),
      policyMs: median('policyMs'), centralMs: median('centralMs') })
  }
  console.log(JSON.stringify({ fixture: { node: process.version, arch: arch(), cpu: cpus()[0]?.model, rootJsonBytes: goalBytes,
    paddingBytes, modelCount, recordCount, streams, streamMiB, fakeDrainDelayMs: delayMs, rounds, sourceDigests },
    safety: { groupChangeWithoutModelRevision: 'passed', changedModelScope: 'passed', disabledCentralCredential: 'passed',
      unavailableRevisionFailsClosed: 'passed', eachGuardCallsCentralResolve: 'passed',
      differentCredentialsRemainCached: 'passed', silentCorruptionDetectedOnFirstCheckAfterTtl: 'passed' }, summary, runs }, null, 2))
} finally {
  try { identity?.close() } finally { host?.close(); await rm(temp, { recursive: true, force: true }) }
}
