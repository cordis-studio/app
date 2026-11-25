import React from 'react'
import { X } from 'lucide-react'
import { Dialog as Primitive } from 'radix-ui'
import { cn } from '../../lib/utils.js'
import { ToolbarButton } from '../ToolbarButton.jsx'
import './dialog.css'

export const Dialog = Primitive.Root
export const DialogTrigger = Primitive.Trigger
export const DialogClose = Primitive.Close

export function DialogContent({ className, side, ...props }) {
  const sheet = side === 'right'
  const drawer = side === 'bottom'
  return (
    <Primitive.Portal>
      <Primitive.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50 bg-black/40" />
      <Primitive.Content
        data-slot="dialog-content"
        data-presentation={sheet ? 'sheet' : drawer ? 'drawer' : undefined}
        className={cn(
          'fixed z-50 bg-background p-4 text-foreground shadow-lg outline-none',
          sheet ? 'cordiss-dialog-sheet' : drawer ? 'cordiss-dialog-drawer' : [
            'top-1/2 left-1/2 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border',
            'motion-safe:animate-[cordiss-enter_var(--motion-entry)_var(--motion-easing)]',
          ],
          className,
        )}
        {...props}
      />
    </Primitive.Portal>
  )
}

export function DialogTitle({ className, ...props }) {
  return <Primitive.Title data-slot="dialog-title" className={cn('text-base font-semibold', className)} {...props} />
}

export function DialogPanel({
  title, icon, description, closeLabel, footer, children,
  side = 'center', mobile = 'dialog', closeDisabled = false, closeOnBackdrop = true,
  className, onPointerDownOutside, onEscapeKeyDown, ...props
}) {
  return (
    <DialogContent
      {...(description == null ? { 'aria-describedby': undefined } : {})}
      {...props}
      side={side === 'right' ? side : undefined}
      className={cn('cordiss-dialog-panel', className)}
      data-mobile={mobile}
      onPointerDownOutside={event => {
        if (!closeOnBackdrop || closeDisabled) event.preventDefault()
        onPointerDownOutside?.(event)
      }}
      onEscapeKeyDown={event => {
        if (closeDisabled) event.preventDefault()
        onEscapeKeyDown?.(event)
      }}
    >
      <header className="cordiss-dialog-panel-header">
        <div className="cordiss-dialog-panel-heading">
          {icon && <span aria-hidden="true">{icon}</span>}
          <DialogTitle>{title}</DialogTitle>
        </div>
        <DialogClose asChild>
          <ToolbarButton icon={X} label={closeLabel} disabled={closeDisabled} />
        </DialogClose>
        {description != null && <Primitive.Description asChild>
          <div className="cordiss-dialog-panel-description">{description}</div>
        </Primitive.Description>}
      </header>
      <div className="cordiss-dialog-panel-body">{children}</div>
      {footer != null && <footer className="cordiss-dialog-panel-footer">{footer}</footer>}
    </DialogContent>
  )
}
