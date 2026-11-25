import React, { forwardRef, useImperativeHandle, useRef } from 'react'
import { Search, Trash2 } from 'lucide-react'
import { useTranslation } from '../i18n.js'
import { Button } from './ui/button.jsx'
import './toolbar-search.css'

// Shared content-area search; the value remains owned by the calling page.
export const SearchField = forwardRef(function SearchField({ label, value, onChange, placeholder = label,
  disabled = false, maxLength, onKeyDown, onCompositionStart, onCompositionEnd, className = '' }, ref) {
  const input = useRef(null)
  const { t } = useTranslation()
  useImperativeHandle(ref, () => input.current)
  return <div className={`cordiss-search-field ${className}`.trim()}>
    <Search aria-hidden="true" size={18} />
    <input ref={input} type="search" aria-label={label} placeholder={placeholder} value={value ?? ''}
      disabled={disabled} maxLength={maxLength} onChange={event => onChange(event.currentTarget.value)} onKeyDown={onKeyDown}
      onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd} />
    {value && <Button type="button" variant="ghost" size="icon" aria-label={t('toolbar.clearSearch')}
      title={t('toolbar.clearSearch')} disabled={disabled} onClick={() => { onChange(''); input.current?.focus() }}>
      <Trash2 aria-hidden="true" />
    </Button>}
  </div>
})
