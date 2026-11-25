import React from 'react'
import { FieldHelp } from './FieldHelp.jsx'
import '../settings-page.css'

export function SettingsHeading({ as: Element = 'span', icon: Icon, children, ...props }) {
  return <Element className="settings-label" {...props}>
    {Icon && <Icon aria-hidden="true" size={17} strokeWidth={1.75} />}{children}
  </Element>
}

export function SettingsRow({ label, icon, htmlFor, labelId, help, layout = 'inline', stackOnNarrow = false, children }) {
  return <div className="settings-row" data-layout={layout} data-stack-on-narrow={stackOnNarrow || undefined}>
    {help ? <div className="settings-row-heading"><SettingsHeading as={htmlFor ? 'label' : 'span'} icon={icon} id={labelId} htmlFor={htmlFor}>
      {label}</SettingsHeading><FieldHelp description={help} /></div> : <SettingsHeading as={htmlFor ? 'label' : 'span'} icon={icon} id={labelId} htmlFor={htmlFor}>
      {label}
    </SettingsHeading>}
    <div className="settings-row-controls">{children}</div>
  </div>
}
