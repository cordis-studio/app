import { Readable } from 'node:stream'
import { deepseekTools } from './deepseek-catalog.js'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fields = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.includes(key))
const count = value => [...value].length
const nonblank = (value, max) => typeof value === 'string' && value.trim().length > 0 && count(value) <= max

export function validateDeepseekJson(path, value, fail) {
    if (path === 'search') {
      if (!fields(value, ['query', 'count', 'ori_question', 'localization', 'need_content']) || !nonblank(value.query, 128) ||
          value.count !== undefined && (!Number.isSafeInteger(value.count) || value.count < 1 || value.count > 50) ||
          value.ori_question != null && !nonblank(value.ori_question, 128) ||
          value.localization !== undefined && (typeof value.localization !== 'string' || value.localization.length > 64) ||
          value.need_content !== undefined && typeof value.need_content !== 'boolean') fail(400, 'invalid_request')
    } else if (path === 'fetch') {
      if (!fields(value, ['url']) || typeof value.url !== 'string' || value.url.length > 8192) fail(400, 'invalid_request')
      let url
      try { url = new URL(value.url) } catch { fail(400, 'invalid_request') }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) fail(400, 'invalid_request')
    } else if (path === 'tts') {
      if (!fields(value, ['text', 'voice_id', 'format', 'filter_markdown']) || !nonblank(value.text, 10000) ||
          [...value.text].reduce((total, character) => total + (/\p{Script=Han}/u.test(character) ? 2 : 1), 0) > 10000 ||
          value.voice_id !== undefined && !['stella', 'tide'].includes(value.voice_id) ||
          value.format !== undefined && !['wav', 'pcm'].includes(value.format) ||
          value.filter_markdown !== undefined && typeof value.filter_markdown !== 'boolean') fail(400, 'invalid_request')
    }
}

export function registerDeepseekTools(ctx, h) {
  const { route } = ctx
  const { read, reserve, requireKey, modelAllowed, sourceAllowed, sourceSupports, routingKey, fetcher, active, fail, publicError,
    send, errorPayload, readResponse, settled, unknown, isActiveUser, recheckResponse, guardStream } = h

  function selectedUpstream(request) {
    const query = new URL(request.url ?? '/', 'http://localhost').searchParams
    if ([...query.keys()].some(key => key !== 'upstream') || query.getAll('upstream').length > 1) fail(400, 'invalid_request')
    const value = query.get('upstream')
    if (value !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) fail(400, 'invalid_request')
    return value
  }
  function validateMultipart(request, path) {
    const type = request.headers['content-type'] ?? ''
    if (!/^multipart\/form-data;\s*boundary=/i.test(type)) fail(415, 'invalid_request')
    const maximum = (path === 'asr' ? 8 : 100) * 1024 * 1024 + 65536
    if (Number(request.headers['content-length']) > maximum) fail(413, 'request_too_large')
    return { type, maximum }
  }
  function inputStream(body, maximum, check) {
    return Readable.from((async function * () {
      let size = 0
      for await (const chunk of body) {
        check()
        size += chunk.byteLength
        if (size > maximum) throw new Error('request_too_large')
        yield Buffer.from(chunk)
      }
    })())
  }
  function failedUpstream(response) {
    const status = response.status
    const code = status === 402 ? 'upstream_payment_required' : status === 429 ? 'upstream_rate_limited' :
      status === 401 ? 'upstream_unauthorized' : status === 413 ? 'request_too_large' :
        status === 400 ? 'invalid_request' : status === 403 ? 'upstream_forbidden' : status === 404 ? 'upstream_not_found' : 'upstream_error'
    const mapped = [400, 402, 403, 404, 413, 429].includes(status) ? status : 502
    return send(mapped, errorPayload(code))
  }

  route('v1/deepseek/tools', { public: true, bearer: true }, request => {
    try {
      const root = read(), key = requireKey(root, request.bearerToken, isActiveUser), selection = selectedUpstream(request)
      return { object: 'list', data: deepseekTools.filter(item => modelAllowed(root, key, selection ? `cordiss:${selection}:${item.id}` : item.id) &&
        root.upstreams.some(source => (!selection || routingKey(source) === selection) && sourceAllowed(root, key, source, selection ? `cordiss:${selection}:${item.id}` : item.id) && sourceSupports(source, item.id, 'tool')))
        .map(item => ({ id: item.id, capability: item.capability, method: 'POST', path: '/deepseek/' + item.path, documentation: item.documentation })) }
    } catch (error) { return publicError(error) }
  })

  for (const tool of deepseekTools) {
    const multipart = ['asr', 'ocr'].includes(tool.path)
    route('v1/deepseek/' + tool.path, { public: true, bearer: true, method: 'POST',
      ...(!multipart && { body: 'json', maxBodyBytes: 65536 }) }, async (request, { input, signal }) => {
      let reservation
      try {
        requireKey(read(), request.bearerToken, isActiveUser)
        const selection = selectedUpstream(request)
        if (!multipart) validateDeepseekJson(tool.path, input, fail)
        const upload = multipart ? validateMultipart(request, tool.path) : null
        const requestedModel = selection ? `cordiss:${selection}:${tool.id}` : tool.id
        reservation = reserve(request.bearerToken, { model: requestedModel, capability: 'tool', toolRequests: 1,
          audioRequests: ['asr', 'tts'].includes(tool.path) ? 1 : 0,
          ...(selection && { sourceFilter: source => routingKey(source) === selection }) })
        const check = () => recheckResponse(request.bearerToken, reservation, requestedModel, 'tool')
        const headers = { Authorization: 'Bearer ' + reservation.source.credential,
          Accept: tool.path === 'tts' ? 'audio/wav, audio/pcm' : 'application/json',
          'Content-Type': multipart ? upload.type : 'application/json' }
        const timeout = tool.path === 'ocr' ? 180000 : tool.path === 'asr' ? 600000 : tool.path === 'tts' ? 31 * 60 * 1000 : 120000
        const upstream = await fetcher('https://api.deepseek.com/v1/tools/' + tool.path, {
          method: 'POST', headers, body: multipart ? inputStream(request.body, upload.maximum, check) : JSON.stringify(input),
          ...(multipart && { duplex: 'half' }), redirect: 'error', signal: AbortSignal.any([active.signal, signal, AbortSignal.timeout(timeout)].filter(Boolean)),
        })
        if (!upstream.ok) { await upstream.body?.cancel(); unknown(reservation.recordId); return failedUpstream(upstream) }
        if (tool.path === 'tts') {
          if (!upstream.body) throw new Error('missing_audio')
          await guardStream(upstream, check)
          const stream = Readable.from((async function * () {
            let complete = false
            try { for await (const chunk of upstream.body) { check(); yield Buffer.from(chunk) } complete = true }
            finally { if (complete) settled(reservation.recordId, null, { media: true, unitsOnly: true }); else unknown(reservation.recordId) }
          })())
          return send(200, stream, { 'content-type': input.format === 'pcm' ? 'audio/pcm' : 'audio/wav' })
        }
        const payload = await readResponse(upstream)
        settled(reservation.recordId, null, { media: true, unitsOnly: true })
        check()
        return payload
      } catch (error) {
        if (reservation) unknown(reservation.recordId)
        return publicError(error)
      }
    })
  }
}
