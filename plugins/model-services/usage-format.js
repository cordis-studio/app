function localDay(value, nextDay = false) {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return NaN
  const [, year, month, day] = match.map(Number)
  const date = new Date(0)
  date.setFullYear(year, month - 1, day)
  date.setHours(0, 0, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return NaN
  if (nextDay) date.setDate(date.getDate() + 1)
  return date.getTime()
}

export function usageDateRange(start, end) {
  const from = localDay(start), until = localDay(end, true)
  const datesValid = (from === null || Number.isFinite(from)) && (until === null || Number.isFinite(until))
  const valid = datesValid && (from === null || until === null || from < until)
  return { valid, from: valid && from !== null ? new Date(from).toISOString() : null,
    until: valid && until !== null ? new Date(until).toISOString() : null, reason: valid ? null : datesValid ? 'order' : 'invalid' }
}

// Only settled fields are used here; reserved quantities are intentionally not
// presented as consumption. Media fields may be settled even if token usage is unknown.
export function usageParts(record, t, locale) {
  const parts = []
  const amount = value => Number.isSafeInteger(value) && value >= 0
  if (['completed', 'reconciled'].includes(record.status) && amount(record.totalTokens)) {
    parts.push(t('modelUsageTokens', { count: record.totalTokens.toLocaleString(locale) }))
  }
  for (const [field, service, key] of [
    ['imageUnits', 'images', 'modelUsageImages'], ['videoSeconds', 'videos', 'modelUsageVideo'],
    ['audioRequests', 'audio', 'modelUsageAudio'], ['toolRequests', 'tools', 'modelUsageTools'],
  ]) {
    const value = record[field]
    if (amount(value) && (value > 0 || record.service === service && ['completed', 'reconciled'].includes(record.status))) {
      parts.push(t(key, { count: value.toLocaleString(locale) }))
    }
  }
  return parts
}
