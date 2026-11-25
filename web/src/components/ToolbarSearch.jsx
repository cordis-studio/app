import React, { forwardRef, useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Search, X } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.jsx'
import { ToolbarButton } from './ToolbarButton.jsx'
import { SearchField } from './SearchField.jsx'
import { WorkspaceToolbar } from '../workspace-toolbar-context.js'
import { useWorkspaceRouteNavigation } from '../use-workspace-navigation.js'
import { useTranslation } from '../i18n.js'
import './toolbar-search.css'

// Search state belongs to the page; the shared control owns its compact presentation.
export const ToolbarSearch = forwardRef(function ToolbarSearch({ label, value, onChange, placeholder = label, disabled = false, maxLength,
  queryParam = 'q', filters, filterActive = false }, ref) {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const { t } = useTranslation()
  const slots = useContext(WorkspaceToolbar)
  const navigation = useWorkspaceRouteNavigation()
  const search = slots?.search
  const hosted = search?.target?.nodeType === 1
  const id = useId()
  const open = hosted ? search.active === id : popoverOpen
  const input = useRef(null)
  const trigger = useRef(null)
  const composing = useRef(false)
  const valueRef = useRef(value ?? '')
  const changeRef = useRef(onChange)
  const previousQuery = useRef(null)
  valueRef.current = value ?? ''
  changeRef.current = onChange
  const setTrigger = useCallback(element => {
    trigger.current = element
    if (typeof ref === 'function') ref(element)
    else if (ref) ref.current = element
  }, [ref])
  const setActive = search?.setActive
  useEffect(() => () => { setActive?.(current => current === id ? null : current) }, [id, setActive])
  useEffect(() => { if (hosted && open) input.current?.focus() }, [hosted, open])
  useEffect(() => {
    if (!navigation || !queryParam || composing.current) return
    const query = new URLSearchParams(navigation.search).get(queryParam) ?? ''
    if (query !== valueRef.current) {
      valueRef.current = query
      changeRef.current(query)
    }
    if (hosted && query && query !== previousQuery.current) setActive?.(id)
    previousQuery.current = query
  }, [navigation?.pathname, navigation?.search, queryParam, hosted, id, setActive])

  function writeQuery(next) {
    if (!navigation || !queryParam) return
    // A URL update caused by typing should not reopen a search that was just closed.
    previousQuery.current = next
    const url = new URL(window.location.href)
    if (next) url.searchParams.set(queryParam, next)
    else url.searchParams.delete(queryParam)
    navigation.replace(url.pathname + url.search + url.hash)
  }

  function changeQuery(next) {
    valueRef.current = next
    onChange(next)
    if (!composing.current) writeQuery(next)
  }

  function closeSearch() {
    if (hosted) {
      setActive(current => current === id ? null : current)
      requestAnimationFrame(() => { if (trigger.current?.isConnected) trigger.current.focus() })
    } else setPopoverOpen(false)
  }

  const field = <SearchField ref={input} label={label} value={value} onChange={changeQuery} placeholder={placeholder}
    disabled={disabled} maxLength={maxLength} onCompositionStart={() => { composing.current = true }}
    onCompositionEnd={event => { composing.current = false; writeQuery(event.currentTarget.value) }} onKeyDown={event => {
      if (!event.nativeEvent.isComposing && (event.key === 'Enter' || hosted && event.key === 'Escape')) {
        event.preventDefault(); event.stopPropagation(); closeSearch()
      }
    }} />

  if (hosted) {
    const button = <span className="toolbar-search-control"><ToolbarButton ref={setTrigger} label={label} icon={Search} disabled={disabled} expanded={open}
      controls={open ? id : undefined} data-filter-active={Boolean(value?.trim()) || filterActive || undefined}
      onClick={() => { if (open) closeSearch(); else setActive(id) }} /></span>
    const target = search.trigger?.nodeType === 1 ? search.trigger : null
    return <span className={'toolbar-search-control' + (target ? ' toolbar-search-placeholder' : '')}>
      {target ? createPortal(button, target) : button}
      {open && createPortal(<div id={id} className="app-header-search-row" role="search" aria-label={label}>
        {field}{filters && <div className="toolbar-search-filters">{filters}</div>}
        <ToolbarButton label={t('management.close')} icon={X} onClick={closeSearch} />
      </div>, search.target)}
    </span>
  }

  return <span className="toolbar-search-control">
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <ToolbarButton ref={setTrigger} label={label} icon={Search} disabled={disabled}
          data-filter-active={Boolean(value?.trim()) || filterActive || undefined} />
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} className="toolbar-search-popover" aria-label={label}
        onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus() }}>
        {field}{filters && <div className="toolbar-search-filters">{filters}</div>}
      </PopoverContent>
    </Popover>
  </span>
})
ToolbarSearch.supportsFilters = true
