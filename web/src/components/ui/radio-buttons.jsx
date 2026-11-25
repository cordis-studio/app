import React from 'react'
import { RadioGroup } from 'radix-ui'
import { cn } from '../../lib/utils.js'
import './radio-buttons.css'

export function RadioButtons({ value, onValueChange, options, className, ...props }) {
  return <RadioGroup.Root className={cn('cordiss-radio-buttons', className)} value={value} onValueChange={onValueChange} {...props}>
    {options.map(option => <RadioGroup.Item key={option.value} value={option.value} disabled={option.disabled}
      className="cordiss-radio-button">{option.label}</RadioGroup.Item>)}
  </RadioGroup.Root>
}
