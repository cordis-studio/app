import './browser.css'

const holdDelay = 500
const holdTolerance = 10
const clickSuppression = 700

function contextKey(event) {
  return event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10'
}

function anchorPoint(event, target) {
  if (event.type !== 'keydown' && (event.clientX || event.clientY)) return { x: event.clientX, y: event.clientY }
  const bounds = target.getBoundingClientRect()
  return { x: bounds.left + 16, y: Math.min(bounds.top + 32, bounds.bottom) }
}

export function createFileContextMenu(React, ui) {
  const { useEffect, useRef } = React
  const { Dialog, DialogContent, DialogTitle, DialogTrigger, Popover, PopoverAnchor, PopoverContent, PopoverTrigger } = ui

  function useFileContextMenu({ disabled, resolveTarget, onOpen }) {
    const touch = useRef(null)
    useEffect(() => () => clearTimeout(touch.current?.timer), [])

    function openContext(event) {
      const target = resolveTarget(event.target)
      if (!target || disabled) return
      event.preventDefault()
      const press = touch.current
      const pointerType = event.nativeEvent.pointerType
      if (event.type === 'contextmenu' && (pointerType === 'touch' || !pointerType && press &&
          (press.endedAt === undefined || performance.now() - press.endedAt < clickSuppression))) return
      onOpen({ ...target, point: anchorPoint(event, target.source) })
    }

    function startHold(event) {
      clearTimeout(touch.current?.timer)
      touch.current = null
      if (event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0 || disabled ||
          event.target.closest('[data-slot="popover-trigger"]')) return
      const target = resolveTarget(event.target)
      if (!target) return
      const press = { ...target, x: event.clientX, y: event.clientY, pointerId: event.pointerId }
      press.timer = setTimeout(() => {
        if (!press.source.isConnected) return
        press.opened = true
        onOpen({ ...target, point: { x: press.x, y: press.y } })
      }, holdDelay)
      touch.current = press
    }

    function moveHold(event) {
      const press = touch.current
      if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > holdTolerance) {
        clearTimeout(press.timer)
      }
    }

    function endHold(event) {
      const press = touch.current
      if (press?.pointerId !== event.pointerId) return
      clearTimeout(press.timer)
      if (press.opened) press.endedAt = performance.now()
      else touch.current = null
    }

    function suppressHeldClick(event) {
      const press = touch.current
      if (!press?.opened || press.id !== resolveTarget(event.target)?.id || event.detail === 0 ||
          (press.endedAt !== undefined && performance.now() - press.endedAt > clickSuppression)) return
      event.preventDefault()
      event.stopPropagation()
    }

    return {
      onContextMenu: openContext,
      onKeyDown(event) {
        if (!contextKey(event)) return false
        openContext(event)
        return true
      },
      onPointerDown: startHold,
      onPointerMove: moveHold,
      onPointerUp: endHold,
      onPointerCancel: endHold,
      onTouchEndCapture(event) {
        if (touch.current?.opened && touch.current.id === resolveTarget(event.target)?.id) event.preventDefault()
      },
      onMouseDownCapture: suppressHeldClick,
      onClickCapture: suppressHeldClick,
    }
  }

  function FileContextMenu({ label, active, compact, onOpenChange, onRestoreFocus, trigger, children }) {
    const focusOnClose = useRef(null)
    function rememberFocus() {
      focusOnClose.current = active?.source
    }
    function restoreFocus(event) {
      event.preventDefault()
      if (onRestoreFocus?.() !== true && focusOnClose.current?.isConnected) focusOnClose.current.focus()
      focusOnClose.current = null
    }
    if (compact && Dialog && DialogContent && DialogTitle) {
      return <Dialog open={Boolean(active)} onOpenChange={open => {
        if (!open) rememberFocus()
        onOpenChange(open)
      }}>
        {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
        <DialogContent side="bottom" className="storage-folder-sheet" aria-describedby={undefined}
          onCloseAutoFocus={restoreFocus}>
          <DialogTitle>{label}</DialogTitle>
          <div>{children(rememberFocus)}</div>
        </DialogContent>
      </Dialog>
    }
    if (!Popover || !PopoverAnchor || !PopoverContent) return null
    return <Popover open={Boolean(active)} onOpenChange={onOpenChange}>
      {trigger && <PopoverTrigger asChild>{trigger}</PopoverTrigger>}
      {active?.point && <PopoverAnchor className="storage-menu-anchor" aria-hidden="true"
        style={{ left: active.point.x, top: active.point.y }} />}
      <PopoverContent align={active?.point ? 'start' : 'end'} sideOffset={active?.point ? 0 : 4}
        collisionPadding={8} className="storage-item-menu" aria-label={label}
        onEscapeKeyDown={rememberFocus} onCloseAutoFocus={restoreFocus}>
        <div>{children(rememberFocus)}</div>
      </PopoverContent>
    </Popover>
  }

  return { FileContextMenu, useFileContextMenu }
}
