import { openFishClient } from './fish-mcp-jobs.js'
import { uploadAuthorizedFishInput, uploadFishInput } from './fish-mcp-upload.js'
import { isIP } from 'node:net'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const mediaLimit = 20 * 1024 * 1024
function resultObject(result) {
  if (!object(result) || result.isError) throw new Error('invalid_fish_result')
  let value = result.structuredContent
  if (!object(value)) {
    const text = (result.content ?? []).filter(item => item?.type === 'text' && typeof item.text === 'string')
    if (text.length !== 1 || text[0].text.length > 4 * 1024 * 1024) throw new Error('invalid_fish_result')
    value = JSON.parse(text[0].text)
  }
  if (!object(value) || Buffer.byteLength(JSON.stringify(value)) > 4 * 1024 * 1024) throw new Error('invalid_fish_result')
  return value
}
function publicAudioUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\s\\\p{Cc}]/u.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && (!url.port || url.port === '443') &&
      !isIP(url.hostname.replace(/^\[|\]$/g, '')) && url.hostname.includes('.') &&
      !/^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(url.hostname) &&
      !/(?:^|\.)(?:localhost|local|internal|home|lan|onion)$/i.test(url.hostname)
  } catch { return false }
}

export function createFishMcpTranscriber(h) {
  const { read, update, reserveRequest, requireKey, modelAllowed, sourceAllowed, sourceSupports, resolveModel, fishMcpAuth,
    isActiveUser, active, fetcher, fail, ledger, settleMedia, asUnknown, send, errorPayload, publicError } = h
  const authorize = h.authorize ?? (check => {
    const root = read()
    check(root, token => requireKey(root, token, isActiveUser))
  })
  const open = h.openFishClient ?? openFishClient, upload = h.uploadFishInput ?? uploadFishInput
  function release(recordId) {
    update(root => {
      const row = root.records.find(item => item.id === recordId)
      if (!row || row.status !== 'pending') return
      const account = row.ownerId && root.accounts.find(item => item.userId === row.ownerId)
      if (account && row.accountPeriod) {
        const totals = ledger(account, row.accountPeriod)
        totals.reservedAudioRequests = Math.max(0, totals.reservedAudioRequests - (row.reservedAudioRequests ?? 0))
      }
      row.reservedAudioRequests = 0; row.status = 'failed'
    })
  }
  async function transcribe(request, { signal }, task) {
    let reservation, client, submitted = false, grantId
    try {
      if (typeof task.model !== 'string' || task.model.length > 512 || task.prompt !== undefined ||
          task.language !== undefined && (typeof task.language !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/i.test(task.language)) ||
          task.timestamps !== undefined && typeof task.timestamps !== 'boolean' ||
          task.file && (!(task.file.blob instanceof Blob) || !task.file.blob.size || task.file.blob.size > mediaLimit) ||
          !task.file && !publicAudioUrl(task.audioUrl)) fail(400, 'invalid_request')
      reservation = update(root => reserveRequest(root, request.bearerToken, {
        model: task.model, capability: 'audio', operation: 'fish-mcp-asr', audioRequests: 1,
        prepareSource(source, state) {
          const actual = resolveModel(state, task.model).model
          const entry = source.fishAsrModels?.find(item => item.id === actual)
          if (!entry || entry.upstream === 'flash' && (task.language !== undefined || task.timestamps)) fail(400, 'unsupported_parameter')
          const connection = state.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)
          if (!connection || connection.status !== 'ready' || !connection.grantId) fail(409, 'oauth_reauthorization_required')
          grantId = connection.grantId
        },
      }, isActiveUser))
      const timeout = AbortSignal.any([active.signal, signal, AbortSignal.timeout(180000)].filter(Boolean))
      const token = await fishMcpAuth.token(reservation.source.fishMcpConnectionId, timeout)
      client = await open(token, fetcher, timeout)
      const tools = await client.listTools(undefined, { signal: timeout, timeout: 15000 })
      const spec = tools.tools?.find(item => item.name === 'speech_to_text')?.inputSchema
      const upstreamModel = reservation.source.fishAsrModels?.find(item => item.id === reservation.upstreamModel)?.upstream
      if (!object(spec?.properties) || !Array.isArray(spec.properties.model?.enum) || !spec.properties.model.enum.includes(upstreamModel))
        throw new Error('unsupported_tool_schema')
      const recheck = () => {
        authorize((root, keyFor) => {
          const key = keyFor(request.bearerToken)
          const current = root.upstreams.find(item => item.id === reservation.source.id)
          const connection = root.fishMcpAuth?.connections?.find(item => item.id === current?.fishMcpConnectionId)
          if (!current || !modelAllowed(root, key, task.model) || !sourceAllowed(root, key, current, task.model) ||
              !sourceSupports(current, reservation.upstreamModel, 'audio') ||
              !current.fishAsrModels?.some(item => item.id === reservation.upstreamModel && item.upstream === upstreamModel) ||
              connection?.grantId !== grantId) fail(403, 'model_forbidden')
        })
      }
      let audioUrl = task.audioUrl
      if (task.file) {
        recheck()
        const slot = resultObject(await client.callTool({ name: 'get_upload_url', arguments: { filename: task.file.filename } }, { signal: timeout, timeout: 15000 }))
        if (!publicAudioUrl(slot.file_url) || typeof slot.upload_url !== 'string' ||
            new URL(slot.file_url).hostname !== new URL(slot.upload_url).hostname) throw new Error('invalid_upload')
        const bytes = Buffer.from(await task.file.blob.arrayBuffer())
        recheck()
        await uploadAuthorizedFishInput(upload, slot.upload_url, bytes, task.file.blob.type || 'application/octet-stream',
          { signal: timeout, authorize: recheck })
        audioUrl = slot.file_url
      }
      recheck()
      submitted = true
      const payload = resultObject(await client.callTool({ name: 'speech_to_text', arguments: { audio_url: audioUrl, model: upstreamModel,
        ...(task.language !== undefined && { language: task.language }), ...(task.timestamps !== undefined && { timestamps: task.timestamps }) } },
      { signal: timeout, timeout: 150000 }))
      if (typeof payload.text !== 'string' || payload.text.length > 4 * 1024 * 1024) throw new Error('invalid_transcription')
      update(state => {
        const row = state.records.find(item => item.id === reservation.recordId)
        if (row && ['pending', 'unknown'].includes(row.status)) { settleMedia(state, row); row.status = 'completed' }
      })
      // The provider has already received and possibly charged the request.
      // Keep that settlement, but revalidate before disclosing its result.
      recheck()
      const segments = task.timestamps && Array.isArray(payload.segments) && payload.segments.length <= 10000 ? payload.segments
        .filter(item => object(item) && typeof item.text === 'string' && Number.isFinite(item.start) && Number.isFinite(item.end))
        .map(item => ({ text: item.text, start: item.start, end: item.end })) : null
      return { object: 'speech_to_text', text: payload.text, ...(segments && { segments }) }
    } catch (error) {
      if (reservation) try { if (submitted) update(root => asUnknown(root, reservation.recordId)); else release(reservation.recordId) } catch { /* retain reservation */ }
      return publicError(error)
    } finally { await client?.close().catch(() => {}) }
  }
  return transcribe
}
