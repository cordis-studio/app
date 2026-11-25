import React, { Children, isValidElement, useState } from 'react'
import { Select as Primitive } from 'radix-ui'
import { Check, ChevronDown, Filter, Flag, FolderOpen, Globe, LayoutGrid } from 'lucide-react'
import { cn } from '../../lib/utils.js'
import './select.css'

const icons = { flag: Flag, folder: FolderOpen, language: Globe, layout: LayoutGrid }

// A native-select-compatible adapter keeps existing labels and controlled forms intact.
export function Select({ children, value, defaultValue, onChange, onValueChange, disabled, required, name, id, className,
  icon: Icon, 'data-select-icon': iconName, ...props }) {
  const options = Children.toArray(children).filter(isValidElement).map(option => ({
    value: String(option.props.value ?? option.props.children ?? ''),
    label: option.props.children,
    disabled: Boolean(option.props.disabled),
    icon: typeof option.props.icon === 'function' || option.props.icon?.$$typeof ? option.props.icon : undefined,
  }))
  const [uncontrolled, setUncontrolled] = useState(() => defaultValue ?? options[0]?.value ?? '')
  const current = value === undefined ? uncontrolled : value
  const currentIndex = options.findIndex(option => option.value === String(current ?? ''))
  const selected = currentIndex < 0 || required && options[currentIndex].value === '' ? '' : `item-${currentIndex}`
  const Leading = options[currentIndex]?.icon ?? Icon ?? icons[iconName] ?? Filter
  return <Primitive.Root value={selected} disabled={disabled} required={required} name={name}
    onValueChange={key => {
      const option = options[Number(key.slice(5))]
      if (option) {
        if (value === undefined) setUncontrolled(option.value)
        onValueChange?.(option.value)
        onChange?.({ target: { value: option.value }, currentTarget: { value: option.value } })
      }
    }}>
    <Primitive.Trigger {...props} id={id} data-value={currentIndex < 0 ? undefined : options[currentIndex].value} className={cn('cordiss-select-trigger', className)}>
      <Leading className="cordiss-select-leading" size={17} aria-hidden="true" />
      <Primitive.Value placeholder={currentIndex >= 0 ? options[currentIndex].label : undefined} />
      <Primitive.Icon asChild><ChevronDown className="cordiss-select-chevron" size={16} aria-hidden="true" /></Primitive.Icon>
    </Primitive.Trigger>
    <Primitive.Portal>
      <Primitive.Content position="popper" sideOffset={5} align="start" className="cordiss-select-content">
        <Primitive.Viewport className="cordiss-select-options">
          {options.map((option, index) => {
            if (required && option.value === '') return null
            const OptionIcon = option.icon
            return <Primitive.Item key={`${index}:${option.value}`} value={`item-${index}`} data-option-value={option.value}
              disabled={option.disabled} className="cordiss-select-option">
              {OptionIcon && <OptionIcon className="cordiss-select-option-icon" size={17} aria-hidden="true" />}
              <span className="cordiss-select-option-text"><Primitive.ItemText>{option.label}</Primitive.ItemText></span>
              <Primitive.ItemIndicator><Check size={16} aria-hidden="true" /></Primitive.ItemIndicator>
            </Primitive.Item>
          })}
        </Primitive.Viewport>
      </Primitive.Content>
    </Primitive.Portal>
  </Primitive.Root>
}
