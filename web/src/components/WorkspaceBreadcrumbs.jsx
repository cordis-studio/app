import React, { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { ArrowLeft, ChevronRight } from 'lucide-react'
import { ToolbarButton } from './ToolbarButton.jsx'
import { workspaceHref } from '../workspace-routes.js'
import './workspace-breadcrumbs.css'

export const WorkspaceBreadcrumbContext = createContext(null)

export function useWorkspaceBreadcrumbs(items, { back, root } = {}) {
  const register = useContext(WorkspaceBreadcrumbContext)
  const current = useRef({ items, back, root })
  current.current = { items, back, root }
  const key = JSON.stringify({ items: items.map(({ id, label, title, ariaLabel, ariaDescribedBy, href, onActivate, disabled, icon, iconClassName }) => ({
    id, label, title, ariaLabel, ariaDescribedBy, href, interactive: typeof onActivate === 'function', disabled, icon: Boolean(icon), iconClassName,
  })), back: back && { label: back.label, href: back.href, disabled: back.disabled,
    interactive: typeof back.onActivate === 'function' }, root: root && { href: root.href, disabled: root.disabled,
    interactive: typeof root.onActivate === 'function' } })

  useLayoutEffect(() => {
    const value = JSON.parse(key)
    if (!register || !value.items.length) return
    const trail = value.items.map(({ interactive, icon, ...item }, index) => ({
      ...item, ...(icon && { icon: props => {
        const Icon = current.current.items[index]?.icon
        return Icon ? <Icon {...props} /> : null
      } }),
      ...(interactive && { onActivate: (...args) => current.current.items[index]?.onActivate?.(...args) }),
    }))
    const backAction = value.back && { label: value.back.label, href: value.back.href, disabled: value.back.disabled,
      ...(value.back.interactive && { onActivate: (...args) => current.current.back?.onActivate?.(...args) }) }
    const rootAction = value.root && { href: value.root.href, disabled: value.root.disabled,
      ...(value.root.interactive && { onActivate: (...args) => current.current.root?.onActivate?.(...args) }) }
    return register(trail, backAction, rootAction)
  }, [register, key])

  return Boolean(register)
}

export function Breadcrumbs({ label, items, onNavigate, className = 'workspace-breadcrumbs', itemClassName = 'workspace-breadcrumb-item',
  currentTag = 'h1', currentRef, currentLabel = 'page', back, leadingIcon: LeadingIcon, rootIconWithBack = false }) {
  const list = useRef(null)
  const hasLeading = Boolean(back || LeadingIcon)
  const signature = items.map(item => item.label).join('\0')
  useLayoutEffect(() => {
    const container = list.current
    const element = hasLeading ? container?.querySelector('ol') : container
    if (!element) return
    const reveal = () => { element.scrollLeft = element.scrollWidth }
    reveal()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reveal) : null
    observer?.observe(element)
    if (container !== element) observer?.observe(container)
    return () => observer?.disconnect()
  }, [signature, hasLeading])

  return (
    <nav ref={list} className={className} aria-label={label} data-has-back={back ? 'true' : undefined}
      data-has-leading={hasLeading ? 'true' : undefined}>
      {back ? <ToolbarButton label={back.label} icon={ArrowLeft} disabled={back.disabled} onClick={back.onActivate} />
        : LeadingIcon && <span className="workspace-breadcrumb-leading-icon" aria-hidden="true"><LeadingIcon size={20} strokeWidth={1.8} /></span>}
      <ol>
        {items.map((item, index) => {
          const Icon = index === 0 && hasLeading && !(back && rootIconWithBack) ? null : item.icon
          const content = <>{Icon && <Icon className={item.iconClassName} aria-hidden="true" size={19} strokeWidth={1.75} />}
            <span>{item.label}</span></>
          const props = { className: itemClassName, title: item.title ?? item.label, ...(item.ariaLabel && { 'aria-label': item.ariaLabel }),
            ...(item.ariaDescribedBy && { 'aria-describedby': item.ariaDescribedBy }) }
          const last = index === items.length - 1
          return <li key={item.id ?? index}>
            {index > 0 && <ChevronRight className="workspace-breadcrumb-separator" size={16} aria-hidden="true" />}
            {last ? React.createElement(currentTag, { ...props, ref: currentRef, 'aria-current': currentLabel,
              ...(currentRef && { tabIndex: -1 }) }, content)
              : item.href ? <a {...props} href={workspaceHref(item.href)} onClick={event => {
                item.onActivate?.(event)
                if (!event.defaultPrevented) onNavigate?.(event)
              }}>{content}</a>
                : item.onActivate ? <button {...props} type="button" onClick={item.onActivate} disabled={item.disabled}>{content}</button>
                  : <span {...props}>{content}</span>}
          </li>
        })}
      </ol>
    </nav>
  )
}

export function WorkspaceBreadcrumbs({ label, root, items, onNavigate, hideRoot = false, icon, back, rootIconWithBack = false }) {
  const visible = hideRoot ? items.map((item, index) => index === 0 ? { ...item, icon } : item) : [root, ...items]
  return <Breadcrumbs label={label} items={visible} onNavigate={onNavigate} back={back} leadingIcon={back ? undefined : icon} rootIconWithBack={rootIconWithBack} />
}
