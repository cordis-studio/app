import React from 'react'
import { createPortal } from 'react-dom'
import { CircleAlert, Info } from 'lucide-react'
import './notification.css'

export function Notification({ children, id, kind = 'info', placement = 'bottom-end' }) {
  if (!children || typeof document === 'undefined') return null
  const Icon = kind === 'error' ? CircleAlert : Info
  return createPortal(
    <div id={id} className="workspace-notification" data-placement={placement} data-kind={kind}
      role={kind === 'error' ? 'alert' : 'status'}>
      <Icon size={18} aria-hidden="true" />
      <div>{children}</div>
    </div>,
    document.body,
  )
}
