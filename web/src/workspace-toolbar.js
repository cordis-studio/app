import React, { useContext } from 'react'
import { createPortal } from 'react-dom'
import { Select } from './components/ui/select.jsx'
import { ToolbarButton } from './components/ToolbarButton.jsx'
import { ToolbarSearch } from './components/ToolbarSearch.jsx'
import { Breadcrumbs } from './components/WorkspaceBreadcrumbs.jsx'
import { WorkspaceToolbar } from './workspace-toolbar-context.js'

// The shell owns placement; pages supply controls and retain their own state.
export { WorkspaceToolbar }

// The host supplies named slots; older embedders may still provide one element.
export function workspaceToolbarTarget(slots, align = 'main') {
  const target = slots?.nodeType === 1 ? slots : slots?.[align]
  return target?.nodeType === 1 ? target : null
}

// State and actions stay with the page; the host supplies its current header slot.
// When used outside a host workspace the same controls remain available inline.
export function PageToolbar({ children, items = [], className = '', align = 'main' }) {
  const slots = useContext(WorkspaceToolbar)
  const target = workspaceToolbarTarget(slots, align)
  const controls = items.map(item => {
    if (!item || typeof item.id !== 'string' || typeof item.label !== 'string') return null
    if (item.type === 'breadcrumbs' && Array.isArray(item.items)) return React.createElement(Breadcrumbs,
      { key: item.id, label: item.label, items: item.items, onNavigate: item.onNavigate,
        currentTag: item.currentTag ?? 'span', currentLabel: item.currentLabel ?? 'location' })
    if (item.type === 'search') return React.createElement(ToolbarSearch, { key: item.id,
      label: item.label, placeholder: item.placeholder, value: item.value ?? '', disabled: item.disabled, queryParam: item.queryParam,
      filters: item.filters, filterActive: item.filterActive, onChange: item.onChange })
    if (item.type === 'select' && Array.isArray(item.options)) return React.createElement(Select,
      { key: item.id, className: 'workspace-toolbar-select', icon: item.icon, 'aria-label': item.label,
        value: item.value, disabled: item.disabled, onValueChange: item.onValueChange },
      item.options.map(option => React.createElement('option', { key: option.value, value: option.value,
        disabled: option.disabled }, option.label)))
    if (item.type === 'action' && item.icon) return React.createElement(ToolbarButton,
      { key: item.id, label: item.label, icon: item.icon, disabled: item.disabled, onClick: item.onClick,
        'aria-pressed': item.pressed })
    return null
  })
  const toolbar = React.createElement('div', { className: `cordiss-page-toolbar ${className}`.trim() }, ...controls, children)
  return target ? createPortal(toolbar, target) : toolbar
}
PageToolbar.supportsStructuredItems = true
