import { discoverProviderModels, officialSource } from './provider-discovery.js'
import { pixaiReferenceVideoModels } from './pixai.js'

// Keep existing model permissions and explicit capability overrides intact.
export function addPixaiCatalogItems(source, items) {
  source.modelNames ??= {}
  source.modelCapabilities ??= {}
  const existing = new Set(source.models)
  let added = 0
  for (const item of items) {
    if (!item.supported || !item.latestVersionId) continue
    const id = item.latestVersionId
    if (item.title && item.title !== id) source.modelNames[id] = item.title
    if (!existing.has(id)) {
      existing.add(id); source.models.push(id); source.modelCapabilities[id] = ['images']; added++
    }
  }
  if (source.capabilities?.includes('videos')) for (const id of pixaiReferenceVideoModels) if (!existing.has(id)) {
    existing.add(id); source.models.push(id); source.modelCapabilities[id] = ['videos']; added++
  }
  return added
}

export function startPixaiCatalogSync({ read, update, fetcher, fail, sameSource, signal }) {
  let timer, stopped = false
  const refreshMs = 12 * 60 * 60 * 1000
  function schedule(delay) { if (!stopped) timer = setTimeout(tick, delay) }
  async function tick() {
    if (stopped || signal.aborted) return
    let source
    try {
      const now = Date.now()
      source = read().upstreams.find(item => item.enabled && item.credential && item.capabilities?.includes('images') &&
        officialSource(item, 'pixai') && (!item.pixaiSync?.completedAt || now - item.pixaiSync.completedAt >= refreshMs) &&
        (!item.pixaiSync?.retryAt || now >= item.pixaiSync.retryAt))
      if (!source) { schedule(30000); return }
      const offset = Number.isSafeInteger(source.pixaiSync?.nextOffset) ? source.pixaiSync.nextOffset : 0
      const result = await discoverProviderModels(source, { kind: 'models', offset }, {
        fetcher, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), fail, pageSize: 50,
      })
      if (stopped || signal.aborted) return
      update(root => {
        const target = root.upstreams.find(item => item.id === source.id)
        if (!sameSource(source, target) || !target.enabled || !target.capabilities?.includes('images')) return
        addPixaiCatalogItems(target, result.items)
        const next = offset + 50
        const done = !result.hasMore || next > 10000
        target.pixaiSync = { status: done ? (result.hasMore ? 'partial' : 'complete') : 'running',
          nextOffset: done ? 0 : next, ...(done && { completedAt: Date.now() }) }
      })
      schedule(1500)
    } catch {
      if (stopped || signal.aborted) return
      if (source) try { update(root => {
        const target = root.upstreams.find(item => item.id === source.id)
        if (sameSource(source, target)) target.pixaiSync = { ...target.pixaiSync, status: 'error', retryAt: Date.now() + 60000 }
      }) } catch { /* Retry later if the state is temporarily unavailable. */ }
      schedule(30000)
    }
  }
  schedule(1000)
  return () => { stopped = true; clearTimeout(timer) }
}

// PixAI's search response has no total. Probe the bounded offset range instead
// of treating LoRAs as base models or inventing a count.
export function startPixaiLoraCountSync({ read, update, fetcher, fail, sameSource, signal }) {
  let timer, stopped = false
  const interval = 12 * 60 * 60 * 1000, retries = new Map()
  const schedule = delay => { if (!stopped && !signal.aborted) timer = setTimeout(tick, delay) }
  async function tick() {
    if (stopped || signal.aborted) return
    let source
    try {
      const now = Date.now()
      source = read().upstreams.find(item => item.enabled && item.credential && officialSource(item, 'pixai') &&
        (!item.pixaiLoraCount?.checkedAt || now - item.pixaiLoraCount.checkedAt >= interval) && now - (retries.get(item.id) ?? 0) >= 60000)
      if (!source) { schedule(30000); return }
      const probe = offset => discoverProviderModels(source, { kind: 'loras', offset }, {
        fetcher, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), fail, pageSize: 1,
      })
      const edge = await probe(10000)
      let value, exact
      if (edge.items.length) { value = 10001; exact = !edge.hasMore }
      else {
        let low = 0, high = 10000
        while (low < high) {
          if (stopped || signal.aborted) return
          const mid = Math.floor((low + high) / 2), page = await probe(mid)
          if (page.items.length) low = mid + 1
          else high = mid
        }
        // A search service may itself cap results at 10,000, so reaching the
        // boundary establishes a lower bound, not a trustworthy exact total.
        value = low; exact = low < 10000
        const after = await probe(value)
        const before = value > 0 ? await probe(value - 1) : null
        if (after.items.length || value > 0 && !before.items.length) throw new Error('catalog_changed')
      }
      if (stopped || signal.aborted) return
      update(root => {
        const current = root.upstreams.find(item => item.id === source.id)
        if (!sameSource(source, current) || !current.enabled) return
        current.pixaiLoraCount = { value, exact, checkedAt: Date.now() }
      })
      schedule(1000)
    } catch {
      if (source) retries.set(source.id, Date.now())
      schedule(30000)
    }
  }
  schedule(1500)
  return () => { stopped = true; clearTimeout(timer) }
}
