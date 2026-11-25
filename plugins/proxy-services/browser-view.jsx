import { Search } from './icons.jsx'

export function createProxyView({ Button, Notification, StatusMessage, ToolbarButton, PageProgress, SearchField: SharedSearchField }) {
  function Empty({ icon: Icon, children, detail, action }) {
    return <div className="proxy-services-empty">
      <Icon size={25} />
      <h2>{children}</h2>
      {detail && <p>{detail}</p>}
      {action}
    </div>
  }

  function SearchField({ label, value, onChange }) {
    if (SharedSearchField) return <SharedSearchField label={label} value={value} onChange={onChange} />
    return <label className="proxy-services-search">
      <Search size={17} />
      <span className="sr-only">{label}</span>
      <input type="search" placeholder={label} value={value} onChange={event => onChange(event.currentTarget.value)} />
    </label>
  }

  function Feedback({ notice }) {
    return notice && <Notification kind={notice.kind}>{notice.text}</Notification>
  }

  function ResourceFeedback({ resource, t, loading = 'dataLoading' }) {
    if (resource.problem) return <StatusMessage kind="error">{t(resource.problem)}{resource.value && ' ' + t('stale')}</StatusMessage>
    if (resource.pending && !resource.value) return PageProgress ? <PageProgress label={t(loading)} /> : <StatusMessage kind="info">{t(loading)}</StatusMessage>
    return null
  }

  function IconButton({ label, icon: Icon, ...props }) {
    if (ToolbarButton) return <ToolbarButton label={label} icon={Icon} {...props} />
    return <Button type="button" variant="ghost" size="icon" aria-label={label} title={label} {...props}><Icon size={20} /></Button>
  }

  return { Empty, SearchField, Feedback, ResourceFeedback, IconButton }
}
