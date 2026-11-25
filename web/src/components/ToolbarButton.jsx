import React, { forwardRef } from 'react'
import { Tooltip } from 'radix-ui'
import { Button } from './ui/button.jsx'
import { cn } from '../lib/utils.js'
import './toolbar-button.css'

// Workspace and plugin toolbar actions share the same control and tooltip.
export const ToolbarButton = forwardRef(function ToolbarButton({ label, icon: Icon, className, type = 'button',
  expanded, controls, buttonRef, tooltipClassName, ...props }, ref) {
  return <Tooltip.Provider delayDuration={400} disableHoverableContent>
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <Button {...props} ref={ref ?? buttonRef} type={type} variant="ghost" size="icon"
          className={cn('toolbar-button', className)} aria-label={label}
          aria-expanded={expanded ?? props['aria-expanded']} aria-controls={controls ?? props['aria-controls']}>
          <Icon className="size-5" aria-hidden="true" size={20} strokeWidth={1.8} />
        </Button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className={cn('toolbar-tooltip', tooltipClassName)} side="bottom" align="end" sideOffset={8} collisionPadding={8}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  </Tooltip.Provider>
})
