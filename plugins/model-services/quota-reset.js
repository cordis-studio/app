const units = [
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
  ['second', 1],
]

// The upstream supplies an instant, not a duration. Recalculate from the
// clock each time so throttled tabs and sleep do not make a timer drift.
export function quotaReset(value, now, locale) {
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(now)) return { state: 'unknown' }
  const instant = Date.parse(value)
  if (!Number.isFinite(instant)) return { state: 'unknown' }
  const seconds = Math.ceil((instant - now) / 1000)
  if (seconds <= 0) return { state: 'passed', instant }

  let remaining = seconds
  const parts = []
  for (const [unit, size] of units) {
    const amount = Math.floor(remaining / size)
    remaining %= size
    if (amount) parts.push(new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(amount))
    if (parts.length === 2) break
  }
  return { state: 'future', instant, duration: new Intl.ListFormat(locale, { style: 'short', type: 'unit' }).format(parts) }
}

export function quotaResetTime(instant, locale) {
  const parsed = new Date(instant)
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    ...(parsed.getMilliseconds() ? { fractionalSecondDigits: 3 } : {}), timeZoneName: 'short',
  }).format(parsed)
}
