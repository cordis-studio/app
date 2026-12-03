import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Ellipsis, Pin, PinOff, Puzzle, Settings2, UserRound } from 'lucide-react'
import { Popover as PopoverPrimitive, Tooltip } from 'radix-ui'
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover.jsx'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './components/ui/dialog.jsx'
import { useTranslation } from './i18n.js'
import { navigationIsPinned, navigationPinChange } from './activity-navigation.js'
import { workspaceHref } from './workspace-routes.js'
import './activity-bar.css'

const navigationDragType = 'application/x-cordiss-activity-navigation'
const holdDelay = 500
const holdMovementLimit = 10
const touchClickWindow = 1000

function orderedDestinations(destinations, order) {
  const entries = new Map(destinations.map(entry => [entry.href, entry]))
  return [
    ...order.flatMap(href => entries.has(href) ? [entries.get(href)] : []),
    ...destinations.filter(entry => !order.includes(entry.href)),
  ]
}

function revealInStack(stack, target) {
  const viewport = stack.getBoundingClientRect()
  const item = target.getBoundingClientRect()
  if (item.top < viewport.top) stack.scrollTop += item.top - viewport.top
  else if (item.bottom > viewport.bottom) stack.scrollTop += item.bottom - viewport.bottom
}

function ActivityTooltip({ label, disabled, children }) {
  if (disabled) return children
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="activity-tooltip" side="right" sideOffset={8}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

function DestinationLink({ entry, selected, className, onNavigate, onClick, showLabel = false, ...props }) {
  const Icon = entry.icon ?? Puzzle
  return (
    <a
      className={className}
      href={workspaceHref(entry.href)}
      aria-label={entry.label}
      aria-current={selected ? 'page' : undefined}
      {...props}
      onClick={event => {
        onClick?.(event)
        if (!event.defaultPrevented) onNavigate?.(event)
      }}
    >
      <Icon aria-hidden="true" size={19} strokeWidth={1.75} />
      {showLabel && <span aria-hidden="true">{entry.label}</span>}
    </a>
  )
}

function FooterAction({ entry, compact, navigate, activeHref, onChoose, onNavigate }) {
  const Icon = entry.icon ?? Puzzle
  if (entry.href && !entry.onActivate) return <ActivityTooltip label={entry.label} disabled={compact}>
    <DestinationLink entry={entry} selected={entry.href === activeHref}
      className={compact ? 'activity-option-link' : 'activity-tool'} showLabel={compact}
      onNavigate={event => { onNavigate(event); onChoose?.() }} />
  </ActivityTooltip>
  async function activate() {
    onChoose?.()
    try {
      await entry.onActivate({ navigate })
    } catch {
      console.error('Activity footer action failed')
    }
  }

  return (
    <ActivityTooltip label={entry.label} disabled={compact}>
      <button
        className={compact ? 'activity-option-link activity-option-action' : 'activity-tool'}
        type="button"
        aria-label={entry.label}
        aria-current={entry.href && entry.href === activeHref ? 'page' : undefined}
        onClick={activate}
      >
        <Icon aria-hidden="true" size={19} strokeWidth={1.75} />
        {compact && <span aria-hidden="true">{entry.label}</span>}
      </button>
    </ActivityTooltip>
  )
}

export default function ActivityBar({ destinations, activeHref, settings, footerEntries, compact, onNavigate, navigate, brandIcon,
  navigationPreferences, navigationReady = false, onNavigationChange }) {
  const { t } = useTranslation()
  const moreLabel = t('navigation.more')
  const pinLabel = t('navigation.pin')
  const unpinLabel = t('navigation.unpin')
  const [visibility, setVisibility] = useState(() => ({ hiddenNavigation: navigationPreferences?.hiddenNavigation ?? [],
    pinnedNavigation: navigationPreferences?.pinnedNavigation ?? [] }))
  const visibilityRef = useRef(visibility)
  const [order, setOrder] = useState(() => navigationPreferences?.navigationOrder ?? [])
  const orderRef = useRef(order)
  const [openPopup, setOpenPopup] = useState(null)
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 })
  const [dropTarget, setDropTarget] = useState(null)
  const rail = useRef(null)
  const moreTrigger = useRef(null)
  const focusAfterMove = useRef(null)
  const touchPress = useRef(null)
  const backgroundPress = useRef(null)
  const menuOrigin = useRef(null)
  const dragged = useRef(null)
  const tools = compact ? 'activity-bottom-link' : 'activity-tool'
  const unpinnedEntries = []
  const pinnedEntries = []
  const ordered = orderedDestinations(destinations, order)
  const unpinned = new Set(ordered.filter(entry => !navigationIsPinned(entry.href, visibility)).map(entry => entry.href))
  for (const entry of ordered) {
    (unpinned.has(entry.href) ? unpinnedEntries : pinnedEntries).push(entry)
  }
  const hasMore = unpinnedEntries.length > 0 || compact && pinnedEntries.length > 4
  const direct = compact && hasMore ? pinnedEntries.slice(0, 3) : pinnedEntries
  const more = compact && hasMore ? [...pinnedEntries.slice(3), ...unpinnedEntries] : unpinnedEntries
  const personal = footerEntries.find(entry => entry.key === 'identity-entry/identity')
  const PersonalIcon = personal?.icon ?? UserRound
  const personalLabel = personal?.label ?? t('navigation.personal')

  function findDirectLink(href) {
    const links = rail.current?.querySelectorAll('a') ?? []
    return Array.from(links).find(link => link.getAttribute('href') === href)
  }

  const activeInMore = more.some(entry => entry.href === activeHref)
  const activeInStack = activeInMore || direct.some(entry => entry.href === activeHref)
  useLayoutEffect(() => {
    const stack = rail.current
    if (compact || !stack || !activeInStack) return
    const target = activeInMore ? moreTrigger.current : findDirectLink(activeHref)
    if (target) revealInStack(stack, target)
  }, [activeHref, activeInMore, activeInStack, compact])

  useEffect(() => () => {
    clearTimeout(touchPress.current?.timer)
    clearTimeout(backgroundPress.current?.timer)
  }, [])

  useEffect(() => {
    const next = { hiddenNavigation: navigationPreferences?.hiddenNavigation ?? [],
      pinnedNavigation: navigationPreferences?.pinnedNavigation ?? [] }
    visibilityRef.current = next
    setVisibility(next)
  }, [navigationPreferences?.hiddenNavigation, navigationPreferences?.pinnedNavigation])
  useEffect(() => {
    const next = navigationPreferences?.navigationOrder ?? []
    orderRef.current = next
    setOrder(next)
  }, [navigationPreferences?.navigationOrder])

  useEffect(() => {
    if (openPopup?.startsWith('#') && !ordered.some(entry => entry.href === openPopup)) {
      setOpenPopup(null)
      const target = moreTrigger.current ?? rail.current?.querySelector('a')
      target?.focus()
    }
    if (openPopup === 'more' && !more.length) {
      setOpenPopup(null)
      rail.current?.querySelector('a')?.focus()
    }
  }, [openPopup, ordered, more.length])

  useEffect(() => {
    const move = focusAfterMove.current
    if (!move) return
    focusAfterMove.current = null
    const target = move.pinned ? findDirectLink(move.href) ?? moreTrigger.current : moreTrigger.current
    target?.focus()
  }, [unpinned, order])

  function setPinned(href, pinned, { keepOpen = false } = {}) {
    if (!navigationReady) return
    const next = navigationPinChange(visibilityRef.current, href, pinned)
    if (!keepOpen) {
      focusAfterMove.current = { href, pinned }
      setOpenPopup(null)
    }
    visibilityRef.current = next
    setVisibility(next)
    onNavigationChange?.(next)
  }

  function moveEntry(href, target, after = false, { keepOpen = false } = {}) {
    if (!navigationReady || href === target) return
    const next = [...new Set([...orderRef.current, ...destinations.map(entry => entry.href)])]
    const currentIndex = next.indexOf(href)
    if (currentIndex < 0 || !next.includes(target)) return
    next.splice(currentIndex, 1)
    next.splice(next.indexOf(target) + Number(after), 0, href)
    if (!keepOpen) {
      focusAfterMove.current = { href, pinned: navigationIsPinned(href, visibilityRef.current) }
      setOpenPopup(null)
    }
    orderRef.current = next
    setOrder(next)
    onNavigationChange?.({ navigationOrder: next })
  }

  function popupProps(key) {
    return {
      open: openPopup === key,
      onOpenChange(open) {
        if (open) setOpenPopup(key)
        else setOpenPopup(current => current === key ? null : current)
      },
    }
  }

  function followFromPopup(event) {
    onNavigate(event)
    setOpenPopup(null)
    if (!compact) moreTrigger.current?.focus()
  }

  function recentPress(href) {
    const press = touchPress.current
    return press?.href === href && (press.endedAt === undefined || performance.now() - press.endedAt < touchClickWindow)
      ? press
      : undefined
  }

  function startPress(event, href) {
    clearTimeout(touchPress.current?.timer)
    touchPress.current = null
    if (event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0) return
    const press = { href, pointerId: event.pointerId, x: event.clientX, y: event.clientY, suppressClick: false }
    press.timer = setTimeout(() => {
      press.suppressClick = true
      setOpenPopup(href)
    }, holdDelay)
    touchPress.current = press
  }

  function movePress(event) {
    const press = touchPress.current
    if (press?.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > holdMovementLimit) {
      clearTimeout(press.timer)
      press.suppressClick = true
    }
  }

  function finishPress(event) {
    const press = touchPress.current
    if (press?.pointerId !== event.pointerId) return
    clearTimeout(press.timer)
    press.endedAt = performance.now()
    if (event.type === 'pointercancel') press.suppressClick = true
  }

  function preventTouchActivation(event, href) {
    const press = recentPress(href)
    if (press?.suppressClick && (event.detail > 0 || event.nativeEvent.pointerType === 'touch')) {
      event.preventDefault()
    }
  }

  function isRailBackground(target) {
    return !target.closest('a, button, input, [data-slot="popover-content"], [role="dialog"], .activity-brand')
  }

  function openCustomization(event) {
    if (event.defaultPrevented || !isRailBackground(event.target)) return
    event.preventDefault()
    const bounds = event.currentTarget.getBoundingClientRect()
    setMenuPoint({
      x: event.clientX || bounds.right - 4,
      y: event.clientY || bounds.top + 20,
    })
    menuOrigin.current = event.currentTarget
    setOpenPopup('customize')
  }

  function startBackgroundPress(event) {
    clearTimeout(backgroundPress.current?.timer)
    backgroundPress.current = null
    if (!compact || event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0 ||
        !isRailBackground(event.target)) return
    const source = event.currentTarget
    const press = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    press.timer = setTimeout(() => {
      press.opened = true
      menuOrigin.current = source
      setOpenPopup('customize')
    }, holdDelay)
    backgroundPress.current = press
  }

  function moveBackgroundPress(event) {
    const press = backgroundPress.current
    if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > holdMovementLimit) {
      clearTimeout(press.timer)
    }
  }

  function endBackgroundPress(event) {
    const press = backgroundPress.current
    if (press?.pointerId !== event.pointerId) return
    clearTimeout(press.timer)
    if (press.opened) press.endedAt = performance.now()
    else backgroundPress.current = null
  }

  function navigationDrag(event, entry, phase) {
    if (compact) return
    if (phase === 'start') {
      dragged.current = entry.href
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(navigationDragType, entry.href)
      return
    }
    if (phase === 'end') {
      dragged.current = null
      setDropTarget(null)
      return
    }
    if (!dragged.current || dragged.current === entry.href ||
        !Array.from(event.dataTransfer.types).includes(navigationDragType)) return
    if (phase === 'leave') {
      if (!event.currentTarget.contains(event.relatedTarget)) setDropTarget(null)
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (phase === 'over') {
      setDropTarget(entry.href)
      return
    }
    const bounds = event.currentTarget.getBoundingClientRect()
    moveEntry(dragged.current, entry.href, event.clientY >= bounds.top + bounds.height / 2)
    dragged.current = null
    setDropTarget(null)
  }

  function renderEntry(entry, configurable = true) {
    function openActions(event) {
      event.preventDefault()
      setOpenPopup(entry.href)
    }

    const link = (
      <DestinationLink
        entry={entry}
        selected={entry.href === activeHref}
        className={tools}
        onNavigate={configurable ? event => {
          preventTouchActivation(event, entry.href)
          if (!event.defaultPrevented) onNavigate(event)
        } : onNavigate}
        showLabel={compact}
        data-context-actions={configurable || undefined}
        data-drag-target={dropTarget === entry.href || undefined}
        draggable={configurable && !compact}
        aria-haspopup={configurable ? 'dialog' : undefined}
        aria-expanded={configurable ? openPopup === entry.href : undefined}
        onPointerDown={configurable ? event => startPress(event, entry.href) : undefined}
        onPointerMove={configurable ? movePress : undefined}
        onPointerUp={configurable ? finishPress : undefined}
        onPointerCancel={configurable ? finishPress : undefined}
        onTouchEndCapture={configurable ? event => {
          const press = recentPress(entry.href)
          if (press?.suppressClick) event.preventDefault()
        } : undefined}
        onMouseDown={configurable ? event => preventTouchActivation(event, entry.href) : undefined}
        onDragStart={configurable ? event => navigationDrag(event, entry, 'start') : undefined}
        onDragOver={configurable ? event => navigationDrag(event, entry, 'over') : undefined}
        onDragLeave={configurable ? event => navigationDrag(event, entry, 'leave') : undefined}
        onDrop={configurable ? event => navigationDrag(event, entry, 'drop') : undefined}
        onDragEnd={configurable ? event => navigationDrag(event, entry, 'end') : undefined}
        onContextMenu={configurable ? event => {
          const { pointerType } = event.nativeEvent
          if (pointerType === 'touch' || (!pointerType && recentPress(entry.href))) {
            event.preventDefault()
            return
          }
          openActions(event)
        } : undefined}
        onKeyDown={configurable ? event => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openActions(event)
        } : undefined}
      />
    )
    if (!configurable) {
      return <ActivityTooltip key={entry.href} label={entry.label} disabled={compact}>{link}</ActivityTooltip>
    }

    const index = pinnedEntries.findIndex(item => item.href === entry.href)
    const EarlierIcon = compact ? ArrowLeft : ArrowUp
    const LaterIcon = compact ? ArrowRight : ArrowDown
    const actions = <>
      <button className="activity-option-link activity-option-action" type="button" disabled={index <= 0}
        onClick={() => moveEntry(entry.href, pinnedEntries[index - 1].href)}>
        <EarlierIcon aria-hidden="true" size={17} strokeWidth={1.75} />
        {t(compact ? 'navigation.moveLeft' : 'navigation.moveUp')}
      </button>
      <button className="activity-option-link activity-option-action" type="button" disabled={index < 0 || index >= pinnedEntries.length - 1}
        onClick={() => moveEntry(entry.href, pinnedEntries[index + 1].href, true)}>
        <LaterIcon aria-hidden="true" size={17} strokeWidth={1.75} />
        {t(compact ? 'navigation.moveRight' : 'navigation.moveDown')}
      </button>
      <button className="activity-option-link activity-option-action" type="button" onClick={() => setPinned(entry.href, false)}>
        <PinOff aria-hidden="true" size={17} strokeWidth={1.75} />
        {unpinLabel}
      </button>
    </>

    if (compact) {
      return <React.Fragment key={entry.href}>
        {link}
        <Dialog {...popupProps(entry.href)}>
          <DialogContent side="bottom" aria-describedby={undefined}
            onCloseAutoFocus={event => {
              event.preventDefault()
              findDirectLink(entry.href)?.focus()
            }}>
            <DialogTitle>{entry.label}</DialogTitle>
            <div>{actions}</div>
          </DialogContent>
        </Dialog>
      </React.Fragment>
    }

    return (
      <Popover key={entry.href} {...popupProps(entry.href)}>
        <ActivityTooltip label={entry.label} disabled={compact}>
          <PopoverPrimitive.Anchor asChild>{link}</PopoverPrimitive.Anchor>
        </ActivityTooltip>
        <PopoverContent
          className="activity-popover"
          side={compact ? 'top' : 'right'}
          sideOffset={8}
          aria-label={entry.label}
          onCloseAutoFocus={event => event.preventDefault()}
          onEscapeKeyDown={() => findDirectLink(entry.href)?.focus()}
        >
          {actions}
        </PopoverContent>
      </Popover>
    )
  }

  function moreButton() {
    return (
      <button className={tools} type="button" ref={moreTrigger} aria-label={moreLabel}
        data-selected={activeInMore || undefined}>
        <Ellipsis aria-hidden="true" size={21} strokeWidth={1.8} />
        {compact && <span aria-hidden="true">{moreLabel}</span>}
      </button>
    )
  }

  function moreEntries() {
    return more.map(entry => (
      <div className="activity-option" key={entry.href}>
        <DestinationLink entry={entry} className="activity-option-link" selected={entry.href === activeHref}
          onNavigate={followFromPopup} showLabel />
        {unpinned.has(entry.href) && (
          <button className="activity-pin" type="button" aria-label={pinLabel} title={pinLabel}
            onClick={() => setPinned(entry.href, true)}>
            <Pin aria-hidden="true" size={17} strokeWidth={1.75} />
          </button>
        )}
      </div>
    ))
  }

  function moreMenu() {
    if (more.length === 0) return null
    if (compact) return <Dialog {...popupProps('more')}>
      <DialogTrigger asChild>{moreButton()}</DialogTrigger>
      <DialogContent side="bottom" aria-describedby={undefined}>
        <DialogTitle>{moreLabel}</DialogTitle>
        <div>{moreEntries()}</div>
      </DialogContent>
    </Dialog>
    return <Popover {...popupProps('more')}>
      <ActivityTooltip label={moreLabel}>
        <PopoverTrigger asChild>{moreButton()}</PopoverTrigger>
      </ActivityTooltip>
      <PopoverContent
        className="activity-popover"
        side="right"
        sideOffset={8}
        aria-label={moreLabel}
        onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={() => moreTrigger.current?.focus()}
      >
        {moreEntries()}
      </PopoverContent>
    </Popover>
  }

  function customizationItems() {
    return <div className="activity-customize-list">
      {ordered.map((entry, index) => {
        const Icon = entry.icon ?? Puzzle
        return <div className="activity-customize-item" key={entry.href}>
          <label>
            <input type="checkbox" checked={!unpinned.has(entry.href)} disabled={!navigationReady}
              onChange={event => setPinned(entry.href, event.currentTarget.checked, { keepOpen: true })} />
            <Icon aria-hidden="true" size={17} strokeWidth={1.75} />
            <span>{entry.label}</span>
          </label>
          <button type="button" className="activity-reorder" aria-label={t('navigation.moveUpEntry', { name: entry.label })}
            title={t('navigation.moveUpEntry', { name: entry.label })} disabled={index === 0}
            onClick={() => moveEntry(entry.href, ordered[index - 1].href, false, { keepOpen: true })}>
            <ArrowUp aria-hidden="true" size={16} />
          </button>
          <button type="button" className="activity-reorder" aria-label={t('navigation.moveDownEntry', { name: entry.label })}
            title={t('navigation.moveDownEntry', { name: entry.label })} disabled={index === ordered.length - 1}
            onClick={() => moveEntry(entry.href, ordered[index + 1].href, true, { keepOpen: true })}>
            <ArrowDown aria-hidden="true" size={16} />
          </button>
        </div>
      })}
    </div>
  }

  function customizationMenu() {
    const label = t('navigation.customize')
    if (compact) return <Dialog {...popupProps('customize')}>
      <DialogContent side="bottom" aria-describedby={undefined}
        onCloseAutoFocus={event => {
          event.preventDefault()
          menuOrigin.current?.focus()
        }}>
        <DialogTitle>{label}</DialogTitle>
        {customizationItems()}
      </DialogContent>
    </Dialog>
    return <Popover {...popupProps('customize')}>
      <PopoverPrimitive.Anchor asChild>
        <span className="activity-context-anchor" aria-hidden="true" style={{ left: menuPoint.x, top: menuPoint.y }} />
      </PopoverPrimitive.Anchor>
      <PopoverContent className="activity-popover activity-customize-popover" side="right" sideOffset={4} aria-label={label}
        onCloseAutoFocus={event => {
          event.preventDefault()
          menuOrigin.current?.focus()
        }}>
        <div className="activity-customize-title"><Settings2 aria-hidden="true" size={17} />{label}</div>
        {customizationItems()}
      </PopoverContent>
    </Popover>
  }

  return (
    <Tooltip.Provider>
      <nav className={compact ? 'app-nav activity-bottom' : 'app-nav activity-rail'} aria-label="CordisS" tabIndex={0}
        onContextMenu={event => {
          const press = backgroundPress.current
          if (event.nativeEvent.pointerType === 'touch' || press?.opened &&
              (press.endedAt === undefined || performance.now() - press.endedAt < touchClickWindow)) {
            if (isRailBackground(event.target)) event.preventDefault()
            return
          }
          openCustomization(event)
        }}
        onKeyDown={event => {
          if (event.target === event.currentTarget && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
            openCustomization(event)
          }
        }}
        onPointerDown={startBackgroundPress} onPointerMove={moveBackgroundPress}
        onPointerUp={endBackgroundPress} onPointerCancel={endBackgroundPress}>
        {!compact && (
          <a className="activity-brand" href="/overview" aria-label={t('navigation.overview')} onClick={onNavigate}>
            <img src={brandIcon} alt="" width="34" height="34" />
          </a>
        )}
        <div className="activity-stack" ref={rail}>
          {direct.map(entry => renderEntry(entry))}
          {moreMenu()}
        </div>
        <div className="activity-footer">
          {compact ? (
            <Dialog {...popupProps('personal')}>
              <DialogTrigger asChild>
                <button className={tools} type="button" aria-label={personalLabel}
                  data-selected={activeHref === settings.href || footerEntries.some(entry => entry.href && entry.href === activeHref) || undefined}>
                  <PersonalIcon aria-hidden="true" size={19} strokeWidth={1.75} />
                  <span aria-hidden="true">{personalLabel}</span>
                </button>
              </DialogTrigger>
              <DialogContent side="bottom" aria-describedby={undefined}>
                <DialogTitle>{personalLabel}</DialogTitle>
                <div>
                  {footerEntries.filter(entry => entry !== personal).map(entry =>
                    <FooterAction key={entry.key} entry={entry} compact navigate={navigate} activeHref={activeHref} onNavigate={onNavigate} onChoose={() => setOpenPopup(null)} />
                  )}
                  <DestinationLink entry={settings} className="activity-option-link" selected={settings.href === activeHref}
                    onNavigate={followFromPopup} showLabel />
                  {personal && <FooterAction entry={personal} compact navigate={navigate} activeHref={activeHref} onChoose={() => setOpenPopup(null)} />}
                </div>
              </DialogContent>
            </Dialog>
          ) : (
            <>
              {renderEntry(settings, false)}
              {footerEntries.map(entry => <FooterAction key={entry.key} entry={entry} navigate={navigate} activeHref={activeHref} onNavigate={onNavigate} />)}
            </>
          )}
        </div>
        {customizationMenu()}
      </nav>
    </Tooltip.Provider>
  )
}
