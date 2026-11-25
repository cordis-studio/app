import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import { useCallback, useEffect, useId, useRef, useState } from '@cordiss/plugin-sdk/react'
import * as ui from '@cordiss/plugin-sdk/ui'
import { sendDownloadDraft } from '../downloads/handoff.js'
import { mediaEditorHref, mediaListHref, readMediaView, writeMediaView } from './view-state.js'
import './style.css'

const { Button, Dialog, DialogPanel, Popover, PopoverContent, PopoverTrigger, Select, StatusMessage } = ui
const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
const ToolbarSearch = ui.ToolbarSearch
const useNavigation = ui.useWorkspaceNavigation ?? (() => null)
const useBreadcrumbs = ui.useWorkspaceBreadcrumbs ?? (() => false)
const useFormGuard = ui.usePageFormGuard ?? (() => ({ attempt: action => action(), dialog: null }))
function icon(paths) {
  return function Glyph({ size = 24, ...props }) {
    return <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths.map(path => <path key={path} d={path} />)}</svg>
  }
}
const Search = icon(['M21 21l-4.5-4.5', 'M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z'])
const Rss = icon(['M4 18h.01', 'M4 10a10 10 0 0 1 10 10', 'M4 4a16 16 0 0 1 16 16'])
const Film = icon(['M4 5h16v14H4z', 'M8 5v14m8-14v14M4 10h4m8 0h4M4 15h4m8 0h4'])
const Music = icon(['M10 18V6l10-2v12', 'M7 21c1.7 0 3-1 3-2.4S8.7 16.2 7 16.2s-3 1-3 2.4S5.3 21 7 21ZM17 19c1.7 0 3-1 3-2.4s-1.3-2.4-3-2.4-3 1-3 2.4 1.3 2.4 3 2.4Z'])
const Plus = icon(['M12 5v14M5 12h14'])
const Settings = icon(['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', 'M12 2v3m0 14v3M2 12h3m14 0h3M4.9 4.9l2.1 2.1m10 10 2.1 2.1m0-14.2L17 7M7 17l-2.1 2.1'])
const Play = icon(['M8 5v14l11-7L8 5Z'])
const External = icon(['M14 4h6v6M20 4l-9 9', 'M18 13v6H5V6h6'])
const Download = icon(['M12 3v12m-4-4 4 4 4-4', 'M4 17v3h16v-3'])
const More = icon(['M5 12h.01M12 12h.01M19 12h.01'])
const Edit = icon(['M4 20h4L19 9l-4-4L4 16v4ZM13 7l4 4'])
const Trash = icon(['M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5m4-5v5'])
const Power = icon(['M12 2v10', 'M6.4 5.9a8 8 0 1 0 11.2 0'])
const Close = icon(['M5 5l14 14M19 5 5 19'])
const Link = icon(['M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2', 'M14 11a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2'])
const User = icon(['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4 20a8 8 0 0 1 16 0'])
const Users = icon(['M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2', 'M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75'])
const Key = icon(['M8 15a5 5 0 1 1 4.5-7.2L21 8v4h-3v3h-3v3h-3l-1.1-1.1A5 5 0 0 1 8 15Z'])

const messages = {
  'zh-CN': {
    title: '影音订阅', search: '搜索影音', searchPlaceholder: '搜索影音或输入 B 站视频链接', allSources: '全部来源', sourceFilter: '影音来源', manage: '管理来源', add: '添加来源',
    back: '返回影音', sourceMissing: '来源不存在或无权访问。', loadingSources: '正在加载影音来源',
    edit: '编辑来源', remove: '移除来源', more: '更多操作', enable: '启用', disable: '停用', disabled: '已停用', shared: '共享',
    personal: '个人', share: '共享给平台用户', name: '来源名称', type: '来源类型', save: '保存', cancel: '取消', close: '关闭',
    keepSecret: '留空保留已保存的密码', removeHint: '移除此来源不会删除远程内容。', noSources: '还没有影音来源', allDisabled: '全部来源已停用',
    addHint: '添加视频、音乐、媒体服务器或播客来源。', noResults: '没有符合条件的影音', searchHint: '输入关键词搜索影音。',
    loading: '正在获取影音', searchFailed: '部分来源连接失败', saveFailed: '无法保存来源，请检查地址和账号。',
    loadFailed: '无法加载影音来源。', unavailable: '来源管理暂不可用。', play: '播放', open: '打开原站', download: '发送到下载',
    closePlayer: '关闭播放器', previous: '上一页', next: '下一页', page: '第 {page} 页', typeAudio: '音频', typeVideo: '视频',
    manageHint: '个人来源仅自己管理；共享来源对平台用户可见。', legacy: '在插件设置中管理此订阅。',
    truncated: '部分订阅只显示最近的条目。', noPlayer: '此条目暂无可用的播放方式。',
    playbackFailed: '无法播放此内容，请尝试其他条目或打开原站。',
    insecureLogin: 'HTTP 会明文传输用户名和密码，建议使用 HTTPS。',
  },
  en: {
    title: 'Media subscriptions', search: 'Search media', searchPlaceholder: 'Search media or paste a Bilibili video link', allSources: 'All sources', sourceFilter: 'Media sources', manage: 'Manage sources', add: 'Add source',
    back: 'Back to media', sourceMissing: 'The source does not exist or is not accessible.', loadingSources: 'Loading media sources',
    edit: 'Edit source', remove: 'Remove source', more: 'More actions', enable: 'Enable', disable: 'Disable', disabled: 'Disabled', shared: 'Shared',
    personal: 'Personal', share: 'Share with platform users', name: 'Source name', type: 'Source type', save: 'Save', cancel: 'Cancel', close: 'Close',
    keepSecret: 'Leave blank to keep the saved password', removeHint: 'Removing this source does not delete remote content.', noSources: 'No media sources yet', allDisabled: 'All sources are disabled',
    addHint: 'Add a video, music, media server or podcast source.', noResults: 'No matching media', searchHint: 'Enter a search term.',
    loading: 'Loading media', searchFailed: 'Some sources could not be reached', saveFailed: 'Could not save the source. Check its address and account.',
    loadFailed: 'Could not load media sources.', unavailable: 'Source management is unavailable.', play: 'Play', open: 'Open original', download: 'Send to Downloads',
    closePlayer: 'Close player', previous: 'Previous page', next: 'Next page', page: 'Page {page}', typeAudio: 'Audio', typeVideo: 'Video',
    manageHint: 'Personal sources belong to you; shared sources are visible to platform users.', legacy: 'Manage this subscription in plugin settings.',
    truncated: 'Some feeds show only recent items.', noPlayer: 'This item has no available player.',
    playbackFailed: 'Cannot play this item. Try another item or open the original source.',
    insecureLogin: 'HTTP sends your username and password without encryption. HTTPS is recommended.',
  },
}

const localized = (value, locale) => value?.[locale] ?? value?.en ?? value?.['zh-CN'] ?? ''
async function action(name, input) {
  const response = await fetch(`/v1/actions/media-subscriptions.${name}`, { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
  if (!response.ok) throw new Error('Source action failed')
  return (await response.json()).result
}

function navigateTo(navigation, href, replace = false) {
  if (navigation) navigation[replace ? 'replace' : 'navigate'](href)
  else {
    window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', href)
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))
  }
}

function SourceEditor({ source, types, locale, t, onClose, onSaved }) {
  const formId = useId()
  const form = useRef(null)
  const initial = types.find(item => item.type === (source?.type ?? types[0]?.type))
  const initialDraft = useRef({ type: source?.type ?? types[0]?.type ?? '', label: source?.label ?? localized(initial?.title, locale),
    fields: Object.fromEntries((source?.fields ?? []).map(field => [field.name, field.value])), shared: source?.shared === true })
  const [draft, setDraft] = useState(() => structuredClone(initialDraft.current))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const descriptor = types.find(item => item.type === draft.type)
  const dirty = JSON.stringify(draft) !== JSON.stringify(initialDraft.current)
  const guard = useFormGuard({ dirty, pending, onSave: saveChanges })
  const close = () => guard.attempt(onClose)
  const hostedBreadcrumbs = useBreadcrumbs([{ label: t(source ? 'edit' : 'add'), icon: Rss }], {
    back: { label: t('back'), onActivate: close }, root: { onActivate: close },
  })
  async function saveChanges() {
    if (pending || !descriptor || !form.current?.reportValidity()) return false
    setPending(true); setError(false)
    try {
      await action('source-save', { ...(source && { id: source.id }), type: draft.type, label: draft.label.trim(), shared: draft.shared,
        enabled: source?.enabled !== false, fields: descriptor.fields.map(field => ({ name: field.name, value: draft.fields[field.name] ?? '' })) })
      return true
    } catch { setError(true); return false }
    finally { setPending(false) }
  }
  async function submit(event) {
    event.preventDefault()
    if (await saveChanges()) onSaved()
  }
  function changeType(value) {
    const previousTitle = localized(descriptor?.title, locale)
    const next = types.find(item => item.type === value)
    setDraft(previous => ({ ...previous, type: value, fields: {},
      label: !previous.label || previous.label === previousTitle ? localized(next?.title, locale) : previous.label }))
  }
  return <section className="media-subscriptions-page media-source-editor-page" aria-label={t(source ? 'edit' : 'add')}>
    {!hostedBreadcrumbs && <PageToolbar><Button type="button" variant="ghost" onClick={close}>{t('back')}</Button></PageToolbar>}
    {ui.PageFormActions ? <ui.PageFormActions formId={formId} dirty={dirty} pending={pending} saveDisabled={!descriptor}
      onCancel={close} onReset={() => { setDraft(structuredClone(initialDraft.current)); setError(false) }} />
      : <PageToolbar align="end"><Button type="button" variant="outline" disabled={pending} onClick={close}>{t('cancel')}</Button>
        <Button type="submit" form={formId} disabled={pending || !descriptor}>{t('save')}</Button></PageToolbar>}
    {guard.dialog}
      <form ref={form} id={formId} className="media-source-form" onSubmit={submit}>
        <fieldset disabled={pending}>
        <label><span><Rss size={17} />{t('type')}</span>
          <Select icon={Rss} value={draft.type} onValueChange={changeType} disabled={Boolean(source) || pending}>
            {types.map(item => <option key={item.type} value={item.type}>{localized(item.title, locale)}</option>)}
          </Select>
        </label>
        <label><span><Edit size={17} />{t('name')}</span><input required maxLength={100} value={draft.label}
          onChange={event => { const label = event.currentTarget.value; setDraft(previous => ({ ...previous, label })) }} /></label>
        {descriptor?.fields.map(field => {
          const FieldIcon = field.type === 'secret' ? Key : field.name === 'username' ? User : Link
          return <label key={field.name}><span><FieldIcon size={17} />{localized(field.label, locale)}</span>
            <input type={field.type === 'secret' ? 'password' : field.type === 'url' ? 'url' : 'text'}
              autoComplete={field.type === 'secret' ? 'new-password' : 'off'} maxLength={2048}
              required={field.required && !(source && field.type === 'secret')}
              placeholder={source && field.type === 'secret' ? t('keepSecret') : field.placeholder ?? ''}
              value={draft.fields[field.name] ?? ''} onChange={event => { const value = event.currentTarget.value
                setDraft(previous => ({ ...previous, fields: { ...previous.fields, [field.name]: value } })) }} />
          </label>
        })}
        {['emby', 'jellyfin'].includes(draft.type) && /^http:\/\//i.test(draft.fields.url ?? '') && <StatusMessage kind="info">{t('insecureLogin')}</StatusMessage>}
        <label className="media-source-checkbox"><span><Users size={17} />{t('share')}</span>{ui.Switch
          ? <ui.Switch aria-label={t('share')} checked={draft.shared} onCheckedChange={shared => setDraft(previous => ({ ...previous, shared }))} />
          : <input type="checkbox" checked={draft.shared} onChange={event => { const shared = event.currentTarget.checked; setDraft(previous => ({ ...previous, shared })) }} />}</label>
        {error && <StatusMessage kind="error">{t('saveFailed')}</StatusMessage>}
        </fieldset>
      </form>
  </section>
}

function EditorNotice({ label, message, kind, t, onBack }) {
  const hosted = useBreadcrumbs([{ label, icon: Rss }], { back: { label: t('back'), onActivate: onBack },
    root: { onActivate: onBack } })
  return <section className="media-subscriptions-page media-source-editor-page" aria-label={label}>
    {!hosted && <PageToolbar><Button type="button" variant="ghost" onClick={onBack}>{t('back')}</Button></PageToolbar>}
    {kind === 'info' && ui.PageProgress ? <ui.PageProgress label={message} /> : <StatusMessage kind={kind}>{message}</StatusMessage>}
  </section>
}

function SourceEditorPage({ scope, edit }) {
  const { t, locale } = useBrowserI18n(scope)
  const navigation = useNavigation()
  const sourceId = new URLSearchParams(navigation?.search ?? window.location.search).get('media-edit')
  const [state, setState] = useState({ phase: 'loading' })
  const back = () => navigateTo(navigation, mediaListHref(window.location.href))
  useEffect(() => {
    const controller = new AbortController()
    setState({ phase: 'loading' })
    fetch('/v1/plugins/media-subscriptions/sources', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error('Unavailable'); return response.json() })
      .then(value => { if (!controller.signal.aborted) setState({ phase: 'ready', value }) },
        () => { if (!controller.signal.aborted) setState({ phase: 'error' }) })
    return () => controller.abort()
  }, [sourceId, edit])
  const label = t(edit ? 'edit' : 'add')
  if (state.phase !== 'ready') return <EditorNotice label={label} t={t} onBack={back}
    kind={state.phase === 'error' ? 'error' : 'info'} message={t(state.phase === 'error' ? 'loadFailed' : 'loadingSources')} />
  const source = edit ? state.value.sources?.find(item => item.id === sourceId && item.editable && item.owned) : null
  if (!state.value.available || edit && (!source || !state.value.types?.some(type => type.type === source.type))) {
    return <EditorNotice label={label} t={t} onBack={back} kind="error" message={t(edit ? 'sourceMissing' : 'unavailable')} />
  }
  return <SourceEditor key={source?.id ?? 'new'} source={source} types={state.value.types ?? []} locale={locale} t={t}
    onClose={back} onSaved={back} />
}

function SourceRow({ source, t, onEdit, onToggle, onRemove }) {
  const [open, setOpen] = useState(false)
  const press = useRef(null)
  const suppress = useRef(false)
  function clearPress() { if (press.current) clearTimeout(press.current.timer); press.current = null }
  useEffect(() => clearPress, [])
  return <li className="media-source-row" onContextMenu={event => { if (source.editable) { event.preventDefault(); setOpen(true) } }}
    onKeyDown={event => { if (source.editable && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) { event.preventDefault(); setOpen(true) } }}
    onPointerDown={event => {
      if (!source.editable || event.pointerType !== 'touch' || event.target.closest('button')) return
      const start = { x: event.clientX, y: event.clientY }
      start.timer = setTimeout(() => { suppress.current = true; setOpen(true); press.current = null }, 550)
      press.current = start
    }} onPointerMove={event => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) clearPress() }}
    onPointerUp={clearPress} onPointerCancel={clearPress} onClickCapture={event => { if (suppress.current) { event.preventDefault(); suppress.current = false } }}>
    <Rss size={18} /><div className="media-source-row-text"><strong>{source.label}</strong>
      <small>{source.shared ? t('shared') : t('personal')}{!source.enabled && ` · ${t('disabled')}`}</small></div>
    {source.editable ? <Popover open={open} onOpenChange={setOpen}><PopoverTrigger asChild>
      <Button size="icon" variant="ghost" aria-label={`${t('more')}: ${source.label}`}><More size={18} /></Button></PopoverTrigger>
      <PopoverContent align="end" className="media-source-menu">
        <Button type="button" variant="ghost" onClick={() => { setOpen(false); onEdit(source) }}><Edit size={17} />{t('edit')}</Button>
        <Button type="button" variant="ghost" onClick={() => { setOpen(false); onToggle(source) }}><Power size={17} />{t(source.enabled ? 'disable' : 'enable')}</Button>
        <Button type="button" variant="ghost" onClick={() => { setOpen(false); onRemove(source) }}><Trash size={17} />{t('remove')}</Button>
      </PopoverContent></Popover> : source.id === 'legacy-feed' && <small>{t('legacy')}</small>}
  </li>
}

function SourceManager({ sources, available, t, onClose, onAdd, onEdit, onChanged }) {
  const [removing, setRemoving] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  async function toggle(source) {
    setPending(true); setError(false)
    try { await action('source-save', { id: source.id, type: source.type, label: source.label, shared: source.shared,
      enabled: !source.enabled, fields: source.fields ?? [] }); await onChanged() } catch { setError(true) }
    finally { setPending(false) }
  }
  async function remove() {
    setPending(true); setError(false)
    try { await action('source-remove', { id: removing.id }); setRemoving(null); await onChanged() } catch { setError(true) }
    finally { setPending(false) }
  }
  return <>
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}><DialogPanel side="right" mobile="fullscreen"
      title={t('manage')} icon={<Settings />} closeLabel={t('close')} description={t('manageHint')}
      footer={<Button type="button" onClick={onAdd} disabled={!available || pending}><Plus size={17} />{t('add')}</Button>}>
      {error && <StatusMessage kind="error">{t('saveFailed')}</StatusMessage>}
      {!available && <StatusMessage kind="error">{t('unavailable')}</StatusMessage>}
      <ul className="media-source-list">{sources.map(source => <SourceRow key={source.id} source={source} t={t}
        onEdit={onEdit} onToggle={toggle} onRemove={setRemoving} />)}</ul>
    </DialogPanel></Dialog>
    {removing && <Dialog open onOpenChange={open => { if (!open && !pending) setRemoving(null) }}>
      <DialogPanel title={t('remove')} description={t('removeHint')} icon={<Trash />} closeLabel={t('close')} closeDisabled={pending}
        footer={<><Button variant="outline" onClick={() => setRemoving(null)} disabled={pending}>{t('cancel')}</Button>
          <Button variant="destructive" onClick={remove} disabled={pending}>{t('remove')}</Button></>}><strong>{removing.label}</strong></DialogPanel>
    </Dialog>}
  </>
}

function MediaSubscriptions({ scope }) {
  const { t, locale } = useBrowserI18n(scope)
  const navigation = useNavigation()
  const [catalog, setCatalog] = useState(null)
  const [catalogError, setCatalogError] = useState(false)
  const [query, setQuery] = useState(() => new URLSearchParams(window.location.search).get('q') ?? '')
  const [sourceId, setSourceId] = useState(() => readMediaView(window.location.search).sourceId)
  const [page, setPage] = useState(() => readMediaView(window.location.search).page)
  const [results, setResults] = useState(null)
  const [loading, setLoading] = useState(false)
  const [manager, setManager] = useState(false)
  const [playing, setPlaying] = useState(null)
  const [playbackError, setPlaybackError] = useState(false)
  const [generation, setGeneration] = useState(0)
  const searchRequest = useRef(null)
  const loadSources = useCallback(async () => {
    try {
      const response = await fetch('/v1/plugins/media-subscriptions/sources', { credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok) throw new Error('Unavailable')
      const value = await response.json()
      setCatalog(value); setCatalogError(false)
      return value
    } catch { setCatalogError(true) }
  }, [])
  useEffect(() => { void loadSources() }, [loadSources])
  useEffect(() => {
    if (!navigation) return
    const view = readMediaView(navigation.search)
    setSourceId(view.sourceId); setPage(view.page)
    if (!ToolbarSearch) setQuery(new URLSearchParams(navigation.search).get('q') ?? '')
  }, [navigation?.search])
  useEffect(() => {
    if (navigation) return
    const sync = () => { const view = readMediaView(window.location.search); setSourceId(view.sourceId); setPage(view.page)
      setQuery(new URLSearchParams(window.location.search).get('q') ?? '') }
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [Boolean(navigation)])
  useEffect(() => {
    const selectedSources = (catalog?.sources ?? []).filter(source => source.enabled && (sourceId === 'all' || source.id === sourceId))
    if (!selectedSources.length) { setResults(null); setLoading(false); return }
    const timer = setTimeout(async () => {
      searchRequest.current?.abort()
      const controller = new AbortController(); searchRequest.current = controller; setLoading(true)
      const groups = new Array(selectedSources.length)
      let next = 0
      const worker = async () => {
        while (next < selectedSources.length && !controller.signal.aborted) {
          const index = next++, source = selectedSources[index]
          try {
            const params = new URLSearchParams({ q: query.trim(), source: source.id, page: String(page) })
            const response = await fetch(`/v1/plugins/media-subscriptions/search?${params}`,
              { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
            if (!response.ok) throw new Error('Unavailable')
            const value = await response.json()
            groups[index] = value.sources?.[0] ?? { sourceId: source.id, label: source.label, error: 'unavailable', items: [] }
          } catch { groups[index] = { sourceId: source.id, label: source.label, error: 'unavailable', items: [] } }
          if (!controller.signal.aborted) setResults({ sources: groups.filter(Boolean) })
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, selectedSources.length) }, worker))
      if (!controller.signal.aborted) setLoading(false)
    }, 350)
    return () => { clearTimeout(timer); searchRequest.current?.abort() }
  }, [catalog, query, sourceId, page, generation])
  function updateView(changes, replace = false) {
    if (Object.hasOwn(changes, 'sourceId')) setSourceId(changes.sourceId)
    if (Object.hasOwn(changes, 'page')) setPage(changes.page)
    navigateTo(navigation, writeMediaView(window.location.href, changes), replace)
  }
  function startEditor(source = null) {
    setManager(false)
    navigateTo(navigation, mediaEditorHref(window.location.href, source?.id))
  }
  async function changed() { setResults(null); setPlaying(null); await loadSources(); setGeneration(value => value + 1) }
  const sources = catalog?.sources ?? []
  const selected = sources.filter(source => source.enabled)
  useEffect(() => {
    if (catalog && sourceId !== 'all' && !catalog.sources.some(source => source.id === sourceId && source.enabled)) {
      updateView({ sourceId: 'all', page: 1 }, true)
    }
  }, [catalog, sourceId])
  const groups = results?.sources ?? []
  const rows = groups.flatMap(group => group.items ?? [])
  const failures = groups.filter(group => group.error)
  const hasMore = groups.some(group => group.more)
  function handoff(url) { try { sendDownloadDraft(url); window.location.hash = '#/app/plugins/downloads' } catch {} }
  function changeQuery(value) {
    setResults(null); setLoading(true); setQuery(value)
    const current = new URLSearchParams(window.location.search).get('q') ?? ''
    if (value !== current) updateView({ page: 1, ...(!ToolbarSearch || !navigation ? { query: value } : {}) }, true)
  }
  function play(item) {
    setPlaybackError(false)
    setPlaying(item)
    if (item.playback.report) void fetch(item.playback.report, { credentials: 'same-origin' }).catch(() => {})
  }
  const sourceFilter = <Select icon={Rss} aria-label={t('sourceFilter')} value={sourceId}
    onValueChange={value => { setResults(null); setLoading(true); updateView({ sourceId: value, page: 1 }) }}>
    <option value="all">{t('allSources')}</option>{selected.map(source => <option value={source.id} key={source.id}>{source.label}</option>)}
  </Select>
  return <section className="media-subscriptions-page" aria-label={t('title')}>
    <PageToolbar className="media-subscriptions-toolbar">
      {ToolbarSearch ? <ToolbarSearch label={t('search')} placeholder={t('searchPlaceholder')} value={query} onChange={changeQuery}
        {...(ToolbarSearch.supportsFilters && { filters: sourceFilter, filterActive: sourceId !== 'all' })} />
        : <label className="media-search"><Search size={18} /><input type="search" aria-label={t('search')} placeholder={t('searchPlaceholder')}
          value={query} onChange={event => changeQuery(event.currentTarget.value)} /></label>}
      {!ToolbarSearch?.supportsFilters && sourceFilter}
      <Button type="button" size="icon" variant="ghost" aria-label={t('manage')} title={t('manage')} onClick={() => setManager(true)}><Settings size={19} /></Button>
      <Button type="button" size="icon" variant="ghost" aria-label={t('add')} title={t('add')} disabled={!catalog?.available} onClick={() => startEditor()}><Plus size={19} /></Button>
    </PageToolbar>
    {catalogError && <StatusMessage kind="error">{t('loadFailed')}</StatusMessage>}
    {catalog && !catalog.available && <StatusMessage kind="error">{t('unavailable')}</StatusMessage>}
    {playing && <div className="media-player">
      <div className="media-player-heading"><strong>{playing.title}</strong><Button variant="ghost" size="icon" aria-label={t('closePlayer')}
        onClick={() => setPlaying(null)}><Close size={18} /></Button></div>
      {playing.playback.mode === 'embed' ? <iframe title={playing.title} src={playing.playback.url} allow="autoplay; fullscreen; picture-in-picture"
        allowFullScreen sandbox="allow-scripts allow-same-origin allow-presentation allow-popups" /> : playing.playback.mode === 'audio'
        ? <audio key={playing.playback.url} controls autoPlay src={playing.playback.url} onError={() => setPlaybackError(true)} />
        : <video key={playing.playback.url} controls autoPlay playsInline src={playing.playback.url} onError={() => setPlaybackError(true)} />}
      {playbackError && <StatusMessage kind="error">{t('playbackFailed')}</StatusMessage>}
    </div>}
    {loading && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
    {failures.length > 0 && <StatusMessage kind="error">{t('searchFailed')}{failures.some(item => item.label) && `：${failures.map(item => item.label).filter(Boolean).join('、')}`}</StatusMessage>}
    {groups.some(group => group.truncated) && <StatusMessage kind="info">{t('truncated')}</StatusMessage>}
    {!catalog ? null : !sources.length ? <div className="media-subscriptions-empty"><Rss size={28} /><strong>{t('noSources')}</strong><p>{t('addHint')}</p>
      <Button variant="outline" disabled={!catalog.available} onClick={() => startEditor()}><Plus size={17} />{t('add')}</Button></div>
      : !selected.length ? <div className="media-subscriptions-empty"><Power size={25} /><p>{t('allDisabled')}</p>
        <Button variant="outline" onClick={() => setManager(true)}>{t('manage')}</Button></div>
      : <><ul className="media-result-list">{rows.map(item => <li className="media-result" key={`${item.sourceId}:${item.id}`}>
        {item.kind === 'audio' ? <Music size={19} /> : <Film size={19} />}
        <div className="media-result-text"><strong>{item.title || item.id}</strong><small>{[item.author, item.sourceLabel, t(item.kind === 'audio' ? 'typeAudio' : 'typeVideo')].filter(Boolean).join(' · ')}</small></div>
        <div className="media-result-actions">
          {item.playback && <Button variant="ghost" size="icon" aria-label={`${t('play')}: ${item.title}`} title={t('play')} onClick={() => play(item)}><Play size={18} /></Button>}
          {item.externalUrl && <Button asChild variant="ghost" size="icon"><a href={item.externalUrl} target="_blank" rel="noreferrer" aria-label={`${t('open')}: ${item.title}`} title={t('open')}><External size={18} /></a></Button>}
          {item.downloadUrl && <Button variant="ghost" size="icon" aria-label={`${t('download')}: ${item.title}`} title={t('download')} onClick={() => handoff(item.downloadUrl)}><Download size={18} /></Button>}
        </div>
      </li>)}</ul>
      {!loading && results && !rows.length && !failures.length && <div className="media-subscriptions-empty"><Search size={25} /><p>{t(query ? 'noResults' : 'searchHint')}</p></div>}
      {(page > 1 || hasMore) && <div className="media-pagination"><Button variant="ghost" disabled={page <= 1 || loading} onClick={() => { setResults(null); setLoading(true); updateView({ page: page - 1 }) }}>{t('previous')}</Button>
        <span>{t('page', { page })}</span><Button variant="ghost" disabled={!hasMore || loading} onClick={() => { setResults(null); setLoading(true); updateView({ page: page + 1 }) }}>{t('next')}</Button></div>}</>}
    {manager && <SourceManager sources={sources} available={catalog?.available} t={t} onClose={() => setManager(false)}
      onAdd={() => startEditor()} onEdit={startEditor} onChanged={changed} />}
  </section>
}

export default defineBrowserPlugin({
  name: 'media-subscriptions', inject: ['platformBrowser', 'platformI18n'], messages,
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    const label = { key: 'title', fallback: messages['zh-CN'].title }
    ctx.platformBrowser.container({ id: 'main', path: '', title: label, icon: Rss, permissions: ['storage:access'],
      component: ({ children }) => children ?? <MediaSubscriptions scope={scope} /> })
    ctx.platformBrowser.route({ id: 'source-new', path: 'sources/new', title: label,
      icon: Rss, permissions: ['storage:access'], component: () => <SourceEditorPage scope={scope} edit={false} /> })
    ctx.platformBrowser.route({ id: 'source-edit', path: 'sources/edit', title: label,
      icon: Rss, permissions: ['storage:access'], component: () => <SourceEditorPage scope={scope} edit /> })
    ctx.platformBrowser.menu({ id: 'main', route: 'main', label, icon: Rss })
  },
})
