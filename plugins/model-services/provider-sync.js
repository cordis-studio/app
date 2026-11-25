import { fishCatalog, officialSource } from './provider-discovery.js'
import { openFishClient } from './fish-mcp-jobs.js'

const clean = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
const fishId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(value)
const fishModelId = value => typeof value === 'string' && value.length <= 256 &&
  /^[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/.test(value)
function fishPayload(result) {
  if (!result || result.isError) throw new Error('catalog_unavailable')
  let value = result.structuredContent
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const texts = result.content?.filter(item => item?.type === 'text' && typeof item.text === 'string') ?? []
    if (texts.length !== 1 || texts[0].text.length > 1024 * 1024) throw new Error('catalog_invalid')
    value = JSON.parse(texts[0].text)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('catalog_invalid')
  return value
}
async function listProviderModels(source, fetcher, signal) {
  const base = new URL(source.baseUrl), url = new URL('models', base)
  if (base.hostname === 'openrouter.ai') url.searchParams.set('output_modalities', 'all')
  const headers = { Accept: 'application/json' }
  if (source.credential) {
    if (source.provider === 'anthropic') { headers['x-api-key'] = source.credential; headers['anthropic-version'] = '2023-06-01' }
    else if (source.provider === 'gemini') headers['x-goog-api-key'] = source.credential
    else headers.Authorization = 'Bearer ' + source.credential
  }
  const models = [], seenPages = new Set()
  for (let page = 0; page < 50; page++) {
    const response = await fetcher(url, { headers, redirect: 'error', signal })
    if (!response.ok) { await response.body?.cancel(); throw new Error('catalog_unavailable') }
    if (Number(response.headers.get('content-length')) > 16 * 1024 * 1024) { await response.body?.cancel(); throw new Error('catalog_too_large') }
    const chunks = []; let bytes = 0
    for await (const chunk of response.body ?? []) { bytes += chunk.byteLength; if (bytes > 16 * 1024 * 1024) throw new Error('catalog_too_large'); chunks.push(chunk) }
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    const rows = source.provider === 'gemini' ? payload?.models : payload?.data
    if (!Array.isArray(rows) || rows.length > 20000) throw new Error('catalog_invalid')
    for (const row of rows) {
      const id = source.provider === 'gemini' ? String(row?.name ?? '').replace(/^models\//, '') : row?.id
      if (!clean(id) || source.credential && id.includes(source.credential)) continue
      if (source.provider === 'gemini' && !row.supportedGenerationMethods?.includes('generateContent')) continue
      let capabilities = [...source.capabilities]
      if (source.provider === 'gemini') capabilities = capabilities.filter(item => item === 'gemini')
      if (source.provider === 'anthropic') capabilities = capabilities.filter(item => item === 'messages')
      if (base.hostname === 'openrouter.ai' && Array.isArray(row.architecture?.output_modalities)) {
        const modalities = row.architecture.output_modalities
        capabilities = capabilities.filter(item => ['chat', 'responses'].includes(item) && modalities.includes('text') ||
          item === 'embeddings' && modalities.includes('embeddings'))
      }
      const title = row?.display_name ?? row?.displayName ?? row?.name
      models.push({ id, capabilities, ...(clean(title) && !(source.credential && title.includes(source.credential)) && { title }) })
      if (models.length > 20000) throw new Error('catalog_too_large')
    }
    const next = source.provider === 'gemini' ? payload.nextPageToken : source.provider === 'anthropic' && payload.has_more ? payload.last_id : null
    if (!next) return models
    if (!clean(next) || seenPages.has(next)) throw new Error('catalog_invalid')
    seenPages.add(next)
    url.searchParams.set(source.provider === 'gemini' ? 'pageToken' : 'after_id', next)
  }
  throw new Error('catalog_too_large')
}

// Service catalogs are independent of user/key grants; adding a known model
// does not alter any configured account or access-key allowlist.
export function startProviderCatalogSync({ read, update, fetcher, fishMcpAuth, signal }) {
  let stopped = false, timer
  const attempts = new Map()
  const schedule = delay => { if (!stopped && !signal.aborted) timer = setTimeout(tick, delay) }
  async function tick() {
    if (stopped || signal.aborted) return
    try {
      const root = read(), now = Date.now()
      for (const source of root.upstreams) {
        if (!source.enabled) continue
        if (['openai-compatible', 'anthropic', 'gemini'].includes(source.provider) && !source.localModelService && source.capabilities?.length &&
            now - (source.catalogCheckedAt ?? 0) >= 6 * 60 * 60 * 1000 && now - (attempts.get(source.id) ?? 0) >= 5 * 60 * 1000) {
          attempts.set(source.id, now)
          try {
            const results = await listProviderModels(source, fetcher, AbortSignal.any([signal, AbortSignal.timeout(30000)]))
            if (stopped || signal.aborted) return
            update(state => {
              const target = state.upstreams.find(item => item.id === source.id)
              if (!target || !target.enabled || target.provider !== source.provider || target.baseUrl !== source.baseUrl || target.credential !== source.credential ||
                  JSON.stringify(target.capabilities) !== JSON.stringify(source.capabilities)) return
              const existing = new Set(target.models); target.modelCapabilities ??= {}; target.modelNames ??= {}
              for (const row of results) {
                if (!existing.has(row.id)) { existing.add(row.id); target.models.push(row.id); target.modelCapabilities[row.id] = row.capabilities }
                if (row.title && row.title !== row.id) target.modelNames[row.id] = row.title
              }
              target.catalogCheckedAt = Date.now()
            })
          } catch { /* Unsupported listing endpoints and transient errors are retried later. */ }
        }
        if (!source.capabilities?.includes('audio')) continue
        if (officialSource(source, 'fish-audio') && source.credential) {
          const missing = fishCatalog.map(item => item.id).filter(id => !source.models.includes(id))
          if (missing.length) update(state => {
            const target = state.upstreams.find(item => item.id === source.id)
            if (!target || !target.enabled || !officialSource(target, 'fish-audio') || target.credential !== source.credential || !target.capabilities?.includes('audio')) return
            target.modelCapabilities ??= {}
            for (const id of missing) if (!target.models.includes(id)) { target.models.push(id); target.modelCapabilities[id] = ['audio'] }
          })
        }
        if (source.provider !== 'fish-mcp' || !source.fishMcpConnectionId || now - (source.fishCatalogCheckedAt ?? 0) < 60 * 60 * 1000) continue
        const connection = root.fishMcpAuth?.connections?.find(item => item.id === source.fishMcpConnectionId)
        if (!connection?.grantId || connection.status !== 'ready') continue
        let client
        try {
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)])
          const token = await fishMcpAuth.token(connection.id, timeout)
          client = await openFishClient(token, fetcher, timeout)
          const tools = await client.listTools(undefined, { signal: timeout, timeout: 15000 })
          const values = tools.tools?.find(item => item.name === 'text_to_speech')?.inputSchema?.properties?.model?.enum
          const asr = tools.tools?.find(item => item.name === 'speech_to_text')?.inputSchema?.properties?.model?.enum
          if (!Array.isArray(values) || !values.length || values.length > 100 || values.some(id => !fishId(id)) ||
              !Array.isArray(asr) || !asr.length || asr.length > 100 || asr.some(id => !fishId(id))) continue
          const ids = [...new Set(values)]
          const mediaPayload = fishPayload(await client.callTool({ name: 'list_media_models', arguments: {} }, { signal: timeout, timeout: 15000 }))
          const workspacePayload = fishPayload(await client.callTool({ name: 'list_my_workspaces', arguments: {} }, { signal: timeout, timeout: 15000 }))
          if (!Array.isArray(mediaPayload.models) || mediaPayload.models.length > 1000 || !Array.isArray(workspacePayload.workspaces)) continue
          const media = mediaPayload.models.filter(item => fishModelId(item?.model_id) && ['image', 'video'].includes(item.media_type) &&
            Array.isArray(item.capabilities) && item.capabilities.every(fishId)).map(item => ({
              id: item.model_id, kind: item.media_type, capabilities: [...new Set(item.capabilities)],
              defaultCredits: item.default_credits && typeof item.default_credits === 'object' && !Array.isArray(item.default_credits)
                ? Object.fromEntries(Object.entries(item.default_credits).filter(([key, value]) => fishId(key) && Number.isSafeInteger(value) && value >= 0 && value <= 1e12)) : {},
            }))
          if (media.length !== mediaPayload.models.length || new Set(media.map(item => item.id)).size !== media.length) continue
          const workspaces = workspacePayload.workspaces.filter(item => fishId(item?.workspace_id))
          const defaults = workspaces.filter(item => item.is_default === true)
          const workspace = workspaces.length === 1 ? workspaces[0] : defaults.length === 1 ? defaults[0] : null
          const asrIds = [...new Set(asr)].map(id => ({ id: `fish-mcp-asr-${id}`, upstream: id }))
          const distinct = [...ids, ...asrIds.map(item => item.id), ...media.map(item => item.id)]
          if (new Set(distinct).size !== distinct.length) continue
          if (stopped || signal.aborted) return
          update(state => {
            const target = state.upstreams.find(item => item.id === source.id)
            const current = state.fishMcpAuth?.connections?.find(item => item.id === target?.fishMcpConnectionId)
            if (!target || !target.enabled || target.provider !== 'fish-mcp' || target.fishMcpConnectionId !== connection.id || current?.grantId !== connection.grantId) return
            target.modelCapabilities ??= {}; target.modelNames ??= {}
            for (const id of ids) if (!target.models.includes(id)) { target.models.push(id); target.modelCapabilities[id] = ['audio'] }
            for (const item of asrIds) if (!target.models.includes(item.id)) {
              target.models.push(item.id); target.modelCapabilities[item.id] = ['audio']; target.modelNames[item.id] = `Fish Audio ASR ${item.upstream}`
            }
            for (const item of media) if (!target.models.includes(item.id)) {
              target.models.push(item.id); target.modelCapabilities[item.id] = [item.kind === 'image' ? 'images' : 'videos']
            }
            target.capabilities = [...new Set([...(target.capabilities ?? []), 'audio', 'images', 'videos'])]
            target.fishTtsModels = ids
            target.fishAsrModels = asrIds; target.fishMediaModels = media
            target.fishWorkspaceId = workspace?.workspace_id ?? null
            target.fishCatalogCheckedAt = Date.now(); target.fishTtsCheckedAt = Date.now()
          })
        } catch { /* Keep the last catalog if a read fails. */ }
        finally { await client?.close().catch(() => {}) }
      }
    } catch { /* Retry when state and provider become available. */ }
    schedule(30000)
  }
  schedule(1000)
  return () => { stopped = true; clearTimeout(timer) }
}
