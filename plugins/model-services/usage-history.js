const control = /[\p{Cc}\p{Cf}\p{Cs}]/u
const queryNames = new Set(['limit', 'order', 'from', 'until', 'model', 'q', 'cursor'])

function invalid() { throw new Error('invalid_usage_query') }
function timestamp(value) {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}
function parseInstant(value) {
  if (value === null) return null
  if (value.length > 64 || !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/i.test(value)) invalid()
  const parsed = timestamp(value)
  if (parsed === null) invalid()
  return parsed
}
function cleanFilter(value, max) {
  if (value === null) return ''
  const text = value.trim()
  if (text.length > max || control.test(text)) invalid()
  return text.toLowerCase()
}
function compareKeys(a, b, order) {
  if (a.at === null && b.at !== null) return 1
  if (b.at === null && a.at !== null) return -1
  const direction = order === 'asc' ? 1 : -1
  if (a.at !== b.at) return (a.at < b.at ? -1 : 1) * direction
  return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * direction
}
function decodeCursor(value) {
  if (value === null) return null
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(value)) invalid()
  try {
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor) || Object.keys(cursor).sort().join(',') !== 'at,id' ||
        typeof cursor.id !== 'string' || !cursor.id || cursor.id.length > 256 || control.test(cursor.id) ||
        !(cursor.at === null || Number.isFinite(cursor.at))) invalid()
    return cursor
  } catch { invalid() }
}

// Filter after narrowing to the caller's records. Cursors contain only a stable
// timestamp/id key and cannot grant access to any records.
export function usagePage(root, query, { ownerId, canManage, sanitizeRecord }) {
  if (!canManage && (typeof ownerId !== 'string' || !ownerId)) invalid()
  if ([...query.keys()].some(key => !queryNames.has(key)) ||
      [...queryNames].some(key => query.getAll(key).length > 1)) invalid()
  const rawLimit = query.get('limit'), order = query.get('order') ?? 'desc'
  if (rawLimit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit) || !['asc', 'desc'].includes(order)) invalid()
  const limit = rawLimit === null ? 50 : Number(rawLimit)
  const from = parseInstant(query.get('from')), until = parseInstant(query.get('until'))
  if (from !== null && until !== null && from >= until) invalid()
  const model = cleanFilter(query.get('model'), 512), search = cleanFilter(query.get('q'), 256)
  const cursor = decodeCursor(query.get('cursor'))
  const keys = new Map(root.keys.map(item => [item.id, item.name]))
  const sources = new Map(root.upstreams.map(item => [item.id, item.name]))
  const jobs = new Map()
  for (const job of root.jobs) {
    if (typeof job.recordId !== 'string' || typeof job.sourceId !== 'string' ||
        !canManage && job.ownerId && job.ownerId !== ownerId) continue
    if (!jobs.has(job.recordId)) jobs.set(job.recordId, job.sourceId)
    else if (jobs.get(job.recordId) !== job.sourceId) jobs.set(job.recordId, null)
  }
  const allowed = canManage ? root.records : root.records.filter(item => item.ownerId === ownerId)
  const matches = allowed.map(record => {
    const sourceId = record.sourceId ?? jobs.get(record.id) ?? null
    return { record, at: timestamp(record.createdAt), id: record.id, sourceName: sources.get(sourceId) ?? null }
  }).filter(item => {
    if (from !== null && (item.at === null || item.at < from) || until !== null && (item.at === null || item.at >= until)) return false
    if (model && !String(item.record.model ?? '').toLowerCase().includes(model)) return false
    return !search || [item.record.model, item.record.keyId, keys.get(item.record.keyId), item.sourceName]
      .some(value => String(value ?? '').toLowerCase().includes(search))
  }).sort((a, b) => compareKeys(a, b, order))
  const remaining = cursor ? matches.filter(item => compareKeys(item, cursor, order) > 0) : matches
  const selected = remaining.slice(0, limit)
  const last = selected.at(-1)
  return { canManage, records: selected.map(item => ({ ...sanitizeRecord(item.record), sourceName: item.sourceName })),
    hasRecords: allowed.length > 0, total: matches.length, hasMore: remaining.length > limit,
    nextCursor: remaining.length > limit && last ? Buffer.from(JSON.stringify({ at: last.at, id: last.id })).toString('base64url') : null }
}
