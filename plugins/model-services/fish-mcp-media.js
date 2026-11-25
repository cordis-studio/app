import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { openFishClient } from './fish-mcp-jobs.js'
import { uploadAuthorizedFishInput, uploadFishInput } from './fish-mcp-upload.js'
import { openFishMedia } from './fish-mcp-download.js'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const digest = value => createHash('sha256').update(value).digest('hex')
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : object(value) ?
  '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value)
const maxInput = 20 * 1024 * 1024
const allowedRoles = new Set(['ref', 'startFrame', 'endFrame', 'videoRef', 'sourceVideo', 'audioRef', 'sourceAudio'])
const formats = new Map([['image/jpeg','jpg'], ['image/png','png'], ['image/webp','webp'], ['video/mp4','mp4'],
  ['video/quicktime','mov'], ['video/webm','webm'], ['video/x-matroska','mkv'], ['audio/mpeg','mp3'], ['audio/wav','wav'],
  ['audio/x-wav','wav'], ['audio/mp4','m4a'], ['audio/x-m4a','m4a'], ['audio/aac','aac'], ['audio/ogg','ogg'], ['audio/flac','flac']])
function payload(result) {
  if (!object(result) || result.isError) throw new Error('invalid_fish_result')
  let value = result.structuredContent
  if (!object(value)) {
    const parts = (result.content ?? []).filter(item => item?.type === 'text' && typeof item.text === 'string')
    if (parts.length !== 1 || parts[0].text.length > 4 * 1024 * 1024) throw new Error('invalid_fish_result')
    value = JSON.parse(parts[0].text)
  }
  if (!object(value) || Buffer.byteLength(JSON.stringify(value)) > 4 * 1024 * 1024) throw new Error('invalid_fish_result')
  return value
}
function validInput(input, fail) {
  if (!object(input) || Object.keys(input).some(key => !['model','operation','prompt','parameters','count','inputs'].includes(key)) ||
      typeof input.model !== 'string' || !input.model || input.model.length > 512 || typeof input.operation !== 'string' || !idPattern.test(input.operation) ||
      input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 32000) ||
      input.parameters !== undefined && (!object(input.parameters) || Buffer.byteLength(JSON.stringify(input.parameters)) > 65536) ||
      input.count !== undefined && (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > 8) ||
      input.inputs !== undefined && (!Array.isArray(input.inputs) || input.inputs.length > 14 || input.inputs.some(item => !object(item) ||
        Object.keys(item).some(key => !['role','id'].includes(key)) || !allowedRoles.has(item.role) || typeof item.id !== 'string' ||
        !/^cmi_[a-f0-9-]{36}$/.test(item.id)))) fail(400, 'invalid_request')
  return { model: input.model, operation: input.operation, ...(input.prompt !== undefined && { prompt: input.prompt }),
    parameters: input.parameters ?? {}, ...(input.count !== undefined && { count: input.count }), inputs: input.inputs ?? [] }
}
function videoDuration(value) {
  if (Number.isSafeInteger(value) && value > 0 && value <= 3600) return value
  if (typeof value === 'string' && /^\d{1,4}s?$/.test(value)) { const result = Number.parseInt(value); if (result > 0 && result <= 3600) return result }
  return null
}
function generationIds(value) {
  const raw = typeof value.generation_id === 'string' ? [value.generation_id] : Array.isArray(value.generation_ids) ? value.generation_ids :
    Array.isArray(value.generations) ? value.generations.map(item => item?.generation_id) : []
  if (!raw.length || raw.length > 8 || raw.some(id => !idPattern.test(id)) || new Set(raw).size !== raw.length) throw new Error('invalid_generation')
  return raw
}
function safeStatus(value) {
  return ['queued','pending','running','succeeded','success','completed','failed','cancelled'].includes(value) ? value : 'running'
}
function outputItems(value) {
  const candidates = Array.isArray(value.results) ? value.results : Array.isArray(value.outputs) ? value.outputs :
    Array.isArray(value.media) ? value.media : object(value.media) ? [value.media] :
      Array.isArray(value.media_urls) ? value.media_urls.map(url => ({ url })) : value.url || value.file_url ? [value] : []
  return candidates.slice(0, 16).flatMap(item => {
    const media = object(item?.media) ? item.media : item
    const url = media?.url ?? media?.download_url ?? media?.file_url ?? media?.media_url ?? media?.output_url
    if (typeof url !== 'string' || url.length > 8192) return []
    try { const parsed = new URL(url); if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return [] } catch { return [] }
    return [{ url, ...(typeof media.mime_type === 'string' && { mime_type: media.mime_type }) }]
  })
}

export function registerFishMcpMedia(ctx, h) {
  const { route } = ctx
  const { read, update, send, fail, errorPayload, publicError, requireKey, modelAllowed, sourceAllowed, sourceSupports,
    reserveRequest, resolveModel, routingKey, isActiveUser, fishMcpAuth, active, settleMedia, ledger, asUnknown, fetcher } = h
  const authorize = h.authorize ?? (check => {
    const root = read()
    check(root, token => requireKey(root, token, isActiveUser))
  })
  const open = h.openFishClient ?? openFishClient, upload = h.uploadFishInput ?? uploadFishInput
  const running = new Set(); let activeUploads = 0
  function sourceFor(root, key, model, kind) {
    if (!modelAllowed(root, key, model)) fail(403, 'model_forbidden')
    const resolved = resolveModel(root, model)
    const source = root.upstreams.find(item => item.provider === 'fish-mcp' && (!resolved.routingKey || routingKey(item) === resolved.routingKey) &&
      sourceAllowed(root, key, item, model) && sourceSupports(item, resolved.model, kind === 'image' ? 'images' : 'videos') &&
      item.fishMediaModels?.some(row => row.id === resolved.model && row.kind === kind))
    if (!source) fail(404, 'model_not_found')
    const connection = root.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)
    if (!connection?.grantId || connection.status !== 'ready' || !source.fishWorkspaceId) fail(409, 'oauth_reauthorization_required')
    return { source, connection, model: resolved.model }
  }
  function selectedAccess(root, key, sourceId, model, kind, grantId, workspaceId) {
    const selected = sourceFor(root, key, model, kind)
    if (selected.source.id !== sourceId || selected.connection.grantId !== grantId ||
        workspaceId !== undefined && selected.source.fishWorkspaceId !== workspaceId) fail(409, 'upstream_changed')
    return selected
  }
  function recheck(token, sourceId, model, kind, grantId, workspaceId) {
    const root = read(), key = requireKey(root, token, isActiveUser)
    const selected = selectedAccess(root, key, sourceId, model, kind, grantId, workspaceId)
    return { root, key, ...selected }
  }
  function verifyAccess(token, sourceId, model, kind, grantId, workspaceId) {
    authorize((root, keyFor) => { selectedAccess(root, keyFor(token), sourceId, model, kind, grantId, workspaceId) })
  }
  async function clientFor(source, signal) {
    const token = await fishMcpAuth.token(source.fishMcpConnectionId, signal)
    return open(token, fetcher, signal)
  }
  function resolveInputs(root, key, source, connection, rows) {
    return rows.map(item => {
      const file = (root.fishMediaUploads ?? []).find(value => value.id === item.id && value.sourceId === source.id &&
        value.grantId === connection.grantId && (value.workspaceId === undefined || value.workspaceId === source.fishWorkspaceId) &&
        (value.keyId === key.id || value.ownerId && value.ownerId === key.ownerId) &&
        Date.now() - value.createdAt < 7 * 24 * 60 * 60 * 1000)
      if (!file) fail(404, 'not_found')
      return { role: item.role, object_key: file.objectKey }
    })
  }
  function toolFor(kind, operation, estimate) {
    if (kind === 'video') return estimate ? 'estimate_video_generation' : 'generate_video'
    return operation === 't2i' ? estimate ? 'estimate_image_generation' : 'generate_image' :
      estimate ? 'estimate_image_edit' : 'generate_image_edit'
  }
  function argumentsFor(spec, source, actual, inputs) {
    return { workspace_id: source.fishWorkspaceId, model_id: actual, parameters: spec.parameters,
      ...(spec.prompt !== undefined && { prompt: spec.prompt }), ...(spec.count !== undefined && { count: spec.count }),
      ...(inputs.length && { inputs }), ...(source.fishMediaModels.find(item => item.id === actual)?.kind === 'video' && { operation: spec.operation }) }
  }
  function ownJob(root, token, id, authorizedKey) {
    const key = authorizedKey ?? requireKey(root, token, isActiveUser)
    const job = root.jobs.find(item => item.id === id && item.kind === 'fish_mcp_media')
    if (!job || !(job.keyId === key.id || job.ownerId && job.ownerId === key.ownerId)) fail(404, 'not_found')
    const selected = sourceFor(root, key, job.model, job.mediaKind)
    if (selected.source.id !== job.sourceId || selected.connection.grantId !== job.grantId ||
        job.workspaceId !== undefined && selected.source.fishWorkspaceId !== job.workspaceId) fail(404, 'not_found')
    return { job, key, ...selected }
  }
  function view(job) {
    return { id: job.id, object: 'fish.media.task', model: job.model, media_type: job.mediaKind,
      status: job.status, created_at: job.createdAt, outputs: job.status === 'completed' ? (job.outputs ?? []).map((item, index) => ({ index,
        ...(item.mime_type && { content_type: item.mime_type }) })) : [],
      ...(Number.isSafeInteger(job.credits) && { credits: job.credits }) }
  }
  function release(id) {
    update(root => {
      const job = root.jobs.find(item => item.id === id), row = job && root.records.find(item => item.id === job.recordId)
      if (!job || !row || row.status !== 'pending' || job.status !== 'starting') return
      const account = row.ownerId && root.accounts.find(item => item.userId === row.ownerId)
      if (account && row.accountPeriod) {
        const totals = ledger(account, row.accountPeriod)
        totals.reservedImages = Math.max(0, totals.reservedImages - (row.reservedImages ?? 0))
        totals.reservedVideoSeconds = Math.max(0, totals.reservedVideoSeconds - (row.reservedVideoSeconds ?? 0))
      }
      row.reservedImages = 0; row.reservedVideoSeconds = 0; row.status = 'failed'; job.status = 'failed'
    })
  }
  route('v1/fish-mcp/models', { public: true, bearer: true }, request => {
    try {
      const root = read(), key = requireKey(root, request.bearerToken, isActiveUser), rows = []
      for (const source of root.upstreams.filter(item => item.provider === 'fish-mcp')) {
        for (const item of source.fishMediaModels ?? []) {
          const name = `cordiss:${routingKey(source)}:${item.id}`
          if (sourceSupports(source, item.id, item.kind === 'image' ? 'images' : 'videos') && modelAllowed(root, key, name) && sourceAllowed(root, key, source, name))
            rows.push({ id: name, object: 'model', media_type: item.kind, operations: item.capabilities })
        }
        for (const item of source.fishAsrModels ?? []) {
          const name = `cordiss:${routingKey(source)}:${item.id}`
          if (sourceSupports(source, item.id, 'audio') && modelAllowed(root, key, name) && sourceAllowed(root, key, source, name))
            rows.push({ id: name, object: 'model', media_type: 'transcription' })
        }
      }
      return { object: 'list', data: rows }
    } catch (error) { return publicError(error) }
  })
  route('v1/fish-mcp/media/model-info', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: 65536 },
    async (request, { input, signal }) => {
      let client
      try {
        if (!object(input) || Object.keys(input).some(key => !['model','media_type'].includes(key)) ||
            typeof input.model !== 'string' || input.model.length > 512 || !['image','video'].includes(input.media_type)) fail(400, 'invalid_request')
        const root = read(), key = requireKey(root, request.bearerToken, isActiveUser), selected = sourceFor(root, key, input.model, input.media_type)
        const workspaceId = selected.source.fishWorkspaceId, grantId = selected.connection.grantId
        const timeout = AbortSignal.any([active.signal, signal, AbortSignal.timeout(30000)].filter(Boolean))
        client = await clientFor(selected.source, timeout)
        recheck(request.bearerToken, selected.source.id, input.model, input.media_type, grantId, workspaceId)
        const result = payload(await client.callTool({ name: 'get_media_model', arguments: { model_id: selected.model } }, { signal: timeout, timeout: 20000 }))
        recheck(request.bearerToken, selected.source.id, input.model, input.media_type, grantId, workspaceId)
        if (result.model_id !== selected.model || !object(result.capabilities)) throw new Error('invalid_model')
        return { object: 'fish.media.model', model: input.model, media_type: input.media_type,
          ...(typeof result.description === 'string' && { description: result.description.slice(0, 4096) }),
          ...(typeof result.prompt === 'string' && { prompt: result.prompt }), capabilities: result.capabilities }
      } catch (error) { return publicError(error) }
      finally { await client?.close().catch(() => {}) }
    })
  route('v1/fish-mcp/uploads', { public: true, bearer: true, method: 'POST' }, async (request, { signal }) => {
    let client, acquired = false
    try {
      if (activeUploads >= 3) fail(503, 'request_capacity_exceeded')
      const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      const model = request.headers['x-model'], kind = request.headers['x-media-kind']
      if (!formats.has(type) || typeof model !== 'string' || model.length > 512 || !['image','video'].includes(kind)) fail(400, 'invalid_request')
      const size = Number(request.headers['content-length'])
      if (!Number.isSafeInteger(size) || size < 1 || size > maxInput) fail(413, 'request_too_large')
      const initial = read(), key = requireKey(initial, request.bearerToken, isActiveUser), selected = sourceFor(initial, key, model, kind)
      const workspaceId = selected.source.fishWorkspaceId, grantId = selected.connection.grantId
      activeUploads++; acquired = true
      const chunks = []; let total = 0
      for await (const chunk of request.body) { total += chunk.byteLength; if (total > size) fail(400, 'invalid_request'); chunks.push(chunk) }
      if (total !== size) fail(400, 'invalid_request')
      const timeout = AbortSignal.any([active.signal, signal, AbortSignal.timeout(180000)].filter(Boolean))
      const verifyUpload = () => verifyAccess(request.bearerToken, selected.source.id, model, kind, grantId, workspaceId)
      verifyUpload()
      client = await clientFor(selected.source, timeout)
      verifyUpload()
      const slot = payload(await client.callTool({ name: 'create_media_upload', arguments: { workspace_id: workspaceId,
        file_name: 'upload.' + formats.get(type), file_size: size, content_type: type } }, { signal: timeout, timeout: 15000 }))
      if (typeof slot.object_key !== 'string' || !slot.object_key || slot.object_key.length > 1024 || /[\p{Cc}\p{Cs}]/u.test(slot.object_key) ||
          slot.method !== 'PUT' || slot.headers?.['Content-Type'] !== type) throw new Error('invalid_upload')
      verifyUpload()
      await uploadAuthorizedFishInput(upload, slot.upload_url, Buffer.concat(chunks), type, { signal: timeout,
        authorize: verifyUpload })
      verifyUpload()
      const id = 'cmi_' + randomUUID()
      update(root => {
        const current = requireKey(root, request.bearerToken, isActiveUser), target = sourceFor(root, current, model, kind)
        if (target.source.id !== selected.source.id || target.connection.grantId !== grantId || target.source.fishWorkspaceId !== workspaceId) fail(409, 'upstream_changed')
        root.fishMediaUploads ??= []
        root.fishMediaUploads = root.fishMediaUploads.filter(item => Date.now() - item.createdAt < 7 * 24 * 60 * 60 * 1000)
        if (root.fishMediaUploads.length >= 1000) fail(503, 'request_capacity_exceeded')
        root.fishMediaUploads.push({ id, keyId: current.id, ownerId: current.ownerId ?? null, sourceId: target.source.id,
          grantId: target.connection.grantId, workspaceId, objectKey: slot.object_key, contentType: type, createdAt: Date.now() })
      })
      return send(201, { id, object: 'fish.media.input', content_type: type, size })
    } catch (error) { return publicError(error) }
    finally { if (acquired) activeUploads--; await client?.close().catch(() => {}) }
  })

  route('v1/fish-mcp/media/estimates', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: 256 * 1024 },
    async (request, { input, signal }) => {
      let client
      try {
        const spec = validInput(input, fail), root = read(), key = requireKey(root, request.bearerToken, isActiveUser)
        const resolved = resolveModel(root, spec.model), actual = resolved.model
        const candidates = root.upstreams.filter(source => !resolved.routingKey || routingKey(source) === resolved.routingKey)
          .flatMap(source => (source.fishMediaModels ?? []).filter(item => item.id === actual))
        const kind = candidates[0]?.kind
        if (!['image','video'].includes(kind)) fail(404, 'model_not_found')
        const selected = sourceFor(root, key, spec.model, kind), metadata = selected.source.fishMediaModels.find(item => item.id === selected.model)
        const workspaceId = selected.source.fishWorkspaceId, grantId = selected.connection.grantId
        if (!metadata.capabilities.includes(spec.operation) || kind === 'video' && spec.count !== undefined ||
            kind === 'image' && spec.operation !== 't2i' && spec.count !== undefined || spec.operation === 't2i' && spec.inputs.length) fail(400, 'unsupported_parameter')
        resolveInputs(root, key, selected.source, selected.connection, spec.inputs)
        const timeout = AbortSignal.any([active.signal, signal, AbortSignal.timeout(30000)].filter(Boolean))
        client = await clientFor(selected.source, timeout)
        const current = recheck(request.bearerToken, selected.source.id, spec.model, kind, grantId, workspaceId)
        if (!current.source.fishMediaModels.find(item => item.id === current.model)?.capabilities?.includes(spec.operation)) fail(400, 'unsupported_parameter')
        const inputs = resolveInputs(current.root, current.key, current.source, current.connection, spec.inputs)
        const args = argumentsFor(spec, current.source, current.model, inputs)
        const estimated = payload(await client.callTool({ name: toolFor(kind, spec.operation, true), arguments: args }, { signal: timeout, timeout: 20000 }))
        recheck(request.bearerToken, selected.source.id, spec.model, kind, grantId, workspaceId)
        if (!Number.isSafeInteger(estimated.credits) || estimated.credits < 1 || typeof estimated.pricing_version !== 'string' ||
            !estimated.pricing_version || estimated.pricing_version.length > 160 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(estimated.pricing_version) || typeof estimated.can_generate !== 'boolean' ||
            estimated.summary?.model_id !== selected.model || estimated.summary?.workspace_id !== workspaceId) throw new Error('invalid_estimate')
        const duration = kind === 'video' ? videoDuration(estimated.summary?.parameters?.duration ?? spec.parameters.duration) : 0
        if (kind === 'video' && duration === null) fail(400, 'unsupported_parameter')
        if (!estimated.can_generate) return { object: 'fish.media.estimate', model: spec.model, operation: spec.operation,
          credits: estimated.credits, can_generate: false }
        const quote = randomBytes(32).toString('base64url'), now = Date.now(), specHash = digest(canonical(spec))
        update(state => {
          const current = requireKey(state, request.bearerToken, isActiveUser), target = sourceFor(state, current, spec.model, kind)
          if (target.source.id !== selected.source.id || target.connection.grantId !== grantId || target.source.fishWorkspaceId !== workspaceId) fail(409, 'upstream_changed')
          resolveInputs(state, current, target.source, target.connection, spec.inputs)
          state.fishMediaQuotes ??= []
          state.fishMediaQuotes = state.fishMediaQuotes.filter(item => item.expiresAt > now)
          if (state.fishMediaQuotes.length >= 1000) fail(503, 'request_capacity_exceeded')
          state.fishMediaQuotes.push({ hash: digest(quote), keyId: current.id, sourceId: target.source.id, grantId: target.connection.grantId,
            workspaceId, model: spec.model, kind, specHash, credits: estimated.credits, pricingVersion: estimated.pricing_version,
            images: kind === 'image' ? spec.count ?? 1 : 0, videoSeconds: duration, expiresAt: now + 10 * 60 * 1000 })
        })
        return { object: 'fish.media.estimate', quote_id: quote, model: spec.model, operation: spec.operation,
          credits: estimated.credits, can_generate: estimated.can_generate, expires_at: new Date(now + 10 * 60 * 1000).toISOString() }
      } catch (error) { return publicError(error) }
      finally { await client?.close().catch(() => {}) }
    })

  async function submit(job, token, spec, price) {
    let client, submitted = false
    running.add(job.id)
    try {
      const timeout = AbortSignal.any([active.signal, AbortSignal.timeout(120000)])
      const checked = recheck(token, job.sourceId, job.model, job.mediaKind, job.grantId, job.workspaceId)
      resolveInputs(checked.root, checked.key, checked.source, checked.connection, spec.inputs)
      client = await clientFor(checked.source, timeout)
      const sendContext = update(root => {
        const owned = ownJob(root, token, job.id), current = owned.job
        if (current.status !== 'starting') fail(409, 'task_changed')
        const inputs = resolveInputs(root, owned.key, owned.source, owned.connection, spec.inputs)
        current.status = 'submitting'
        return { source: { ...owned.source }, model: owned.model, inputs }
      })
      submitted = true
      const upstream = payload(await client.callTool({ name: toolFor(job.mediaKind, spec.operation, false), arguments: {
        ...argumentsFor(spec, sendContext.source, sendContext.model, sendContext.inputs), expected_credits: price.credits,
        pricing_version: price.pricingVersion, idempotency_key: job.upstreamIdempotency,
      } }, { signal: timeout, timeout: 90000 }))
      const ids = generationIds(upstream)
      update(root => {
        const current = ownJob(root, token, job.id).job, row = root.records.find(item => item.id === current.recordId)
        if (current.status !== 'submitting' || !row) fail(409, 'task_changed')
        current.upstreamIds = ids; current.status = 'running'; current.lastPolledAt = 0
        if (row.status === 'pending' || row.status === 'unknown') { settleMedia(root, row); row.status = 'completed' }
      })
    } catch {
      try { if (submitted) update(root => {
        const current = root.jobs.find(item => item.id === job.id)
        if (current?.status === 'submitting') { current.status = 'outcome_uncertain'; asUnknown(root, current.recordId) }
      }); else release(job.id) } catch { /* keep reservation for reconciliation */ }
    } finally { running.delete(job.id); await client?.close().catch(() => {}) }
  }

  route('v1/fish-mcp/media/tasks', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: 256 * 1024 },
    async (request, { input }) => {
      try {
        if (!object(input) || typeof input.quote_id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.quote_id) ||
            typeof input.idempotency_key !== 'string' || !/^[A-Za-z0-9._~-]{16,128}$/.test(input.idempotency_key)) fail(400, 'invalid_request')
        const { quote_id: quoteId, idempotency_key: idempotency, ...raw } = input, spec = validInput(raw, fail)
        const specHash = digest(canonical(spec)), identity = digest(request.bearerToken + '\0' + idempotency)
        let price
        const { job, created } = update(root => {
          const key = requireKey(root, request.bearerToken, isActiveUser)
          const stableIdentity = digest(key.id + '\0' + idempotency)
          const existing = root.jobs.find(item => item.kind === 'fish_mcp_media' && item.keyId === key.id &&
            (item.idempotencyHash === identity || item.upstreamIdempotency === stableIdentity))
          if (existing) {
            if (existing.specHash !== specHash) fail(409, 'idempotency_conflict')
            return { job: ownJob(root, request.bearerToken, existing.id).job, created: false }
          }
          // An old unindexed task cannot be compared across credential rotation.
          // Preserve its reservation until it can be checked instead of resubmitting.
          if (root.jobs.some(item => item.kind === 'fish_mcp_media' && item.keyId === key.id &&
              !/^[a-f0-9]{64}$/.test(item.upstreamIdempotency ?? ''))) {
            fail(409, 'idempotency_unconfirmed')
          }
          const quote = root.fishMediaQuotes?.find(item => item.hash === digest(quoteId) && item.keyId === key.id &&
            item.specHash === specHash && item.model === spec.model && item.expiresAt > Date.now())
          if (!quote) fail(409, 'invalid_quote')
          const selected = sourceFor(root, key, spec.model, quote.kind)
          if (selected.source.id !== quote.sourceId || selected.connection.grantId !== quote.grantId ||
              quote.workspaceId !== undefined && selected.source.fishWorkspaceId !== quote.workspaceId) fail(409, 'upstream_changed')
          resolveInputs(root, key, selected.source, selected.connection, spec.inputs)
          const reservation = reserveRequest(root, request.bearerToken, { model: spec.model,
            capability: quote.kind === 'image' ? 'images' : 'videos', operation: 'fish-mcp-media',
            images: quote.images, videoSeconds: quote.videoSeconds, sourceFilter: source => source.id === quote.sourceId }, isActiveUser)
          const row = root.records.find(item => item.id === reservation.recordId); row.jobReserved = false
          const job = { id: 'cgm_' + randomUUID(), kind: 'fish_mcp_media', model: spec.model, mediaKind: quote.kind,
            sourceId: reservation.source.id, grantId: quote.grantId, workspaceId: selected.source.fishWorkspaceId,
            keyId: key.id, ownerId: key.ownerId ?? null,
            recordId: reservation.recordId, specHash, idempotencyHash: identity,
            upstreamIdempotency: stableIdentity, status: 'starting', outputs: [], credits: quote.credits,
            createdAt: new Date().toISOString() }
          root.jobs.push(job); price = { credits: quote.credits, pricingVersion: quote.pricingVersion }
          return { job, created: true }
        })
        if (created) void submit(job, request.bearerToken, spec, price)
        return send(created ? 202 : 200, view(job))
      } catch (error) { return publicError(error) }
    })

  route('v1/fish-mcp/media/tasks/:id', { public: true, bearer: true }, async (request, { params, signal }) => {
    let client
    try {
      let current = ownJob(read(), request.bearerToken, params.id), job = current.job
      if (['starting','submitting'].includes(job.status) && !running.has(job.id)) {
        if (job.status === 'starting') release(job.id)
        else update(root => { const item = root.jobs.find(row => row.id === job.id); if (item?.status === 'submitting') { item.status = 'outcome_uncertain'; asUnknown(root, item.recordId) } })
        current = ownJob(read(), request.bearerToken, params.id); job = current.job
      }
      if (['running','result_unavailable'].includes(job.status) && job.upstreamIds?.length && Date.now() - (job.lastPolledAt ?? 0) >= (job.mediaKind === 'video' ? 60000 : 20000)) {
        update(root => { const item = ownJob(root, request.bearerToken, params.id).job; item.lastPolledAt = Date.now() })
        const timeout = AbortSignal.any([active.signal, signal, AbortSignal.timeout(30000)].filter(Boolean))
        client = await clientFor(current.source, timeout)
        // Opening the client can outlive the caller's group or credential.
        ownJob(read(), request.bearerToken, params.id)
        const result = payload(await client.callTool({ name: 'get_generation_status', arguments: job.upstreamIds.length === 1 ?
          { generation_id: job.upstreamIds[0] } : { generation_ids: job.upstreamIds } }, { signal: timeout, timeout: 20000 }))
        // Do not request provider outputs after access was revoked while
        // waiting for the status response.
        ownJob(read(), request.bearerToken, params.id)
        const entries = Array.isArray(result.generations) ? result.generations : [result]
        const statuses = entries.map(item => safeStatus(item?.status))
        const complete = statuses.length === job.upstreamIds.length && statuses.every(value => ['succeeded','success','completed','failed','cancelled'].includes(value))
        let outputs = entries.flatMap(outputItems)
        if (complete && !statuses.some(value => value === 'failed' || value === 'cancelled') && !outputs.length) {
          const results = await Promise.all(job.upstreamIds.map(id => client.callTool({ name: 'get_generation_result', arguments: { generation_id: id } },
            { signal: timeout, timeout: 20000 })))
          outputs = results.flatMap(result => outputItems(payload(result)))
        }
        update(root => {
          const item = ownJob(root, request.bearerToken, params.id).job
          if (!['running','result_unavailable'].includes(item.status)) return
          if (complete) {
            item.status = statuses.some(value => value === 'failed' || value === 'cancelled') ? 'failed' : outputs.length ? 'completed' : 'result_unavailable'
            item.outputs = outputs
          }
        })
        job = ownJob(read(), request.bearerToken, params.id).job
      }
      return view(job)
    } catch (error) { return publicError(error) }
    finally { await client?.close().catch(() => {}) }
  })
  route('v1/fish-mcp/media/tasks/:id/files/:index', { public: true, bearer: true }, async (request, { params, signal }) => {
    try {
      const { job } = ownJob(read(), request.bearerToken, params.id)
      if (job.status !== 'completed') fail(409, 'task_not_ready')
      if (!/^(0|[1-9][0-9]{0,2})$/.test(params.index) || !job.outputs?.[Number(params.index)]?.url) fail(404, 'not_found')
      const file = await (h.openFishMedia ?? openFishMedia)(job.outputs[Number(params.index)].url, {
        signal: AbortSignal.any([active.signal, signal].filter(Boolean)),
      })
      try { ownJob(read(), request.bearerToken, params.id) } catch (error) { file.stream.destroy(); throw error }
      const stream = Readable.from((async function * () {
        try {
          for await (const chunk of file.stream) {
            authorize((root, keyFor) => { ownJob(root, request.bearerToken, params.id, keyFor(request.bearerToken)) })
            yield chunk
          }
        } finally { if (!file.stream.destroyed) file.stream.destroy() }
      })(), { objectMode: false })
      return send(200, stream, { 'content-type': file.contentType, 'content-length': String(file.length) })
    } catch (error) { return publicError(error) }
  })
}
