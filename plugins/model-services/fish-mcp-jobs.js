import { createHash, randomUUID } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { fetchFishAudio } from './fish-mcp-audio.js'

const resource = 'https://api.fish.audio/mcp'
const model = 'fish-mcp-tts'
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const fingerprint = value => createHash('sha256').update(value).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Do not retry tool calls: after a lost response the service may have charged.
export async function openFishClient(token, fetcher, signal) {
  const client = new Client({ name: 'CordisS model services', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    authProvider: { token: async () => token }, fetch: fetcher,
    requestInit: { redirect: 'error' },
    onInsufficientScope: 'throw', maxStepUpRetries: 0,
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  })
  try {
    await client.connect(transport, { signal, timeout: 20000 })
    return client
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
}

// Accept documented structured results only; never guess a URL out of free text.
export function parseFishSpeech(result) {
  if (!object(result) || result.isError) throw new Error('invalid_speech_result')
  let payload = result.structuredContent
  if (!object(payload)) {
    const entries = Array.isArray(result.content) ? result.content.filter(item => item?.type === 'text' && typeof item.text === 'string') : []
    if (entries.length !== 1 || entries[0].text.length > 1024 * 1024) throw new Error('invalid_speech_result')
    try { payload = JSON.parse(entries[0].text) } catch { throw new Error('invalid_speech_result') }
  }
  if (!object(payload)) throw new Error('invalid_speech_result')
  const clips = []
  const add = value => {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('invalid_speech_result')
    let url
    try { url = new URL(value) } catch { throw new Error('invalid_speech_result') }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('invalid_speech_result')
    clips.push(value)
  }
  if (payload.clips !== undefined) {
    if (!Array.isArray(payload.clips)) throw new Error('invalid_speech_result')
    for (const clip of payload.clips) add(typeof clip === 'string' ? clip : clip?.audio_url)
  } else if (payload.audio_urls !== undefined) {
    if (!Array.isArray(payload.audio_urls)) throw new Error('invalid_speech_result')
    for (const url of payload.audio_urls) add(url)
  } else if (payload.audio_url !== undefined) add(payload.audio_url)
  if (clips.length > 100) throw new Error('invalid_speech_result')
  const taskId = payload.task_id
  if (taskId !== undefined && (typeof taskId !== 'string' || !idPattern.test(taskId))) throw new Error('invalid_speech_result')
  if (clips.length) return { status: 'completed', clips, taskId: taskId ?? null }
  if (taskId && !['failed', 'cancelled', 'error'].includes(payload.status)) return { status: 'running', clips: [], taskId }
  throw new Error('invalid_speech_result')
}

export function registerFishMcp(ctx, h) {
  const { route } = ctx
  const { read, update, send, fail, errorPayload, publicError, requireKey, modelAllowed, sourceAllowed, sourceSupports,
    reserveRequest, resolveModel, routingKey, isActiveUser, fishMcpAuth, active, settleMedia, ledger, asUnknown, fetcher, maxRequestBytes } = h
  const openClient = h.openFishClient ?? openFishClient
  const audioFetch = h.fetchFishAudio ?? fetchFishAudio
  const running = new Set()

  function ownJob(root, token, id) {
    const key = requireKey(root, token, isActiveUser)
    const job = root.jobs.find(item => item.id === id && item.kind === 'fish_mcp_speech')
    if (!job || !(job.keyId === key.id || job.ownerId && job.ownerId === key.ownerId) ||
        !modelAllowed(root, key, job.model)) fail(404, 'not_found')
    const source = root.upstreams.find(item => item.id === job.sourceId && item.provider === 'fish-mcp' &&
      sourceSupports(item, resolveModel(root, job.model).model, 'audio') && item.fishMcpConnectionId === job.connectionId)
    if (!source || !sourceAllowed(root, key, source, job.model)) fail(404, 'not_found')
    const connection = root.fishMcpAuth?.connections?.find(item => item.id === job.connectionId)
    if (!connection || !job.grantId || connection.grantId !== job.grantId) fail(409, 'upstream_changed')
    return { job: { ...job }, source: { ...source } }
  }
  function projection(job) {
    return { id: job.id, object: 'speech.task', model: job.model, status: job.status,
      clips: job.status === 'completed' ? job.clips.length : 0, createdAt: job.createdAt }
  }
  function preSubmissionFailure(jobId) {
    update(root => {
      const job = root.jobs.find(item => item.id === jobId)
      const row = job && root.records.find(item => item.id === job.recordId)
      if (!job || job.status !== 'starting' || !row || row.status !== 'pending') return
      const account = row.ownerId && root.accounts.find(item => item.userId === row.ownerId)
      if (account && row.accountPeriod) {
        const totals = ledger(account, row.accountPeriod)
        totals.reservedAudioRequests = Math.max(0, totals.reservedAudioRequests - (row.reservedAudioRequests ?? 0))
      }
      row.reservedAudioRequests = 0; row.status = 'failed'; job.status = 'failed'
    })
  }
  function uncertain(jobId) {
    update(root => {
      const job = root.jobs.find(item => item.id === jobId)
      if (!job || job.status !== 'submitting') return
      job.status = 'outcome_uncertain'; asUnknown(root, job.recordId)
    })
  }
  function saveResult(jobId, result) {
    update(root => {
      const job = root.jobs.find(item => item.id === jobId)
      const row = job && root.records.find(item => item.id === job.recordId)
      if (!job || !row || !['submitting', 'running'].includes(job.status)) return
      job.status = result.status; job.upstreamId = result.taskId ?? job.upstreamId ?? null; job.clips = result.clips
      if (row.status === 'pending' || row.status === 'unknown') { settleMedia(root, row); row.status = 'completed' }
    })
  }
  async function run(job, token, text, voice) {
    let client, submitted = false
    running.add(job.id)
    try {
      const signal = AbortSignal.any([active.signal, AbortSignal.timeout(120_000)])
      const credential = await fishMcpAuth.token(job.connectionId, signal)
      client = await openClient(credential, fetcher, signal)
      const list = await client.listTools(undefined, { signal, timeout: 15000 })
      const tool = list.tools?.find(item => item.name === 'text_to_speech')
      const properties = tool?.inputSchema?.properties
      const selectedModel = job.upstreamModel ?? model
      const modelArgument = selectedModel === model ? undefined : selectedModel
      if (!object(properties) || !Object.hasOwn(properties, 'text') ||
          voice !== undefined && !Object.hasOwn(properties, 'voice_id') ||
          modelArgument !== undefined && (!Array.isArray(properties.model?.enum) || !properties.model.enum.includes(modelArgument)) ||
          (tool.inputSchema.required ?? []).some(name => !['text', ...(voice === undefined ? [] : ['voice_id']), ...(modelArgument === undefined ? [] : ['model'])].includes(name))) {
        throw new Error('unsupported_tool_schema')
      }
      update(root => {
        const checked = ownJob(root, token, job.id)
        const current = root.jobs.find(item => item.id === checked.job.id)
        if (current.status !== 'starting') throw new Error('task_changed')
        current.status = 'submitting'
      })
      submitted = true
      const result = await client.callTool({ name: 'text_to_speech', arguments: { text, ...(voice !== undefined && { voice_id: voice }), ...(modelArgument !== undefined && { model: modelArgument }) } },
        { signal, timeout: 90000 })
      saveResult(job.id, parseFishSpeech(result))
    } catch {
      try { if (submitted) uncertain(job.id); else preSubmissionFailure(job.id) } catch { /* leave the reservation intact */ }
    } finally { running.delete(job.id); await client?.close().catch(() => {}) }
  }

  route('v1/audio/speech/models', { public: true, bearer: true }, request => {
    try {
      const root = read(), key = requireKey(root, request.bearerToken, isActiveUser)
      const rows = []
      for (const source of root.upstreams) {
        const connection = root.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)
        if (source.provider !== 'fish-mcp' || connection?.status !== 'ready' || !connection.accessToken ||
            !(connection.expiresAt > Date.now() + 60000 || connection.refreshToken)) continue
        for (const id of source.models) {
          if (id !== model && !source.fishTtsModels?.includes(id)) continue
          if (!sourceSupports(source, id, 'audio')) continue
          const qualified = `cordiss:${routingKey(source)}:${id}`
          for (const name of [id, qualified]) if (modelAllowed(root, key, name) && sourceAllowed(root, key, source, name) && !rows.some(item => item.id === name))
            rows.push({ id: name, object: 'model', mode: 'async' })
        }
      }
      return { object: 'list', data: rows }
    } catch (error) { return publicError(error) }
  })
  route('v1/audio/speech/tasks', { public: true, bearer: true, method: 'POST', body: 'json', maxBodyBytes: maxRequestBytes },
    async (request, { input }) => {
      try {
        if (!object(input) || Object.keys(input).some(key => !['model', 'input', 'voice', 'idempotency_key'].includes(key)) ||
            typeof input.model !== 'string' || !input.model.length || input.model.length > 512 || typeof input.input !== 'string' || !input.input.length || Buffer.byteLength(input.input, 'utf8') > 2000 ||
            input.voice !== undefined && (typeof input.voice !== 'string' || !idPattern.test(input.voice)) ||
            typeof input.idempotency_key !== 'string' || !/^[A-Za-z0-9._~-]{16,128}$/.test(input.idempotency_key)) fail(400, 'invalid_request')
        const payloadHash = fingerprint(JSON.stringify([input.model, input.input, input.voice ?? null]))
        const { job, created } = update(root => {
          const key = requireKey(root, request.bearerToken, isActiveUser)
          if (!modelAllowed(root, key, input.model)) fail(403, 'model_forbidden')
          const idempotencyHash = fingerprint(key.id + '\0' + input.idempotency_key)
          const existing = root.jobs.find(item => item.kind === 'fish_mcp_speech' && item.idempotencyHash === idempotencyHash)
          if (existing) {
            if (existing.payloadHash !== payloadHash) fail(409, 'idempotency_conflict')
            return { job: ownJob(root, request.bearerToken, existing.id).job, created: false }
          }
          let grantId
          const reservation = reserveRequest(root, request.bearerToken, { model: input.model, capability: 'audio', operation: 'fish-mcp', audioRequests: 1,
            prepareSource(source, state) {
              const actual = resolveModel(state, input.model).model
              if (actual !== model && !source.fishTtsModels?.includes(actual)) fail(404, 'model_not_found')
              const connection = state.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)
              if (!connection || connection.status !== 'ready' || !connection.grantId) fail(409, 'oauth_reauthorization_required')
              grantId = connection.grantId
            } }, isActiveUser)
          const row = root.records.find(item => item.id === reservation.recordId)
          row.jobReserved = false
          const job = { id: 'cgm_' + randomUUID(), kind: 'fish_mcp_speech', model: input.model, upstreamModel: reservation.upstreamModel, sourceId: reservation.source.id,
            connectionId: reservation.source.fishMcpConnectionId, grantId, keyId: reservation.keyId, ownerId: reservation.ownerId,
            recordId: reservation.recordId, idempotencyHash, payloadHash, status: 'starting', clips: [],
            createdAt: new Date().toISOString() }
          root.jobs.push(job)
          return { job, created: true }
        })
        if (created) void run(job, request.bearerToken, input.input, input.voice)
        return send(created ? 202 : 200, projection(job))
      } catch (error) { return publicError(error) }
    })

  route('v1/audio/speech/tasks/:id', { public: true, bearer: true }, async (request, { params, signal }) => {
    let client
    try {
      let { job } = ownJob(read(), request.bearerToken, params.id)
      if (['starting', 'submitting'].includes(job.status) && !running.has(job.id)) {
        if (job.status === 'starting') preSubmissionFailure(job.id)
        else uncertain(job.id)
        job = ownJob(read(), request.bearerToken, params.id).job
      }
      if (job.status === 'running' && job.upstreamId) {
        update(root => {
          ownJob(root, request.bearerToken, job.id)
          const current = root.jobs.find(item => item.id === job.id)
          if (Date.now() - (current.lastPolledAt ?? 0) < 1500) fail(429, 'poll_too_fast')
          current.lastPolledAt = Date.now()
        })
        const timeout = AbortSignal.any([active.signal, signal, AbortSignal.timeout(30000)].filter(Boolean))
        const credential = await fishMcpAuth.token(job.connectionId, timeout)
        client = await openClient(credential, fetcher, timeout)
        ownJob(read(), request.bearerToken, job.id)
        const result = await client.callTool({ name: 'get_speech', arguments: { task_id: job.upstreamId } }, { signal: timeout, timeout: 25000 })
        ownJob(read(), request.bearerToken, job.id)
        const parsed = parseFishSpeech(result)
        if (parsed.taskId && parsed.taskId !== job.upstreamId) throw new Error('task_mismatch')
        saveResult(job.id, parsed)
        job = ownJob(read(), request.bearerToken, job.id).job
      }
      return projection(job)
    } catch (error) { return publicError(error) }
    finally { await client?.close().catch(() => {}) }
  })
  route('v1/audio/speech/tasks/:id/clips/:index', { public: true, bearer: true }, async (request, { params, signal }) => {
    try {
      const { job } = ownJob(read(), request.bearerToken, params.id)
      if (job.status !== 'completed') fail(409, 'task_not_ready')
      if (!/^(0|[1-9][0-9]{0,2})$/.test(params.index) || !job.clips[Number(params.index)]) fail(404, 'not_found')
      const audio = await audioFetch(job.clips[Number(params.index)], { signal: AbortSignal.any([active.signal, signal].filter(Boolean)) })
      ownJob(read(), request.bearerToken, params.id)
      return send(200, audio, { 'content-type': 'audio/mpeg' })
    } catch (error) { return publicError(error) }
  })
}
