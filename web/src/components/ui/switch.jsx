import React, { forwardRef } from 'react'
import { Switch as Primitive } from 'radix-ui'
import { cn } from '../../lib/utils.js'
import './switch.css'

export const Switch = forwardRef(function Switch({ className, ...props }, ref) {
  return <Primitive.Root ref={ref} className={cn('cordiss-switch', className)} {...props}>
    <span className="cordiss-switch-track"><Primitive.Thumb className="cordiss-switch-thumb" /></span>
  </Primitive.Root>
})
