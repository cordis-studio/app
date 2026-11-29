// Saved IDs may describe currently hidden or temporarily unavailable entries.
// They never grant access: only the visible entries supplied by the caller render.
export function orderSidebarEntries(entries, order = []) {
  const ranks = new Map(order.map((id, index) => [id, index]))
  return entries.map((entry, index) => ({ entry, index, rank: ranks.get(entry.sortId) ?? Infinity }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index).map(item => item.entry)
}

export function moveSidebarEntry(order, visibleIds, source, target, after = false, limit = 200) {
  if (!source || !target || source === target || !visibleIds.includes(source) || !visibleIds.includes(target)) return null
  const combined = [...new Set([...order, ...visibleIds])]
  const current = combined.indexOf(source)
  if (current < 0 || !combined.includes(target)) return null
  combined.splice(current, 1)
  combined.splice(combined.indexOf(target) + Number(after), 0, source)
  // Preserve visible IDs first if old, no-longer-seen entries filled the limit.
  while (combined.length > limit) {
    const index = combined.findIndex(id => !visibleIds.includes(id))
    if (index < 0) return null
    combined.splice(index, 1)
  }
  return combined
}
