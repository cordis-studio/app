import React, { useEffect, useId, useRef, useState } from 'react'
import { Cloud, Ellipsis, Info, KeyRound, Link2, Pencil, PlugZap, RefreshCw, RotateCw, Save, Trash2, Type, UserRound } from 'lucide-react'
import { locationIcon } from '../../../plugins/external-storage/location-icons.jsx'
import { invokeAction } from '../platform-client.js'
import { useTranslation } from '../i18n.js'
import { Button, Dialog, DialogPanel, FieldHelp, Notification, PageFormActions, Popover, PopoverContent, PopoverTrigger, Select, StatusMessage, usePageFormGuard } from '../shared-ui.jsx'
import { useWorkspaceBreadcrumbs } from './WorkspaceBreadcrumbs.jsx'
import { ToolbarButton } from './ToolbarButton.jsx'
import './webdav-locations.css'

const delay = 650
const empty = { label: '', url: '', username: '', password: '', hasPassword: false,
  host: '', port: 22, fingerprint: '', publicKey: '', enabled: false }

export function RemoteLocationMenu({ entry, children, onEdit, onRemove, onDetails, onSync, onRefresh }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const press = useRef(null)
  const suppressed = useRef(false)
  function clear() { clearTimeout(press.current?.timer); press.current = null }
  useEffect(() => clear, [])
  return <div className="webdav-location-entry" onContextMenu={event => { event.preventDefault(); clear(); setOpen(true) }}
    onKeyDown={event => {
      if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') { event.preventDefault(); setOpen(true) }
    }}
    onPointerDown={event => {
      if (event.pointerType !== 'touch' || event.target.closest('button')) return
      clear(); suppressed.current = false
      const start = { x: event.clientX, y: event.clientY }
      start.timer = setTimeout(() => { suppressed.current = true; setOpen(true); press.current = null }, delay)
      press.current = start
    }}
    onPointerMove={event => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) clear() }}
    onPointerUp={clear} onPointerCancel={clear}
    onClickCapture={event => { if (suppressed.current) { event.preventDefault(); event.stopPropagation(); suppressed.current = false } }}>
    {children}
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><ToolbarButton className="webdav-location-more" tooltipClassName="webdav-location-tooltip" label={t('webdav.manage', { name: entry.label })} icon={Ellipsis} /></PopoverTrigger>
      <PopoverContent className="webdav-location-menu" align="end">
        {onDetails && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onDetails(entry) }}><Info aria-hidden="true" />{t('location.detail')}</Button>}
        {onSync && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onSync(entry) }}><RefreshCw aria-hidden="true" />{t('cloudSync.title')}</Button>}
        {onRefresh && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onRefresh(entry) }}><RotateCw aria-hidden="true" />{t('location.refresh')}</Button>}
        {onEdit && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onEdit(entry) }}><Pencil aria-hidden="true" />{t('webdav.edit')}</Button>}
        {onRemove && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onRemove(entry) }}><Trash2 aria-hidden="true" />{t('webdav.remove')}</Button>}
      </PopoverContent>
    </Popover>
  </div>
}

function messageFor(error, t, test) {
  if (error?.code === 'external_source_conflict') return t('webdav.conflict')
  if (error?.code === 'invalid_input') return t('webdav.invalid')
  if (error?.code === 'sftp_policy_unverified') return t('sftp.policyUnverified')
  if (error?.code === 'sftp_policy_expired') return t('sftp.policyExpired')
  return t(test ? 'webdav.testFailed' : 'status.unavailable')
}

export function WebDavEditor({ source, onClose, onSaved, backLabel }) {
  const { t } = useTranslation()
  const [type, setType] = useState(source?.type === 'google-drive' ? 'google-drive' : source?.type === 'sftp' ? 'sftp' : 'webdav')
  const [draft, setDraft] = useState(source ? null : { ...empty, clientId: '', clientSecret: '' })
  const [loadingError, setLoadingError] = useState(false), [pending, setPending] = useState('')
  const [notice, setNotice] = useState(null), [flow, setFlow] = useState(null)
  const [sftpSaved, setSftpSaved] = useState(null)
  const formId = useId(), form = useRef(null), baseline = useRef(null)
  const typeId = formId + '-type', clientId = formId + '-client-id'
  if (!source && baseline.current === null) baseline.current = JSON.stringify({ type: 'webdav', draft: { ...empty, clientId: '', clientSecret: '' } })
  useEffect(() => {
    if (!source) return
    const controller = new AbortController()
    const kind = source.type === 'google-drive' ? 'google-details' : source.type === 'sftp' ? 'sftp-details' : 'source-details'
    invokeAction('external-storage.' + kind, { id: source.id }, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) {
        const next = { ...empty, ...value, password: '', clientSecret: '' }
        baseline.current = JSON.stringify({ type: source.type === 'google-drive' ? 'google-drive' : source.type === 'sftp' ? 'sftp' : 'webdav', draft: next })
        setDraft(next)
      }
    }).catch(() => { if (!controller.signal.aborted) setLoadingError(true) })
    return () => controller.abort()
  }, [source?.id])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (!flow) return
    const controller = new AbortController(); let timer
    const poll = async () => {
      try {
        const result = await invokeAction('external-storage.google-finish', { flowId: flow.id }, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (result.status === 'connected') { baseline.current = JSON.stringify({ type, draft }); onSaved(result.source); return }
        if (result.status === 'denied') { setFlow(null); setNotice({ kind: 'error', text: t('location.authorizationDenied') }); return }
        timer = setTimeout(poll, 2000)
      } catch { if (!controller.signal.aborted) { setFlow(null); setNotice({ kind: 'error', text: t('location.authorizationFailed') }) } }
    }
    timer = setTimeout(poll, 2000)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [flow?.id])
  const dirty = Boolean(draft && baseline.current !== JSON.stringify({ type, draft }))
  const edit = (name, value) => setDraft(previous => ({ ...previous, [name]: value }))
  function input() {
    if (type === 'google-drive') return { ...(source && { id: source.id, revision: draft.revision }),
      label: draft.label.trim(), clientId: draft.clientId.trim(), ...(draft.clientSecret && { clientSecret: draft.clientSecret }) }
    if (type === 'sftp') return { ...(source && { id: source.id, revision: draft.revision }), label: draft.label.trim(),
      host: draft.host.trim(), port: Number(draft.port), username: draft.username.trim(), fingerprint: draft.fingerprint.trim() }
    return { ...(source && { id: source.id, revision: draft.revision }), label: draft.label.trim(), url: draft.url.trim(),
      username: draft.username.trim(), ...(draft.password && { password: draft.password }) }
  }
  async function save(reconnect = false) {
    if (!draft || pending || flow || !form.current?.reportValidity()) return false
    setPending('save'); setNotice(null)
    try {
      if (type === 'google-drive') {
        const original = baseline.current && JSON.parse(baseline.current).draft
        if (source && !reconnect && draft.clientId === original?.clientId && !draft.clientSecret) {
          const result = await invokeAction('external-storage.google-update', { id: source.id, revision: draft.revision, label: draft.label.trim() })
          baseline.current = JSON.stringify({ type, draft }); onSaved(result); return true
        }
        const result = await invokeAction('external-storage.google-start', input())
        setFlow({ id: result.flowId, url: result.authorizationUrl }); return false
      }
      if (type === 'sftp') {
        const result = await invokeAction('external-storage.sftp-save-source', input())
        baseline.current = JSON.stringify({ type, draft }); setSftpSaved(result); return true
      }
      const result = await invokeAction('external-storage.save-source', input())
      baseline.current = JSON.stringify({ type, draft }); onSaved(result); return true
    } catch (error) { setNotice({ kind: 'error', text: messageFor(error, t, false) }); return false }
    finally { setPending('') }
  }
  async function test() {
    if (!draft || pending || !form.current?.reportValidity()) return
    setPending('test'); setNotice(null)
    try { await invokeAction('external-storage.test-source', input()); setNotice({ kind: 'info', text: t('webdav.testSuccess') }) }
    catch (error) { setNotice({ kind: 'error', text: messageFor(error, t, true) }) }
    finally { setPending('') }
  }
  async function activateSftp() {
    if (!source || !draft || pending) return
    setPending('activate'); setNotice(null)
    try {
      const result = await invokeAction('external-storage.sftp-activate', { id: source.id, revision: draft.revision })
      baseline.current = JSON.stringify({ type, draft }); onSaved(result)
    } catch (error) { setNotice({ kind: 'error', text: messageFor(error, t, false) }) }
    finally { setPending('') }
  }
  const guard = usePageFormGuard({ dirty, pending: Boolean(pending), onSave: () => save(false) })
  const close = () => guard.attempt(onClose)
  useWorkspaceBreadcrumbs([{ label: t(source ? 'location.edit' : 'location.create'), icon: Cloud }],
    { back: { label: backLabel ?? t('files.locations'), onActivate: close } })
  return <div className="location-editor">
    <PageFormActions formId={formId} dirty={dirty} pending={Boolean(pending)} saveDisabled={!draft || Boolean(flow)} onCancel={close}
      onReset={() => { const value = JSON.parse(baseline.current); setType(value.type); setDraft(value.draft); setFlow(null); setNotice(null) }} />
    {guard.dialog}
    {notice && <Notification kind={notice.kind}>{notice.text}</Notification>}
    {loadingError && <Notification kind="error">{t('status.unavailable')}</Notification>}
    {!draft && !loadingError && <StatusMessage kind="info">{t('status.loading')}</StatusMessage>}
    {draft && <div className="location-editor-scroll" tabIndex={0}><form id={formId} ref={form} className="webdav-form" onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset disabled={Boolean(pending) || Boolean(flow)}>
        <div className="webdav-field"><div className="webdav-field-heading">
          <label htmlFor={typeId}><Cloud aria-hidden="true" />{t('location.type')}</label>
          {type === 'google-drive' && <FieldHelp description={t('location.googleScope')} />}
        </div><Select id={typeId} icon={Cloud} aria-label={t('location.type')} value={type}
          disabled={Boolean(source)} onChange={event => setType(event.currentTarget.value)}>
          <option value="webdav" icon={locationIcon('webdav')}>WebDAV</option>
          <option value="sftp" icon={locationIcon('sftp')}>SFTP</option>
          <option value="google-drive" icon={locationIcon('google-drive')}>Google Drive</option></Select></div>
        <label><span><Type aria-hidden="true" />{t('webdav.name')}</span><input required maxLength={100} value={draft.label}
          onChange={event => edit('label', event.currentTarget.value)} /></label>
        {type === 'webdav' ? <>
          <label><span><Link2 aria-hidden="true" />{t('webdav.url')}</span><input type="url" required maxLength={2048} inputMode="url" autoComplete="off"
            value={draft.url} onChange={event => edit('url', event.currentTarget.value)} /></label>
          <label><span><UserRound aria-hidden="true" />{t('webdav.username')}</span><input maxLength={200} autoComplete="off" value={draft.username}
            onChange={event => edit('username', event.currentTarget.value)} /></label>
          <label><span><KeyRound aria-hidden="true" />{t('webdav.password')}</span><input type="password" maxLength={1024} autoComplete="new-password"
            value={draft.password} placeholder={draft.hasPassword ? t('webdav.keepPassword') : ''} onChange={event => edit('password', event.currentTarget.value)} /></label>
          {/^http:\/\//i.test(draft.url.trim()) && (draft.username || draft.password || draft.hasPassword) && <p className="webdav-http-warning">{t('webdav.httpWarning')}</p>}
          <Button type="button" variant="outline" disabled={Boolean(pending)} onClick={test}><PlugZap aria-hidden="true" />{t('webdav.test')}</Button>
        </> : type === 'sftp' ? <>
          <label><span><Link2 aria-hidden="true" />{t('sftp.host')}</span><input required maxLength={253} autoComplete="off"
            value={draft.host ?? ''} onChange={event => edit('host', event.currentTarget.value)} /></label>
          <label><span><Link2 aria-hidden="true" />{t('sftp.port')}</span><input type="number" required min="1" max="65535" value={draft.port ?? 22}
            onChange={event => edit('port', event.currentTarget.value)} /></label>
          <label><span><UserRound aria-hidden="true" />{t('sftp.username')}</span><input required maxLength={128} autoComplete="off"
            value={draft.username} onChange={event => edit('username', event.currentTarget.value)} /></label>
          <label><span><KeyRound aria-hidden="true" />{t('sftp.fingerprint')}</span><input required maxLength={60} autoComplete="off"
            value={draft.fingerprint ?? ''} onChange={event => edit('fingerprint', event.currentTarget.value)} /></label>
          <p>{t('sftp.readOnly')}</p>
          {!source && <p>{t('sftp.generate')}</p>}
          {source && <><label><span><KeyRound aria-hidden="true" />{t('sftp.publicKey')}</span>
            <textarea className="sftp-public-key" readOnly value={draft.publicKey ?? ''} rows={3} onFocus={event => event.currentTarget.select()} /></label>
            <p role="status">{t(draft.enabled ? 'sftp.enabled' : draft.policyStatus === 'expired' ? 'sftp.policyExpired' : 'sftp.policyUnverified')}</p>
            {!draft.enabled && <Button type="button" variant="outline" disabled={Boolean(pending) || dirty} onClick={activateSftp}>{t('sftp.activate')}</Button>}
          </>}
        </> : <>
          <div className="webdav-field"><div className="webdav-field-heading">
            <label htmlFor={clientId}><KeyRound aria-hidden="true" />{t('location.googleClientId')}</label>
            <FieldHelp description={t('location.googleSetup')} />
          </div><input id={clientId} required maxLength={256} autoComplete="off"
            value={draft.clientId ?? ''} onChange={event => edit('clientId', event.currentTarget.value)} /></div>
          <label><span><KeyRound aria-hidden="true" />{t('location.googleClientSecret')}</span><input type="password" maxLength={1024} autoComplete="new-password"
            value={draft.clientSecret ?? ''} placeholder={draft.hasClientSecret ? t('webdav.keepPassword') : ''} onChange={event => edit('clientSecret', event.currentTarget.value)} /></label>
          {source && <Button type="button" variant="outline" onClick={() => void save(true)}>{t('location.reauthorize')}</Button>}
        </>}
      </fieldset>
      {flow && <div className="location-authorization"><Button asChild variant="outline"><a href={flow.url} target="_blank" rel="noopener noreferrer">
        <Cloud aria-hidden="true" />{t('location.authorize')}</a></Button><span role="status">{t('location.waiting')}</span></div>}
    </form></div>}
    {sftpSaved && <Dialog open onOpenChange={open => { if (!open) { const saved = sftpSaved; setSftpSaved(null); onSaved(saved) } }}>
      <DialogPanel title={t('sftp.publicKey')} icon={<KeyRound />} closeLabel={t('management.close')}
        footer={<Button type="button" onClick={() => { const saved = sftpSaved; setSftpSaved(null); onSaved(saved) }}>{t('management.close')}</Button>}>
        <p>{t('sftp.publicKeyHelp')}</p><textarea className="sftp-public-key" readOnly aria-label={t('sftp.publicKey')} rows={4} value={sftpSaved.publicKey}
          onFocus={event => event.currentTarget.select()} />
      </DialogPanel>
    </Dialog>}
  </div>
}

export function WebDavRemove({ source, onClose, onRemoved }) {
  const { t } = useTranslation()
  const [record, setRecord] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)
  useEffect(() => {
    const controller = new AbortController()
    invokeAction(source.type === 'google-drive' ? 'external-storage.google-details' : source.type === 'sftp' ? 'external-storage.sftp-details' : 'external-storage.source-details', { id: source.id }, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setRecord(value)
    }).catch(cause => { if (!controller.signal.aborted) setError(messageFor(cause, t, false)) })
    return () => controller.abort()
  }, [source.id])
  async function remove() {
    if (!record || pending) return
    setPending(true); setError(null)
    try { await invokeAction('external-storage.remove-source', { id: source.id, revision: record.revision }); onRemoved(source.id) }
    catch (cause) { setError(messageFor(cause, t, false)) } finally { setPending(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
    <DialogPanel title={t('webdav.remove')} icon={<Trash2 />} closeLabel={t('management.close')} closeDisabled={pending}
      footer={<><Button type="button" variant="outline" disabled={pending} onClick={onClose}>{t('management.cancel')}</Button>
        <Button type="button" variant="destructive" disabled={!record || pending} onClick={remove}><Trash2 aria-hidden="true" />{t('webdav.removeConfirm')}</Button></>}>
      {error && <Notification kind="error">{error}</Notification>}
      <p className="webdav-remove-name">{source.label}</p><p>{t('webdav.removeDetail')}</p>
      {source.type === 'sftp' && <><p>{t('sftp.removeKey')}</p>{record?.publicKey && <textarea className="sftp-public-key" readOnly
        aria-label={t('sftp.publicKey')} rows={3} value={record.publicKey} onFocus={event => event.currentTarget.select()} />}</>}
    </DialogPanel>
  </Dialog>
}
