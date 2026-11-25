import React, { useContext } from 'react'
import { createPortal } from 'react-dom'
import { WorkspaceToolbar } from '../workspace-toolbar-context.js'
import './page-progress.css'

// The host positions the line against the header; the caller owns its lifetime.
export function PageProgress({ label, value, max = 100, valueText }) {
  const slots = useContext(WorkspaceToolbar)
  const maximum = Number.isFinite(max) && max > 0 ? max : 100
  const determinate = Number.isFinite(value)
  const current = determinate ? Math.max(0, Math.min(value, maximum)) : undefined
  const progress = <div className="page-progress" role="progressbar" aria-label={label}
    aria-valuemin={0} aria-valuemax={maximum} aria-valuenow={current} aria-valuetext={valueText}
    data-indeterminate={!determinate || undefined}>
    <span className="page-progress-indicator" style={determinate ? { width: `${100 * current / maximum}%` } : undefined} />
  </div>
  return slots?.progress?.nodeType === 1 ? createPortal(progress, slots.progress) : progress
}
