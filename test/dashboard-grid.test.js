import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changePosition, overlaps, positionFromPoint, projectMobile, projectTablet, readGridLayout, reconcileLayout, restorePosition } from '../web/src/components/dashboard-grid.js'

const widgets = [
  { id: 'resources', defaultSize: { w: 6, h: 4 } },
  { id: 'memory', defaultSize: { w: 3, h: 2 } },
  { id: 'storage', defaultSize: { w: 3, h: 2 } },
  { id: 'plugin:sample:one', defaultSize: { w: 6, h: 3 } },
]
function noOverlaps(positions) {
  const all = Object.values(positions)
  return all.every((item, index) => all.slice(index + 1).every(other => !overlaps(item, other)))
}

test('migrates old order and hidden resource group without forgetting unavailable plugins', () => {
  const old = { order: ['plugin:missing:widget', 'resources', 'plugin:sample:one'], hidden: ['resources', 'plugin:missing:widget'] }
  const layout = reconcileLayout(readGridLayout(old), widgets)
  assert.deepEqual(layout.order, ['resources', 'memory', 'storage', 'plugin:sample:one', 'plugin:missing:widget'])
  assert.deepEqual(layout.hidden, ['resources', 'plugin:missing:widget', 'memory', 'storage'])
  assert.deepEqual(layout.desktop['plugin:missing:widget'], { x: 6, y: 0, w: 6, h: 4 })
})

test('drag and resize displace visible cards without overwriting unavailable geometry', () => {
  const positions = {
    a: { x: 0, y: 0, w: 4, h: 2 },
    b: { x: 4, y: 0, w: 4, h: 2 },
    missing: { x: 8, y: 0, w: 4, h: 2 },
    c: { x: 4, y: 2, w: 4, h: 2 },
  }
  const visible = ['a', 'b', 'c']
  const moved = changePosition(positions, 'a', { ...positions.a, x: 4 }, 12, visible)
  assert.deepEqual(moved.a, { x: 4, y: 0, w: 4, h: 2 })
  assert.deepEqual(moved.b, { x: 4, y: 2, w: 4, h: 2 })
  assert.deepEqual(moved.c, { x: 4, y: 4, w: 4, h: 2 })
  assert.deepEqual(moved.missing, positions.missing)
  assert.ok(noOverlaps(moved))
  const intoVacant = changePosition(positions, 'a', { ...positions.a, x: 8 }, 12, visible)
  assert.deepEqual(intoVacant.a, { x: 8, y: 0, w: 4, h: 2 })
  assert.deepEqual(intoVacant.missing, positions.missing)
  const restored = restorePosition(intoVacant, 'missing', visible)
  assert.deepEqual(restored.a, intoVacant.a)
  assert.deepEqual(restored.missing, { x: 8, y: 2, w: 4, h: 2 })
  const resized = changePosition(positions, 'a', { ...positions.a, w: 6, h: 4 }, 12, visible)
  assert.equal(resized.a.w, 6)
  assert.equal(resized.a.h, 4)
  assert.ok(noOverlaps(resized))
})

test('dropping a preview uses a bounded position and does not accept points outside the canvas', () => {
  const bounds = { left: 100, top: 80, width: 1184, height: 880 }
  const size = { w: 4, h: 2 }
  assert.deepEqual(positionFromPoint({ x: 300, y: 168 }, bounds, size, 12), { x: 0, y: 0, w: 4, h: 2 })
  assert.deepEqual(positionFromPoint({ x: 1200, y: 500 }, bounds, size, 12), { x: 8, y: 4, w: 4, h: 2 })
  assert.equal(positionFromPoint({ x: 99, y: 168 }, bounds, size, 12), null)
  assert.equal(positionFromPoint({ x: 300, y: 961 }, bounds, size, 12), null)
})

test('keeps desktop geometry and missing plugin positions across mobile edits and restoration', () => {
  let layout = reconcileLayout(readGridLayout({}), widgets)
  const plugin = layout.desktop['plugin:sample:one']
  const mobile = projectMobile(layout.desktop, layout.order)
  const changed = changePosition(mobile, 'resources', { ...mobile.resources, y: 5 }, 4, Object.keys(mobile))
  layout = { ...layout, mobile: changed }
  const withoutPlugin = reconcileLayout(layout, widgets.filter(widget => !widget.id.startsWith('plugin:')))
  const restored = reconcileLayout(withoutPlugin, widgets)
  assert.deepEqual(restored.desktop['plugin:sample:one'], plugin)
  assert.deepEqual(restored.mobile, changed)
  assert.deepEqual(restored.desktop, layout.desktop)
  assert.ok(noOverlaps(restored.mobile))
})

test('preserves version-two desktop and mobile layouts and projects an independent tablet layout', () => {
  const desktop = { resources: { x: 0, y: 0, w: 6, h: 4 }, memory: { x: 6, y: 0, w: 3, h: 2 } }
  const mobile = { resources: { x: 0, y: 1, w: 4, h: 3 }, memory: { x: 0, y: 5, w: 4, h: 2 } }
  const migrated = readGridLayout({ version: 2, order: ['resources', 'memory'], hidden: [], desktop, mobile })
  assert.equal(migrated.version, 3)
  assert.deepEqual(migrated.desktop, desktop)
  assert.deepEqual(migrated.mobile, mobile)
  assert.equal(migrated.tablet, null)
  assert.deepEqual(migrated.hiddenByMode, { desktop: [], tablet: [], mobile: [] })
  const tablet = projectTablet(desktop, migrated.order)
  assert.ok(noOverlaps(tablet))
  assert.ok(Object.values(tablet).every(position => position.x + position.w <= 8))
  const updated = { ...migrated, tablet: changePosition(tablet, 'resources', { ...tablet.resources, y: 4 }, 8, Object.keys(tablet)) }
  assert.deepEqual(updated.desktop, desktop)
  assert.deepEqual(updated.mobile, mobile)
  assert.deepEqual(readGridLayout(updated).tablet, updated.tablet)
})

test('migrates hidden widgets independently for each screen size', () => {
  const legacy = readGridLayout({ version: 2, order: ['resources', 'memory'], hidden: ['memory'], desktop: {}, mobile: null })
  assert.deepEqual(legacy.hiddenByMode, { desktop: ['memory'], tablet: ['memory'], mobile: ['memory'] })
  const updated = { ...legacy, hiddenByMode: { ...legacy.hiddenByMode, mobile: ['resources'] } }
  assert.deepEqual(readGridLayout(updated).hiddenByMode, { desktop: ['memory'], tablet: ['memory'], mobile: ['resources'] })
})

test('hidden and unavailable widgets do not occupy projected mobile or tablet space', () => {
  const positions = { hidden: { x: 0, y: 0, w: 4, h: 2 },
    visible: { x: 0, y: 0, w: 4, h: 2 }, later: { x: 0, y: 2, w: 4, h: 2 } }
  const order = ['hidden', 'visible', 'later']
  const mobile = projectMobile(positions, order, ['visible', 'later'])
  assert.equal(mobile.visible.y, 0)
  assert.equal(mobile.later.y, 2)
  const tablet = projectTablet(positions, order, ['visible', 'later'])
  assert.equal(tablet.visible.y, 0)
  assert.equal(tablet.later.y, 2)
})

test('repairs corrupted saved dimensions and overlaps before rendering', () => {
  const raw = { version: 2, order: ['a', 'b', 'bad'], hidden: [],
    desktop: { a: { x: -1, y: -2, w: 99, h: 99 }, b: { x: 0, y: 0, w: 4, h: 3 }, bad: { x: 0, y: 'bad', w: 2, h: 2 } }, mobile: null }
  const layout = reconcileLayout(readGridLayout(raw), [{ id: 'a' }, { id: 'b' }, { id: 'bad' }])
  assert.deepEqual(layout.desktop.a, { x: 0, y: 0, w: 12, h: 12 })
  assert.equal(layout.desktop.bad.w, 6)
  assert.equal(layout.desktop.bad.h, 4)
  assert.ok(noOverlaps(layout.desktop))
})
