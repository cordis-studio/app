import { createHash, randomUUID } from 'node:crypto'
import { pixaiLoraDependenciesAllowed, pixaiJobDependenciesAllowed, scopedPixaiJob } from './pixai-lora-policy.js'

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const statuses = new Set(['waiting', 'running', 'completed', 'failed', 'cancelled'])
const imageRatios = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '3:5', '5:3', '9:16', '16:9', '1:3', '3:1'])
const videoRatios = new Set(['adaptive', '1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'])
const imageFields = ['modelVersionId', 'prompt', 'negativePrompt', 'aspectRatio', 'size', 'width', 'height',
  'mode', 'batchSize', 'seed', 'loras', 'contextImages', 'promptHelper']
const frameFields = ['model', 'firstFrameMediaId', 'lastFrameMediaId', 'prompt', 'duration', 'mode', 'generateAudio', 'audioLanguage']
const referenceFields = ['model', 'referenceImageMediaIds', 'prompt', 'duration', 'ratio', 'mode', 'generateAudio', 'audioLanguage']
const referenceRules = {
  'tbkv1.0.1': { min: 5, max: 15, images: 6 }, 'tbkv1.0': { min: 5, max: 15, images: 6 },
  'v4.0': { min: 4, max: 15, images: 9 }, 'v4.0.1': { min: 4, max: 15, images: 9 },
  'v4.0.3': { min: 4, max: 30, images: 30 }, 'v3.3': { min: 3, max: 16, images: 7 },
}
export const pixaiReferenceVideoModels = Object.freeze(Object.keys(referenceRules))
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = value => typeof value === 'string' && idPattern.test(value)
const text = (value, max) => typeof value === 'string' && value.length <= max
const fingerprint = source => createHash('sha256').update(source.baseUrl).update('\0').update(source.credential ?? '').digest('hex')

function fields(input, names, fail) {
  if (!record(input)) fail(400, 'invalid_request')
  if (Object.keys(input).some(key => !names.includes(key))) fail(400, 'unsupported_parameter')
}
function ids(value, max, fail) {
  if (!Array.isArray(value) || value.length > max || value.some(item => !id(item)) || new Set(value).size !== value.length) {
    fail(400, 'invalid_request')
  }
  return value
}
function validateImage(input, fail) {
  fields(input, imageFields, fail)
  if (!id(input.modelVersionId) || !text(input.prompt, 10000) || !input.prompt.length ||
      input.negativePrompt !== undefined && !text(input.negativePrompt, 4096) ||
      input.aspectRatio !== undefined && !imageRatios.has(input.aspectRatio) ||
      input.size !== undefined && !['1k', '1.5k'].includes(input.size) ||
      (input.width === undefined) !== (input.height === undefined) ||
      input.width !== undefined && (![input.width, input.height].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 10240) ||
        input.aspectRatio !== undefined || input.size !== undefined) ||
      input.mode !== undefined && !['lite', 'standard', 'pro', 'ultra'].includes(input.mode) ||
      input.batchSize !== undefined && ![1, 4].includes(input.batchSize) ||
      input.seed !== undefined && (!Number.isSafeInteger(input.seed) || input.seed < 0) ||
      input.promptHelper !== undefined && !['enable', 'disable', 'low', 'medium'].includes(input.promptHelper)) fail(400, 'invalid_request')
  if (['low', 'medium'].includes(input.promptHelper) && !['1983308862240288769', '2024383379556065549'].includes(input.modelVersionId)) {
    fail(400, 'unsupported_parameter')
  }
  if (input.loras !== undefined && (!Array.isArray(input.loras) || input.loras.length > 15 || input.loras.some(item =>
    !record(item) || Object.keys(item).some(key => !['modelId', 'weight'].includes(key)) || !id(item.modelId) ||
    item.weight !== undefined && (typeof item.weight !== 'number' || !Number.isFinite(item.weight) || item.weight < 0 || item.weight > 1)))) {
    fail(400, 'invalid_request')
  }
  const references = input.contextImages === undefined ? [] : ids(input.contextImages, 3, fail)
  if (references.length && input.modelVersionId !== '2024383379556065549') fail(400, 'unsupported_parameter')
  return { model: input.modelVersionId, capability: 'images', images: input.batchSize ?? 1,
    references, modelDependencies: (input.loras ?? []).map(item => item.modelId),
    path: 'image/create', kind: 'pixai_image', body: { ...input, batchSize: input.batchSize ?? 1 } }
}
function validateVideo(input, frame, fail) {
  fields(input, frame ? frameFields : referenceFields, fail)
  const rules = frame
    ? ['tbkv1.0.1', 'tbkv1.0'].includes(input.model) && { min: 5, max: 15, images: 2 }
    : Object.hasOwn(referenceRules, input.model) ? referenceRules[input.model] : null
  if (!rules || !Number.isSafeInteger(input.duration) || input.duration < rules.min || input.duration > rules.max ||
      typeof input.generateAudio !== 'boolean' || input.prompt !== undefined && input.prompt !== null && !text(input.prompt, 10000) ||
      input.mode !== undefined && !['basic', 'professional'].includes(input.mode) ||
      input.audioLanguage !== undefined && input.audioLanguage !== null && !['none', 'chinese', 'english', 'japanese', 'korean'].includes(input.audioLanguage)) {
    fail(400, 'invalid_request')
  }
  if (input.mode === 'professional' && ['tbkv1.0', 'v4.0.3'].includes(input.model) ||
      input.generateAudio === false && input.audioLanguage != null && input.audioLanguage !== 'none') fail(400, 'unsupported_parameter')
  let references
  if (frame) {
    if (!id(input.firstFrameMediaId) || input.lastFrameMediaId !== undefined && !id(input.lastFrameMediaId)) fail(400, 'invalid_request')
    references = [...new Set([input.firstFrameMediaId, input.lastFrameMediaId].filter(Boolean))]
  } else {
    references = ids(input.referenceImageMediaIds, rules.images, fail)
    if (!references.length || input.ratio !== undefined && !videoRatios.has(input.ratio)) fail(400, 'invalid_request')
    if (input.model === 'v3.3' && input.ratio !== undefined ||
        ['v4.0', 'v4.0.1', 'v4.0.3'].includes(input.model) && ['2:3', '3:2'].includes(input.ratio)) fail(400, 'unsupported_parameter')
  }
  return { model: input.model, capability: 'videos', videoSeconds: input.duration, references,
    path: frame ? 'frame-video/create' : 'reference-video/create', kind: 'pixai_video', body: { ...input, mode: input.mode ?? 'basic' } }
}
function belongs(job, key) { return job.keyId === key.id || Boolean(job.ownerId && key.ownerId === job.ownerId) }
function output(input) {
  if (!record(input)) return { mediaIds: [], mediaUrls: [], videoMediaId: null }
  const mediaIds = Array.isArray(input.mediaIds) ? [...new Set(input.mediaIds.filter(id))].slice(0, 100) : []
  const mediaUrls = Array.isArray(input.mediaUrls) ? input.mediaUrls.map(safeUrl).filter(Boolean).slice(0, 100) : []
  return { mediaIds, mediaUrls, videoMediaId: id(input.videoMediaId) ? input.videoMediaId : null }
}
function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch { return null }
}
function projection(job, result) {
  const outputs = output(result?.outputs)
  return { id: job.id, object: 'pixai.task', kind: job.kind === 'pixai_image' ? 'image' : 'video', model: job.model,
    status: result?.status ?? job.status, createdAt: job.createdAt,
    ...(Number.isSafeInteger(result?.paidQuota) && result.paidQuota >= 0 && { paidQuota: result.paidQuota }), outputs }
}

export function registerPixAI(ctx, h) {
  const { route } = ctx
  const { fail, send, errorPayload, publicError, requireKey, read, update, reserve, unknown, settleMedia,
    modelAllowed, modelAclAllowed, sourceAllowed, sourceExplicitAllowed, sourceSupports, requestHeaders, fetcher, readResponse, timeoutSignal, isActiveUser, maxRequestBytes } = h
  const canView = (root, key, job, mode = 'read') => {
    const source = root.upstreams.find(item => item.id === job.sourceId)
    return belongs(job, key) && modelAllowed(root, key, job.model) && source && sourceAllowed(root, key, source, job.model) &&
      pixaiJobDependenciesAllowed({ root, key, source, job, mode, modelAclAllowed, sourceAllowed, sourceExplicitAllowed })
  }
  function sourceFor(root, token, localId) {
    const key = requireKey(root, token, isActiveUser)
    const job = root.jobs.find(item => item.id === localId && ['pixai_image', 'pixai_video'].includes(item.kind))
    if (!job || !belongs(job, key) || !modelAllowed(root, key, job.model)) fail(404, 'not_found')
    const source = root.upstreams.find(item => item.id === job.sourceId && item.enabled && item.provider === 'pixai')
    if (!source || !sourceAllowed(root, key, source, job.model)) fail(404, 'not_found')
    if (!source.credential || job.sourceFingerprint !== fingerprint(source)) fail(409, 'upstream_changed')
    if (!canView(root, key, job)) fail(404, 'not_found')
    return { key, job: { ...job }, source: { ...source } }
  }
  function validateReferences(root, key, source, references) {
    const own = new Set(root.jobs.filter(job => ['pixai_image', 'pixai_video'].includes(job.kind) && job.status === 'completed' &&
      job.sourceId === source.id && job.sourceFingerprint === fingerprint(source) && canView(root, key, job, 'reuse'))
      .flatMap(job => job.mediaIds ?? []))
    if (references.some(reference => !own.has(reference))) fail(403, 'reference_forbidden')
  }
  async function create(request, { input, signal }, type) {
    let reservation
    try {
      requireKey(read(), request.bearerToken, isActiveUser)
      const spec = type === 'image' ? validateImage(input, fail) : validateVideo(input, type === 'frame', fail)
      reservation = reserve(request.bearerToken, { model: spec.model, capability: spec.capability, operation: 'pixai',
        images: spec.images ?? 0, videoSeconds: spec.videoSeconds ?? 0,
        sourceFilter: (source, root, key) => pixaiLoraDependenciesAllowed({ root, key, source,
          dependencies: spec.modelDependencies ?? [], modelAclAllowed, sourceAllowed, sourceExplicitAllowed }),
        sourceFilterError: 'model_forbidden',
        prepareSource: (source, root, key) => {
          if (!source.credential) fail(409, 'upstream_unconfigured')
          if (root.jobs.length >= 10000) fail(503, 'job_capacity_exceeded')
          if (!pixaiLoraDependenciesAllowed({ root, key, source, dependencies: spec.modelDependencies ?? [], modelAclAllowed, sourceAllowed, sourceExplicitAllowed })) fail(403, 'model_forbidden')
          validateReferences(root, key, source, spec.references)
        } })
      const upstream = await fetcher(new URL(spec.path, reservation.source.baseUrl), { method: 'POST',
        headers: { ...requestHeaders(reservation.source), 'Content-Type': 'application/json' }, body: JSON.stringify(spec.body),
        redirect: 'error', signal: timeoutSignal(signal) })
      if (!upstream.ok) { await upstream.body?.cancel(); unknown(reservation.recordId); return send(502, errorPayload('upstream_error')) }
      const payload = await readResponse(upstream)
      if (!record(payload) || !id(payload.id) || !statuses.has(payload.status)) throw new Error('Invalid upstream task')
      const taskId = 'cgp_' + randomUUID()
      const initial = output(payload.outputs)
      const job = { id: taskId, upstreamId: payload.id, sourceId: reservation.source.id, keyId: reservation.keyId,
        ownerId: reservation.ownerId, recordId: reservation.recordId, sourceFingerprint: fingerprint(reservation.source),
        model: spec.model, modelDependencies: spec.modelDependencies ?? [], kind: spec.kind, status: payload.status,
        mediaIds: payload.status === 'completed' ? initial.mediaIds : [],
        videoMediaId: payload.status === 'completed' ? initial.videoMediaId : null, lastPolledAt: 0, createdAt: new Date().toISOString() }
      update(root => {
        const row = root.records.find(item => item.id === reservation.recordId)
        if (!row || row.status !== 'pending' || root.jobs.length >= 10000) throw new Error('Task reservation unavailable')
        settleMedia(root, row)
        row.status = 'completed'
        root.jobs.push(scopedPixaiJob(root, job))
      })
      // The upstream may have accepted and charged while permission was
      // revoked. Keep the settled job, but do not disclose its result.
      sourceFor(read(), request.bearerToken, taskId)
      return send(201, projection(job, payload))
    } catch (error) {
      if (reservation) unknown(reservation.recordId)
      return publicError(error)
    }
  }
  const options = { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }
  for (const [path, type] of [['v1/pixai/image/create', 'image'], ['v1/pixai/frame-video/create', 'frame'],
    ['v1/pixai/reference-video/create', 'reference']]) route(path, options, (request, context) => create(request, context, type))

  route('v1/pixai/models', { public: true, bearer: true }, request => {
    try {
      const root = read(); const key = requireKey(root, request.bearerToken, isActiveUser)
      const map = new Map()
      for (const source of root.upstreams.filter(item => item.provider === 'pixai' && item.enabled)) {
        for (const model of source.models.filter(model => modelAllowed(root, key, model) && sourceAllowed(root, key, source, model))) {
          const available = ['images', 'videos'].filter(capability => sourceSupports(source, model, capability))
          if (available.length) map.set(model, [...new Set([...(map.get(model) ?? []), ...available])])
        }
      }
      return { object: 'list', data: [...map].map(([model, capabilities]) => ({ id: model, capabilities })) }
    } catch (error) { return publicError(error) }
  })

  route('v1/pixai/tasks', { public: true, bearer: true }, request => {
    try {
      const root = read(); const key = requireKey(root, request.bearerToken, isActiveUser)
      const jobs = root.jobs.filter(job => ['pixai_image', 'pixai_video'].includes(job.kind) && canView(root, key, job)).slice(-200).reverse()
      return { object: 'list', data: jobs.map(job => ({ id: job.id, object: 'pixai.task',
        kind: job.kind === 'pixai_image' ? 'image' : 'video', model: job.model, status: job.status, createdAt: job.createdAt })) }
    } catch (error) { return publicError(error) }
  })

  route('v1/pixai/tasks/:id', { public: true, bearer: true }, async (request, { params, signal }) => {
    try {
      const { job, source } = update(root => {
        const result = sourceFor(root, request.bearerToken, params.id)
        const current = root.jobs.find(item => item.id === result.job.id)
        const now = Date.now()
        if (now - (current.lastPolledAt ?? 0) < 1500) fail(429, 'poll_too_fast')
        current.lastPolledAt = now
        return result
      })
      const response = await fetcher(new URL('task/' + encodeURIComponent(job.upstreamId), source.baseUrl), {
        headers: requestHeaders(source), redirect: 'error', signal: timeoutSignal(signal),
      })
      if (response.status === 404 && Date.now() - Date.parse(job.createdAt) < 60000) {
        await response.body?.cancel()
        sourceFor(read(), request.bearerToken, params.id)
        return projection(job, { status: job.status })
      }
      if (!response.ok) { await response.body?.cancel(); return send(502, errorPayload('upstream_error')) }
      const result = await readResponse(response)
      if (!record(result) || result.id !== job.upstreamId || !statuses.has(result.status)) throw new Error('Invalid upstream task')
      const outputs = output(result.outputs)
      update(root => {
        const checked = sourceFor(root, request.bearerToken, params.id)
        const current = root.jobs.find(item => item.id === checked.job.id)
        current.status = result.status
        if (result.status === 'completed') { current.mediaIds = outputs.mediaIds; current.videoMediaId = outputs.videoMediaId }
      })
      return projection(job, result)
    } catch (error) { return publicError(error) }
  })

  route('v1/pixai/tasks/:id/media', { public: true, bearer: true }, async (request, { params, signal }) => {
    try {
      const { job, source } = sourceFor(read(), request.bearerToken, params.id)
      if (job.status !== 'completed') fail(409, 'task_not_ready')
      const mediaIds = [...new Set([...(job.mediaIds ?? []), job.videoMediaId].filter(id))]
      if (!mediaIds.length) fail(404, 'not_found')
      const url = new URL('media/batch', source.baseUrl); url.searchParams.set('ids', mediaIds.join(','))
      const response = await fetcher(url, { headers: requestHeaders(source), redirect: 'error', signal: timeoutSignal(signal) })
      if (!response.ok) { await response.body?.cancel(); return send(502, errorPayload('upstream_error')) }
      const items = await readResponse(response)
      if (!Array.isArray(items)) throw new Error('Invalid upstream media')
      // Recheck account, model and upstream after the external request.
      sourceFor(read(), request.bearerToken, params.id)
      return { object: 'list', data: items.filter(item => record(item) && mediaIds.includes(item.id)).map(item => ({
        id: item.id, type: ['IMAGE', 'VIDEO', 'AUDIO'].includes(item.type) ? item.type : 'UNKNOWN',
        ...(safeUrl(item.fileUrl) && { fileUrl: safeUrl(item.fileUrl) }),
        urls: Array.isArray(item.urls) ? item.urls.filter(entry => record(entry) && typeof entry.variant === 'string' && safeUrl(entry.url))
          .slice(0, 20).map(entry => ({ variant: entry.variant.slice(0, 80), url: safeUrl(entry.url) })) : [],
      })) }
    } catch (error) { return publicError(error) }
  })
}
