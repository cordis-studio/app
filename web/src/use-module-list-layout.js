import { useEffect, useRef, useState } from 'react'

const compactQuery = '(max-width: 45rem)'
const initialWidth = 228
const minimumWidth = 176
const maximumWidth = 360
const railWidth = 60
const minimumWorkspaceWidth = 440
const keyboardStep = 16
const swipeDistance = 56
const swipeSlop = 12
const swipeExcluded = 'input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], [role="dialog"], [role="combobox"], [role="listbox"], [data-no-module-swipe]'

function isSwipeTarget(target, boundary) {
  if (!(target instanceof Element) || target.closest(swipeExcluded)) return false
  for (let node = target; node && node !== boundary; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX)) return false
  }
  return true
}

function readViewport() {
  return {
    compact: window.matchMedia(compactQuery).matches,
    width: window.innerWidth,
  }
}

export function useModuleListLayout(resizeLabel, accountAppearance) {
  const [viewport, setViewport] = useState(readViewport)
  const [desktopOpen, setDesktopOpen] = useState(true)
  const desktopOpenRef = useRef(true)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [requestedWidth, setRequestedWidth] = useState(initialWidth)
  const requestedWidthRef = useRef(initialWidth)
  const drag = useRef(null)
  const swipeStart = useRef(null)
  const pendingWidth = useRef(null)
  const widthTimer = useRef(null)

  const { compact } = viewport
  const open = compact ? mobileOpen : desktopOpen
  const widthLimit = Math.max(minimumWidth, Math.min(maximumWidth,
    viewport.width - railWidth - minimumWorkspaceWidth))
  const width = Math.min(requestedWidth, widthLimit)

  useEffect(() => {
    const breakpoint = window.matchMedia(compactQuery)
    const update = () => setViewport(readViewport())
    window.addEventListener('resize', update)
    breakpoint.addEventListener('change', update)
    return () => {
      window.removeEventListener('resize', update)
      breakpoint.removeEventListener('change', update)
    }
  }, [])

  useEffect(() => {
    const next = accountAppearance.appearance.listOpen
    desktopOpenRef.current = next
    setDesktopOpen(next)
  }, [accountAppearance.appearance.listOpen, accountAppearance.ready])
  useEffect(() => {
    const next = accountAppearance.appearance.listWidth
    requestedWidthRef.current = next
    setRequestedWidth(next)
  }, [accountAppearance.appearance.listWidth, accountAppearance.ready])
  useEffect(() => () => clearTimeout(widthTimer.current), [])
  useEffect(() => {
    if (!open || compact) drag.current = null
    if (open || !compact) swipeStart.current = null
  }, [open, compact])

  function setWidth(value, limit = widthLimit) {
    const next = Math.max(minimumWidth, Math.min(limit, Math.round(value)))
    requestedWidthRef.current = next
    setRequestedWidth(next)
    return next
  }

  function setDesktopPreference(next) {
    if (next === desktopOpenRef.current) return
    desktopOpenRef.current = next
    setDesktopOpen(next)
    accountAppearance.update({ listOpen: next })
  }

  function flushSettingsWidth() {
    clearTimeout(widthTimer.current)
    widthTimer.current = null
    if (pendingWidth.current === null) return
    const next = pendingWidth.current
    pendingWidth.current = null
    accountAppearance.update({ listWidth: next })
  }

  function onPointerDown(event) {
    if (event.button !== 0 || drag.current) return
    event.preventDefault()
    flushSettingsWidth()
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, startX: event.clientX, width, original: requestedWidthRef.current, next: requestedWidthRef.current }
  }

  function onPointerMove(event) {
    const active = drag.current
    if (active?.id !== event.pointerId) return
    active.next = setWidth(active.width + event.clientX - active.startX)
  }

  function onPointerEnd(event) {
    if (drag.current?.id !== event.pointerId) return
    const active = drag.current
    drag.current = null
    if (active.next !== active.original) accountAppearance.update({ listWidth: active.next })
  }

  function onPointerCancel(event) {
    if (drag.current?.id !== event.pointerId) return
    const active = drag.current
    drag.current = null
    requestedWidthRef.current = active.original
    setRequestedWidth(active.original)
  }

  function onKeyDown(event) {
    let next
    switch (event.key) {
      case 'ArrowLeft':
        next = width - keyboardStep
        break
      case 'ArrowRight':
        next = width + keyboardStep
        break
      case 'Home':
        next = minimumWidth
        break
      case 'End':
        next = widthLimit
        break
      default:
        return
    }
    event.preventDefault()
    const previous = requestedWidthRef.current
    const updated = setWidth(next)
    if (updated !== previous) accountAppearance.update({ listWidth: updated })
  }

  function toggle() {
    if (compact) setMobileOpen(value => !value)
    else setDesktopPreference(!desktopOpenRef.current)
  }

  function onTouchStart(event, fromList) {
    swipeStart.current = null
    if (!compact || mobileOpen !== fromList || event.touches.length !== 1 || !isSwipeTarget(event.target, event.currentTarget)) return
    const { identifier, clientX, clientY } = event.touches[0]
    swipeStart.current = { identifier, x: clientX, y: clientY, fromList }
  }

  function onTouchMove(event) {
    const start = swipeStart.current
    if (!start) return
    const touch = event.touches[0]
    if (event.touches.length !== 1 || touch.identifier !== start.identifier) {
      swipeStart.current = null
      return
    }
    const x = touch.clientX - start.x
    const y = Math.abs(touch.clientY - start.y)
    if ((start.fromList ? x > swipeSlop : x < -swipeSlop) || y > Math.max(swipeSlop, Math.abs(x))) swipeStart.current = null
  }

  function onTouchEnd(event) {
    const start = swipeStart.current
    swipeStart.current = null
    if (!start || event.touches.length || !compact || mobileOpen !== start.fromList) return
    const end = Array.from(event.changedTouches).find(touch => touch.identifier === start.identifier)
    if (!end) return
    const x = start.fromList ? start.x - end.clientX : end.clientX - start.x
    const y = Math.abs(start.y - end.clientY)
    if (x >= swipeDistance && x >= y * 1.5) setMobileOpen(!start.fromList)
  }

  return {
    compact,
    open,
    width,
    toggle,
    closeOnMobile() {
      swipeStart.current = null
      setMobileOpen(false)
    },
    swipeProps: compact && !open ? {
      onTouchStart: event => onTouchStart(event, false),
      onTouchMove,
      onTouchEnd,
      onTouchCancel: () => { swipeStart.current = null },
    } : undefined,
    listSwipeProps: compact && open ? {
      onTouchStart: event => onTouchStart(event, true),
      onTouchMove,
      onTouchEnd,
      onTouchCancel: () => { swipeStart.current = null },
    } : undefined,
    preferences: {
      defaultListOpen: desktopOpen,
      listWidth: requestedWidth,
      listWidthMin: minimumWidth,
      listWidthMax: maximumWidth,
      onDefaultListOpenChange: setDesktopPreference,
      onListWidthChange: value => {
        pendingWidth.current = setWidth(value, maximumWidth)
        clearTimeout(widthTimer.current)
        widthTimer.current = setTimeout(flushSettingsWidth, 250)
      },
    },
    resizeProps: {
      role: 'separator',
      tabIndex: 0,
      'aria-label': resizeLabel,
      'aria-orientation': 'vertical',
      'aria-valuemin': minimumWidth,
      'aria-valuemax': widthLimit,
      'aria-valuenow': width,
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel,
      onLostPointerCapture: onPointerCancel,
      onKeyDown,
    },
  }
}
