import { usagePage } from './usage-history.js'

const statuses = new Set(['pending', 'unknown', 'completed', 'reconciled', 'failed', 'cancelled'])
const metrics = ['inputTokens', 'outputTokens', 'totalTokens', 'images', 'videoSeconds', 'audioRequests', 'toolRequests']
const control = /[\p{Cc}\p{Cf}\p{Cs}]/u
const settled = status => status === 'completed' || status === 'reconciled'
const amount = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const time = value => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : null
}

function fail(code, status) {
  const error = new Error(code)
  error.code = code
  error.status = status
  throw error
}

function parseInstant(value) {
  if (value === undefined) return null
  if (typeof value !== 'string' || value.length > 64 || !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/i.test(value)) fail('invalid_input', 400)
  const result = time(value)
  if (result === null) fail('invalid_input', 400)
  return result
}

function parseInput(input) {
  if (input === undefined || input === null) input = {}
  if (typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['cursor', 'limit', 'pluginId', 'model', 'from', 'until'].includes(key))) fail('invalid_input', 400)
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) ||
      input.cursor !== undefined && input.cursor !== null && (typeof input.cursor !== 'string' || !input.cursor) ||
      input.pluginId !== undefined && (typeof input.pluginId !== 'string' || input.pluginId.length > 128 || control.test(input.pluginId)) ||
      input.model !== undefined && (typeof input.model !== 'string' || input.model.trim().length > 512 || control.test(input.model))) fail('invalid_input', 400)
  const from = parseInstant(input.from), until = parseInstant(input.until)
  if (from !== null && until !== null && from >= until) fail('invalid_input', 400)
  return { limit: input.limit ?? 50, cursor: input.cursor ?? null, otherPlugin: Boolean(input.pluginId && input.pluginId !== 'model-services'),
    model: (input.model ?? '').trim().toLowerCase(), from, until }
}

// Media fields are written by settleMedia independently of token settlement.
// Reservations and fields on still-pending records are never counted.
function recordedUsage(record) {
  const status = statuses.has(record.status) ? record.status : 'unknown'
  const values = {}
  if (settled(status)) {
    for (const [target, source] of [['inputTokens', 'promptTokens'], ['outputTokens', 'completionTokens'], ['totalTokens', 'totalTokens']]) {
      const value = amount(record[source])
      if (value !== null) values[target] = value
    }
  }
  for (const [target, source, service] of [['images', 'imageUnits', 'images'], ['videoSeconds', 'videoSeconds', 'videos'],
    ['audioRequests', 'audioRequests', 'audio'], ['toolRequests', 'toolRequests', 'tools']]) {
    const value = amount(record[source])
    if (status !== 'pending' && value !== null && (value > 0 || record.service === service && settled(status))) values[target] = value
  }
  return values
}

function summarize(records) {
  const sums = Object.fromEntries(metrics.map(field => [field, { value: 0, seen: false, overflow: false }]))
  let lastUsedAt = null
  for (const record of records) {
    const at = time(record.createdAt)
    if (at !== null && (lastUsedAt === null || at > lastUsedAt)) lastUsedAt = at
    const usage = recordedUsage(record)
    for (const [field, value] of Object.entries(usage)) {
      const sum = sums[field]
      sum.seen = true
      if (!sum.overflow && Number.isSafeInteger(sum.value + value)) sum.value += value
      else sum.overflow = true
    }
  }
  return { total: records.length, requests: records.length, ...(lastUsedAt !== null && { lastUsedAt }),
    ...Object.fromEntries(metrics.flatMap(field => {
      const sum = sums[field]
      return sum.seen && !sum.overflow ? [[field, sum.value]] : []
    })) }
}

function publicRecord(record) {
  return {
    id: record.id,
    createdAt: record.createdAt,
    ...(typeof record.model === 'string' && record.model.length <= 512 && !control.test(record.model) && { model: record.model }),
    status: statuses.has(record.status) ? record.status : 'unknown',
    ...recordedUsage(record),
  }
}

// The host resolves credential metadata; the model contribution independently
// verifies owner, current model account and the corresponding legacy key.
export function createModelCredentialUsage({ read, activeSubject }) {
  if (typeof read !== 'function' || typeof activeSubject !== 'function') throw new TypeError('Model usage services are required')
  return ({ principal, credential, input } = {}) => {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' ||
        typeof principal.id !== 'string' || !principal.id) fail('forbidden', 403)
    if (!credential || credential.type !== 'model-api' || credential.issuer !== 'model-services' ||
        credential.resourceId !== credential.id || credential.subjectId !== principal.id ||
        typeof credential.id !== 'string' || !credential.id || credential.id.length > 128 || control.test(credential.id)) fail('not_found', 404)
    const filter = parseInput(input)

    let subject, root
    try { subject = activeSubject(principal.id) } catch { fail('unavailable', 503) }
    if (!subject || subject.id !== principal.id || subject.kind !== 'user' || subject.disabled === true) fail('forbidden', 403)
    try { root = read() } catch { fail('unavailable', 503) }
    if (!root || !Array.isArray(root.accounts) || !Array.isArray(root.keys) || !Array.isArray(root.records) ||
        !Array.isArray(root.jobs) || !Array.isArray(root.upstreams)) fail('unavailable', 503)
    if (!root.accounts.some(account => account.userId === principal.id)) fail('forbidden', 403)
    if (!root.keys.some(key => key.id === credential.id && key.ownerId === principal.id)) fail('not_found', 404)

    const records = filter.otherPlugin ? [] : root.records.filter(record => {
      if (record.keyId !== credential.id || record.ownerId !== principal.id) return false
      const at = time(record.createdAt)
      if (filter.from !== null && (at === null || at < filter.from) ||
          filter.until !== null && (at === null || at >= filter.until)) return false
      return !filter.model || String(record.model ?? '').toLowerCase().includes(filter.model)
    })
    const scoped = { ...root, records }
    const query = new URLSearchParams({ order: 'desc', limit: String(filter.limit) })
    if (filter.cursor) query.set('cursor', filter.cursor)
    let page
    try { page = usagePage(scoped, query, { ownerId: principal.id, canManage: false, sanitizeRecord: publicRecord }) }
    catch (error) { if (error?.message === 'invalid_usage_query') fail('invalid_input', 400); fail('unavailable', 503) }
    return {
      summary: summarize(records),
      events: page.records.map(record => ({
        id: record.id,
        time: time(record.createdAt),
        pluginId: 'model-services',
        ...(record.model && { model: record.model }),
        status: record.status,
        ...Object.fromEntries(metrics.filter(field => Object.hasOwn(record, field)).map(field => [field, record[field]])),
      })),
      nextCursor: page.nextCursor,
    }
  }
}
