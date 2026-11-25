// Layout data contains presentation geometry only; it never conveys authority.
export const GRID_COLUMNS = Object.freeze({ desktop: 12, tablet: 8, mobile: 4 })
export const GRID_ROW = 72
export const GRID_GAP = 16
const MAX_ROW = 10000
const MAX_HEIGHT = 12
const MIN_WIDTH = 2
const MIN_HEIGHT = 2
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 160 &&
  !['__proto__', 'constructor', 'prototype'].includes(id) && !/[\u0000-\u001f\u007f]/.test(id)
const unique = values => [...new Set(Array.isArray(values) ? values.filter(validId).slice(0, 500) : [])]
const integer = (value, fallback, min, max) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, Math.round(value))) : fallback

export function normalizePosition(value, columns) {
  if (!value || typeof value !== 'object') return null
  if (![value.x, value.y, value.w, value.h].every(Number.isFinite)) return null
  const w = integer(value.w, columns, MIN_WIDTH, columns)
  return { x: integer(value.x, 0, 0, columns - w), y: integer(value.y, 0, 0, MAX_ROW),
    w, h: integer(value.h, MIN_HEIGHT, MIN_HEIGHT, MAX_HEIGHT) }
}

export function overlaps(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function belowCollisions(position, occupied) {
  let next = { ...position }
  // Every iteration advances past an occupied rectangle, so this terminates.
  for (;;) {
    const collisions = occupied.filter(other => overlaps(next, other))
    if (!collisions.length) return next
    next.y = Math.max(...collisions.map(other => other.y + other.h))
  }
}

function firstFit(size, occupied, columns) {
  const last = occupied.reduce((end, item) => Math.max(end, item.y + item.h), 0)
  for (let y = 0; y <= last; y++) {
    for (let x = 0; x <= columns - size.w; x++) {
      const position = { x, y, ...size }
      if (!occupied.some(other => overlaps(position, other))) return position
    }
  }
  return { x: 0, y: last, ...size }
}

function cleanPositions(value, columns) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).slice(0, 500).flatMap(([id, position]) => {
    const normalized = validId(id) && normalizePosition(position, columns)
    return normalized ? [[id, normalized]] : []
  }))
}

// The original list grouped CPU, memory and disk into one "resources" item.
// Retain its identity for CPU and inherit its hidden state for the split cards.
export function readGridLayout(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  let order = unique(data.order)
  let hidden = unique(data.hidden)
  if (data.version !== 2 && data.version !== 3) {
    const index = order.indexOf('resources')
    if (index !== -1) {
      order = order.filter(id => id !== 'memory' && id !== 'storage')
      order.splice(order.indexOf('resources') + 1, 0, 'memory', 'storage')
    }
    if (hidden.includes('resources')) hidden = unique([...hidden, 'memory', 'storage'])
    return { version: 3, order, hidden, hiddenByMode: { desktop: [...hidden], tablet: [...hidden], mobile: [...hidden] },
      desktop: {}, tablet: null, mobile: null }
  }
  const modes = ['desktop', 'tablet', 'mobile']
  const savedHidden = data.version === 3 && data.hiddenByMode && typeof data.hiddenByMode === 'object' && !Array.isArray(data.hiddenByMode)
    ? data.hiddenByMode : {}
  const hiddenByMode = Object.fromEntries(modes.map(mode => [mode,
    Array.isArray(savedHidden[mode]) ? unique(savedHidden[mode]) : [...hidden]]))
  return { version: 3, order, hidden, hiddenByMode, desktop: cleanPositions(data.desktop, GRID_COLUMNS.desktop),
    tablet: data.version === 3 && data.tablet != null ? cleanPositions(data.tablet, GRID_COLUMNS.tablet) : null,
    mobile: data.mobile == null ? null : cleanPositions(data.mobile, GRID_COLUMNS.mobile) }
}

function repairedPositions(positions, order, columns, activeIds) {
  const result = {}
  const occupied = []
  for (const id of unique([...order, ...Object.keys(positions)])) {
    const position = normalizePosition(positions[id], columns)
    if (!position) continue
    result[id] = activeIds.has(id) ? belowCollisions(position, occupied) : position
    if (activeIds.has(id)) occupied.push(result[id])
  }
  return result
}

export function projectMobile(desktop, order, visibleIds = Object.keys(desktop)) {
  const index = new Map(order.map((id, n) => [id, n]))
  const ids = Object.keys(desktop).sort((a, b) => desktop[a].y - desktop[b].y || desktop[a].x - desktop[b].x ||
    (index.get(a) ?? Infinity) - (index.get(b) ?? Infinity))
  const visible = new Set(visibleIds)
  let y = 0
  return Object.fromEntries(ids.map(id => {
    const position = { x: 0, y: visible.has(id) ? y : desktop[id].y,
      w: GRID_COLUMNS.mobile, h: Math.min(3, desktop[id].h) }
    if (visible.has(id)) y += position.h
    return [id, position]
  }))
}

export function projectTablet(desktop, order, visibleIds = Object.keys(desktop)) {
  const index = new Map(order.map((id, n) => [id, n]))
  const ids = Object.keys(desktop).sort((a, b) => desktop[a].y - desktop[b].y || desktop[a].x - desktop[b].x ||
    (index.get(a) ?? Infinity) - (index.get(b) ?? Infinity))
  const occupied = []
  const visible = new Set(visibleIds)
  return Object.fromEntries(ids.map(id => {
    const original = desktop[id]
    const w = integer(original.w * GRID_COLUMNS.tablet / GRID_COLUMNS.desktop, 4, MIN_WIDTH, GRID_COLUMNS.tablet)
    const x = integer(original.x * GRID_COLUMNS.tablet / GRID_COLUMNS.desktop, 0, 0, GRID_COLUMNS.tablet - w)
    const projected = { x, y: original.y, w, h: original.h }
    const position = visible.has(id) ? belowCollisions(projected, occupied) : projected
    if (visible.has(id)) occupied.push(position)
    return [id, position]
  }))
}

export function reconcileLayout(layout, widgets) {
  const hiddenByMode = Object.fromEntries(['desktop', 'tablet', 'mobile'].map(mode => [mode,
    unique(layout.hiddenByMode?.[mode] ?? layout.hidden)]))
  const candidates = unique([...layout.order, ...Object.keys(layout.desktop), ...widgets.map(widget => widget.id), ...layout.hidden,
    ...hiddenByMode.desktop, ...hiddenByMode.tablet, ...hiddenByMode.mobile])
  const byId = new Map(widgets.map(widget => [widget.id, widget]))
  // Available panels retain priority when a previously missing plugin returns.
  const order = [...candidates.filter(id => byId.has(id)), ...candidates.filter(id => !byId.has(id))]
  const active = mode => new Set(widgets.filter(widget => !hiddenByMode[mode].includes(widget.id)).map(widget => widget.id))
  const desktopActive = active('desktop')
  const desktop = repairedPositions(layout.desktop, order, GRID_COLUMNS.desktop, desktopActive)
  const occupied = Object.entries(desktop).filter(([id]) => desktopActive.has(id)).map(([, position]) => position)
  for (const id of order) {
    if (desktop[id]) continue
    // A legacy order can mention a temporarily absent plugin. Reserve a
    // neutral-sized slot so that it can return at the same position.
    const requested = byId.get(id)?.defaultSize ?? {}
    const size = { w: integer(requested.w, 6, MIN_WIDTH, GRID_COLUMNS.desktop),
      h: integer(requested.h, 4, MIN_HEIGHT, MAX_HEIGHT) }
    desktop[id] = firstFit(size, occupied, GRID_COLUMNS.desktop)
    if (desktopActive.has(id)) occupied.push(desktop[id])
  }
  function fillOther(saved, projected, columns, activeIds) {
    if (saved == null) return null
    const result = repairedPositions(saved, order, columns, activeIds)
    const occupied = Object.entries(result).filter(([id]) => activeIds.has(id)).map(([, position]) => position)
    for (const [id, position] of Object.entries(projected)) {
      if (result[id]) continue
      result[id] = firstFit({ w: position.w, h: position.h }, occupied, columns)
      if (activeIds.has(id)) occupied.push(result[id])
    }
    return result
  }
  const tabletActive = active('tablet')
  const mobileActive = active('mobile')
  const tablet = fillOther(layout.tablet, projectTablet(desktop, order, [...tabletActive]), GRID_COLUMNS.tablet, tabletActive)
  const mobile = fillOther(layout.mobile, projectMobile(desktop, order, [...mobileActive]), GRID_COLUMNS.mobile, mobileActive)
  return { version: 3, order, hidden: layout.hidden, hiddenByMode, desktop, tablet, mobile }
}

// Active cards displace other active cards downward. Hidden and unavailable
// geometry is retained but never blocks visible cards.
export function changePosition(positions, id, desired, columns, visibleIds) {
  const position = normalizePosition(desired, columns)
  if (!position || !positions[id]) return positions
  const visible = new Set(visibleIds)
  const result = { ...positions, [id]: position }
  const occupied = [position]
  const rest = Object.entries(positions).filter(([key]) => key !== id && visible.has(key))
    .sort(([, a], [, b]) => a.y - b.y || a.x - b.x)
  for (const [key, other] of rest) {
    result[key] = belowCollisions(other, occupied)
    occupied.push(result[key])
  }
  return result
}

export function restorePosition(positions, id, visibleIds) {
  const position = positions[id]
  if (!position) return positions
  const visible = new Set(visibleIds)
  const occupied = Object.entries(positions).filter(([key]) => key !== id && visible.has(key)).map(([, item]) => item)
  return { ...positions, [id]: belowCollisions(position, occupied) }
}

// Close vertical gaps without changing card sizes, columns, or hidden cards.
export function compactPositions(positions, visibleIds) {
  const visible = new Set(visibleIds)
  const result = { ...positions }
  const occupied = []
  const entries = Object.entries(positions).filter(([id]) => visible.has(id))
    .sort(([, a], [, b]) => a.y - b.y || a.x - b.x)
  for (const [id, original] of entries) {
    const next = { ...original, y: 0 }
    while (next.y < original.y) {
      const collisions = occupied.filter(other => overlaps(next, other))
      if (!collisions.length) break
      next.y = Math.min(original.y, Math.max(...collisions.map(other => other.y + other.h)))
    }
    result[id] = next
    occupied.push(next)
  }
  return result
}

// Convert a drop on the measured canvas into a bounded grid position.
// The pointer is aligned to the centre of the card being added.
export function positionFromPoint(point, bounds, size, columns) {
  if (!point || !bounds || !size || !Number.isFinite(bounds.width) || bounds.width <= 0 ||
      !Number.isFinite(bounds.height) || bounds.height <= 0 ||
      ![point.x, point.y, bounds.left, bounds.top].every(Number.isFinite) ||
      point.x < bounds.left || point.x > bounds.left + bounds.width ||
      point.y < bounds.top || point.y > bounds.top + bounds.height) return null
  const initial = normalizePosition({ x: 0, y: 0, w: size.w, h: size.h }, columns)
  if (!initial) return null
  const pitchX = (bounds.width + GRID_GAP) / columns
  const pitchY = GRID_ROW + GRID_GAP
  const cardWidth = initial.w * pitchX - GRID_GAP
  const cardHeight = initial.h * pitchY - GRID_GAP
  return normalizePosition({ ...initial,
    x: Math.round((point.x - bounds.left - cardWidth / 2) / pitchX),
    y: Math.round((point.y - bounds.top - cardHeight / 2) / pitchY),
  }, columns)
}
