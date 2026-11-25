import React, { useEffect, useRef, useState } from 'react'
import { Info } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.jsx'
import './field-help.css'

export function FieldHelp({ description, icon: Icon = Info, side }) {
  const [open, setOpen] = useState(false)
  const pointer = useRef(false)
  const reset = useRef(null)
  useEffect(() => () => clearTimeout(reset.current), [])
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className="field-help-trigger" aria-label={description}
        onPointerEnter={event => { if (event.pointerType === 'mouse') setOpen(true) }}
        onPointerLeave={event => { if (event.pointerType === 'mouse') setOpen(false) }}
        onPointerDown={() => { clearTimeout(reset.current); pointer.current = true }}
        onPointerUp={() => { reset.current = setTimeout(() => { pointer.current = false }, 500) }}
        onPointerCancel={() => { pointer.current = false }}
        onClick={() => { clearTimeout(reset.current); pointer.current = false }}
        onFocus={() => { if (!pointer.current) setOpen(true) }} onBlur={() => { pointer.current = false; setOpen(false) }}>
        <Icon size={16} aria-hidden="true" />
      </button>
    </PopoverTrigger>
    <PopoverContent className="field-help-content" align="start" {...(side && { side })} onOpenAutoFocus={event => event.preventDefault()}
      onCloseAutoFocus={event => event.preventDefault()}>{description}</PopoverContent>
  </Popover>
}
