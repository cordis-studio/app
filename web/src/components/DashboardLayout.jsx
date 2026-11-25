import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ContextMenu } from 'radix-ui'
import { Activity, ArrowUp, ChevronRight, Cpu, EyeOff, Layers, Monitor, Pencil, Plus, Puzzle, RotateCcw, Smartphone, Tablet, X } from 'lucide-react'
import { Button, Dialog, DialogPanel, ToolbarButton } from '../shared-ui.jsx'
import { useTranslation } from '../i18n.js'
import { requestSystem } from '../platform-client.js'
import { changePosition, compactPositions, GRID_COLUMNS, GRID_GAP, GRID_ROW, positionFromPoint, projectMobile, projectTablet, readGridLayout, reconcileLayout, restorePosition } from './dashboard-grid.js'
import './dashboard-layout.css'

const keyFor = owner => `cordiss.dashboard.layout.${encodeURIComponent(owner)}`
const modeForWidth = width => width < 640 ? 'mobile' : width < 960 ? 'tablet' : 'desktop'

function readLegacy(owner) {
  try {
    const value = localStorage.getItem(keyFor(owner))
    if (!value) return null
    const parsed = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        !(Array.isArray(parsed.order) || Array.isArray(parsed.hidden) || parsed.desktop && typeof parsed.desktop === 'object')) return null
    return readGridLayout(parsed)
  } catch { return null }
}

function useElementSize() {
  const elementRef = useRef(null)
  const [element, setElement] = useState(null)
  const ref = useCallback(node => { elementRef.current = node; setElement(node) }, [])
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    if (!element) return
    const update = () => {
      const { width, height } = element.getBoundingClientRect()
      setSize(previous => Math.abs(previous.width - width) < 0.5 && Math.abs(previous.height - height) < 0.5
        ? previous : { width, height })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return [ref, size, elementRef]
}

function useWindowMode() {
  const [mode, setMode] = useState(() => modeForWidth(window.innerWidth))
  useEffect(() => {
    const update = () => setMode(modeForWidth(window.innerWidth))
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return mode
}

function scrollParent(element) {
  for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return document.scrollingElement
}

// These previews describe the card's layout without mounting a second live
// plugin component or inventing monitoring values.
function WidgetPreview({ widget }) {
  const Icon = widget.icon ?? Puzzle
  return <span className="dashboard-preview" data-kind={widget.preview ?? 'stats'} aria-hidden="true">
    {widget.preview === 'gauge' ? <>
      <span className="dashboard-preview-gauge"><Icon size={18} strokeWidth={1.7} /></span>
      <span className="dashboard-preview-gauge-copy"><i /><i /><i /></span>
    </> : <>
      <span className="dashboard-preview-heading"><Icon size={15} strokeWidth={1.7} /><i /></span>
      <span className="dashboard-preview-lines"><i /><i /><i /></span>
    </>}
  </span>
}

function DashboardCard({ widget, position, columns, mode, editing, canManage, dragging, instructions, onPointerStart,
  onPointerMove, onPointerEnd, onPointerCancel, onKey, onHide, onReset, onEdit, onAdd, onMenuOpen }) {
  const { t } = useTranslation()
  const [contentRef, size] = useElementSize()
  const cardRef = useRef(null)
  const menuTrigger = useRef(null)
  const returnFocus = useRef(null)
  const touch = useRef(null)
  useEffect(() => () => clearTimeout(touch.current?.timer), [])
  const viewport = useMemo(() => Object.freeze({ width: size.width, height: size.height, mode,
    grid: Object.freeze({ ...position, columns }) }), [size.width, size.height, mode, position.x, position.y, position.w, position.h, columns])
  function openAt(x, y) {
    menuTrigger.current?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
  }
  function onCardKey(event) {
    if (canManage && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const bounds = event.currentTarget.getBoundingClientRect()
      openAt(bounds.left + 16, Math.min(bounds.top + 32, bounds.bottom))
      return
    }
    if (editing && event.target === event.currentTarget) onKey(event, widget.id, 'move')
  }
  function startTouch(event) {
    clearTimeout(touch.current?.timer)
    touch.current = null
    if (!canManage || event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0 ||
        !editing && event.target.closest('a,button,input,textarea,select,[role="button"],[role="slider"]')) return
    const element = event.currentTarget
    const press = { pointer: event.pointerId, x: event.clientX, y: event.clientY }
    press.timer = setTimeout(() => {
      if (!element.isConnected) return
      press.opened = true
      openAt(press.x, press.y)
    }, 500)
    touch.current = press
  }
  function moveTouch(event) {
    const press = touch.current
    if (press?.pointer === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
      clearTimeout(press.timer)
    }
  }
  function endTouch(event) {
    const press = touch.current
    if (press?.pointer !== event.pointerId) return
    clearTimeout(press.timer)
    if (press.opened) press.endedAt = performance.now()
    else touch.current = null
  }
  const resize = handler => event => { event.stopPropagation(); handler(event) }
  const card = <article ref={cardRef} className="dashboard-widget" data-dashboard-id={widget.id}
    data-dragging={dragging || undefined} tabIndex={canManage ? 0 : undefined} aria-label={widget.label}
    aria-describedby={editing ? instructions.move : undefined}
    style={{ gridColumn: `${position.x + 1} / span ${position.w}`, gridRow: `${position.y + 1} / span ${position.h}` }}
    onKeyDown={onCardKey} onPointerDown={event => { startTouch(event); onPointerStart(event, widget.id, 'move') }}
    onPointerMove={event => { moveTouch(event); onPointerMove(event) }}
    onPointerUp={event => { endTouch(event); onPointerEnd(event) }}
    onPointerCancel={event => { endTouch(event); onPointerCancel(event) }} onLostPointerCapture={onPointerCancel}
    onContextMenu={event => {
      if (!canManage) return
      event.preventDefault()
      if (event.nativeEvent.pointerType === 'touch' && touch.current?.opened) return
      openAt(event.clientX, event.clientY)
    }}
    onTouchEndCapture={event => { if (touch.current?.opened) event.preventDefault() }}
    onClickCapture={event => {
      const press = touch.current
      if (press?.opened && event.detail !== 0 && (press.endedAt === undefined || performance.now() - press.endedAt < 700)) {
        event.preventDefault(); event.stopPropagation()
      }
    }}>
    <div ref={contentRef} className="dashboard-widget-content" inert={editing || undefined}>
      {typeof widget.render === 'function' ? widget.render(viewport) : widget.content}
    </div>
    {editing && <button type="button" className="dashboard-resize" aria-label={t('dashboard.resize', { name: widget.label })}
      aria-describedby={instructions.resize} onPointerDown={resize(event => onPointerStart(event, widget.id, 'resize'))}
      onPointerMove={resize(onPointerMove)} onPointerUp={resize(onPointerEnd)}
      onPointerCancel={resize(onPointerCancel)} onLostPointerCapture={resize(onPointerCancel)}
      onKeyDown={event => { event.stopPropagation(); onKey(event, widget.id, 'resize') }} />}
  </article>
  if (!canManage) return card
  return <ContextMenu.Root onOpenChange={open => {
    if (open) {
      returnFocus.current = cardRef.current?.contains(document.activeElement) ? document.activeElement : cardRef.current
      onMenuOpen()
    }
  }}>
    <ContextMenu.Trigger asChild><span ref={menuTrigger} hidden aria-hidden="true" /></ContextMenu.Trigger>
    {card}
    <ContextMenu.Portal>
      <ContextMenu.Content className="dashboard-context-menu" collisionPadding={8}
        onCloseAutoFocus={event => {
          if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus() }
          returnFocus.current = null
        }}>
        {!editing && <ContextMenu.Item className="dashboard-context-item" onSelect={onEdit}>
          <Pencil aria-hidden="true" />{t('dashboard.edit')}
        </ContextMenu.Item>}
        <ContextMenu.Item className="dashboard-context-item" onSelect={onAdd}>
          <Plus aria-hidden="true" />{t('dashboard.add')}
        </ContextMenu.Item>
        <ContextMenu.Item className="dashboard-context-item" onSelect={() => onHide(widget.id)}>
          <EyeOff aria-hidden="true" />{t('dashboard.hide', { name: widget.label })}
        </ContextMenu.Item>
        <ContextMenu.Sub>
          <ContextMenu.SubTrigger className="dashboard-context-item"><Layers aria-hidden="true" />
            <span>{t('dashboard.layout')}</span><ChevronRight className="dashboard-context-chevron" aria-hidden="true" />
          </ContextMenu.SubTrigger>
          <ContextMenu.Portal><ContextMenu.SubContent className="dashboard-context-menu" collisionPadding={8} sideOffset={4}>
            <ContextMenu.Item className="dashboard-context-item" onSelect={onReset}>
              <RotateCcw aria-hidden="true" />{t('dashboard.reset')}
            </ContextMenu.Item>
          </ContextMenu.SubContent></ContextMenu.Portal>
        </ContextMenu.Sub>
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>
}

export function DashboardLayout({ owner, widgets, editing: requestedEditing, onEditingChange, toolbarTarget, canManage = false }) {
  const { t } = useTranslation()
  const hintId = useId()
  const [stored, setStored] = useState({ owner, phase: 'loading', layout: null, revision: 0, saved: 0, saveError: false })
  const [reload, setReload] = useState(0)
  const [panelOpen, setPanelOpen] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [draft, setDraft] = useState(null)
  const [catalogDrag, setCatalogDrag] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const [gridRef, gridSize, gridElement] = useElementSize()
  const gesture = useRef(null)
  const catalogGesture = useRef(null)
  const suppressCatalogClick = useRef(null)
  const blankTrigger = useRef(null)
  const blankPress = useRef(null)
  const blankReturnFocus = useRef(null)
  const pendingSave = useRef(null)
  const canManageRef = useRef(canManage)
  const previousCanManage = useRef(canManage)
  canManageRef.current = canManage
  const actualMode = useWindowMode()
  const [previewMode, setPreviewMode] = useState(actualMode)
  const editing = Boolean(requestedEditing && canManage && stored.owner === owner && stored.phase === 'ready')
  const layout = stored.owner === owner ? stored.layout : null
  const signature = JSON.stringify(widgets.map(({ id, defaultSize }) => [id, defaultSize]))

  useEffect(() => {
    const controller = new AbortController()
    setStored({ owner, phase: 'loading', layout: null, revision: 0, saved: 0, saveError: false })
    requestSystem('dashboard/layout', { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'layout') ||
          result.layout !== null && (typeof result.layout !== 'object' || Array.isArray(result.layout))) throw new Error('Invalid dashboard layout response')
      const legacy = result?.layout == null && canManageRef.current ? readLegacy(owner) : null
      const loaded = reconcileLayout(readGridLayout(result?.layout ?? legacy), widgets)
      setStored({ owner, phase: 'ready', layout: loaded, revision: legacy ? 1 : 0, saved: 0,
        saveError: false, serverEmpty: result?.layout == null })
    }).catch(() => {
      if (!controller.signal.aborted) setStored({ owner, phase: 'load-error', layout: null, revision: 0, saved: 0, saveError: false })
    })
    return () => controller.abort()
  }, [owner, reload])

  useEffect(() => {
    if (previousCanManage.current !== canManage) setReload(value => value + 1)
    previousCanManage.current = canManage
  }, [canManage])

  useEffect(() => {
    setStored(previous => {
      if (previous.owner !== owner || previous.phase !== 'ready') return previous
      const next = reconcileLayout(previous.layout, widgets)
      if (JSON.stringify(next) === JSON.stringify(previous.layout)) return previous
      return { ...previous, layout: next, revision: previous.revision + Number(canManage) }
    })
  }, [owner, signature, canManage, stored.phase])

  useEffect(() => {
    if (!canManage || stored.owner !== owner || stored.phase !== 'ready' || stored.saveError ||
        stored.revision <= stored.saved || pendingSave.current?.owner === owner) return
    const request = { owner, revision: stored.revision, layout: stored.layout, controller: new AbortController() }
    pendingSave.current = request
    requestSystem('dashboard/layout', { method: 'POST', input: { layout: request.layout }, signal: request.controller.signal }).then(() => {
      if (pendingSave.current === request) pendingSave.current = null
      setStored(previous => previous.owner !== request.owner ? previous :
        { ...previous, saved: Math.max(previous.saved, request.revision), saveError: false, serverEmpty: false })
    }).catch(() => {
      if (pendingSave.current === request) pendingSave.current = null
      if (!request.controller.signal.aborted) {
        setStored(previous => previous.owner !== request.owner ? previous : { ...previous, saveError: true })
      }
    })
  }, [owner, canManage, stored])

  useEffect(() => () => {
    if (pendingSave.current?.owner === owner) {
      const request = pendingSave.current
      pendingSave.current = null
      request.controller.abort()
    }
  }, [owner, canManage])
  useEffect(() => () => clearTimeout(blankPress.current?.timer), [])

  useEffect(() => {
    if (requestedEditing && canManage) setPreviewMode(actualMode)
    else setPanelOpen(false)
  }, [requestedEditing, canManage])
  useEffect(() => {
    stopGesture()
    stopCatalogGesture()
    setDraft(null)
    setCatalogDrag(null)
    setResetOpen(false)
    return () => { stopGesture(); stopCatalogGesture() }
  }, [owner, editing, previewMode, panelOpen])

  const mode = editing ? previewMode : actualMode
  const columns = GRID_COLUMNS[mode]
  const hiddenForMode = layout?.hiddenByMode?.[mode] ?? []
  const available = widgets.filter(widget => !hiddenForMode.includes(widget.id)).map(widget => widget.id)
  const positions = !layout ? {} : mode === 'desktop' ? layout.desktop : mode === 'tablet'
    ? layout.tablet ?? projectTablet(layout.desktop, layout.order, available) : layout.mobile ?? projectMobile(layout.desktop, layout.order, available)
  const byId = new Map(widgets.map(widget => [widget.id, widget]))
  const ordered = layout ? layout.order.filter(id => byId.has(id)).map(id => byId.get(id)) : []
  const visible = ordered.filter(widget => !hiddenForMode.includes(widget.id) && positions[widget.id])
  const catalog = [
    { id: 'resources', label: t('dashboard.catalogResources'), icon: Cpu },
    { id: 'services', label: t('dashboard.catalogServices'), icon: Activity },
    { id: 'extensions', label: t('dashboard.catalogExtensions'), icon: Puzzle },
  ].map(group => ({ ...group, items: ordered.filter(widget => hiddenForMode.includes(widget.id) &&
    (widget.category ?? 'extensions') === group.id) })).filter(group => group.items.length)
  const displayed = draft?.owner === owner && draft.mode === mode ? draft.positions : positions
  const instructions = { move: `${hintId}-move`, resize: `${hintId}-resize` }

  function setLayout(update) {
    if (!canManage) return
    setStored(previous => {
      if (previous.owner !== owner || previous.phase !== 'ready') return previous
      return { ...previous, layout: update(previous.layout), revision: previous.revision + 1 }
    })
  }
  function commit(next, currentMode = mode) { setLayout(previous => ({ ...previous, [currentMode]: next })) }
  function targetFor(start, kind, dx, dy) {
    return kind === 'move' ? { ...start, x: start.x + dx, y: start.y + dy }
      : { ...start, w: start.w + dx, h: start.h + dy }
  }
  function stopGesture() {
    if (gesture.current?.frame) cancelAnimationFrame(gesture.current.frame)
    gesture.current = null
  }
  function stopCatalogGesture() {
    if (catalogGesture.current?.frame) cancelAnimationFrame(catalogGesture.current.frame)
    catalogGesture.current = null
  }
  function abortGesture() { stopGesture(); setDraft(null) }
  function updateGesture(active) {
    const dx = Math.round((active.x - active.startX + active.scroller.scrollLeft - active.scrollLeft) / active.pitchX)
    const dy = Math.round((active.y - active.startY + active.scroller.scrollTop - active.scrollTop) / (GRID_ROW + GRID_GAP))
    active.next = changePosition(active.base, active.id, targetFor(active.start, active.kind, dx, dy), active.columns, active.visibleIds)
    setDraft({ owner: active.owner, mode: active.mode, positions: active.next, id: active.id })
  }
  function scrollDuringGesture(active) {
    if (gesture.current !== active) return
    const bounds = active.scroller.getBoundingClientRect()
    const edge = 48
    const speed = active.y < bounds.top + edge ? -Math.min(18, (bounds.top + edge - active.y) / 3)
      : active.y > bounds.bottom - edge ? Math.min(18, (active.y - bounds.bottom + edge) / 3) : 0
    const before = active.scroller.scrollTop
    if (speed) active.scroller.scrollTop += speed
    if (active.scroller.scrollTop !== before || active.lastScrollTop !== active.scroller.scrollTop ||
        active.lastScrollLeft !== active.scroller.scrollLeft) {
      active.lastScrollTop = active.scroller.scrollTop
      active.lastScrollLeft = active.scroller.scrollLeft
      updateGesture(active)
    }
    active.frame = requestAnimationFrame(() => scrollDuringGesture(active))
  }
  function onPointerStart(event, id, kind) {
    if (!editing || event.button !== 0 || !positions[id]) return
    if (event.pointerType === 'mouse') event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const scroller = scrollParent(gridElement.current)
    gesture.current = { pointer: event.pointerId, id, kind, startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY, scroller, scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft,
      lastScrollTop: scroller.scrollTop, lastScrollLeft: scroller.scrollLeft,
      start: positions[id], base: positions, next: positions, mode, owner, columns,
      visibleIds: visible.map(widget => widget.id), pitchX: (gridSize.width + GRID_GAP) / columns }
    setDraft({ owner, mode, positions, id })
  }
  function onPointerMove(event) {
    const active = gesture.current
    if (!active || event.pointerId !== active.pointer) return
    active.x = event.clientX
    active.y = event.clientY
    updateGesture(active)
    if (!active.frame) active.frame = requestAnimationFrame(() => scrollDuringGesture(active))
  }
  function onPointerEnd(event) {
    const active = gesture.current
    if (!active || event.pointerId !== active.pointer) return
    stopGesture()
    setDraft(null)
    if (active.owner === owner && active.mode === mode) commit(active.next, active.mode)
  }
  function onPointerCancel(event) {
    if (!gesture.current || event.pointerId != null && event.pointerId !== gesture.current.pointer) return
    abortGesture()
  }
  function onKey(event, id, kind) {
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
    if (!delta || !positions[id]) return
    event.preventDefault()
    const next = changePosition(positions, id, targetFor(positions[id], kind, ...delta), columns, visible.map(widget => widget.id))
    const updated = next[id]
    setAnnouncement(t('dashboard.position', { x: updated.x + 1, y: updated.y + 1, w: updated.w, h: updated.h }))
    commit(next)
  }
  function hide(id) { setLayout(previous => ({ ...previous, hiddenByMode: { ...previous.hiddenByMode,
    [mode]: [...new Set([...previous.hiddenByMode[mode], id])] } })) }
  function show(id, target, fromBlankMenu = false) {
    if ((!editing && !fromBlankMenu) || !hiddenForMode.includes(id) || !positions[id]) return
    const visibleIds = visible.map(widget => widget.id)
    const restored = target ? changePosition(positions, id, target, columns, visibleIds)
      : restorePosition(positions, id, visibleIds)
    setLayout(previous => ({ ...previous, [mode]: restored, hiddenByMode: { ...previous.hiddenByMode,
      [mode]: previous.hiddenByMode[mode].filter(key => key !== id) } }))
  }
  function openBlankMenu(x, y) {
    blankTrigger.current?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
  }
  function isBlankTarget(target) {
    return !target?.closest?.('.dashboard-widget, .dashboard-add-panel, button, a, input, textarea, select, [role="button"]')
  }
  function blankPointerDown(event) {
    clearTimeout(blankPress.current?.timer)
    blankPress.current = null
    if (!canManage || event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0 || !isBlankTarget(event.target)) return
    const press = { pointer: event.pointerId, x: event.clientX, y: event.clientY }
    press.timer = setTimeout(() => { press.opened = true; openBlankMenu(press.x, press.y) }, 500)
    blankPress.current = press
  }
  function blankPointerMove(event) {
    const press = blankPress.current
    if (press?.pointer === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) clearTimeout(press.timer)
  }
  function blankPointerEnd(event) {
    const press = blankPress.current
    if (press?.pointer !== event.pointerId) return
    clearTimeout(press.timer)
    if (press.opened) press.endedAt = performance.now()
    else blankPress.current = null
  }
  function blankKeyDown(event) {
    if (!canManage || event.target !== event.currentTarget || !(event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    const bounds = event.currentTarget.getBoundingClientRect()
    openBlankMenu(bounds.left + 16, bounds.top + 32)
  }
  function updateCatalogGesture(active) {
    if (catalogGesture.current !== active) return
    const bounds = gridElement.current?.getBoundingClientRect()
    active.position = bounds && positionFromPoint({ x: active.x, y: active.y }, bounds, active.size, active.columns)
    setCatalogDrag({ id: active.id, x: active.x, y: active.y, position: active.position })
  }
  function scrollCatalogGesture(active) {
    if (catalogGesture.current !== active) return
    const bounds = active.scroller.getBoundingClientRect()
    const edge = 48
    const speed = active.y < bounds.top + edge ? -Math.min(18, (bounds.top + edge - active.y) / 3)
      : active.y > bounds.bottom - edge ? Math.min(18, (active.y - bounds.bottom + edge) / 3) : 0
    const before = active.scroller.scrollTop
    if (speed) active.scroller.scrollTop += speed
    if (before !== active.scroller.scrollTop) updateCatalogGesture(active)
    active.frame = requestAnimationFrame(() => scrollCatalogGesture(active))
  }
  function startCatalogGesture(event, id) {
    if (!editing || event.button !== 0 || !hiddenForMode.includes(id) || !positions[id]) return
    event.currentTarget.setPointerCapture(event.pointerId)
    catalogGesture.current = { id, pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY, size: positions[id], columns, owner, mode,
      scroller: scrollParent(gridElement.current), dragging: false, position: null }
  }
  function moveCatalogGesture(event) {
    const active = catalogGesture.current
    if (!active || active.pointer !== event.pointerId) return
    active.x = event.clientX
    active.y = event.clientY
    if (!active.dragging && Math.hypot(active.x - active.startX, active.y - active.startY) < 6) return
    active.dragging = true
    updateCatalogGesture(active)
    if (!active.frame) active.frame = requestAnimationFrame(() => scrollCatalogGesture(active))
  }
  function endCatalogGesture(event) {
    const active = catalogGesture.current
    if (!active || active.pointer !== event.pointerId) return
    if (active.dragging) {
      const suppression = { id: active.id }
      suppressCatalogClick.current = suppression
      setTimeout(() => { if (suppressCatalogClick.current === suppression) suppressCatalogClick.current = null }, 0)
      if (active.position && active.owner === owner && active.mode === mode) show(active.id, active.position)
    }
    stopCatalogGesture()
    setCatalogDrag(null)
  }
  function cancelCatalogGesture(event) {
    const active = catalogGesture.current
    if (!active || active.pointer !== event.pointerId) return
    stopCatalogGesture()
    setCatalogDrag(null)
  }
  function addFromCatalog(event, id) {
    if (suppressCatalogClick.current?.id === id) {
      suppressCatalogClick.current = null
      if (event.detail !== 0) { event.preventDefault(); return }
    }
    show(id)
  }
  function resetLayout() { setLayout(() => reconcileLayout(readGridLayout(null), widgets)); setResetOpen(false) }

  const toolbar = editing && <div className="dashboard-toolbar-controls">
    <div className="dashboard-preview-modes" role="group" aria-label={t('dashboard.layout')}>
      {[[Monitor, 'desktop'], [Tablet, 'tablet'], [Smartphone, 'mobile']].map(([Icon, value]) =>
        <ToolbarButton key={value} label={t(`dashboard.${value}`)} icon={Icon} aria-pressed={mode === value}
          onClick={() => setPreviewMode(value)} />)}
    </div>
    <ToolbarButton label={t('dashboard.add')} icon={Plus} aria-pressed={panelOpen} onClick={() => setPanelOpen(open => !open)} />
  </div>

  return <>
    {toolbar && (toolbarTarget ? createPortal(toolbar, toolbarTarget) : <div className="dashboard-toolbar-fallback">{toolbar}</div>)}
    {stored.owner === owner && stored.phase === 'load-error' && <div className="dashboard-sync-error" role="alert">
      {t('dashboard.loadError')}<Button type="button" variant="outline" onClick={() => setReload(value => value + 1)}>{t('dashboard.retry')}</Button>
    </div>}
    {canManage && stored.owner === owner && stored.phase === 'ready' && stored.saveError && <div className="dashboard-sync-error" role="alert">
      {t('dashboard.saveError')}<Button type="button" variant="outline" onClick={() => setStored(previous => ({ ...previous, saveError: false }))}>{t('dashboard.retry')}</Button>
    </div>}
    {stored.owner === owner && stored.phase === 'loading' && <p role="status">{t('status.loading')}</p>}
    <span className="dashboard-sr-only" role="status" aria-live="polite">{announcement}</span>
    {editing && <>
      <span id={instructions.move} className="dashboard-sr-only">{t('dashboard.moveHint')}</span>
      <span id={instructions.resize} className="dashboard-sr-only">{t('dashboard.resizeHint')}</span>
    </>}
    {layout && <ContextMenu.Root onOpenChange={open => {
      if (open) { blankReturnFocus.current = document.activeElement; abortGesture() }
    }}>
      <ContextMenu.Trigger asChild><span ref={blankTrigger} hidden aria-hidden="true" /></ContextMenu.Trigger>
      <div className="dashboard-workspace" data-panel-open={editing && panelOpen || undefined}
        tabIndex={canManage ? 0 : undefined} onKeyDown={blankKeyDown}
        onContextMenu={event => {
          if (!canManage || event.defaultPrevented || !isBlankTarget(event.target)) return
          event.preventDefault()
          if (event.nativeEvent.pointerType === 'touch' && blankPress.current?.opened) return
          openBlankMenu(event.clientX, event.clientY)
        }}
        onPointerDown={blankPointerDown} onPointerMove={blankPointerMove} onPointerUp={blankPointerEnd} onPointerCancel={blankPointerEnd}
        onTouchEndCapture={event => { if (blankPress.current?.opened) event.preventDefault() }}
        onClickCapture={event => {
          const press = blankPress.current
          if (press?.opened && event.detail !== 0 && (press.endedAt === undefined || performance.now() - press.endedAt < 700)) {
            event.preventDefault(); event.stopPropagation(); blankPress.current = null
          }
        }}>
      <div className="dashboard-canvas-holder"><div className="dashboard-canvas" data-preview={editing ? mode : undefined}>
        <div ref={gridRef} className="dashboard-grid" data-editing={editing || undefined} data-grid-mode={mode}
          data-catalog-dragging={catalogDrag ? true : undefined} style={{ '--dashboard-columns': columns }}>
          {visible.map(widget => <DashboardCard key={widget.id} {...{ widget, columns, mode, editing, canManage, instructions,
            onPointerStart, onPointerMove, onPointerEnd, onPointerCancel, onKey, onHide: hide, onMenuOpen: abortGesture }}
            onReset={() => setResetOpen(true)} onEdit={() => onEditingChange?.(true)}
            onAdd={() => { onEditingChange?.(true); setPanelOpen(true) }}
            position={displayed[widget.id]} dragging={draft?.id === widget.id} />)}
          {catalogDrag?.position && <div className="dashboard-drop-indicator" aria-hidden="true"
            style={{ gridColumn: `${catalogDrag.position.x + 1} / span ${catalogDrag.position.w}`,
              gridRow: `${catalogDrag.position.y + 1} / span ${catalogDrag.position.h}` }} />}
        </div>
      </div></div>
      {editing && panelOpen && <aside className="dashboard-add-panel" aria-label={t('dashboard.add')}>
        <header><h2>{t('dashboard.add')}</h2><Button type="button" variant="ghost" size="icon"
          aria-label={t('dashboard.reset')} title={t('dashboard.reset')} onClick={() => setResetOpen(true)}><RotateCcw aria-hidden="true" /></Button>
          <Button type="button" variant="ghost" size="icon"
          aria-label={t('management.close')} title={t('management.close')} onClick={() => setPanelOpen(false)}><X aria-hidden="true" /></Button></header>
        <div className="dashboard-add-list">
          {!catalog.length && <p className="dashboard-catalog-empty">{t('dashboard.catalogEmpty')}</p>}
          {catalog.map(group => <section key={group.id} className="dashboard-catalog-group" aria-label={group.label}>
            <h3><group.icon size={15} aria-hidden="true" />{group.label}</h3>
            <div className="dashboard-catalog-grid">{group.items.map(widget => <button key={widget.id} type="button"
              className="dashboard-catalog-tile" aria-label={t('dashboard.addItem', { name: widget.label })}
              onClick={event => addFromCatalog(event, widget.id)} onPointerDown={event => startCatalogGesture(event, widget.id)}
              onPointerMove={moveCatalogGesture} onPointerUp={endCatalogGesture} onPointerCancel={cancelCatalogGesture}
              onLostPointerCapture={cancelCatalogGesture}>
              <WidgetPreview widget={widget} />
              <span className="dashboard-catalog-label"><span>{widget.label}</span><Plus size={15} aria-hidden="true" /></span>
            </button>)}</div>
          </section>)}
        </div>
      </aside>}
      </div>
      {canManage && <ContextMenu.Portal><ContextMenu.Content className="dashboard-context-menu" collisionPadding={8}
        onCloseAutoFocus={event => {
          if (blankReturnFocus.current?.isConnected) { event.preventDefault(); blankReturnFocus.current.focus() }
          blankReturnFocus.current = null
        }}>
        <ContextMenu.Sub>
          <ContextMenu.SubTrigger className="dashboard-context-item"><Plus aria-hidden="true" />
            <span>{t('dashboard.add')}</span><ChevronRight className="dashboard-context-chevron" aria-hidden="true" />
          </ContextMenu.SubTrigger>
          <ContextMenu.Portal><ContextMenu.SubContent className="dashboard-context-menu" collisionPadding={8} sideOffset={4}>
            {!catalog.length && <ContextMenu.Item disabled className="dashboard-context-item">{t('dashboard.catalogEmpty')}</ContextMenu.Item>}
            {catalog.map(group => <React.Fragment key={group.id}>
              <ContextMenu.Label className="dashboard-context-label">{group.label}</ContextMenu.Label>
              {group.items.map(widget => <ContextMenu.Item key={widget.id} className="dashboard-context-item" onSelect={() => {
                show(widget.id, undefined, true)
                if (!editing) onEditingChange?.(true)
              }}><widget.icon aria-hidden="true" />{widget.label}</ContextMenu.Item>)}
            </React.Fragment>)}
          </ContextMenu.SubContent></ContextMenu.Portal>
        </ContextMenu.Sub>
        {!editing && <ContextMenu.Item className="dashboard-context-item" onSelect={() => onEditingChange?.(true)}>
          <Pencil aria-hidden="true" />{t('dashboard.edit')}
        </ContextMenu.Item>}
        <ContextMenu.Item className="dashboard-context-item" disabled={!visible.length}
          onSelect={() => commit(compactPositions(positions, visible.map(widget => widget.id)))}>
          <ArrowUp aria-hidden="true" />{t('dashboard.rearrange')}
        </ContextMenu.Item>
      </ContextMenu.Content></ContextMenu.Portal>}
    </ContextMenu.Root>}
    {catalogDrag && byId.get(catalogDrag.id) && createPortal(<div className="dashboard-drag-ghost" aria-hidden="true"
      style={{ left: catalogDrag.x + 12, top: catalogDrag.y + 12 }}>
      <WidgetPreview widget={byId.get(catalogDrag.id)} /><span>{byId.get(catalogDrag.id).label}</span>
    </div>, document.body)}
    <Dialog open={Boolean(canManage && resetOpen)} onOpenChange={setResetOpen}>
      {canManage && resetOpen && <DialogPanel title={t('dashboard.resetTitle')} icon={<RotateCcw />}
        closeLabel={t('management.close')} description={t('dashboard.resetDetail')} footer={<>
          <Button type="button" variant="outline" onClick={() => setResetOpen(false)}>{t('management.cancel')}</Button>
          <Button type="button" onClick={resetLayout}><RotateCcw aria-hidden="true" />{t('dashboard.reset')}</Button>
        </>} />}
    </Dialog>
  </>
}
