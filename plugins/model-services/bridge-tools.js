import { providerBrand } from './provider-brand.js'
import { validateDeepseekJson } from './deepseek-tools.js'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key))
const modelFor = { text_recognition: 'deepseek-tool-ocr', web_search: 'deepseek-tool-search', web_fetch: 'deepseek-tool-fetch' }

export function createBridgeToolExecutor(h) {
  const { read, reserve, resolveModel, fetchUpstream, active, fail, send, errorPayload, readResponse,
    settled, unknown, publicError, requestHeaders, recheckResponse } = h
  return async function execute(request, { signal }, task) {
    let reservation
    try {
      const actual = resolveModel(read(), task.model).model
      const transcription = task.capability === 'speech_to_text'
      const deepseek = transcription ? actual === 'deepseek-tool-asr' : actual === modelFor[task.capability]
      if (!transcription && !deepseek) fail(400, 'unsupported_capability')
      const adapter = Object.keys(task.adapterOptions)[0]
      const requested = deepseek ? 'deepseek' : 'openai-compatible'
      if (adapter && adapter !== requested) fail(400, 'adapter_mismatch')
      const options = task.adapterOptions[requested] ?? {}
      if (!only(options, task.capability === 'web_search' && deepseek ? ['ori_question', 'localization'] : []))
        fail(400, 'unsupported_parameter')
      let body, path, headers
      if (deepseek && transcription) {
        if (task.language !== undefined || task.prompt !== undefined || task.file.blob.size > 8 * 1024 * 1024) fail(400, 'unsupported_parameter')
        body = new FormData(); body.append('file', task.file.blob, task.file.filename); path = '/v1/tools/asr'
      } else if (transcription) {
        body = new FormData(); body.append('file', task.file.blob, task.file.filename); body.append('model', actual)
        if (task.language !== undefined) body.append('language', task.language)
        if (task.prompt !== undefined) body.append('prompt', task.prompt)
        body.append('response_format', 'json'); path = 'audio/transcriptions'
      } else if (task.capability === 'text_recognition') {
        body = new FormData(); body.append('purpose', task.mode === 'layout' ? 'rich_layout_recognition' : 'text_recognition')
        body.append('file', task.file.blob, task.file.filename); path = '/v1/tools/ocr'
      } else if (task.capability === 'web_search') {
        body = { query: task.query, ...(task.limit !== undefined && { count: task.limit }),
          ...(task.includeContent !== undefined && { need_content: task.includeContent }), ...options }
        validateDeepseekJson('search', body, fail); path = '/v1/tools/search'
      } else {
        body = { url: task.url }; validateDeepseekJson('fetch', body, fail); path = '/v1/tools/fetch'
      }
      if (!(body instanceof FormData)) { body = JSON.stringify(body); headers = { 'Content-Type': 'application/json' } }
      reservation = reserve(request.bearerToken, { model: task.model, capability: transcription ? 'audio' : 'tool',
        operation: transcription ? 'transcription' : undefined, audioRequests: transcription ? 1 : 0, toolRequests: deepseek ? 1 : 0,
        sourceFilter: source => deepseek ? providerBrand(source) === 'deepseek' :
          ['openai-compatible', 'cli-proxy'].includes(source.provider ?? 'openai-compatible') })
      // The source may be selected by a qualified model ID; preserve its actual model name.
      if (transcription && !deepseek) body.set('model', reservation.upstreamModel)
      const timeout = task.capability === 'text_recognition' ? 180000 : transcription ? 600000 : 120000
      const upstream = await fetchUpstream(reservation.source, new URL(path, reservation.source.baseUrl), {
        method: 'POST', headers: { ...requestHeaders(reservation.source), ...headers }, body, redirect: 'error',
        signal: AbortSignal.any([active.signal, signal, AbortSignal.timeout(timeout)].filter(Boolean)),
      })
      if (!upstream.ok) {
        await upstream.body?.cancel(); unknown(reservation.recordId)
        return send(upstream.status === 402 ? 402 : 502, errorPayload(upstream.status === 402 ? 'upstream_payment_required' : 'upstream_error'))
      }
      const payload = await readResponse(upstream)
      let output
      if (transcription) {
        if (!record(payload) || typeof payload.text !== 'string') throw new Error('invalid_transcription')
        const duration = deepseek ? Number.isSafeInteger(payload.duration_ms) && payload.duration_ms >= 0 ? payload.duration_ms / 1000 : null :
          typeof payload.duration === 'number' && Number.isFinite(payload.duration) && payload.duration >= 0 ? payload.duration : null
        output = { object: 'speech_to_text', text: payload.text, ...(duration !== null && { duration_seconds: duration }) }
      } else if (task.capability === 'text_recognition') {
        if (!record(payload) || !Array.isArray(payload.pages) || payload.pages.length > 1000 || payload.page_count !== payload.pages.length ||
            payload.pages.some(page => !record(page) || !Number.isSafeInteger(page.index) || typeof page.text !== 'string' || !['stop', 'length'].includes(page.finish_reason)))
          throw new Error('invalid_ocr')
        const pages = payload.pages.map(page => ({ index: page.index, text: page.text, complete: page.finish_reason === 'stop' }))
        output = { object: 'text_recognition', text: pages.map(page => page.text).join('\n\n'), pages }
      } else if (task.capability === 'web_search') {
        if (!record(payload) || !Array.isArray(payload.results) || payload.results.length > 50 ||
            payload.results.some(item => !record(item) || typeof item.title !== 'string' || typeof item.url !== 'string')) throw new Error('invalid_search')
        output = { object: 'web_search', results: payload.results.map(item => ({ title: item.title, url: item.url,
          ...(typeof item.snippet === 'string' && { snippet: item.snippet }), ...(typeof item.summary === 'string' && { summary: item.summary }),
          ...(typeof item.content === 'string' && { content: item.content }), ...(typeof item.date === 'string' && { date: item.date }) })) }
      } else {
        if (!record(payload) || typeof payload.title !== 'string' || typeof payload.content !== 'string') throw new Error('invalid_fetch')
        output = { object: 'web_fetch', url: task.url, title: payload.title, content: payload.content }
      }
      settled(reservation.recordId, deepseek ? null : h.usageFrom(payload), { media: true, unitsOnly: true })
      recheckResponse(request.bearerToken, reservation, task.model, transcription ? 'audio' : 'tool')
      return output
    } catch (error) {
      if (reservation) unknown(reservation.recordId)
      return publicError(error)
    }
  }
}
