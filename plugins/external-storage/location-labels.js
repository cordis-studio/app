// Display projections only: never change the source label passed to actions or forms.
export function sidebarLocationPresentation({ type, label }) {
  const prefix = 'Google Drive · '
  const suffix = type === 'google-drive' && label.startsWith(prefix) ? label.slice(prefix.length) : ''
  const displayLabel = suffix.trim() ? suffix : label
  const provider = type === 'google-drive' ? 'Google Drive'
    : type === 'webdav' ? 'WebDAV' : type === 'sftp' ? 'SFTP'
      : type === 'onedrive' || type === 'one-drive' ? 'OneDrive' : null
  const tooltip = provider && !label.toLowerCase().includes(provider.toLowerCase()) ? `${label} · ${provider}` : label
  return { displayLabel, provider, tooltip, accessibleLabel: label }
}
