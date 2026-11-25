import React from 'react'
import './resource-cards.css'

// Host-rendered resource cards keep the main action separate from row actions.
export function ResourceCards({ rows, rowKey, icon: Icon, title, details, actions, actionCount, actionsVisibility = 'hover', status, onOpen, emptyLabel }) {
  if (!rows.length) return <div className="cordiss-ui-status" data-kind="info" role="status">{emptyLabel}</div>
  return <ul className="resource-cards" tabIndex={0}>
    {rows.map(row => {
      const heading = title(row)
      const rowActions = actions?.(row)
      const state = Icon && status?.(row)
      const count = rowActions ? Math.max(1, Math.min(5, Number(actionCount?.(row)) || 2)) : 0
      const content = <>
        <span className="resource-card-heading">{Icon && <span className="resource-card-icon" title={state?.label}>
          <Icon size={20} aria-hidden="true" />{state && <span className="resource-card-status" data-tone={state.tone ?? 'neutral'} aria-hidden="true" />}
        </span>}{state && <span className="sr-only">{state.label}</span>}
          <strong title={typeof heading === 'string' ? heading : undefined}>{heading}</strong></span>
        {details && <span className="resource-card-details">{details(row)}</span>}
      </>
      return <li key={rowKey(row)} className="resource-card" data-has-actions={Boolean(rowActions) || undefined}
        data-actions-visibility={actionsVisibility} style={{ '--card-action-count': count }}>
        {onOpen ? <button type="button" className="resource-card-main" onClick={event => onOpen(row, event.currentTarget)}>{content}</button>
          : <div className="resource-card-main">{content}</div>}
        {rowActions && <div className="resource-card-actions cordiss-card-actions">{rowActions}</div>}
      </li>
    })}
  </ul>
}
