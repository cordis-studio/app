const storageKey = 'cordiss.table-density'
const density = value => value === 'compact' ? 'compact' : 'standard'

export function currentTableDensity() {
  return density(document.documentElement.dataset.tableDensity)
}

export function initializeTableDensity() {
  let value = 'standard'
  try { value = density(localStorage.getItem(storageKey)) } catch { /* Use the default when storage is unavailable. */ }
  document.documentElement.dataset.tableDensity = value
}

export function setTableDensity(value) {
  const next = density(value)
  document.documentElement.dataset.tableDensity = next
  try { localStorage.setItem(storageKey, next) } catch { /* Keep the user's choice for this page. */ }
}
