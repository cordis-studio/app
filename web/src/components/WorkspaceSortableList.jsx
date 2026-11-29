import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { orderSidebarEntries, moveSidebarEntry } from '../file-sidebar-order.js'
import './workspace-sortable-list.css'

const dragType = 'application/x-cordiss-sidebar-order'
const touchHoldMs = 250
const touchSlop = 12
const control = 'button, input, textarea, select, [role="button"], [contenteditable="true"]'

export function WorkspaceSortableList({ entries, order, enabled, onChange, renderEntry, limit = 200 }) {
  const sorted = orderSidebarEntries(entries, order)
  const ids = sorted.map(entry => entry.sortId)
  const group = useRef(null), drag = useRef(null), touch = useRef(null), suppressed = useRef(null)
  const mouseControl = useRef(false), focusId = useRef(null), rows = useRef(new Map()), latest = useRef(null)
  const [target, setTarget] = useState(null), [touchDragging, setTouchDragging] = useState(null)
  const signature = ids.join('\0')

  useEffect(() => { if (!enabled) { drag.current = null; touch.current = null; setTarget(null); setTouchDragging(null) } }, [enabled])
  useLayoutEffect(() => {
    if (!focusId.current) return
    const row = rows.current.get(focusId.current)
    focusId.current = null
    row?.querySelector('a.list-entry')?.focus()
  }, [signature])

  function move(source, destination, after, restore = false) {
    if (!enabled) return
    const next = moveSidebarEntry(order, ids, source, destination, after, limit)
    if (!next) return
    if (orderSidebarEntries(entries, next).map(entry => entry.sortId).join('\0') === signature) return
    if (restore) focusId.current = source
    onChange(next, { source, target: destination, after })
  }
  function targetAt(x, y) {
    const bounds = group.current?.getBoundingClientRect()
    if (!bounds || x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null
    for (const row of group.current.querySelectorAll('[data-sidebar-sort-id]')) {
      const rect = row.getBoundingClientRect()
      if (y >= rect.top && y <= rect.bottom) return { id: row.dataset.sidebarSortId, after: y >= rect.top + rect.height / 2 }
    }
    return null
  }
  latest.current = { move, targetAt }

  // A brief hold distinguishes a touch reorder from normal sidebar scrolling.
  // Native non-passive move handlers are needed only after a reorder starts.
  useEffect(() => {
    function point(event, id) { return Array.from(event.changedTouches).find(item => item.identifier === id) }
    function moveTouch(event) {
      const active = touch.current, item = active && point(event, active.id)
      if (!active || !item) return
      if (event.touches.length !== 1) {
        touch.current = null; setTarget(null); setTouchDragging(null)
        return
      }
      const distance = Math.hypot(item.clientX - active.x, item.clientY - active.y)
      if (!active.moved) {
        if (distance < touchSlop) return
        if (Date.now() - active.started < touchHoldMs || active.row.querySelector('.webdav-location-more[aria-expanded="true"]')) {
          touch.current = null
          return
        }
        active.moved = true
        setTouchDragging(active.sortId)
      }
      event.preventDefault(); event.stopPropagation()
      active.target = latest.current.targetAt(item.clientX, item.clientY)
      setTarget(active.target)
    }
    function endTouch(event, cancelled = false) {
      const active = touch.current, item = active && point(event, active.id)
      if (!active || (!item && !(cancelled && event.changedTouches.length === 0))) return
      touch.current = null
      setTarget(null); setTouchDragging(null)
      if (!active.moved) return
      event.preventDefault(); event.stopPropagation()
      suppressed.current = { id: active.sortId, until: Date.now() + 500 }
      if (!cancelled && active.target) latest.current.move(active.sortId, active.target.id, active.target.after, true)
    }
    const moveOptions = { capture: true, passive: false }
    const cancel = event => endTouch(event, true)
    window.addEventListener('touchmove', moveTouch, moveOptions)
    window.addEventListener('touchend', endTouch, moveOptions)
    window.addEventListener('touchcancel', cancel, moveOptions)
    return () => {
      touch.current = null
      window.removeEventListener('touchmove', moveTouch, moveOptions)
      window.removeEventListener('touchend', endTouch, moveOptions)
      window.removeEventListener('touchcancel', cancel, moveOptions)
    }
  }, [])

  function touchStart(event, id) {
    if (!enabled || event.touches.length !== 1 || !(event.target instanceof Element) || event.target.closest(control)) return
    const item = event.touches[0]
    touch.current = { id: item.identifier, sortId: id, row: event.currentTarget, x: item.clientX, y: item.clientY,
      started: Date.now(), moved: false, target: null }
  }
  function dragOver(event, entry) {
    if (!enabled || !drag.current || !Array.from(event.dataTransfer?.types ?? []).includes(dragType)) return
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move'
    const bounds = event.currentTarget.getBoundingClientRect()
    setTarget({ id: entry.sortId, after: event.clientY >= bounds.top + bounds.height / 2 })
  }
  return <div ref={group} className="workspace-sortable-list">
    {sorted.map(entry => <div key={entry.sortId} className="workspace-sortable-row" data-sidebar-sort-id={entry.sortId}
      ref={node => { if (node) rows.current.set(entry.sortId, node); else rows.current.delete(entry.sortId) }}
      draggable={enabled} data-sort-dragging={touchDragging === entry.sortId || drag.current === entry.sortId || undefined}
      data-sort-before={target?.id === entry.sortId && !target.after || undefined}
      data-sort-after={target?.id === entry.sortId && target.after || undefined}
      onPointerDownCapture={event => { if (event.pointerType === 'mouse') mouseControl.current = event.target instanceof Element && Boolean(event.target.closest(control)) }}
      onTouchStart={event => touchStart(event, entry.sortId)}
      onContextMenuCapture={event => { if (touch.current?.moved) { event.preventDefault(); event.stopPropagation() } }}
      onClickCapture={event => {
        if (event.target instanceof Element && event.target.closest(control)) return
        if (event.detail !== 0 && suppressed.current?.id === entry.sortId && Date.now() < suppressed.current.until) {
          suppressed.current = null; event.preventDefault(); event.stopPropagation()
        }
      }}
      onKeyDown={event => {
        if (!enabled || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            !(event.target instanceof Element) || !event.target.closest('a.list-entry')) return
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault(); event.stopPropagation()
        const step = event.key === 'ArrowUp' ? -1 : 1, index = ids.indexOf(entry.sortId), destination = ids[index + step]
        if (destination) move(entry.sortId, destination, step > 0, true)
      }}
      onDragStart={event => {
        if (!enabled || mouseControl.current || event.target instanceof Element && event.target.closest(control)) { event.preventDefault(); return }
        drag.current = entry.sortId
        event.dataTransfer.clearData(); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData(dragType, entry.sortId)
        event.stopPropagation()
      }}
      onDragEnd={() => { drag.current = null; setTarget(null) }}
      onDragOver={event => dragOver(event, entry)} onDragLeave={event => {
        if (drag.current && !event.currentTarget.contains(event.relatedTarget)) setTarget(null)
      }} onDrop={event => {
        if (!enabled || !drag.current || !Array.from(event.dataTransfer?.types ?? []).includes(dragType)) return
        event.preventDefault(); event.stopPropagation()
        const bounds = event.currentTarget.getBoundingClientRect()
        move(drag.current, entry.sortId, event.clientY >= bounds.top + bounds.height / 2, true)
        drag.current = null; setTarget(null)
      }}>
      {renderEntry(entry)}
    </div>)}
  </div>
}
