import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { parse as parseYaml } from 'yaml'
import { parseBridgeRequest } from './bridge-contract.js'
import { prepareBridgeSpeech, prepareOpenAISpeech, prepareFishNative, speechAdapterName } from './speech-providers.js'
import { registerPixAI } from './pixai.js'
import { registerFishMcp } from './fish-mcp-jobs.js'
import { createFishMcpTranscriber } from './fish-mcp-transcription.js'
import { registerFishMcpMedia } from './fish-mcp-media.js'
import { registerDeepseekTools } from './deepseek-tools.js'
import { createBridgeToolExecutor } from './bridge-tools.js'
import { createUpstreamFetch, isManagedUpstream } from './upstream-fetch.js'
import { managedCallbackRedirect } from './managed-oauth-relay.js'

const mediaInputLimit = 24 * 1024 * 1024
const oauthProviders = new Set(['codex', 'claude', 'antigravity', 'kimi', 'kimi-ai', 'xai', 'devin', 'meta'])
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const traceIndex = response => /^\d{14}-([a-f0-9]{16})-/i.exec(response.headers.get('x-cpa-trace-id') ?? '')?.[1]?.toLowerCase() ?? null

export function registerGatewayExtras(ctx, h) {
  const { route } = ctx
  const { fetcher, active, read, update, send, mutation, checkManager, isActiveUser,
    GatewayError, fail, errorPayload, requireKey, modelAllowed, sourceAllowed, sourceSupports, reserveRequest, requestHeaders, resolveModel, routingKey,
    estimateTokens, usageFrom, applyUsage, asUnknown, settleMedia, ledger, readResponse, maxRequestBytes } = h
  const fetchUpstream = h.fetchUpstream ?? createUpstreamFetch(fetcher, null, read)
  const authorize = h.authorize ?? (check => {
    const root = read()
    check(root, token => requireKey(root, token, isActiveUser))
  })

  function publicError(error) {
    if (error instanceof GatewayError) return send(error.status, errorPayload(error.code),
      error.status === 401 ? { 'www-authenticate': 'Bearer' } : {})
    return send(502, errorPayload('upstream_unavailable'))
  }
  function reserve(token, input) {
    return update(root => reserveRequest(root, token, input, isActiveUser))
  }
  function unknown(id) {
    try { update(root => asUnknown(root, id)) } catch { /* preserve the reservation for reconciliation */ }
  }
  function settled(id, usage, { media = false, unitsOnly = false, actualImages } = {}) {
    update(root => {
      const row = root.records.find(item => item.id === id)
      if (!row || !['pending', 'unknown'].includes(row.status)) return
      if (media) settleMedia(root, row, actualImages)
      if (usage) applyUsage(root, row, usage, 'completed')
      else if (unitsOnly) {
        // Media limits are accounted in their own units. Do not invent token usage.
        row.status = 'completed'
      } else asUnknown(root, row.id)
    })
  }
  function timeoutSignal(signal) {
    return AbortSignal.any([active.signal, signal, AbortSignal.timeout(10 * 60 * 1000)])
  }
  // Re-resolve the caller and the exact selected source after an upstream
  // await. A successful provider response does not preserve a revoked grant.
  function recheckResponse(token, reservation, requestedModel, capability) {
    authorize((root, keyFor) => {
      const key = keyFor(token)
      const source = root.upstreams.find(item => item.id === reservation.source.id)
      const resolved = resolveModel(root, requestedModel)
      if (!source || !source.enabled || !modelAllowed(root, key, requestedModel) ||
          !sourceAllowed(root, key, source, requestedModel) ||
          resolved.model !== reservation.upstreamModel || !sourceSupports(source, resolved.model, capability) ||
          source.baseUrl !== reservation.source.baseUrl || source.provider !== reservation.source.provider ||
          source.credential !== reservation.source.credential) fail(403, 'model_forbidden')
    })
  }
  async function guardStream(response, check) {
    try { check() }
    catch (error) {
      try { await response.body?.cancel() } catch { /* retain the authorization error */ }
      throw error
    }
  }
  function guardedBinary(response, check) {
    if (!response.body) throw new Error('Missing upstream stream')
    return Readable.from((async function * () {
      for await (const chunk of response.body) {
        check()
        yield Buffer.from(chunk)
      }
    })())
  }
  registerDeepseekTools(ctx, { read, reserve, requireKey, modelAllowed, sourceAllowed, sourceSupports, routingKey, fetcher, active, fail,
    publicError, send, errorPayload, readResponse, settled, unknown, isActiveUser, recheckResponse, guardStream })
  function providerUrl(source, path) { return new URL(path, source.baseUrl) }
  function videoUrl(source, path) {
    const base = new URL(source.baseUrl)
    // CLI Proxy API exposes its OpenAI-shaped video adapter under /openai/v1.
    if (source.provider === 'cli-proxy' && base.pathname.endsWith('/v1/')) {
      base.pathname = base.pathname.slice(0, -4) + '/openai/v1/'
    }
    return new URL(path, base)
  }

  function streamed(response, reservation, capability, terminalOptional = false, check) {
    if (!response.body) throw new Error('Missing upstream stream')
    const stream = Readable.from((async function * () {
      let usage = null
      let promptTokens
      let completionTokens
      let buffer = ''
      let ended = false
      let terminal = false
      let actualImages
      const decoder = new TextDecoder()
      try {
        for await (const chunk of response.body) {
          check()
          buffer += decoder.decode(chunk, { stream: true })
          if (buffer.length > 8 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024)
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop()
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            if (line.slice(5).trim() === '[DONE]') terminal = true
            try {
              const event = JSON.parse(line.slice(5).trim())
              if (['message_stop', 'response.completed', 'image_generation.completed'].includes(event.type)) terminal = true
              if (event.type === 'response.completed' && Array.isArray(event.response?.output)) {
                actualImages = event.response.output.filter(item => item?.type === 'image_generation_call').length
              }
              if (terminalOptional && Array.isArray(event.candidates)) {
                const count = event.candidates.flatMap(item => item?.content?.parts ?? [])
                  .filter(part => /^image\//i.test(part?.inlineData?.mimeType ?? part?.fileData?.mimeType ?? '')).length
                actualImages = Math.max(actualImages ?? 0, count)
              }
              usage = usageFrom(event) ?? usage
              const fragment = event.message?.usage ?? event.usage
              if (Number.isSafeInteger(fragment?.input_tokens)) promptTokens = fragment.input_tokens
              if (Number.isSafeInteger(fragment?.output_tokens)) completionTokens = fragment.output_tokens
              if (Number.isSafeInteger(promptTokens) && Number.isSafeInteger(completionTokens)) {
                usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
              }
            } catch { /* SSE comments and non-JSON markers are passed through */ }
          }
          yield Buffer.from(chunk)
        }
        ended = true
      } finally {
        if (ended && (terminal || terminalOptional) && usage) settled(reservation.recordId, usage,
          { media: capability === 'images' || actualImages > 0, actualImages })
        else unknown(reservation.recordId)
      }
    })())
    return send(200, stream, { 'content-type': 'text/event-stream; charset=utf-8' })
  }

  function generationSpec(capability, input) {
    if (!record(input) || typeof input.model !== 'string' || input.model.length < 1 || input.model.length > 512 ||
        (input.stream !== undefined && typeof input.stream !== 'boolean')) fail(400, 'invalid_request')
    if (capability === 'responses' && !Object.hasOwn(input, 'input')) fail(400, 'invalid_request')
    if (capability === 'messages' && (!Array.isArray(input.messages) || !input.messages.length)) fail(400, 'invalid_request')
    if (capability === 'embeddings' && !Object.hasOwn(input, 'input')) fail(400, 'invalid_request')
    if (capability === 'images' && (typeof input.prompt !== 'string' || !input.prompt.length)) fail(400, 'invalid_request')
    const output = { ...input }
    let reserveTokens
    let images = 0
    if (capability === 'images') {
      images = input.n ?? 1
      if (!Number.isSafeInteger(images) || images < 1 || images > 8) fail(400, 'invalid_request')
      reserveTokens = estimateTokens(input, 8192 * images)
    } else if (capability === 'embeddings') {
      if (input.stream) fail(400, 'invalid_request')
      reserveTokens = estimateTokens(input, 0)
    } else {
      const limitField = capability === 'responses' ? 'max_output_tokens' : 'max_tokens'
      const limit = input[limitField] ?? 1024
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32768) fail(400, 'invalid_request')
      if (input[limitField] === undefined) output[limitField] = limit
      if (capability === 'responses' && Array.isArray(input.tools) && input.tools.some(tool => tool?.type === 'image_generation')) {
        images = input.max_tool_calls ?? 1
        if (!Number.isSafeInteger(images) || images < 1 || images > 8) fail(400, 'invalid_request')
        if (input.max_tool_calls === undefined) output.max_tool_calls = images
      }
      reserveTokens = estimateTokens(input, limit + images * 8192)
    }
    return { output, reserveTokens, images }
  }

  for (const [path, capability] of [
    ['v1/responses', 'responses'], ['v1/messages', 'messages'],
    ['v1/embeddings', 'embeddings'], ['v1/images/generations', 'images'],
  ]) {
    route(path, { public: true, bearer: true, ...(capability === 'messages' && { apiKeyHeader: true }),
      method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes },
      async (request, { input, signal }) => {
        let reservation
        try {
          requireKey(read(), request.bearerToken, isActiveUser)
          const spec = generationSpec(capability, input)
          reservation = reserve(request.bearerToken, { model: input.model, capability,
            reserveTokens: spec.reserveTokens, images: spec.images })
          spec.output.model = reservation.upstreamModel
          const headers = { ...requestHeaders(reservation.source, input.stream), 'Content-Type': 'application/json' }
          if (capability === 'messages') {
            const version = request.headers['anthropic-version']
            const beta = request.headers['anthropic-beta']
            if (version && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(version)) headers['anthropic-version'] = version
            if (beta && /^[A-Za-z0-9._, -]{1,512}$/.test(beta)) headers['anthropic-beta'] = beta
          }
          const upstream = await fetchUpstream(reservation.source, providerUrl(reservation.source, path.slice(3)), {
            method: 'POST', headers, body: JSON.stringify(spec.output), redirect: 'error', signal: timeoutSignal(signal),
          })
          if (!upstream.ok) { await upstream.body?.cancel(); unknown(reservation.recordId); return send(502, errorPayload('upstream_error')) }
          const check = () => recheckResponse(request.bearerToken, reservation, input.model, capability)
          if (input.stream) {
            await guardStream(upstream, check)
            return streamed(upstream, reservation, spec.images ? 'images' : capability, false, check)
          }
          const payload = await readResponse(upstream)
          const actualImages = capability === 'responses' && Array.isArray(payload?.output)
            ? payload.output.filter(item => item?.type === 'image_generation_call').length
            : capability === 'images' && Array.isArray(payload?.data) ? payload.data.length : undefined
          settled(reservation.recordId, usageFrom(payload), { media: spec.images > 0, actualImages })
          check()
          return payload
        } catch (error) {
          if (reservation) unknown(reservation.recordId)
          return publicError(error)
        }
      })
  }

  function geminiUrl(source, model, method) {
    const base = new URL(source.baseUrl)
    if (source.provider === 'cli-proxy' && base.pathname.endsWith('/v1/')) {
      base.pathname = base.pathname.slice(0, -4) + '/v1beta/'
    }
    const url = new URL('models/' + encodeURIComponent(model) + ':' + method, base)
    if (method === 'streamGenerateContent') url.searchParams.set('alt', 'sse')
    return url
  }
  route('v1beta/models', { public: true, bearer: true, googleApiKeyHeader: true }, request => {
    try {
      const root = read()
      const key = requireKey(root, request.bearerToken, isActiveUser)
      const models = [...new Set(root.upstreams.flatMap(source => source.models.filter(model => sourceAllowed(root, key, source, model) && sourceSupports(source, model, 'gemini'))))]
        .filter(model => modelAllowed(root, key, model)).sort()
      return { models: models.map(model => ({ name: 'models/' + model,
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'] })) }
    } catch (error) { return publicError(error) }
  })
  route('v1beta/models/:modelMethod', { public: true, bearer: true, googleApiKeyHeader: true,
    method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes }, async (request, { params, input, signal }) => {
    let reservation
    try {
      requireKey(read(), request.bearerToken, isActiveUser)
      if (!record(input)) fail(400, 'invalid_request')
      const index = params.modelMethod.lastIndexOf(':')
      const model = params.modelMethod.slice(0, index)
      const method = params.modelMethod.slice(index + 1)
      const limit = input.generationConfig?.maxOutputTokens ?? 1024
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32768) fail(400, 'invalid_request')
      const imageOutput = /(?:image|imagen)/i.test(model) || Array.isArray(input.generationConfig?.responseModalities) &&
        input.generationConfig.responseModalities.some(value => String(value).toUpperCase() === 'IMAGE')
      const images = imageOutput ? input.generationConfig?.candidateCount ?? 1 : 0
      if (!Number.isSafeInteger(images) || images < 0 || images > 8) fail(400, 'invalid_request')
      if (method === 'countTokens') {
        const root = read()
        const key = requireKey(root, request.bearerToken, isActiveUser)
        if (!modelAllowed(root, key, model)) fail(403, 'model_forbidden')
        const route = resolveModel(root, model)
        const source = root.upstreams.find(row => (!route.routingKey || routingKey(row) === route.routingKey) && sourceAllowed(root, key, row, model) && sourceSupports(row, route.model, 'gemini'))
        if (!source) fail(404, 'model_not_found')
        const response = await fetchUpstream(source, geminiUrl(source, route.model, method), { method: 'POST',
          headers: { ...requestHeaders(source), 'Content-Type': 'application/json' }, body: JSON.stringify(input),
          redirect: 'error', signal: timeoutSignal(signal) })
        if (!response.ok) { await response.body?.cancel(); return send(502, errorPayload('upstream_error')) }
        const payload = await readResponse(response)
        recheckResponse(request.bearerToken, { source, upstreamModel: route.model }, model, 'gemini')
        return payload
      }
      reservation = reserve(request.bearerToken, { model, capability: 'gemini', reserveTokens: estimateTokens(input, limit), images })
      const response = await fetchUpstream(reservation.source, geminiUrl(reservation.source, reservation.upstreamModel, method), { method: 'POST',
        headers: { ...requestHeaders(reservation.source, method === 'streamGenerateContent'), 'Content-Type': 'application/json' },
        body: JSON.stringify(input), redirect: 'error', signal: timeoutSignal(signal) })
      if (!response.ok) { await response.body?.cancel(); unknown(reservation.recordId); return send(502, errorPayload('upstream_error')) }
      const check = () => recheckResponse(request.bearerToken, reservation, model, 'gemini')
      if (method === 'streamGenerateContent') {
        await guardStream(response, check)
        return streamed(response, reservation, images ? 'images' : 'gemini', true, check)
      }
      const payload = await readResponse(response)
      const actualImages = Array.isArray(payload?.candidates) ? payload.candidates.flatMap(item => item?.content?.parts ?? [])
        .filter(part => /^image\//i.test(part?.inlineData?.mimeType ?? part?.fileData?.mimeType ?? '')).length : undefined
      settled(reservation.recordId, usageFrom(payload), { media: images > 0 || actualImages > 0, actualImages })
      check()
      return payload
    } catch (error) {
      if (reservation) unknown(reservation.recordId)
      return publicError(error)
    }
  })

  async function mediaBody(request) {
    const type = request.headers['content-type'] ?? ''
    if (!/^multipart\/form-data;\s*boundary=/i.test(type) && !/^application\/json(?:;|$)/i.test(type)) fail(415, 'invalid_request')
    if (Number(request.headers['content-length']) > mediaInputLimit) fail(413, 'request_too_large')
    const chunks = []
    let size = 0
    for await (const chunk of request.body) {
      size += chunk.byteLength
      if (size > mediaInputLimit) fail(413, 'request_too_large')
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    if (/^application\/json/i.test(type)) {
      if (size > maxRequestBytes) fail(413, 'request_too_large')
      let json
      try { json = JSON.parse(bytes.toString('utf8')) } catch { fail(400, 'invalid_request') }
      if (!record(json)) fail(400, 'invalid_request')
      return { fields: json, body: JSON.stringify(json), contentType: 'application/json', size }
    }
    let form
    try { form = await new Request('http://localhost/', { method: 'POST', headers: { 'content-type': type }, body: bytes }).formData() }
    catch { fail(400, 'invalid_request') }
    const fields = Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === 'string'))
    if (form.getAll('model').length !== 1) fail(400, 'invalid_request')
    return { fields, body: form, size }
  }

  async function mediaCreate(request, { signal }, capability) {
    let reservation
    try {
      requireKey(read(), request.bearerToken, isActiveUser)
      const payload = await mediaBody(request)
      const { model } = payload.fields
      if (typeof model !== 'string' || !model || model.length > 512) fail(400, 'invalid_request')
      const images = capability === 'images' ? Number(payload.fields.n ?? 1) : 0
      const duration = payload.fields.seconds ?? payload.fields.duration
      const seconds = capability === 'videos' ? Number(duration) : 0
      if (capability === 'images' && (!Number.isSafeInteger(images) || images < 1 || images > 8) ||
          capability === 'videos' && (duration === undefined || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 120)) fail(400, 'invalid_request')
      const reserveTokens = capability === 'images' ? payload.size * 2 + 8192 * images : 0
      reservation = reserve(request.bearerToken, { model, capability, reserveTokens, images, videoSeconds: seconds })
      if (reservation.upstreamModel !== model) {
        if (typeof payload.body === 'string') payload.body = JSON.stringify({ ...payload.fields, model: reservation.upstreamModel })
        else payload.body.set('model', reservation.upstreamModel)
        payload.fields.model = reservation.upstreamModel
      }
      if (capability === 'videos' && reservation.source.provider === 'cli-proxy' && payload.fields.seconds === undefined) {
        if (typeof payload.body === 'string') payload.body = JSON.stringify({ ...payload.fields, seconds: String(seconds) })
        else payload.body.set('seconds', String(seconds))
      }
      const headers = requestHeaders(reservation.source)
      if (payload.contentType) headers['Content-Type'] = payload.contentType
      const path = capability === 'images' ? 'images/edits' : 'videos'
      const upstream = await fetchUpstream(reservation.source, capability === 'videos' ? videoUrl(reservation.source, path) : providerUrl(reservation.source, path), {
        method: 'POST', headers, body: payload.body, redirect: 'error', signal: timeoutSignal(signal),
      })
      if (!upstream.ok) { await upstream.body?.cancel(); unknown(reservation.recordId); return send(502, errorPayload('upstream_error')) }
      const response = await readResponse(upstream)
      if (capability === 'images') {
        settled(reservation.recordId, usageFrom(response), { media: true,
          actualImages: Array.isArray(response?.data) ? response.data.length : undefined })
        recheckResponse(request.bearerToken, reservation, model, capability)
        return response
      }
      if (!record(response) || typeof response.id !== 'string' || !idPattern.test(response.id)) throw new Error('Invalid upstream task')
      const authIndex = reservation.source.provider === 'cli-proxy' ? traceIndex(upstream) : null
      const id = 'cgv_' + randomUUID()
      update(root => {
        if (root.jobs.length >= 10000) fail(503, 'job_capacity_exceeded')
        const row = root.records.find(item => item.id === reservation.recordId)
        if (!row || row.status !== 'pending') throw new Error('Missing reservation')
        settleMedia(root, row)
        row.status = 'completed'
        root.jobs.push({ id, upstreamId: response.id, sourceId: reservation.source.id, keyId: reservation.keyId, recordId: reservation.recordId,
          ownerId: reservation.ownerId, accountPeriod: row.accountPeriod ?? null, accountedSeconds: row.videoSeconds ?? 0,
          model, authIndex, status: String(response.status ?? 'queued').slice(0, 40),
          createdAt: new Date().toISOString() })
      })
      recheckResponse(request.bearerToken, reservation, model, capability)
      return { ...response, id }
    } catch (error) {
      if (reservation) unknown(reservation.recordId)
      return publicError(error)
    }
  }
  route('v1/images/edits', { public: true, bearer: true, method: 'POST' }, (request, context) => mediaCreate(request, context, 'images'))
  route('v1/videos', { public: true, bearer: true, method: 'POST' }, (request, context) => mediaCreate(request, context, 'videos'))

  async function speechRequest(request, { input, signal }, protocol, task = null) {
    let reservation
    try {
      requireKey(read(), request.bearerToken, isActiveUser)
      const native = protocol === 'fish-native' ? prepareFishNative(input, fail) : null
      if (protocol === 'openai' && (!record(input) || typeof input.model !== 'string' || !input.model || input.model.length > 512 ||
          typeof input.input !== 'string' || !input.input.length)) fail(400, 'invalid_request')
      let prepared
      const adapterName = task && Object.keys(task.adapterOptions)[0]
      const requestedModel = task?.model ?? input.model
      const actualRequested = resolveModel(read(), requestedModel).model
      const isDeepseekSpeech = actualRequested === 'deepseek-tool-tts'
      reservation = reserve(request.bearerToken, { model: requestedModel, capability: 'audio',
        operation: native ? 'fish-native' : 'speech', audioRequests: 1, toolRequests: isDeepseekSpeech ? 1 : 0,
        ...(adapterName && { sourceFilter: source => speechAdapterName(source, actualRequested) === adapterName }),
        prepareSource: (source, _root, _key, model) => { prepared = native ?? (task ? prepareBridgeSpeech(source, { ...task, model }, fail) : prepareOpenAISpeech(source, { ...input, model }, fail)) } })
      const response = await fetchUpstream(reservation.source, providerUrl(reservation.source, prepared.path), { method: 'POST',
        headers: { ...requestHeaders(reservation.source), ...prepared.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(prepared.body),
        redirect: 'error', signal: isDeepseekSpeech ? AbortSignal.any([active.signal, signal, AbortSignal.timeout(31 * 60 * 1000)].filter(Boolean)) : timeoutSignal(signal) })
      if (!response.ok) {
        await response.body?.cancel(); unknown(reservation.recordId)
        if ((reservation.source.provider === 'fish-audio' || isDeepseekSpeech) && response.status === 402) return send(402, errorPayload('upstream_payment_required'))
        return send(502, errorPayload('upstream_error'))
      }
      if (!response.body) throw new Error('Missing audio output')
      const type = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]
      if (task && /^(?:application\/json|text\/)/i.test(type)) {
        await response.body.cancel(); unknown(reservation.recordId); return send(502, errorPayload('upstream_invalid_response'))
      }
      settled(reservation.recordId, null, { media: true, unitsOnly: true })
      const check = () => recheckResponse(request.bearerToken, reservation, requestedModel, 'audio')
      await guardStream(response, check)
      return send(200, guardedBinary(response, check), { 'content-type': /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream' })
    } catch (error) {
      if (reservation) unknown(reservation.recordId)
      return publicError(error)
    }
  }
  route('v1/audio/speech', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes },
    (request, context) => speechRequest(request, context, 'openai'))
  let bridgeUploads = 0
  async function bridgePayload(request) {
    const type = request.headers['content-type'] ?? ''
    const json = /^application\/json(?:\s*;|$)/i.test(type)
    const multipart = /^multipart\/form-data;\s*boundary=/i.test(type)
    if (!json && !multipart) fail(415, 'invalid_request')
    const limit = json ? maxRequestBytes : mediaInputLimit
    if (Number(request.headers['content-length']) > limit) fail(413, 'request_too_large')
    if (multipart && bridgeUploads >= 4) fail(503, 'request_capacity_exceeded')
    if (multipart) bridgeUploads++
    let keepUpload = false
    try {
      const chunks = []; let size = 0
      for await (const chunk of request.body) {
        size += chunk.byteLength
        if (size > limit) fail(413, 'request_too_large')
        chunks.push(chunk)
      }
      const bytes = Buffer.concat(chunks)
      if (json) {
        try { return { input: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), file: null } }
        catch { fail(400, 'invalid_request') }
      }
      let form
      try { form = await new Request('http://localhost/', { method: 'POST', headers: { 'content-type': type }, body: bytes }).formData() }
      catch { fail(400, 'invalid_request') }
      if ([...form.keys()].some(key => !['request', 'file'].includes(key)) || form.getAll('request').length !== 1 ||
          form.getAll('file').length !== 1 || typeof form.get('request') !== 'string' || !(form.get('file') instanceof Blob) ||
          form.get('request').length > 65536) fail(400, 'invalid_request')
      let input
      try { input = JSON.parse(form.get('request')) } catch { fail(400, 'invalid_request') }
      keepUpload = true
      return { input, file: form.get('file'), release: () => { bridgeUploads-- } }
    } finally { if (multipart && !keepUpload) bridgeUploads-- }
  }
  const executeBridgeTool = createBridgeToolExecutor({ read, reserve, resolveModel, fetchUpstream, active, fail, send, errorPayload,
    readResponse, settled, unknown, publicError, requestHeaders, usageFrom, recheckResponse })
  const fishTranscribe = createFishMcpTranscriber({ ...h, publicError })
  const bridgeExecutors = { text_to_speech: (request, context, task) => speechRequest(request, context, 'bridge', task),
    speech_to_text: (request, context, task) => {
      const model = resolveModel(read(), task.model).model
      if (!model.startsWith('fish-mcp-asr-')) return executeBridgeTool(request, context, task)
      const options = task.adapterOptions['fish-mcp'] ?? {}
      if (Object.keys(task.adapterOptions).some(key => key !== 'fish-mcp') || Object.keys(options).some(key => key !== 'timestamps')) fail(400, 'adapter_mismatch')
      return fishTranscribe(request, context, { ...task, timestamps: options.timestamps })
    }, text_recognition: executeBridgeTool, web_search: executeBridgeTool, web_fetch: executeBridgeTool }
  route('v1/bridge/capabilities', { public: true, bearer: true }, request => {
    try {
      requireKey(read(), request.bearerToken, isActiveUser)
      return { object: 'list', data: [
        { id: 'text_to_speech', adapters: ['openai-compatible', 'fish-audio', 'deepseek'], input: ['json'], output: 'audio' },
        { id: 'speech_to_text', adapters: ['openai-compatible', 'deepseek', 'fish-mcp'], input: ['json', 'multipart'], output: 'json' },
        { id: 'text_recognition', adapters: ['deepseek'], input: ['json', 'multipart'], output: 'json' },
        { id: 'web_search', adapters: ['deepseek'], input: ['json'], output: 'json' },
        { id: 'web_fetch', adapters: ['deepseek'], input: ['json'], output: 'json' },
      ] }
    } catch (error) { return publicError(error) }
  })
  route('v1/bridge', { public: true, bearer: true, method: 'POST' },
    async (request, context) => {
      let payload
      try {
        requireKey(read(), request.bearerToken, isActiveUser)
        payload = await bridgePayload(request)
        const task = parseBridgeRequest(payload.input, fail, payload.file)
        return await bridgeExecutors[task.capability](request, context, task)
      } catch (error) { return publicError(error) }
      finally { payload?.release?.() }
    })
  route('v1/fish/tts', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes },
    (request, context) => speechRequest(request, context, 'fish-native'))
  route('v1/fish-mcp/transcriptions', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: 65536 },
    (request, { input, signal }) => {
      if (!record(input) || Object.keys(input).some(key => !['model', 'audio_url', 'language', 'timestamps'].includes(key)))
        return publicError(new GatewayError(400, 'invalid_request'))
      return fishTranscribe(request, { signal }, { model: input.model, audioUrl: input.audio_url, language: input.language, timestamps: input.timestamps })
    })
  for (const path of ['audio/transcriptions', 'audio/translations']) {
    route('v1/' + path, { public: true, bearer: true, method: 'POST' }, async (request, { signal }) => {
      let reservation
      try {
        requireKey(read(), request.bearerToken, isActiveUser)
        const payload = await mediaBody(request)
        if (!(payload.body instanceof FormData) || !payload.body.get('file') || typeof payload.fields.model !== 'string' ||
            !payload.fields.model || payload.fields.model.length > 512) fail(400, 'invalid_request')
        const actualModel = resolveModel(read(), payload.fields.model).model
        if (actualModel.startsWith('fish-mcp-asr-')) {
          if (path !== 'audio/transcriptions' || [...payload.body.keys()].some(key => !['file', 'model', 'language', 'response_format'].includes(key)) ||
              payload.body.getAll('file').length !== 1 || payload.body.getAll('model').length !== 1 || payload.body.getAll('language').length > 1 ||
              payload.fields.response_format !== undefined && payload.fields.response_format !== 'json') fail(400, 'unsupported_parameter')
          const blob = payload.body.get('file'), filename = typeof blob?.name === 'string' ? blob.name : 'audio'
          if (!(blob instanceof Blob) || !filename || filename.length > 255 || /[\\/\p{Cc}]/u.test(filename)) fail(400, 'invalid_request')
          return await fishTranscribe(request, { signal }, { model: payload.fields.model, file: { blob, filename }, language: payload.fields.language })
        }
        const isDeepseekTranscription = resolveModel(read(), payload.fields.model).model === 'deepseek-tool-asr'
        if (isDeepseekTranscription) {
          if (path !== 'audio/transcriptions' || [...payload.body.keys()].some(key => !['file', 'model', 'response_format'].includes(key)) ||
              payload.body.getAll('file').length !== 1 || payload.body.getAll('response_format').length > 1 ||
              !(payload.body.get('file') instanceof Blob) || payload.body.get('file').size > 8 * 1024 * 1024 ||
              payload.fields.response_format !== undefined && payload.fields.response_format !== 'json') fail(400, 'unsupported_parameter')
        }
        reservation = reserve(request.bearerToken, { model: payload.fields.model, capability: 'audio', operation: 'transcription',
          audioRequests: 1, toolRequests: isDeepseekTranscription ? 1 : 0 })
        if (isDeepseekTranscription) { payload.body.delete('model'); payload.body.delete('response_format') }
        else if (reservation.upstreamModel !== payload.fields.model) payload.body.set('model', reservation.upstreamModel)
        const response = await fetchUpstream(reservation.source, providerUrl(reservation.source, isDeepseekTranscription ? '/v1/tools/asr' : path), { method: 'POST', headers: requestHeaders(reservation.source),
          body: payload.body, redirect: 'error', signal: timeoutSignal(signal) })
        if (!response.ok) { await response.body?.cancel(); unknown(reservation.recordId); return send(isDeepseekTranscription && response.status === 402 ? 402 : 502,
          errorPayload(isDeepseekTranscription && response.status === 402 ? 'upstream_payment_required' : 'upstream_error')) }
        if (!response.body) throw new Error('Missing transcription')
        const type = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]
        if (type === 'application/json') {
          const output = await readResponse(response)
          if (isDeepseekTranscription && (typeof output?.text !== 'string' || !Number.isSafeInteger(output.duration_ms) || output.duration_ms < 0))
            throw new Error('invalid_transcription')
          settled(reservation.recordId, usageFrom(output), { media: true, unitsOnly: true })
          recheckResponse(request.bearerToken, reservation, payload.fields.model, 'audio')
          return isDeepseekTranscription ? { text: output.text, duration: output.duration_ms / 1000 } : output
        }
        settled(reservation.recordId, null, { media: true, unitsOnly: true })
        const check = () => recheckResponse(request.bearerToken, reservation, payload.fields.model, 'audio')
        await guardStream(response, check)
        return send(200, guardedBinary(response, check), { 'content-type': /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream' })
      } catch (error) {
        if (reservation) unknown(reservation.recordId)
        return publicError(error)
      }
    })
  }

  function jobFor(root, token, id, authorizedKey) {
    const key = authorizedKey ?? requireKey(root, token, isActiveUser)
    const job = root.jobs.find(item => item.id === id)
    if (!job || !(job.keyId === key.id || job.ownerId && key.ownerId === job.ownerId) ||
        !modelAllowed(root, key, job.model)) fail(404, 'not_found')
    const source = root.upstreams.find(item => item.id === job.sourceId && item.enabled)
    if (!source || !sourceAllowed(root, key, source, job.model)) fail(404, 'not_found')
    return { job: { ...job }, source: { ...source } }
  }
  function recheckVideo(token, originalJob, originalSource) {
    authorize((root, keyFor) => {
      const checked = jobFor(root, token, originalJob.id, keyFor(token))
      if (checked.job.upstreamId !== originalJob.upstreamId || checked.job.sourceId !== originalJob.sourceId ||
          checked.job.recordId !== originalJob.recordId || checked.job.model !== originalJob.model ||
          checked.job.authIndex !== originalJob.authIndex || checked.source.baseUrl !== originalSource.baseUrl ||
          checked.source.provider !== originalSource.provider || checked.source.credential !== originalSource.credential) {
        fail(409, 'upstream_changed')
      }
    })
  }
  registerPixAI(ctx, { ...h, publicError, reserve, unknown, timeoutSignal })
  registerFishMcp(ctx, { ...h, publicError, unknown })
  registerFishMcpMedia(ctx, { ...h, publicError, unknown })
  for (const [path, content] of [['v1/videos/:id', false], ['v1/videos/:id/content', true]]) {
    route(path, { public: true, bearer: true }, async (request, { params, signal }) => {
      try {
        const { job, source } = jobFor(read(), request.bearerToken, params.id)
        if (job.kind === 'pixai_image' || job.kind === 'pixai_video' || job.kind === 'fish_mcp_speech') fail(404, 'not_found')
        const upstream = await fetchUpstream(source, videoUrl(source, `videos/${encodeURIComponent(job.upstreamId)}${content ? '/content' : ''}`), {
          headers: requestHeaders(source), redirect: 'error', signal: timeoutSignal(signal),
        })
        if (!upstream.ok) { await upstream.body?.cancel(); return send(502, errorPayload('upstream_error')) }
        if (source.provider === 'cli-proxy' && (!job.authIndex || traceIndex(upstream) !== job.authIndex)) {
          await upstream.body?.cancel()
          return send(409, errorPayload('video_credential_unconfirmed'))
        }
        if (content) {
          if (!upstream.body) throw new Error('Missing video content')
          const type = upstream.headers.get('content-type') ?? 'application/octet-stream'
          try { recheckVideo(request.bearerToken, job, source) }
          catch (error) {
            try { await upstream.body.cancel() } catch { /* retain the authorization error */ }
            throw error
          }
          return send(200, guardedBinary(upstream, () => recheckVideo(request.bearerToken, job, source)),
            { 'content-type': /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream' })
        }
        const payload = await readResponse(upstream)
        if (!record(payload)) throw new Error('Invalid video status')
        update(root => {
          const current = root.jobs.find(item => item.id === job.id)
          if (!current || current.sourceId !== job.sourceId || current.upstreamId !== job.upstreamId || current.recordId !== job.recordId) return
          if (typeof payload.status === 'string') current.status = payload.status.slice(0, 40)
          const reported = Number(payload.seconds ?? payload.duration ?? payload.video?.duration)
          const actual = Number.isFinite(reported) && reported > 0 && reported <= 86400 ? Math.ceil(reported) : 0
          const previous = current.accountedSeconds ?? 0
          if (actual > previous) {
            const account = current.ownerId && root.accounts.find(item => item.userId === current.ownerId)
            if (account && current.accountPeriod) ledger(account, current.accountPeriod).videoSeconds += actual - previous
            current.accountedSeconds = actual
            const usageRecord = root.records.find(item => item.id === current.recordId)
            if (usageRecord) usageRecord.videoSeconds = actual
          }
        })
        // Accounting for provider usage is kept even if access changed while
        // polling; the upstream status is only disclosed after revalidation.
        recheckVideo(request.bearerToken, job, source)
        return { ...payload, id: job.id }
      } catch (error) { return publicError(error) }
    })
  }

  function proxy(root, id) {
    const source = root.upstreams.find(row => row.id === id && row.provider === 'cli-proxy')
    if (!source?.managementUrl || !source.managementCredential) fail(404, 'not_found')
    return source
  }
  async function management(source, path, options = {}) {
    const headers = { Authorization: 'Bearer ' + source.managementCredential, Accept: 'application/json' }
    if (options.body) headers['Content-Type'] = 'application/json'
    const response = await fetchUpstream(source, new URL(path, source.managementUrl), {
      ...options, headers, redirect: 'error', signal: AbortSignal.any([active.signal, AbortSignal.timeout(15_000)]),
    })
    if (!response.ok) { await response.body?.cancel(); fail(502, 'proxy_unavailable') }
    return readResponse(response)
  }
  async function syncProxyModels(source, reauthorize) {
    const response = await fetchUpstream(source, providerUrl(source, 'models'), {
      headers: requestHeaders(source), redirect: 'error', signal: AbortSignal.any([active.signal, AbortSignal.timeout(5000)]),
    })
    if (!response.ok) { await response.body?.cancel(); return }
    const catalog = await readResponse(response)
    if (!Array.isArray(catalog?.data) || !await reauthorize()) return
    const models = catalog.data.map(item => item?.id).filter(value => typeof value === 'string' && value.length > 0 &&
      value.length <= 256 && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value))
    update(current => {
      const target = current.upstreams.find(item => item.id === source.id && item.provider === 'cli-proxy')
      if (target) target.models = [...new Set(target.managed ? models : [...target.models, ...models])]
    })
  }
  function updateManagedConnection(source, input) {
    if (!source.managed || !['PUT', 'PATCH'].includes(input.method) || !input.path.startsWith('config')) return
    let value = input.body
    if (input.path === 'config.yaml' && typeof value === 'string') {
      try { value = parseYaml(value) } catch { return }
    }
    let port, managementKey, apiKeys
    if (input.path === 'config' || input.path === 'config.yaml') {
      port = value?.server?.port; managementKey = value?.management?.['secret-key']; apiKeys = value?.access?.['api-keys']
    } else if (input.path === 'config/server') port = value?.port
    else if (input.path === 'config/server/port') port = value
    else if (input.path === 'config/management') managementKey = value?.['secret-key']
    else if (input.path === 'config/management/secret-key') managementKey = value
    else if (input.path === 'config/access') apiKeys = value?.['api-keys']
    else if (input.path === 'config/access/api-keys') apiKeys = value
    const safeKey = key => typeof key === 'string' && key.length > 0 && key.length <= 4096 && !/[\s\p{Cc}]/u.test(key)
    update(root => {
      const settings = root.managedProxy
      const target = root.upstreams.find(item => item.id === source.id && item.managed)
      if (!settings || !target || settings.sourceId !== source.id) return
      if (Number.isInteger(port) && port > 0 && port <= 65535) settings.port = port
      // A configuration read returns the existing bcrypt hash, not a new password.
      if (safeKey(managementKey) && !/^\$2[aby]\$/.test(managementKey)) {
        settings.managementKey = managementKey; target.managementCredential = managementKey
      }
      if (Array.isArray(apiKeys) && safeKey(apiKeys[0])) {
        settings.apiKey = apiKeys[0]; target.credential = apiKeys[0]
      }
    })
  }
  // An administrator can use the complete v8 API, including provider/plugin-specific
  // extensions. The destination is always the configured management origin and path.
  route('gateway/management/:id/request', { permission: 'device:read', method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes },
    mutation(async (_request, { input, params, reauthorize, signal }) => {
      if (!record(input) || Object.keys(input).some(key => !['method', 'path', 'query', 'body', 'format', 'file', 'apiVersion'].includes(key)) ||
          !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(input.method) ||
          input.apiVersion !== undefined && !['v8', 'v0'].includes(input.apiVersion) ||
          typeof input.path !== 'string' || input.path.length > 512 ||
          !input.path.split('/').every(part => /^[A-Za-z0-9._~-]{1,128}$/.test(part) && part !== '.' && part !== '..') ||
          input.query !== undefined && (!record(input.query) || Object.keys(input.query).length > 32) ||
          input.format !== undefined && !['json', 'text', 'bytes'].includes(input.format)) fail(400, 'invalid_input')
      const managementRoot = read(), source = proxy(managementRoot, params.id)
      // The generic administrator API also serves third-party auth providers.
      // Disable the proxy's public callback forwarder while retaining manual
      // callback and device flows through the same pinned management channel.
      const managedAuthStart = isManagedUpstream(source, managementRoot) &&
        (input.apiVersion === 'v0' ? /^[A-Za-z0-9-]+-auth-url$/.test(input.path) : input.path === 'oauth/auth-url')
      const base = new URL(source.managementUrl)
      if (input.apiVersion === 'v0') {
        if (!base.pathname.endsWith('/v8/management/')) fail(400, 'invalid_input')
        base.pathname = base.pathname.slice(0, -'/v8/management/'.length) + '/v0/management/'
      }
      const url = new URL(input.path, base)
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) fail(400, 'invalid_input')
      for (const [key, value] of Object.entries(input.query ?? {})) {
        if (!/^[A-Za-z0-9._~-]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof value) ||
            String(value).length > 4096) fail(400, 'invalid_input')
        url.searchParams.set(key, String(value))
      }
      // CLI Proxy checks a non-empty query parameter before the POST body.
      if (managedAuthStart) url.searchParams.set('is_webui', 'false')
      const headers = { Authorization: 'Bearer ' + source.managementCredential, Accept: 'application/json' }
      let body
      if (input.file !== undefined) {
        if (!record(input.file) || Object.keys(input.file).some(key => !['name', 'type', 'base64', 'fields'].includes(key)) ||
            typeof input.file.name !== 'string' || input.file.name.length > 255 ||
            typeof input.file.base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.file.base64) ||
            input.file.type !== undefined && (typeof input.file.type !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(input.file.type)) ||
            input.file.fields !== undefined && !record(input.file.fields)) fail(400, 'invalid_input')
        const bytes = Buffer.from(input.file.base64, 'base64')
        body = new FormData()
        body.set('file', new Blob([bytes], { type: input.file.type ?? 'application/octet-stream' }), input.file.name)
        for (const [key, value] of Object.entries(input.file.fields ?? {})) {
          if (!/^[A-Za-z0-9_-]{1,80}$/.test(key) || typeof value !== 'string' || value.length > 4096) fail(400, 'invalid_input')
          body.set(key, value)
        }
      } else if (Object.hasOwn(input, 'body')) {
        if (input.method === 'GET') fail(400, 'invalid_input')
        if (input.format === 'text') {
          if (typeof input.body !== 'string') fail(400, 'invalid_input')
          headers['Content-Type'] = input.path === 'config.yaml' ? 'application/yaml' : 'text/plain'
          body = input.body
        } else { headers['Content-Type'] = 'application/json'; body = JSON.stringify(input.body) }
      }
      if (!await reauthorize()) fail(403, 'forbidden')
      const response = await fetchUpstream(source, url, { method: input.method, headers, ...(body !== undefined && { body }),
        redirect: 'error', signal: AbortSignal.any([active.signal, signal, AbortSignal.timeout(60_000)]) })
      if (response.ok) updateManagedConnection(source, input)
      const chunks = []
      let size = 0
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength
        if (size > 16 * 1024 * 1024) throw new Error('Management response too large')
        chunks.push(chunk)
      }
      const bytes = Buffer.concat(chunks)
      const contentType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]
      let result
      if (input.format === 'bytes') result = bytes.toString('base64')
      else {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (contentType === 'application/json' && text) { try { result = JSON.parse(text) } catch { result = text } }
        else result = text
      }
      if (response.ok && input.method !== 'GET' && /^(config|credentials|plugins)(?:\/|$)/.test(input.path)) {
        try {
          await new Promise(resolve => setTimeout(resolve, 300)); await syncProxyModels(source, reauthorize)
          await new Promise(resolve => setTimeout(resolve, 900)); await syncProxyModels(source, reauthorize)
        }
        catch { /* a management change remains valid even when model discovery is unavailable */ }
      }
      if (managedAuthStart && !await reauthorize()) fail(403, 'forbidden')
      return { status: response.status, contentType, result }
    }))
  function sessionGeneration(root, source, session) {
    if (!isManagedUpstream(source, root)) return null
    if (typeof h.assertManagedReady !== 'function' || typeof session?.generation !== 'string' || !session.generation) {
      h.managedOAuthRelay?.cancel(session?.id)
      fail(409, 'oauth_restart_required')
    }
    let generation
    try { generation = h.assertManagedReady(source, root) }
    catch (error) { h.managedOAuthRelay?.cancel(session.id); throw error }
    if (generation !== session.generation) { h.managedOAuthRelay?.cancel(session.id); fail(409, 'oauth_restart_required') }
    return generation
  }
  function oauthSession(root, sourceId, id, principal) {
    const session = root.oauthSessions.find(item => item.id === id && item.sourceId === sourceId && item.ownerId === principal.id &&
      Date.now() - item.createdAt < 30 * 60 * 1000 && (item.expiresAt === undefined || item.expiresAt > Date.now()))
    if (!session) fail(404, 'not_found')
    return session
  }
  function claimCallback(root, params, principal) {
    const session = oauthSession(root, params.id, params.session, principal), source = proxy(root, params.id)
    sessionGeneration(root, source, session)
    if (session.callbackStatus) fail(409, 'oauth_callback_already_submitted')
    session.callbackStatus = 'submitting'
    return { source, session: { ...session } }
  }
  function callbackOutcome(params, principal, status) {
    update(root => {
      const session = oauthSession(root, params.id, params.session, principal)
      if (session.callbackStatus === 'submitting') session.callbackStatus = status
    })
  }
  route('gateway/subscriptions/:id/start', { permission: 'device:read', method: 'POST', body: 'json' }, mutation(async (_request, { input, params, principal, reauthorize }) => {
    if (!record(input) || Object.keys(input).some(key => !['provider', 'mode'].includes(key)) || !oauthProviders.has(input.provider) ||
        input.mode !== undefined && !['automatic', 'manual'].includes(input.mode)) fail(400, 'invalid_input')
    const snapshot = read(), source = proxy(snapshot, params.id), isManaged = isManagedUpstream(source, snapshot)
    const generation = isManaged ? h.assertManagedReady?.(source, snapshot) : null
    if (isManaged && (!generation || typeof generation !== 'string')) fail(503, 'managed_proxy_unavailable')
    let ticket, result, id
    try {
      if (isManaged) {
        if (!h.managedOAuthRelay) fail(503, 'oauth_callback_unavailable')
        h.managedOAuthRelay.cancelStale(source.id, generation)
        if (input.mode === 'automatic') {
          try { ticket = await h.managedOAuthRelay.reserve(input.provider, { sourceId: source.id, generation }) } catch { fail(503, 'oauth_callback_unavailable') }
        }
      }
      result = await management(source, `oauth/auth-url?provider=${encodeURIComponent(input.provider)}&is_webui=${isManaged ? 'false' : 'true'}`)
      let url
      try { url = new URL(result.url) } catch { fail(502, 'proxy_unavailable') }
      if (url.protocol !== 'https:' || url.username || url.password || typeof result.state !== 'string' || !idPattern.test(result.state)) fail(502, 'proxy_unavailable')
      let redirectUri
      if (isManaged) {
        let expected
        try { expected = managedCallbackRedirect(input.provider, snapshot.managedProxy?.port) } catch { fail(502, 'oauth_invalid_redirect') }
        if (expected) {
          let redirect
          try { redirect = new URL(url.searchParams.get('redirect_uri')) } catch { fail(502, 'oauth_invalid_redirect') }
          if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== result.state || url.searchParams.getAll('redirect_uri').length !== 1 ||
              redirect.username || redirect.password || redirect.search || redirect.hash) fail(502, 'oauth_invalid_redirect')
          // A test relay can allocate a synthetic port; real fixed-port relays
          // use the upstream's exact registered redirect. Devin is adapted.
          const actualExpected = ticket && input.provider !== 'devin' ? ticket.redirectUri : expected
          if (redirect.href !== actualExpected) fail(502, 'oauth_invalid_redirect')
          redirectUri = ticket?.redirectUri ?? redirect.href
          if (ticket && input.provider === 'devin') url.searchParams.set('redirect_uri', redirectUri)
        }
      }
      if (!await reauthorize()) fail(403, 'forbidden')
      const seconds = Number.isSafeInteger(result.expires_in) && result.expires_in > 0 ? result.expires_in : 30 * 60
      const lifetimeMs = redirectUri ? 5 * 60 * 1000 : Math.min(seconds * 1000, 30 * 60 * 1000)
      id = randomUUID()
      update(root => {
        const current = proxy(root, source.id)
        if (isManaged && h.assertManagedReady(current, root) !== generation) fail(409, 'oauth_restart_required')
        root.oauthSessions = root.oauthSessions.filter(item => Date.now() - item.createdAt < 30 * 60 * 1000 && (item.expiresAt === undefined || item.expiresAt > Date.now()))
        if (root.oauthSessions.length >= 100) fail(503, 'limit_reached')
        root.oauthSessions.push({ id, sourceId: source.id, ownerId: principal.id, provider: input.provider,
          state: result.state, createdAt: Date.now(), ...(isManaged && { generation, expiresAt: Date.now() + lifetimeMs }),
          ...(redirectUri && { redirectUri }) })
      })
      ticket?.activate({ id, state: result.state, sourceId: source.id, ownerId: principal.id, generation })
      return { id, url: url.href, ...(result.flow === 'device' && { flow: 'device' }),
        ...(typeof result.user_code === 'string' && { userCode: result.user_code.slice(0, 80) }) }
    } catch (error) {
      ticket?.cancel()
      if (id) try { update(root => { root.oauthSessions = root.oauthSessions.filter(item => item.id !== id) }) } catch {}
      // A source may have started an upstream flow before our local commit failed.
      if (result?.state && idPattern.test(result.state)) try {
        const root = read(), current = proxy(root, source.id)
        if (!isManaged || h.assertManagedReady?.(current, root) === generation) {
          await management(current, `oauth/session?state=${encodeURIComponent(result.state)}`, { method: 'DELETE' })
        }
      } catch {}
      throw error
    }
  }))
  route('gateway/subscriptions/:id/status/:session', { permission: 'device:read' }, async (_request, { params, principal, reauthorize }) => {
    let session
    try {
      const root = read()
      session = oauthSession(root, params.id, params.session, principal)
      checkManager(principal)
      const source = proxy(root, params.id), generation = sessionGeneration(root, source, session)
      if (!await reauthorize()) { h.managedOAuthRelay?.cancel(session.id); fail(403, 'forbidden') }
      const relaySession = { id: session.id, state: session.state, sourceId: session.sourceId, ownerId: session.ownerId, generation }
      if (!session.callbackStatus && h.managedOAuthRelay?.hasPayload(relaySession)) {
        const claimed = update(current => claimCallback(current, params, principal))
        const payload = h.managedOAuthRelay.take(relaySession)
        if (!payload) callbackOutcome(params, principal, null)
        else {
          try {
            await management(claimed.source, 'oauth/callback', { method: 'POST', body: JSON.stringify({ provider: claimed.session.provider, ...payload }) })
            callbackOutcome(params, principal, 'submitted')
          } catch (error) { try { callbackOutcome(params, principal, 'uncertain') } catch {} throw error }
          if (!await reauthorize()) fail(403, 'forbidden')
        }
      }
      const currentRoot = read(), currentSession = oauthSession(currentRoot, params.id, params.session, principal), current = proxy(currentRoot, params.id)
      sessionGeneration(currentRoot, current, currentSession)
      const result = await management(current, `oauth/status?state=${encodeURIComponent(currentSession.state)}`)
      if (!await reauthorize()) fail(403, 'forbidden')
      if (result.status === 'ok' || result.status === 'error') h.managedOAuthRelay?.cancel(session.id)
      if (result.status === 'ok') {
        try { await syncProxyModels(current, reauthorize) } catch { /* authorization remains valid if model discovery is unavailable */ }
      }
      return { status: ['wait', 'ok', 'error'].includes(result.status) ? result.status : 'error' }
    } catch (error) {
      if (error instanceof GatewayError && error.status === 403 && session?.ownerId === principal?.id) h.managedOAuthRelay?.cancel(session.id)
      return error instanceof GatewayError ? send(error.status, { error: error.code }) : send(502, { error: 'proxy_unavailable' })
    }
  })
  route('gateway/subscriptions/:id/callback/:session', { permission: 'device:read', method: 'POST', body: 'json' }, mutation(async (_request, { input, params, principal, reauthorize }) => {
    if (!record(input) || Object.keys(input).some(key => key !== 'redirectUrl') || typeof input.redirectUrl !== 'string' || input.redirectUrl.length > 8192) fail(400, 'invalid_input')
    const root = read(), session = oauthSession(root, params.id, params.session, principal), source = proxy(root, params.id)
    const generation = sessionGeneration(root, source, session)
    let callback
    try { callback = new URL(input.redirectUrl) } catch { fail(400, 'invalid_input') }
    if (!['http:', 'https:'].includes(callback.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname) ||
        callback.username || callback.password || callback.searchParams.get('state') !== session.state) fail(400, 'invalid_input')
    if (generation !== null) {
      const expected = session.redirectUri && new URL(session.redirectUri)
      if (!expected || callback.origin !== expected.origin || callback.pathname !== expected.pathname || callback.hash ||
          callback.searchParams.getAll('state').length !== 1 || callback.searchParams.getAll('code').length > 1 ||
          callback.searchParams.getAll('error').length > 1 || callback.searchParams.has('code') === callback.searchParams.has('error')) fail(400, 'invalid_input')
      const claimed = update(current => claimCallback(current, params, principal))
      h.managedOAuthRelay?.cancel(session.id)
      try {
        await management(claimed.source, 'oauth/callback', { method: 'POST',
          body: JSON.stringify({ provider: session.provider, redirect_url: callback.href }) })
        callbackOutcome(params, principal, 'submitted')
      } catch (error) { try { callbackOutcome(params, principal, 'uncertain') } catch {} throw error }
      if (!await reauthorize()) fail(403, 'forbidden')
    } else await management(source, 'oauth/callback', { method: 'POST', body: JSON.stringify({ provider: session.provider, redirect_url: callback.href }) })
    return { ok: true }
  }))
  route('gateway/subscriptions/:id/session/:session', { permission: 'device:read', method: 'DELETE' }, mutation(async (_request, { params, principal }) => {
    const root = read(), session = oauthSession(root, params.id, params.session, principal), source = proxy(root, params.id)
    h.managedOAuthRelay?.cancel(session.id)
    // Local cleanup succeeds even if the proxy is no longer available.
    try {
      sessionGeneration(root, source, session)
      await management(source, `oauth/session?state=${encodeURIComponent(session.state)}`, { method: 'DELETE' })
    } catch {}
    update(current => { current.oauthSessions = current.oauthSessions.filter(item => item.id !== session.id) })
    return { ok: true }
  }))

}
