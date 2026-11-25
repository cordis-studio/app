import {
  actionFailureMessage, actionsPath, isActionId, isActionMetadata, isJsonObject, isBearerToken,
  maxActionRequestBytes, maxActionResponseBytes,
} from '@personal-platform/action-protocol'

export { isActionId }

const errors = new Map([
  [400, ['invalid_input', 'The API rejected the action input.']],
  [401, ['authentication_required', 'CordisS requires a valid API key.']],
  [403, ['forbidden', 'The API key lacks permission for this request.']],
  [404, ['not_found', 'CordisS could not find this resource.']],
  [405, ['method_not_allowed', 'The API rejected the request method.']],
  [413, ['payload_too_large', 'The API rejected the request size.']],
  [415, ['unsupported_media_type', 'The API rejected the request media type.']],
  [503, ['authorization_unavailable', 'CordisS authorization is unavailable.']],
])

const internalErrors = new Map([
  ['catalog_too_large', 'The authorized CordisS action catalog exceeds the response limit.'],
  ['invalid_output', 'CordisS did not produce a valid action result.'],
  ['internal_error', 'CordisS could not complete the request.'],
])

export class ApiError extends Error {
  constructor(code, message, status) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

export function isLoopback(url) {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
}

export function parseBaseUrl(value) {
  const error = new ApiError('invalid_config', 'Use an HTTP loopback origin or an HTTPS origin.')
  let url
  try {
    if (typeof value !== 'string') throw error
    url = new URL(value)
  } catch {
    throw error
  }
  if (url.username || url.password || url.href !== url.origin + '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url)))) throw error
  return url
}

async function readResponse(response) {
  const invalid = new ApiError('invalid_response', 'CordisS returned an invalid JSON response.', response.status)
  if (response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
      !response.body || Number(response.headers.get('content-length')) > maxActionResponseBytes) {
    await response.body?.cancel().catch(() => {})
    throw invalid
  }

  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxActionResponseBytes) {
        await reader.cancel().catch(() => {})
        throw invalid
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  try {
    const bytes = Buffer.concat(chunks, size)
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw invalid
  }
}

async function httpError(response) {
  if (response.status >= 400) {
    let details
    try {
      details = await readResponse(response)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
    }
    const message = response.status === 500
      ? internalErrors.get(details?.error)
      : actionFailureMessage(response.status, details?.error)
    if (message) return new ApiError(details.error, message, response.status)
  } else {
    await response.body?.cancel().catch(() => {})
  }
  const [code, message] = errors.get(response.status) ?? ['http_error', 'CordisS returned an HTTP error.']
  return new ApiError(code, message, response.status)
}

export function createApiClient({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 10_000 }) {
  const origin = parseBaseUrl(baseUrl)
  if (apiKey !== undefined && !isBearerToken(apiKey)) {
    throw new ApiError('invalid_config', 'The API key must be a valid Bearer token.')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new ApiError('invalid_config', 'The API timeout must be a positive number of milliseconds.')
  }

  async function request(path, { protectedAction = false, body, signal, transform } = {}) {
    const headers = { Accept: 'application/json' }
    if (protectedAction && apiKey !== undefined) headers.Authorization = `Bearer ${apiKey}`
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const timeout = AbortSignal.timeout(timeoutMs)
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const response = await fetchImpl(new URL(path, origin), {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body,
        signal: abort,
        redirect: 'manual',
        cache: 'no-store',
      })
      if (!response.ok) throw await httpError(response)
      const payload = await readResponse(response)
      const result = transform(payload)
      if (result === undefined) {
        throw new ApiError('invalid_response', 'CordisS returned an unexpected response shape.', response.status)
      }
      return result
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (signal?.aborted) throw new ApiError('request_cancelled', 'The CordisS request was cancelled.')
      if (timeout.aborted) throw new ApiError('request_timeout', 'CordisS did not respond before the timeout.')
      throw new ApiError('network_error', 'Could not connect to CordisS.')
    }
  }

  return {
    status: ({ signal } = {}) => request('/v1/status', {
      signal,
      transform: value => isJsonObject(value) && typeof value.status === 'string' ? value : undefined,
    }),
    hello: ({ signal } = {}) => request('/v1/plugins/example/hello', {
      signal,
      transform: value => isJsonObject(value) && typeof value.message === 'string' ? value : undefined,
    }),
    listActions: ({ signal } = {}) => request(actionsPath, {
      signal,
      protectedAction: true,
      transform(value) {
        if (!isJsonObject(value) || !Array.isArray(value.actions) || !value.actions.every(isActionMetadata)) {
          return undefined
        }
        const ids = new Set(value.actions.map(action => action.id))
        if (ids.size !== value.actions.length) return undefined
        return value.actions.map(({ id, title, description, inputSchema, outputSchema, readOnly }) => ({
          id, title, description, inputSchema, outputSchema, readOnly,
        }))
      },
    }),
    async executeAction(id, input = {}, { signal } = {}) {
      if (!isActionId(id) || !isJsonObject(input)) {
        throw new ApiError('invalid_input', 'Pass a valid action ID and an input object.')
      }
      let body
      try {
        body = JSON.stringify({ input })
        if (!isJsonObject(JSON.parse(body).input)) throw new Error()
      } catch {
        throw new ApiError('invalid_input', 'Action input must serialize as a JSON object.')
      }
      if (Buffer.byteLength(body) > maxActionRequestBytes) {
        throw new ApiError('invalid_input', 'Action request must fit within 64 KiB.')
      }
      return request(`${actionsPath}/${id}`, {
        signal,
        protectedAction: true,
        body,
        transform: value => isJsonObject(value) && isJsonObject(value.result) ? value.result : undefined,
      })
    },
  }
}
