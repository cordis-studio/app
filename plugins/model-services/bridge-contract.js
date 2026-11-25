import { parseBridgeSpeech } from './speech-providers.js'

const fields = new Set(['capability', 'model', 'input', 'output', 'adapter_options'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clean = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key))
const maxFileBytes = 24 * 1024 * 1024

function fileInput(value, uploaded, fail) {
  if (uploaded && value !== undefined) fail(400, 'parameter_conflict')
  let blob, filename
  if (uploaded) {
    if (!(uploaded instanceof Blob)) fail(400, 'invalid_request')
    blob = uploaded
    filename = typeof uploaded.name === 'string' ? uploaded.name : 'upload'
  } else {
    if (!only(value, ['data', 'filename', 'mime_type']) || typeof value.data !== 'string' || !value.data ||
        value.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) fail(400, 'invalid_request')
    const bytes = Buffer.from(value.data, 'base64')
    if (bytes.toString('base64') !== value.data) fail(400, 'invalid_request')
    if (bytes.length > maxFileBytes) fail(413, 'request_too_large')
    if (value.mime_type !== undefined && (typeof value.mime_type !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(value.mime_type)))
      fail(400, 'invalid_request')
    filename = value.filename ?? 'upload'
    blob = new Blob([bytes], { type: value.mime_type ?? 'application/octet-stream' })
  }
  if (!clean(filename, 255) || /[\\/]/u.test(filename) || blob.size === 0 || blob.size > maxFileBytes) fail(400, 'invalid_request')
  return { blob, filename }
}

function options(value, fail) {
  if (value === undefined) return {}
  if (!record(value) || Object.keys(value).length > 1 ||
      Object.keys(value).some(key => !['deepseek', 'openai-compatible', 'fish-mcp'].includes(key)) ||
      Object.values(value).some(item => !record(item))) fail(400, 'unsupported_parameter')
  return value
}

function parseTool(input, uploaded, fail) {
  if (!clean(input.model, 512) || !record(input.input) || input.output !== undefined && !only(input.output, [])) fail(400, 'invalid_request')
  const adapterOptions = options(input.adapter_options, fail)
  const { capability, model } = input
  if (capability === 'speech_to_text') {
    if (!only(input.input, ['file', 'language', 'prompt'])) fail(400, 'unsupported_parameter')
    if (input.input.language !== undefined && !clean(input.input.language, 35) ||
        input.input.prompt !== undefined && (typeof input.input.prompt !== 'string' || input.input.prompt.length > 4096)) fail(400, 'invalid_request')
    return { capability, model, file: fileInput(input.input.file, uploaded, fail), language: input.input.language,
      prompt: input.input.prompt, adapterOptions }
  }
  if (capability === 'text_recognition') {
    if (!only(input.input, ['file', 'mode']) || input.input.mode !== undefined && !['text', 'layout'].includes(input.input.mode))
      fail(400, 'unsupported_parameter')
    return { capability, model, file: fileInput(input.input.file, uploaded, fail), mode: input.input.mode ?? 'text', adapterOptions }
  }
  if (uploaded) fail(400, 'unsupported_parameter')
  if (capability === 'web_search') {
    if (!only(input.input, ['query', 'limit', 'include_content']) || !clean(input.input.query, 128) ||
        input.input.limit !== undefined && (!Number.isSafeInteger(input.input.limit) || input.input.limit < 1 || input.input.limit > 50) ||
        input.input.include_content !== undefined && typeof input.input.include_content !== 'boolean') fail(400, 'invalid_request')
    return { capability, model, query: input.input.query, limit: input.input.limit, includeContent: input.input.include_content, adapterOptions }
  }
  if (capability === 'web_fetch') {
    if (!only(input.input, ['url']) || !clean(input.input.url, 8192)) fail(400, 'invalid_request')
    let url
    try { url = new URL(input.input.url) } catch { fail(400, 'invalid_request') }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) fail(400, 'invalid_request')
    return { capability, model, url: input.input.url, adapterOptions }
  }
  fail(400, 'unsupported_capability')
}

export function parseBridgeRequest(input, fail, uploaded = null) {
  if (!record(input)) fail(400, 'invalid_request')
  if (Object.keys(input).some(key => !fields.has(key))) fail(400, 'unsupported_parameter')
  if (input.capability === 'text_to_speech') {
    if (uploaded) fail(400, 'unsupported_parameter')
    return parseBridgeSpeech(input, fail)
  }
  if (!['speech_to_text', 'text_recognition', 'web_search', 'web_fetch'].includes(input.capability)) fail(400, 'unsupported_capability')
  return parseTool(input, uploaded, fail)
}
