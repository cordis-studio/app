import { providerBrand } from './provider-brand.js'

// Fish Audio falls back to a different (potentially paid) model for unknown
// model headers. Only explicitly verified identifiers are allowed here.
export const fishAudioModels = new Set(['s1', 's2-pro', 's2.1-pro', 's2.1-pro-free', 'drama-3', 's3-pro'])

const formats = new Set(['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'])
const fishFields = new Set(['model', 'input', 'voice', 'response_format', 'speed', 'stream_format', 'latency', 'sample_rate'])
const rates = {
  mp3: new Set([32000, 44100]),
  wav: new Set([8000, 16000, 24000, 32000, 44100]),
  pcm: new Set([8000, 16000, 24000, 32000, 44100]),
  opus: new Set([48000]),
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
function fields(value, allowed, fail) {
  if (!record(value)) fail(400, 'invalid_request')
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'unsupported_parameter')
}

// The internal representation describes the task, never a particular vendor.
// Every additional client protocol should translate into this structure first.
function speech(model, text, voice, format, speed, adapterOptions, fail) {
  if (!validId(model) || typeof text !== 'string' || !text.length || !validId(voice) ||
      !formats.has(format) || speed !== undefined &&
      (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.25 || speed > 4)) fail(400, 'invalid_request')
  if (!record(adapterOptions)) fail(400, 'invalid_request')
  const names = Object.keys(adapterOptions)
  if (names.length > 1 || names.some(name => !['fish-audio', 'openai-compatible', 'deepseek'].includes(name))) fail(400, 'unsupported_parameter')
  if (names.some(name => !record(adapterOptions[name]))) fail(400, 'invalid_request')
  return { capability: 'text_to_speech', model, text, voice, format, speed, adapterOptions }
}

export function parseBridgeSpeech(input, fail) {
  fields(input.input, ['text'], fail)
  fields(input.output, ['voice', 'format', 'speed'], fail)
  return speech(input.model, input.input.text, input.output.voice, input.output.format ?? 'mp3',
    input.output.speed, input.adapter_options ?? {}, fail)
}

function parseOpenAISpeech(input, fail) {
  if (Object.keys(input).some(key => !fishFields.has(key))) fail(400, 'unsupported_parameter')
  if (input.stream_format !== undefined && input.stream_format !== 'audio') fail(400, 'unsupported_parameter')
  const fishOptions = { ...(input.latency !== undefined && { latency: input.latency }),
    ...(input.sample_rate !== undefined && { sample_rate: input.sample_rate }) }
  return speech(input.model, input.input, input.voice, input.response_format ?? 'mp3', input.speed,
    Object.keys(fishOptions).length ? { 'fish-audio': fishOptions } : {}, fail)
}

function optionsFor(request, name, fail) {
  const entries = Object.entries(request.adapterOptions)
  if (entries.length && entries[0][0] !== name) fail(400, 'adapter_mismatch')
  return entries.length ? entries[0][1] : {}
}
function selectedFields(options, allowed, common, fail) {
  if (Object.keys(options).some(key => common.includes(key))) fail(400, 'parameter_conflict')
  fields(options, allowed, fail)
}
function fishSpeech(request, fail) {
  const options = optionsFor(request, 'fish-audio', fail)
  selectedFields(options, ['latency', 'sample_rate', 'temperature', 'top_p', 'chunk_length', 'normalize', 'language',
    'mp3_bitrate', 'opus_bitrate', 'volume', 'normalize_loudness'],
  ['model', 'input', 'text', 'voice', 'reference_id', 'format', 'response_format', 'speed', 'prosody'], fail)
  if (!fishAudioModels.has(request.model)) fail(400, 'unsupported_model')
  if (!Object.hasOwn(rates, request.format)) fail(400, 'unsupported_parameter')
  if (request.speed !== undefined && (request.speed < 0.5 || request.speed > 2)) fail(400, 'unsupported_parameter')
  if (options.latency !== undefined && !['normal', 'balanced', 'low'].includes(options.latency) ||
      options.sample_rate !== undefined && !rates[request.format].has(options.sample_rate) ||
      options.temperature !== undefined && (typeof options.temperature !== 'number' || !Number.isFinite(options.temperature) || options.temperature < 0 || options.temperature > 1) ||
      options.top_p !== undefined && (typeof options.top_p !== 'number' || !Number.isFinite(options.top_p) || options.top_p < 0 || options.top_p > 1) ||
      options.chunk_length !== undefined && (!Number.isSafeInteger(options.chunk_length) || options.chunk_length < 100 || options.chunk_length > 300) ||
      options.normalize !== undefined && typeof options.normalize !== 'boolean' ||
      options.normalize_loudness !== undefined && typeof options.normalize_loudness !== 'boolean' ||
      options.volume !== undefined && (typeof options.volume !== 'number' || !Number.isFinite(options.volume)) ||
      options.language !== undefined && (typeof options.language !== 'string' || !/^[A-Za-z0-9_-]{0,35}$/.test(options.language)) ||
      options.mp3_bitrate !== undefined && (request.format !== 'mp3' || ![64, 128, 192].includes(options.mp3_bitrate)) ||
      options.opus_bitrate !== undefined && (request.format !== 'opus' || ![-1000, 24000, 32000, 48000, 64000].includes(options.opus_bitrate))) fail(400, 'unsupported_parameter')
  const { volume, normalize_loudness, ...fishOptions } = options
  const prosody = { ...(request.speed !== undefined && { speed: request.speed }),
    ...(volume !== undefined && { volume }), ...(normalize_loudness !== undefined && { normalize_loudness }) }
  return { path: 'tts', headers: { model: request.model }, body: {
    text: request.text, reference_id: request.voice, format: request.format, ...fishOptions,
    ...(Object.keys(prosody).length && { prosody }),
  } }
}

function compatibleSpeech(request, fail) {
  const options = optionsFor(request, 'openai-compatible', fail)
  selectedFields(options, ['instructions'], ['model', 'input', 'text', 'voice', 'format', 'response_format', 'speed'], fail)
  if (options.instructions !== undefined && (typeof options.instructions !== 'string' || options.instructions.length > 4096)) fail(400, 'invalid_request')
  if (options.instructions !== undefined && ['tts-1', 'tts-1-hd'].includes(request.model)) fail(400, 'unsupported_parameter')
  return { path: 'audio/speech', headers: {}, body: { model: request.model, input: request.text,
    voice: request.voice, response_format: request.format, ...(request.speed !== undefined && { speed: request.speed }), ...options } }
}

function deepseekSpeech(request, fail) {
  const options = optionsFor(request, 'deepseek', fail)
  selectedFields(options, ['filter_markdown'], ['model', 'input', 'text', 'voice', 'voice_id', 'format', 'response_format', 'speed'], fail)
  if (request.model !== 'deepseek-tool-tts') fail(400, 'unsupported_model')
  if (!['stella', 'tide'].includes(request.voice) || !['wav', 'pcm'].includes(request.format) ||
      request.speed !== undefined && request.speed !== 1 ||
      options.filter_markdown !== undefined && typeof options.filter_markdown !== 'boolean') fail(400, 'unsupported_parameter')
  if ([...request.text].reduce((sum, character) => sum + (/\p{Script=Han}/u.test(character) ? 2 : 1), 0) > 10000)
    fail(400, 'invalid_request')
  const body = { text: request.text, voice_id: request.voice, format: request.format, ...options }
  if (Buffer.byteLength(JSON.stringify(body)) > 65536) fail(413, 'request_too_large')
  return { path: '/v1/tools/tts', headers: {}, body }
}

const adapters = { 'fish-audio': fishSpeech, 'openai-compatible': compatibleSpeech, 'cli-proxy': compatibleSpeech }
export function speechAdapterName(source, model) {
  if (providerBrand(source) === 'deepseek' && model === 'deepseek-tool-tts') return 'deepseek'
  return source.provider === 'cli-proxy' || !source.provider ? 'openai-compatible' : source.provider
}
export function prepareBridgeSpeech(source, request, fail) {
  if (providerBrand(source) === 'deepseek' && request.model === 'deepseek-tool-tts') return deepseekSpeech(request, fail)
  const adapter = adapters[source.provider ?? 'openai-compatible']
  if (!adapter) fail(400, 'unsupported_capability')
  return adapter(request, fail)
}

// Keep native OpenAI-compatible requests unchanged; Fish uses the shared task
// representation and rejects fields that cannot be expressed without loss.
export function prepareOpenAISpeech(source, input, fail) {
  return source.provider === 'fish-audio' || providerBrand(source) === 'deepseek' && input.model === 'deepseek-tool-tts'
    ? prepareBridgeSpeech(source, parseOpenAISpeech(input, fail), fail)
    : { path: 'audio/speech', headers: {}, body: input }
}

// The independent native route preserves Fish JSON parameters, including
// multi-speaker references. Inline audio references require MessagePack and
// are explicitly rejected by this JSON-only route.
export function prepareFishNative(input, fail) {
  if (!record(input) || !validId(input.model) || typeof input.text !== 'string' || !input.text.length) fail(400, 'invalid_request')
  if (!fishAudioModels.has(input.model)) fail(400, 'unsupported_model')
  if (input.references !== undefined && input.references !== null) fail(400, 'unsupported_parameter')
  const { model, ...body } = input
  return { path: 'tts', headers: { model }, body }
}
