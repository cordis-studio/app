import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  Activity, Archive, CircleDot, Cloud, Download, Ellipsis, Film, Fingerprint, FolderOpen, HardDrive, Hash, Info, Link2, ListChecks,
  Lock, PackageCheck, Power, PowerOff, Puzzle, RefreshCw, ShieldCheck, SlidersHorizontal, Store, Tag, ToggleLeft, Type,
} from 'lucide-react'
import { useTranslation } from './i18n.js'
import { requestPlugin } from './platform-client.js'
import {
  Button, PageFormActions, PageToolbar, Popover, PopoverContent, PopoverTrigger, SchemaForm, Select, StatusMessage, Tabs, TabsContent, TabsList, TabsTrigger, ToolbarButton, ToolbarSearch, usePageFormGuard,
} from './shared-ui.jsx'
import { useRevalidatedResource } from './use-revalidated-resource.js'
import { SettingsHeading } from './components/SettingsRow.jsx'
import { useWorkspaceBreadcrumbs } from './components/WorkspaceBreadcrumbs.jsx'
import { workspaceHref } from './workspace-routes.js'
import { useWorkspaceRouteNavigation } from './use-workspace-navigation.js'
import './plugin-management.css'

const manager = 'plugin-manager'
const catalogHref = '#settings/plugins'

function localized(value, locale) {
  return typeof value === 'string' ? value : value?.[locale] ?? value?.['zh-CN'] ?? value?.en
}

const configurationTypeIcons = new Map([
  ['array', ListChecks], ['boolean', ToggleLeft], ['integer', Hash], ['number', Hash],
])

function configurationFieldIcons(schema) {
  return Object.fromEntries(Object.entries(schema.properties).map(([name, field]) => {
    const Icon = field.format === 'password' ? Lock : field.format === 'uri' ? Link2
      : field.enum ? ListChecks : configurationTypeIcons.get(field.type) ?? Type
    return [name, <Icon size={17} strokeWidth={1.75} aria-hidden="true" />]
  }))
}

export default function PluginManagementPage({ pluginId, syncPlugins, onNavigate }) {
  if (pluginId) return <PluginDetails key={pluginId} {...{ pluginId, syncPlugins }} />
  return <PluginCatalog {...{ syncPlugins, onNavigate }} />
}

function PluginDetails({ pluginId, syncPlugins }) {
  const { t, locale } = useTranslation()
  const navigation = useWorkspaceRouteNavigation()
  const formId = useId()
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [draft, setDraft] = useState(null)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState(null)
  const action = useRef(null)
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(detail?.configuration?.value)
  const guard = usePageFormGuard({ dirty, pending, onSave: () => {
    const form = document.getElementById(formId)
    return form?.reportValidity() ? save(draft ?? detail?.configuration?.value) : false
  } })
  const close = () => guard.attempt(() => navigation?.navigate('#settings/plugins'))

  useEffect(() => {
    const controller = new AbortController()
    requestPlugin(manager, `detail/${pluginId}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setDetail(result) })
      .catch(() => { if (!controller.signal.aborted) setDetail(null) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => {
      controller.abort()
      action.current?.abort()
    }
  }, [pluginId, reload])

  function reloadDetails() {
    setLoading(true)
    setDraft(null)
    setNotice(null)
    setReload(value => value + 1)
  }

  async function save(value) {
    if (action.current || !detail?.configuration) return false
    const controller = new AbortController()
    action.current = controller
    setPending(true)
    setNotice(null)
    try {
      const result = await requestPlugin(manager, `config/${pluginId}`, {
        method: 'POST', input: { value, revision: detail.configuration.revision }, signal: controller.signal,
      })
      if (controller.signal.aborted) return false
      setDetail(result)
      setDraft(null)

      try {
        if (result.plugin.enabled) await syncPlugins(pluginId)
      } catch {
        if (!controller.signal.aborted) setNotice({ kind: 'error', key: 'pluginManager.configurationToolbarFailure' })
        return true
      }
      if (!controller.signal.aborted) setNotice({ kind: 'info', key: 'pluginManager.configurationSaved' })
      return true
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ kind: 'error', key: error?.code === 'invalid_configuration'
        ? 'pluginManager.configurationInvalid' : error?.code === 'conflict'
          ? 'pluginManager.configurationConflict' : 'status.unavailable' })
      return false
    } finally {
      if (action.current === controller) action.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }

  const { plugin, configuration } = detail ?? {}
  useWorkspaceBreadcrumbs([{ label: localized(plugin?.label, locale) ?? pluginId }], {
    back: { label: t('navigation.pluginManagement'), href: '#settings/plugins', onActivate: close },
  })
  const description = localized(plugin?.description, locale)
  const formError = notice?.kind === 'error' && notice.key !== 'pluginManager.configurationToolbarFailure' ? t(notice.key) : undefined

  return (
    <div className="plugin-details">
      {loading ? <StatusMessage kind="info">{t('status.loading')}</StatusMessage> : !plugin ? (
        <div className="cordiss-ui-actions">
          <StatusMessage kind="error">{t('status.unavailable')}</StatusMessage>
          <Button type="button" variant="outline" onClick={reloadDetails}>{t('pluginManager.reloadDetail')}</Button>
        </div>
      ) : (
        <>
          {description && <p className="plugin-details-description">{description}</p>}
          <dl className="plugin-details-meta">
            <div><SettingsHeading as="dt" icon={Fingerprint}>{t('pluginManager.id')}</SettingsHeading><dd>{plugin.id}</dd></div>
            <div><SettingsHeading as="dt" icon={Tag}>{t('pluginManager.version')}</SettingsHeading><dd>{plugin.version}</dd></div>
            <div><SettingsHeading as="dt" icon={CircleDot}>{t('pluginManager.status')}</SettingsHeading>
              <dd>{t(plugin.enabled ? 'pluginManager.enabled' : 'pluginManager.disabled')}</dd></div>
          </dl>
          <section className="plugin-configuration" aria-labelledby="plugin-configuration-heading">
            <SettingsHeading as="h2" icon={SlidersHorizontal} id="plugin-configuration-heading">{t('pluginManager.configuration')}</SettingsHeading>
            {configuration ? (
              <>
                <PageFormActions formId={formId} dirty={dirty} pending={pending} onCancel={close}
                  onReset={() => { setDraft(null); setNotice(null) }} />
                {guard.dialog}
                <SchemaForm id={formId} hideDefaultActions schema={configuration.schema} value={draft ?? configuration.value} pending={pending}
                  fieldIcons={configurationFieldIcons(configuration.schema)}
                  error={formError} onChange={setDraft} onSubmit={save} submitLabel={t('pluginManager.saveConfiguration')} />
                {notice?.key === 'pluginManager.configurationConflict' && (
                  <Button type="button" variant="outline" onClick={reloadDetails}>{t('pluginManager.reloadDetail')}</Button>
                )}
                {notice && !formError && <StatusMessage kind={notice.kind}>{t(notice.key)}</StatusMessage>}
              </>
            ) : <p>{t('pluginManager.noConfiguration')}</p>}
          </section>
        </>
      )}
    </div>
  )
}

const pluginIcons = new Map([
  ['identity', ShieldCheck],
  ['device', HardDrive],
  ['private-vault', Lock],
  ['storage', FolderOpen],
  ['tasks', Activity],
  ['media', Film],
  ['backups', Archive],
  ['downloads', Download],
  ['external-storage', Cloud],
  ['service-health', Activity],
])

function PluginCard({ row, installedTab, pending, change, onNavigate, t, locale }) {
  const nameId = useId()
  const Icon = pluginIcons.get(row.id) ?? Puzzle
  const name = localized(row.label, locale) ?? row.id
  const description = localized(row.description, locale)
  const details = t('pluginManager.details')
  const more = t('pluginManager.more')
  const href = `${catalogHref}/${encodeURIComponent(row.id)}`
  const isInstalled = installedTab || row.installed === true
  const canToggle = installedTab && row.mutable === true
  const canInstall = !installedTab && row.installed === false
  const operation = canToggle ? (row.enabled ? 'disable' : 'enable') : canInstall ? 'install' : null
  const ActionIcon = canToggle ? (row.enabled ? PowerOff : Power) : Download
  const actionLabel = operation && t(`pluginManager.${operation}`)
  const statusKey = installedTab ? (row.enabled ? 'enabled' : 'disabled') : (isInstalled ? 'present' : 'notInstalled')

  return (
    <li className="plugin-card">
      <div className="plugin-card-heading">
        <span className="plugin-card-icon" aria-hidden="true"><Icon /></span>
        <h2 id={nameId}>{isInstalled ? <a href={workspaceHref(href)} onClick={onNavigate}>{name}</a> : name}</h2>
        <div className="plugin-card-actions cordiss-card-actions">
          {installedTab && row.updateAvailable && <Button type="button" variant="ghost" size="icon"
            aria-label={t('pluginManager.update')} aria-describedby={nameId} title={t('pluginManager.update')}
            disabled={pending} onClick={() => change('update', row.id)}><RefreshCw aria-hidden="true" /></Button>}
          {operation && (canToggle ? <ToolbarButton icon={ActionIcon} label={actionLabel} className="plugin-card-secondary-action"
            aria-describedby={nameId} disabled={pending} onClick={() => change(operation, row.id)} /> :
            <Button type="button" variant="default" size="icon" aria-label={actionLabel} aria-describedby={nameId}
              title={actionLabel} disabled={pending} onClick={() => change(operation, row.id)}><ActionIcon aria-hidden="true" /></Button>)}
          {isInstalled && (canToggle
            ? <Popover>
                <PopoverTrigger asChild><Button type="button" variant="ghost" size="icon" className="plugin-card-secondary-action" aria-label={more} aria-describedby={nameId} title={more}>
                  <Ellipsis aria-hidden="true" />
                </Button></PopoverTrigger>
                <PopoverContent className="plugin-card-menu" align="end" aria-label={more}>
                  <Button asChild variant="ghost">
                    <a href={workspaceHref(href)} onClick={onNavigate}><Info aria-hidden="true" />{details}</a>
                  </Button>
                </PopoverContent>
              </Popover>
            : <Button asChild variant="ghost" size="icon" className="plugin-card-secondary-action">
                <a href={workspaceHref(href)} onClick={onNavigate} aria-label={details} aria-describedby={nameId} title={details}><Info aria-hidden="true" /></a>
              </Button>)}
        </div>
      </div>
      {description && <p>{description}</p>}
      <div className="plugin-card-meta">
        <span className="plugin-card-version" title={t('pluginManager.version')}>{row.version}</span>
        <span className="plugin-card-status" data-active={statusKey === 'enabled' || statusKey === 'present'}>
          {t(`pluginManager.${statusKey}`)}
        </span>
        {row.core && <span>{t('pluginManager.core')}</span>}
      </div>
    </li>
  )
}

function PluginCatalog({ syncPlugins, onNavigate }) {
  const { t, locale } = useTranslation()
  const navigation = useWorkspaceRouteNavigation()
  const params = new URLSearchParams(window.location.search)
  const [tab, setTab] = useState(params.get('plugin-tab') === 'store' ? 'store' : 'installed')
  const [search, setSearch] = useState(params.get('plugin-q') ?? '')
  const [status, setStatus] = useState(['enabled', 'disabled'].includes(params.get('plugin-status')) ? params.get('plugin-status') : 'all')
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const action = useRef(false)
  const read = useCallback(signal => requestPlugin(manager, 'catalog', { signal }), [])
  const { state, refresh } = useRevalidatedResource(read)
  useEffect(() => {
    if (!navigation) return
    const query = new URLSearchParams(navigation.search)
    setTab(query.get('plugin-tab') === 'store' ? 'store' : 'installed')
    setStatus(['enabled', 'disabled'].includes(query.get('plugin-status')) ? query.get('plugin-status') : 'all')
  }, [navigation?.search])
  function writeView(values) {
    if (!navigation) return
    const url = new URL(window.location.href)
    for (const [key, value] of Object.entries(values)) value ? url.searchParams.set(key, value) : url.searchParams.delete(key)
    navigation.replace(url.pathname + url.search + url.hash)
  }

  async function change(operation, id) {
    if (action.current) return
    action.current = true
    setPending(true)
    setFailed(false)
    try {
      await requestPlugin(manager, operation, { method: 'POST', input: { id } })
      await syncPlugins(id)
    } catch {
      setFailed(true)
    } finally {
      refresh()
      setPending(false)
      action.current = false
    }
  }

  function filtered(records, kind) {
    const query = search.trim().toLocaleLowerCase(locale)
    return (records ?? []).filter(row => kind !== 'store' || row.installed !== true)
      .filter(row => kind !== 'installed' || status === 'all' ||
      status === (row.enabled ? 'enabled' : 'disabled')).filter(row => !query || [
      row.id, localized(row.label, locale), localized(row.description, locale), row.version,
    ].some(value => value?.toLocaleLowerCase(locale).includes(query)))
  }

  function view(kind) {
    if (state.phase === 'loading') return <StatusMessage kind="info">{t('status.loading')}</StatusMessage>
    if (state.phase !== 'ready') return <StatusMessage kind="error">{t('status.unavailable')}</StatusMessage>
    const records = filtered(state.value?.[kind], kind)
    if (records.length === 0) return <StatusMessage kind="info">{t('management.empty')}</StatusMessage>
    return (
      <ul className="plugin-card-grid" role="list" aria-label={t(`pluginManager.${kind}`)}>
        {records.map(row => (
          <PluginCard key={row.id} row={row} installedTab={kind === 'installed'} {...{
            pending, change, onNavigate, t, locale,
          }} />
        ))}
      </ul>
    )
  }

  return (
    <Tabs
      className="plugin-manager"
      value={tab}
      onValueChange={value => { setTab(value); setSearch(''); setFailed(false); writeView({ 'plugin-tab': value === 'store' ? value : null, 'plugin-q': null }) }}
    >
      <PageToolbar align="end" className="plugin-catalog-header"><ToolbarSearch label={t('pluginManager.search')} value={search} onChange={setSearch}
        queryParam="plugin-q" filterActive={tab === 'installed' && status !== 'all'} filters={tab === 'installed' &&
          <Select className="plugin-catalog-status" aria-label={t('pluginManager.status')} value={status} onChange={event => {
            const value = event.currentTarget.value; setStatus(value); writeView({ 'plugin-status': value === 'all' ? null : value }) }}>
            <option value="all">{t('pluginManager.allStatuses')}</option><option value="enabled">{t('pluginManager.enabled')}</option>
            <option value="disabled">{t('pluginManager.disabled')}</option>
          </Select>} /></PageToolbar>
      <div className="plugin-catalog-toolbar">
        <TabsList variant="line" aria-label={t('navigation.pluginManagement')} className="plugin-manager-tabs">
          <TabsTrigger value="installed" icon={PackageCheck}>{t('pluginManager.installed')}</TabsTrigger>
          <TabsTrigger value="store" icon={Store}>{t('pluginManager.store')}</TabsTrigger>
        </TabsList>
      </div>
      {failed && <StatusMessage kind="error">{t('status.unavailable')}</StatusMessage>}
      <TabsContent value="installed">{tab === 'installed' && view('installed')}</TabsContent>
      <TabsContent value="store">{tab === 'store' && view('store')}</TabsContent>
    </Tabs>
  )
}
