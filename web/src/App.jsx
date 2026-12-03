import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLocation } from 'react-router-dom'
import {
  ArrowLeft, ArrowRight, Bell, BookOpen, Check, Clock3, Cloud, Download, FileText, Film, HardDrive, House, Image, LayoutGrid, LogOut, Mail, Megaphone, Music,
  Palette, PanelLeftClose, PanelLeftOpen, PanelsTopLeft, Plus, Puzzle, Settings, Settings2, ShieldCheck, SlidersHorizontal, Trash2, UserRound,
} from 'lucide-react'
import { PluginPanels, PluginRouteOutlet, usePluginNavigation } from '@cordiss/plugin-sdk/host/react'
import { groupDetailId, personalCredentialDetail, personalKeyDetailId } from '@personal-platform/identity-plugin/browser'
import { getFileIcon } from '@personal-platform/storage/file-icons'
import { locationIcon } from '../../plugins/external-storage/location-icons.jsx'
import { sidebarLocationPresentation } from '../../plugins/external-storage/location-labels.js'
import { announceSourceChange, refreshSource } from '../../plugins/external-storage/source-change.js'
import { createFileClipboard } from '@personal-platform/storage/file-interactions'
import ActivityBar from './ActivityBar.jsx'
import OverviewPage from './OverviewPage.jsx'
import SettingsPage from './SettingsPage.jsx'
import PluginManagementPage from './PluginManagementPage.jsx'
import { WorkspaceBreadcrumbContext, WorkspaceBreadcrumbs } from './components/WorkspaceBreadcrumbs.jsx'
import WorkspaceFileUploads from './components/WorkspaceFileUploads.jsx'
import { ToolbarButton } from './components/ToolbarButton.jsx'
import { DocumentationDirectory, DocumentationReader, DocumentationTools, PublicDocumentationRedirect, useDocumentation } from './DocumentationWorkspace.jsx'
import { readerHref, serviceLinks, workspaceDocsHome, workspaceDocsPath } from '../../src/documentation/paths.js'
import { WorkspaceSortableList } from './components/WorkspaceSortableList.jsx'
import { DriveLocationAvatar, driveStatusLabel } from './components/DriveLocationAvatar.jsx'
import { Notification } from './components/Notification.jsx'
import InboxPage, { useInbox } from './components/Inbox.jsx'
import { RemoteLocationMenu, WebDavEditor, WebDavRemove } from './components/WebDavLocations.jsx'
import { CloudBackupEditor } from './components/CloudBackupEditor.jsx'
import { CloudLocationDetail } from './components/CloudLocationDetail.jsx'
import { CloudLocationTasks } from './components/CloudLocationTasks.jsx'
import { initialLocale, localeStore, useTranslation } from './i18n.js'
import { isStandalone, subscribeStandalone } from './install.js'
import { useModuleListLayout } from './use-module-list-layout.js'
import { WorkspaceNavigationContext, useWorkspaceNavigation } from './use-workspace-navigation.js'
import { workspaceHref, workspaceLegacyHash } from './workspace-routes.js'
import { sessionMayAccess } from './platform-browser.jsx'
import { fileIcons } from './file-icons.js'
import { TaskWorkspace, taskRouteId, tasksPath } from './task-workspace.js'
import { WorkspaceToolbar } from './workspace-toolbar.js'
import { defaultChildFor, groupModuleEntries } from './module-navigation.js'
import { useAccountAppearance } from './use-account-appearance.js'
import { applyAppearance, defaultAppearance } from './theme-preference.js'
import {
  addRecentVisit, FileWorkspace, filesPath, hostFolderPath, hostLocationForPath, hostLocationHref, listHomeFolders, listHostLocations, listRemoteLocations, readDirectoryPath, remoteDetailsPath, remoteFolderPath, remoteLocationHref, remoteTasksPath, userFolderPath,
  readPinnedFolders, readRecentTarget, readRecentVisits, recentHref, recentVisitId, resolveFileView,
  togglePinnedFolder, trashHref, writePinnedFolders, writeRecentVisits,
} from './file-workspace.js'
import { useRevalidatedResource } from './use-revalidated-resource.js'
import './app.css'
import './select.css'
import './motion.css'
import './mobile-module-list.css'

const listId = 'module-list'
const brandIcon = '/icons/cordiss-mark-192.png'
const identityAdmin = '/app/plugins/identity/manage'
const personalPage = '/app/plugins/identity/me'
const devicePath = '/app/plugins/device'
const deviceOverviewHref = `#${devicePath}/overview`
const inboxHref = '#/inbox'
const composeAnnouncementHref = '#/inbox/compose'
const settingsEntries = [
  { id: 'appearance', href: '#settings', icon: Palette },
  { id: 'workspace', href: '#settings/workspace', icon: PanelsTopLeft },
  { id: 'notifications', href: '#settings/notifications', icon: Bell },
]
const standardShortcuts = [['音乐', Music], ['文档', FileText], ['视频', Film], ['下载', Download]]

function UnreadInboxIcon(props) {
  return <span className="inbox-nav-glyph" data-unread="" aria-hidden="true"><Mail {...props} /></span>
}

function PageHeading({ label, icon: Icon, as: Title = 'h1' }) {
  return (
    <div className="page-heading">
      <Icon aria-hidden="true" size={19} strokeWidth={1.75} />
      <Title title={label}>{label}</Title>
    </div>
  )
}

function WorkspaceListEntry({ entry, onNavigate, fileDropBridge, onRecentDrop, sortHintId }) {
  const { href, label, icon: Icon, active, dropTarget, displayLabel = label, provider, tooltip, accessibleLabel } = entry
  const { t } = useTranslation()
  const [connection, setConnection] = useState(null)
  const providerId = useId()
  const drive = entry.type === 'google-drive' && entry.id && entry.principalId
  const driveKey = drive ? JSON.stringify([entry.principalId, entry.id]) : ''
  const status = connection?.key === driveKey ? connection.status : 'unknown'
  const updateConnection = useCallback(value => setConnection(previous => previous?.key === driveKey && previous.status === value ? previous :
    { key: driveKey, status: value }), [driveKey])
  const stateLabel = driveStatusLabel(t, status)
  const [dropOver, setDropOver] = useState(false)
  function dragSource(event) {
    const types = Array.from(event.dataTransfer?.types ?? [])
    if (types.includes('application/x-cordiss-file-selection')) return 'page'
    if (types.includes('Files')) return 'upload'
    return null
  }

  return <>
    <a
      className="list-entry"
      href={workspaceHref(href)}
      aria-current={active ? 'page' : undefined}
      aria-label={accessibleLabel}
      aria-describedby={[provider && providerId, sortHintId].filter(Boolean).join(' ') || undefined}
      aria-keyshortcuts={sortHintId ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      title={tooltip}
      data-file-drop-target={dropOver || undefined}
      onClick={onNavigate}
      onDragOver={dropTarget ? event => {
        const source = dragSource(event)
        if (!source) return
        event.preventDefault()
        const effect = dropTarget.kind === 'recent'
          ? event.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy'
          : fileDropBridge.current[source]?.canDrop(event, dropTarget) || 'none'
        event.dataTransfer.dropEffect = effect
        setDropOver((dropTarget.kind === 'folder' || dropTarget.kind === 'trash') && effect !== 'none')
      } : undefined}
      onDragLeave={dropTarget ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setDropOver(false)
      } : undefined}
      onDrop={dropTarget ? event => {
        setDropOver(false)
        const source = dragSource(event)
        if (!source) return
        event.preventDefault()
        if (dropTarget.kind === 'recent') {
          onRecentDrop()
          return
        }
        const handler = fileDropBridge.current[source]
        if (handler?.canDrop(event, dropTarget)) handler.drop(event, dropTarget)
      } : undefined}
    >
      {drive ? <DriveLocationAvatar key={`${entry.principalId}:${entry.id}`} sourceId={entry.id} principalId={entry.principalId}
        onStatus={updateConnection} statusText={stateLabel} /> : <Icon aria-hidden="true" size={17} strokeWidth={1.75} />}
      <span>{displayLabel}</span>
    </a>
    {provider && <span className="sr-only" id={providerId}>{provider}{drive ? ` · ${stateLabel}` : ''}</span>}
  </>
}

function WorkspaceList({
  heading, collapseControl, historyControls, entries, groupLabel, extraEntries, extraLabel,
  open, compact, resizeProps, onNavigate, onDismiss, secondaryHeading,
  pinnedEntries = [], pinnedLabel, fileDropBridge, onRecentDrop, groupIcon: GroupIcon, extraIcon: ExtraIcon,
  onAddLocation, onEditLocation, onRemoveLocation, onDetailsLocation, onSyncLocation, onRefreshLocation, listSwipeProps,
  fileOrder, fileOrderReady, onFileOrderChange, pinnedKnownIds, onPinnedOrderMove, children,
}) {
  const { t } = useTranslation()
  const sortHintId = useId()
  const [retained, setRetained] = useState(compact && open)
  useLayoutEffect(() => {
    if (!compact) { setRetained(false); return }
    if (open) { setRetained(true); return }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const timer = setTimeout(() => setRetained(false), reduced ? 0 : 220)
    return () => clearTimeout(timer)
  }, [open, compact])
  const visible = open || compact && retained
  const link = entry => {
    const edit = entry.editable && onEditLocation, remove = entry.editable && onRemoveLocation
    const details = entry.remote && entry.currentRemoteView !== 'remote-details' && onDetailsLocation
    const sync = entry.remote && entry.type !== 'sftp' && entry.currentRemoteView !== 'remote-tasks' && onSyncLocation
    const refresh = entry.remote && entry.refreshable && onRefreshLocation
    return entry.remote && (edit || remove || details || sync || refresh) ? <RemoteLocationMenu key={entry.href} entry={entry}
      onEdit={edit || undefined} onRemove={remove || undefined} onDetails={details || undefined} onSync={sync || undefined} onRefresh={refresh || undefined}>
      <WorkspaceListEntry {...{ entry, onNavigate, fileDropBridge, onRecentDrop }} sortHintId={fileOrder && fileOrderReady ? sortHintId : undefined} />
    </RemoteLocationMenu> : <WorkspaceListEntry key={entry.href} {...{ entry, onNavigate, fileDropBridge, onRecentDrop }} sortHintId={fileOrder && fileOrderReady ? sortHintId : undefined} />
  }

  return (
    <aside className="workspace-list" id={listId} hidden={!visible} inert={!open} aria-hidden={!open || undefined}
      data-state={open ? 'open' : 'closing'} {...listSwipeProps} onKeyDown={event => {
      if (compact && event.key === 'Escape') {
        event.preventDefault()
        onDismiss()
      }
    }}>
      <div className={`list-heading${historyControls ? ' list-heading--history' : ''}`}>
        {visible && <PageHeading {...heading} as={secondaryHeading ? 'h2' : 'h1'} />}
        {(historyControls || collapseControl) && <div className="list-heading-actions">
          {historyControls}{collapseControl}
        </div>}
      </div>
      <nav className="list-entries" aria-label={heading.label}>
        {children}
        {fileOrder && fileOrderReady && <span className="sr-only" id={sortHintId}>{t('navigation.sortRowHint')}</span>}
        {pinnedEntries.length > 0 && (
          <div className="settings-navigation-group" role="group" aria-label={pinnedLabel}>
            <span className="settings-navigation-label" aria-hidden="true">{pinnedLabel}</span>
            {fileOrder ? <WorkspaceSortableList entries={pinnedEntries} order={fileOrder.filePinnedOrder} enabled={fileOrderReady} limit={Infinity}
              onChange={(next, move) => onPinnedOrderMove({ next, ids: pinnedKnownIds, ...move })} renderEntry={link} /> : pinnedEntries.map(link)}
          </div>
        )}
        {groupLabel ? (
          <div className="settings-navigation-group" role="group" aria-label={groupLabel}>
            <span className="settings-navigation-label" aria-hidden="true">
              {GroupIcon && <GroupIcon size={13} strokeWidth={1.75} />}{groupLabel}
            </span>
            {fileOrder ? <WorkspaceSortableList entries={entries} order={fileOrder.fileQuickOrder} enabled={fileOrderReady}
              onChange={value => onFileOrderChange('fileQuickOrder', value)} renderEntry={link} /> : entries.map(link)}
          </div>
        ) : groupModuleEntries(entries).map((section, index) => section.label
          ? <div key={section.label} className="settings-navigation-group module-navigation-group" role="group" aria-label={section.label}>
            <span className="settings-navigation-label" aria-hidden="true">{section.label}</span>
            {section.entries.map(link)}
          </div> : <React.Fragment key={section.entries[0]?.href ?? index}>{section.entries.map(link)}</React.Fragment>)}
        {(extraEntries.length > 0 || onAddLocation) && (
          <div className="settings-navigation-group" role="group" aria-label={extraLabel}>
            <div className="webdav-location-heading"><span className="settings-navigation-label" aria-hidden="true">
              {ExtraIcon && <ExtraIcon size={13} strokeWidth={1.75} />}{extraLabel}</span>
              {onAddLocation && <ToolbarButton label={t('webdav.add')} icon={Plus} onClick={onAddLocation} />}
            </div>
            {fileOrder ? <WorkspaceSortableList entries={extraEntries} order={fileOrder.fileLocationOrder} enabled={fileOrderReady}
              onChange={value => onFileOrderChange('fileLocationOrder', value)} renderEntry={link} /> : extraEntries.map(link)}
          </div>
        )}
      </nav>
      {!compact && <div className="list-resize" aria-controls={listId} {...resizeProps} />}
    </aside>
  )
}

function SessionChecking() {
  const { t } = useTranslation()
  return <main className="session-checking" role="status">{t('status.loading')}</main>
}

function SignInScreen({ platform, session }) {
  const { SignIn, refreshSession } = platform
  return (
    <main className="sign-in-screen">
      <div className="cordiss-identity sign-in-card">
        <div className="sign-in-brand">
          <img src="/icons/cordiss-mark-192.png" alt="" width="40" height="40" />
          <span>CordisS</span>
        </div>
        <SignIn checked={session.checked} unavailable={session.unavailable} logoutState={session.logoutState}
          onRetry={session.logoutState === 'failed' ? () => { void platform.session.logout().catch(() => {}) } : refreshSession} />
      </div>
    </main>
  )
}

function publicProfileId(pathname) {
  return pathname.match(/^\/profile\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/)?.[1]
}

export default function App({ dashboard, activity, installation, platform }) {
  const session = platform.useSession()
  const { pathname, search, hash } = useLocation()
  const subjectId = publicProfileId(pathname)
  if (subjectId && platform.PublicProfilePage) {
    // Discard an owner-only profile view on any uncertain or changed session,
    // while keeping public profiles independently accessible during checking.
    const sessionKey = JSON.stringify([session.checked, session.principal?.id ?? null, session.principal?.kind ?? null,
      session.principal?.credential?.kind ?? null, session.principal?.permissions ?? null, session.principal?.groupIds ?? null])
    return <platform.PublicProfilePage key={`${subjectId}:${sessionKey}`} subjectId={subjectId} />
  }
  if (!session.checked) return <SessionChecking />
  if (session.principal?.credential?.kind !== 'session') {
    if (!session.unavailable && workspaceDocsPath.test(pathname)) return <PublicDocumentationRedirect pathname={pathname} search={search} hash={hash} />
    return <SignInScreen platform={platform} session={session} />
  }
  return (
    <Workspace
      key={session.principal.id}
      dashboard={dashboard}
      activity={activity}
      installation={installation}
      platform={platform}
      principal={session.principal}
      sessionUnavailable={session.unavailable}
    />
  )
}

function Workspace({ dashboard, activity, installation, platform, principal, sessionUnavailable }) {
  const { t } = useTranslation()
  const workspaceLocation = useLocation()
  const accountAppearance = useAccountAppearance(principal.id)
  useLayoutEffect(() => { applyAppearance(accountAppearance.appearance) }, [accountAppearance.appearance])
  useLayoutEffect(() => { localeStore.setLocale(accountAppearance.appearance.locale ?? initialLocale) }, [accountAppearance.appearance.locale])
  useEffect(() => () => { applyAppearance(defaultAppearance()); localeStore.setLocale(initialLocale) }, [principal.id])
  const { online, status } = useSyncExternalStore(
    dashboard.subscribe,
    dashboard.getSnapshot,
  )
  const footerEntries = useSyncExternalStore(activity.subscribe, activity.getSnapshot)
  const canPrompt = useSyncExternalStore(installation.subscribe, installation.getSnapshot)
  const standalone = useSyncExternalStore(subscribeStandalone, isStandalone)
  const navigation = useWorkspaceNavigation()
  const docs = useDocumentation(navigation)
  const inbox = useInbox(principal.id)
  const hasUnread = inbox.state.value?.unread > 0
  const isInbox = navigation.hash === inboxHref
  const isComposingAnnouncement = navigation.hash === composeAnnouncementHref
  const inboxPage = isInbox ? 'inbox' : isComposingAnnouncement ? 'compose' : null
  const [webDavRemove, setWebDavRemove] = useState(null)
  const [backupTarget, setBackupTarget] = useState(null)
  const [locationNotice, setLocationNotice] = useState(null)
  useEffect(() => {
    if (!locationNotice) return
    const timer = setTimeout(() => setLocationNotice(null), 5000)
    return () => clearTimeout(timer)
  }, [locationNotice])
  const [editingDashboard, setEditingDashboard] = useState(false)
  const [workspaceTrail, setWorkspaceTrail] = useState(null)
  const [identityRootRevision, setIdentityRootRevision] = useState(0)
  const registerWorkspaceTrail = useCallback((items, back, root) => {
    const trail = { route: navigation.hash, items, back, root }
    setWorkspaceTrail(trail)
    return () => setWorkspaceTrail(current => current === trail ? null : current)
  }, [navigation.hash])
  const [fileClipboard] = useState(createFileClipboard)
  const fileDropBridge = useRef({ page: null, upload: null })
  const [recentDropRejected, setRecentDropRejected] = useState(false)
  const recentDropTimer = useRef(null)
  useEffect(() => () => clearTimeout(recentDropTimer.current), [])
  function rejectRecentDrop() {
    setRecentDropRejected(true)
    clearTimeout(recentDropTimer.current)
    recentDropTimer.current = setTimeout(() => setRecentDropRejected(false), 4_000)
  }
  const [pinnedFolders, setPinnedFolders] = useState(() => readPinnedFolders(principal.id))
  const pinnedIds = new Set(pinnedFolders.map(path => path.at(-1).id))
  const togglePinned = useCallback((trail, folder) => {
    setPinnedFolders(previous => togglePinnedFolder(previous, trail, folder))
  }, [])
  useEffect(() => {
    writePinnedFolders(principal.id, pinnedFolders)
  }, [principal.id, pinnedFolders])
  const [showHiddenFiles, setShowHiddenFiles] = useState(false)
  const [recentVisits, setRecentVisits] = useState(() => readRecentVisits(principal.id))
  const visitFolder = useCallback(trail => {
    setRecentVisits(previous => addRecentVisit(previous, trail))
  }, [])
  const visitFile = useCallback((trail, file) => {
    if (file?.kind === 'file') setRecentVisits(previous => addRecentVisit(previous, trail, file))
  }, [])
  useEffect(() => {
    writeRecentVisits(principal.id, recentVisits)
  }, [principal.id, recentVisits])
  const mayAccess = permission => sessionMayAccess(principal, permission)
  const allPluginMenus = usePluginNavigation(platform.registry, mayAccess)
  const hasOwnFileAccess = mayAccess('storage:access') &&
    (mayAccess('storage:read') || mayAccess(`storage:read:user:${principal.id}`))
  const pluginMenus = allPluginMenus.filter(entry => entry.href !== '/app/plugins/shared-gallery' || !hasOwnFileAccess)
  const panels = platform.registry.panels('host:settings', mayAccess)
  const dashboardPanels = platform.registry.panels('host:dashboard', mayAccess)
  const { compact, open, width, toggle, closeOnMobile, preferences, resizeProps, swipeProps, listSwipeProps } =
    useModuleListLayout(t('navigation.resizeList'), accountAppearance)
  const [, moduleId, entryId] = navigation.hash.match(/^#([^/]+)(?:\/([^/]+))?$/) ?? []
  const pluginId = navigation.hash.match(/^#settings\/plugins\/([a-z0-9][a-z0-9-]*)$/)?.[1]
  const routePath = navigation.hash.startsWith('#/') ? navigation.hash.slice(1) : undefined
  const defaultChild = defaultChildFor(routePath, pluginMenus)
  useEffect(() => {
    if (routePath === '/app/plugins/service-health') navigation.replace('#overview')
    else if (navigation.hash === '#settings/plugins/service-health') navigation.replace('#settings/workspace')
    else if (routePath === '/app/plugins/media') navigation.replace('#' + filesPath + '/media')
    else if (routePath === '/app/plugins/external-storage') navigation.replace('#' + filesPath)
    else if (defaultChild) navigation.replace('#' + defaultChild)
  }, [routePath, navigation.hash, defaultChild])
  const fileView = resolveFileView(routePath)
  const locationEditorId = fileView ? new URLSearchParams(navigation.search).get('location-editor') : null
  const backupFolderId = fileView && !['remote-tasks', 'remote-details'].includes(fileView.type) ? new URLSearchParams(navigation.search).get('backup-folder') : null
  useEffect(() => {
    if (fileView) setShowHiddenFiles(new URLSearchParams(navigation.search).get('hidden') === '1')
  }, [Boolean(fileView), navigation.search])
  const isRecent = fileView?.type === 'recent'
  const isTrash = fileView?.type === 'trash'
  const isRemoteTasks = fileView?.type === 'remote-tasks'
  const isRemoteDetails = fileView?.type === 'remote-details'
  const isGallery = fileView?.type === 'media'
  const isRecentFile = fileView?.type === 'recent-file'
  const previewId = fileView?.fileId
  const taskId = taskRouteId(routePath)
  const isTasks = routePath === tasksPath || Boolean(taskId)
  const isGroupDetail = Boolean(groupDetailId(navigation.hash))
  const sdkPath = inboxPage || docs.active ? undefined
    : fileView?.type === 'media' ? '/app/plugins/media' : fileView?.type === 'remote' ? '/app/plugins/external-storage'
    : fileView ? filesPath : isTasks ? tasksPath : personalKeyDetailId(navigation.hash) || personalCredentialDetail(navigation.hash) ? personalPage
      : routePath === '/app/plugins/identity' || isGroupDetail ? identityAdmin : routePath
  const isPersonal = sdkPath === personalPage
  const [signingOut, setSigningOut] = useState(false)
  const [logoutFailed, setLogoutFailed] = useState(false)
  const fileOwnerId = fileView?.type === 'user-path' ? fileView.ownerId : principal.id
  const canReadFiles = mayAccess('storage:access') && (mayAccess(`storage:read:user:${fileOwnerId}`) ||
    fileOwnerId === principal.id && mayAccess('storage:read'))
  useEffect(() => {
    if (fileView?.type === 'home' && canReadFiles) navigation.replace(userFolderPath(principal.id) + navigation.search)
  }, [fileView?.type, canReadFiles, principal.id, navigation.search])
  const { state: locationState } = useRevalidatedResource(fileView && canReadFiles ? listHostLocations : null)
  const locations = locationState.phase === 'ready' ? locationState.value : []
  const { state: remoteState, refresh: refreshRemote } = useRevalidatedResource(fileView && canReadFiles ? listRemoteLocations : null, undefined,
    { keepLastValue: true, allowOffline: fileView?.type === 'remote' })
  const remoteLocations = remoteState.value ?? []
  const locationEditorSource = locationEditorId && locationEditorId !== 'new' ? remoteLocations.find(item => item.id === locationEditorId) : null
  const remoteLocation = remoteLocations.find(item => item.id === fileView?.remoteId)
  const rootDriveKey = remoteLocation?.type === 'google-drive' ? JSON.stringify([principal.id, remoteLocation.id]) : ''
  const [rootConnection, setRootConnection] = useState(null)
  const rootStatus = rootConnection?.key === rootDriveKey ? rootConnection.status : 'unknown'
  const rootStatusId = useId()
  const updateRootConnection = useCallback(status => setRootConnection(previous =>
    previous?.key === rootDriveKey && previous.status === status ? previous : { key: rootDriveKey, status }), [rootDriveKey])
  const remoteRootIcon = useMemo(() => {
    if (!remoteLocation) return null
    if (remoteLocation.type !== 'google-drive') return locationIcon(remoteLocation.type)
    const sourceId = remoteLocation.id, principalId = principal.id
    return function RemoteRootIcon(props) {
      return <DriveLocationAvatar {...props} sourceId={sourceId} principalId={principalId} onStatus={updateRootConnection} />
    }
  }, [remoteLocation?.id, remoteLocation?.type, principal.id, updateRootConnection])
  const hostPathLocation = fileView?.type === 'host-path' ? hostLocationForPath(locations, fileView.parts) : null
  const location = hostPathLocation?.location ?? locations.find(item => item.id === fileView?.locationId)
  const pathParts = fileView?.type === 'host-path' && hostPathLocation
    ? fileView.parts.slice(hostPathLocation.root.length) : fileView?.type === 'user-path' ? fileView.parts : null
  const routePathKey = pathParts && JSON.stringify([fileOwnerId, location?.id ?? null, pathParts])
  const readRoutePath = useCallback(signal => {
    const [ownerId, locationId, parts] = JSON.parse(routePathKey)
    return readDirectoryPath({ ownerId, locationId, parts }, signal)
  }, [routePathKey])
  const canResolvePath = Boolean(canReadFiles && pathParts && (fileView?.type !== 'host-path' || location))
  const { state: routePathState } = useRevalidatedResource(canResolvePath ? readRoutePath : null, undefined, { timeoutMs: 30_000 })
  const readHome = useCallback(signal => listHomeFolders(principal.id, signal), [principal.id])
  const { state: homeState, refresh: refreshHome } = useRevalidatedResource(fileView && canReadFiles ? readHome : null)
  const homeFolders = homeState.phase === 'ready' ? homeState.value : []
  const homeFolder = homeFolders.find(item => item.id === fileView?.folderId)
  const personalGalleryFolder = homeFolders.find(item => item.name === '图库')
  const recordedId = fileView?.folderId ?? previewId
  const record = recordedId && recentVisits.find(visit => recentVisitId(visit) === recordedId && Boolean(visit.file) === isRecentFile)
  const pinnedTrail = fileView?.type === 'folder' && pinnedFolders.find(path => path.at(-1).id === recordedId)
  const recordedTrailKey = (record?.trail || pinnedTrail || undefined)?.map(folder => folder.id).join('/')
  const canResolveRecorded = canReadFiles && !homeFolder && (isRecentFile || homeState.phase !== 'loading') &&
    recordedTrailKey !== undefined
  const readRecordedTrail = useCallback(signal => readRecentTarget(principal.id, recordedTrailKey, previewId, signal),
    [principal.id, recordedTrailKey, previewId])
  const { state: trailState } = useRevalidatedResource(canResolveRecorded ? readRecordedTrail : null)
  const folderTrail = pathParts ? routePathState.phase === 'ready' ? routePathState.value : null
    : homeFolder ? [homeFolder] : trailState.phase === 'ready' ? trailState.value : null
  const folderTrailKey = folderTrail && JSON.stringify(folderTrail.map(({ id, name }) => ({ id, name })))
  const personalGalleryPath = !location && fileOwnerId === principal.id && personalGalleryFolder &&
    folderTrail?.[0]?.id === personalGalleryFolder.id
  useEffect(() => {
    if (!personalGalleryPath || folderTrail?.length !== 1 || backupFolderId || !['folder', 'user-path'].includes(fileView?.type)) return
    const params = new URLSearchParams(navigation.search)
    params.delete('q'); params.set('type', 'image')
    navigation.replace(filesPath + '/media?' + params)
  }, [personalGalleryPath, folderTrailKey, backupFolderId, fileView?.type, navigation.search])
  useEffect(() => {
    if (fileView?.type === 'location' && location?.root) navigation.replace(hostFolderPath(location.root) + navigation.search)
    else if (fileView?.type === 'folder' && folderTrailKey) navigation.replace(userFolderPath(principal.id, JSON.parse(folderTrailKey)) + navigation.search)
  }, [fileView?.type, location?.root, folderTrailKey, principal.id, navigation.search])
  const folderLoading = (fileView?.type === 'folder' && homeState.phase === 'loading') ||
    (canResolveRecorded && trailState.phase === 'loading') || (canResolvePath && routePathState.phase === 'loading') ||
    (fileView?.type === 'host-path' && locationState.phase === 'loading')
  useEffect(() => {
    if (!canResolveRecorded || trailState.phase !== 'ready' || trailState.value !== null) return
    setRecentVisits(previous => previous.filter(visit => recentVisitId(visit) !== recordedId))
    setPinnedFolders(previous => previous.filter(path => path.at(-1).id !== recordedId))
  }, [canResolveRecorded, recordedId, trailState])
  const [fileToolbarSlot, setFileToolbarSlot] = useState(null)
  const [dashboardToolbarSlot, setDashboardToolbarSlot] = useState(null)
  const [globalToolbarSlot, setGlobalToolbarSlot] = useState(null)
  const [searchToolbarSlot, setSearchToolbarSlot] = useState(null)
  const [searchTriggerSlot, setSearchTriggerSlot] = useState(null)
  const [pageProgressSlot, setPageProgressSlot] = useState(null)
  const [activeToolbarSearch, setActiveToolbarSearch] = useState(null)
  const galleryEditor = isGallery && new URLSearchParams(navigation.search).has('photo-virtual')
  const hasFileToolbar = !locationEditorId && !backupFolderId && !galleryEditor && (
    sdkPath === '/app/plugins/shared-gallery' || canReadFiles &&
      (isGallery || fileView?.type === 'home' || isRecent || isTrash || Boolean(location || folderTrail || fileView?.type === 'remote' && remoteLocation)))
  const isIdentityAdmin = sdkPath === identityAdmin
  const canManageIdentity = mayAccess('identity:subjects:manage') || mayAccess('identity:groups:manage')
  const canManagePlugins = mayAccess('plugins:develop')
  const canManageLocations = Boolean(fileView && canReadFiles && canManagePlugins && principal.kind === 'user' && principal.credential?.kind === 'session')
  const canScheduleBackup = Boolean(fileView && !['remote', 'remote-tasks', 'remote-details', 'recent', 'trash'].includes(fileView.type) && canReadFiles && fileOwnerId === principal.id && !location &&
    mayAccess('tasks:start') && (mayAccess('identity:keys:self') || mayAccess('identity:keys:manage')))
  const isSettings = Boolean(pluginId) || moduleId === 'settings' || sdkPath?.startsWith('/settings/') ||
    (isIdentityAdmin && canManageIdentity)
  const isPluginManager = Boolean(pluginId) || moduleId === 'settings' && entryId === 'plugins'
  const hasWorkspaceToolbar = Boolean(sdkPath) || isSettings || isComposingAnnouncement
  const showOverview = !docs.active && !inboxPage && !sdkPath && !isSettings
  const canManageDashboard = mayAccess('dashboard:manage')
  useEffect(() => { if (!showOverview || !canManageDashboard) setEditingDashboard(false) }, [showOverview, canManageDashboard])
  const overview = { id: 'overview', href: '#overview', label: t('navigation.overview'), icon: LayoutGrid }
  const settings = { id: 'settings', href: '#settings', label: t('navigation.settings'), icon: Settings }
  const docsEntry = { key: 'host/documentation', label: t('navigation.serviceDocs'), href: workspaceDocsHome, icon: BookOpen }
  const inboxEntry = {
    key: 'host/inbox',
    label: t('inbox.title'),
    href: inboxHref,
    icon: hasUnread ? UnreadInboxIcon : Mail,
    onActivate: () => {
      closeOnMobile()
      navigation.navigate(inboxHref)
    },
  }
  const destinations = [overview, ...menuEntries(pluginMenus.filter(entry => !entry.parentHref))]
  const activeMenu = sdkPath && (
    pluginMenus.find(entry => entry.href === sdkPath && !entry.parentHref) ??
    pluginMenus.find(entry => entry.href === sdkPath)
  )
  const modulePath = fileView ? filesPath : activeMenu?.parentHref ?? sdkPath
  const deviceMenu = modulePath === devicePath
    ? pluginMenus.find(entry => entry.href === devicePath && !entry.parentHref)
    : undefined
  const isDeviceRoot = Boolean(deviceMenu) && sdkPath === devicePath
  let activeHref
  if (isSettings) activeHref = settings.href
  else if (docs.active) activeHref = docsEntry.href
  else if (inboxPage) activeHref = inboxHref
  else if (sdkPath) activeHref = '#' + modulePath
  else if (showOverview) activeHref = overview.href

  const settingsSection = settingsEntries.some(entry => entry.id === entryId) ? entryId : 'appearance'
  function managedFolderEntry({ id, name }, icon, path = [{ id, name }]) {
    return {
      href: userFolderPath(principal.id, path), label: name, icon, sortId: `folder:${id}`,
      active: id === fileView.folderId || fileView.type === 'user-path' && fileOwnerId === principal.id && folderTrail?.at(-1)?.id === id,
      dropTarget: { locationId: null, parentId: id, name, kind: 'folder' },
    }
  }
  const pinnedEntries = fileView && canReadFiles ? pinnedFolders.flatMap(path => {
    const savedFolder = path.at(-1)
    const folder = homeFolders.find(entry => entry.id === savedFolder.id) ?? savedFolder
    if (!showHiddenFiles && [...path.slice(0, -1), folder].some(entry => entry.name.startsWith('.'))) return []
    return [managedFolderEntry(folder, fileIcons[getFileIcon(folder.name, 'directory').icon] ?? fileIcons.Folder, [...path.slice(0, -1), folder])]
  }) : []
  const entries = fileView && canReadFiles
    ? [
        { href: userFolderPath(principal.id), label: t('files.home'), icon: House, sortId: 'builtin:home',
          active: fileView.type === 'home' || fileView.type === 'user-path' && fileOwnerId === principal.id && fileView.parts.length === 0,
          dropTarget: { locationId: null, parentId: null, name: t('files.home'), kind: 'folder' } },
        { href: recentHref, label: t('files.recent'), icon: Clock3, sortId: 'builtin:recent', active: isRecent,
          dropTarget: { locationId: null, parentId: null, name: t('files.recent'), kind: 'recent' } },
        { href: trashHref, label: t('files.trash'), icon: Trash2, sortId: 'builtin:trash', active: isTrash,
          dropTarget: { kind: 'trash' } },
        { href: filesPath + '/media?type=image', label: t('files.galleryShortcut'), icon: Image, sortId: 'builtin:gallery', active: isGallery || Boolean(personalGalleryPath) },
        ...standardShortcuts.flatMap(([name, icon]) => {
          const folder = homeFolders.find(item => item.name === name && !pinnedIds.has(item.id))
          return folder ? [managedFolderEntry(folder, icon)] : []
        }),
      ]
    : isSettings
    ? settingsEntries.map(entry => ({
        ...entry,
        label: t(`navigation.${entry.id}`),
        active: entry.id === settingsSection && (!entryId || entryId === settingsSection) && !sdkPath,
      }))
    : modulePath
      ? menuEntries(pluginMenus.filter(entry => entry.parentHref === modulePath))
        .map(entry => ({ ...entry, active: entry.href === '#' + sdkPath || isDeviceRoot && entry.href === deviceOverviewHref }))
      : []
  const settingsPanelEntries = []
  if (isSettings && canManagePlugins) {
    settingsPanelEntries.push({
      href: '#settings/plugins',
      label: t('navigation.pluginManagement'),
      icon: Puzzle,
      active: isPluginManager,
    })
  }
  if (isSettings && canManageIdentity) {
    settingsPanelEntries.push({
      href: `#${identityAdmin}`,
      label: t('navigation.identityManagement'),
      icon: ShieldCheck,
      active: isIdentityAdmin,
    })
  }
  if (isSettings && panels.length > 0) {
    settingsPanelEntries.push({
      href: '#settings/integrations',
      label: t('navigation.plugins'),
      icon: Puzzle,
      active: entryId === 'integrations',
    })
  }
  const extraEntries = fileView && canReadFiles ? [...locations.map(item => ({
    href: item.root ? hostFolderPath(item.root) : hostLocationHref(item.id), label: item.label, icon: HardDrive, sortId: `host:${item.id}`,
    active: item.id === fileView.locationId || item.id === location?.id,
    dropTarget: { locationId: item.id, parentId: null, name: item.label, kind: 'folder' },
  })), ...remoteLocations.map(item => ({ href: remoteLocationHref(item.id), label: item.label, icon: locationIcon(item.type), sortId: `remote:${item.type}:${item.id}`,
    ...sidebarLocationPresentation(item), id: item.id, type: item.type, principalId: principal.id, editable: item.editable === true, remote: true,
    currentRemoteView: item.id === fileView.remoteId ? fileView.type : null,
    refreshable: item.id === fileView.remoteId && ['remote', 'remote-tasks', 'remote-details'].includes(fileView.type),
    active: item.id === fileView.remoteId }))] : settingsPanelEntries
  const hasList = docs.active || entries.length > 0 || extraEntries.length > 0
  const listOpen = hasList && open
  const listControl = useRef(null)
  const historyBackControl = useRef(null)
  const historyForwardControl = useRef(null)
  const pendingHistory = useRef(null)
  const restoreListFocus = useRef(false)
  const previousListOpen = useRef(listOpen)
  useLayoutEffect(() => {
    const changed = previousListOpen.current !== listOpen
    previousListOpen.current = listOpen
    if (!restoreListFocus.current && !(compact && changed)) return
    restoreListFocus.current = false
    listControl.current?.focus()
  }, [listOpen, compact])

  let heading = isSettings ? settings : { label: t('status.unavailable'), icon: Puzzle }
  if (docs.active) {
    heading = docsEntry
  } else if (isInbox) {
    heading = { label: inboxEntry.label, icon: Mail }
  } else if (isComposingAnnouncement) {
    heading = { label: t('inbox.announce'), icon: Megaphone }
  } else if (showOverview) {
    heading = { ...overview, label: t('titles.overview') }
  } else if (sdkPath) {
    const resolved = platform.registry.resolve(sdkPath, mayAccess)
    if (resolved.status === 'ready') {
      heading = {
        label: resolved.route.title ?? activeMenu?.label ?? heading.label,
        icon: resolved.route.icon ?? activeMenu?.icon ?? heading.icon,
      }
    }
  } else if (isPluginManager) {
    heading = { label: t('navigation.pluginManagement'), icon: Puzzle }
  } else if (isSettings) {
    if (entryId === 'integrations') {
      heading = { label: t('navigation.plugins'), icon: Puzzle }
    } else {
      heading = { label: t(`navigation.${settingsSection}`), icon: settingsEntries.find(entry => entry.id === settingsSection).icon }
    }
  }
  const pluginList = !fileView && !isSettings && hasList && Boolean(modulePath)
  const parentMenu = pluginList ? pluginMenus.find(entry => entry.href === modulePath && !entry.parentHref) : undefined
  const useWorkspaceHeading = docs.active || Boolean(locationEditorId || backupFolderId) || isSettings || isRecent || isTrash || isRemoteTasks || isRemoteDetails || fileView?.type === 'media' || fileView?.type === 'remote' || Boolean(deviceMenu) || pluginList
  const filesMenu = fileView && pluginMenus.find(entry => entry.href === filesPath && !entry.parentHref)
  const sectionHeading = isSettings ? settings : filesMenu ?? deviceMenu ?? parentMenu ?? heading
  const deviceOverview = isDeviceRoot && entries.find(entry => entry.href === deviceOverviewHref)
  const workspaceHeading = locationEditorId === 'new' ? { label: t('location.create'), icon: Cloud }
    : isRecent && canReadFiles ? { label: t('files.recent'), icon: Clock3 }
    : isTrash && canReadFiles ? { label: t('files.trash'), icon: Trash2 }
      : (fileView?.type === 'remote' || isRemoteTasks || isRemoteDetails) && remoteLocation ? (() => {
        const presentation = sidebarLocationPresentation(remoteLocation)
        return { label: presentation.displayLabel, title: presentation.tooltip, ariaLabel: presentation.tooltip,
          ariaDescribedBy: rootDriveKey ? rootStatusId : undefined, icon: remoteRootIcon }
      })() : deviceOverview || heading
  const localTrail = workspaceTrail?.route === navigation.hash ? workspaceTrail.items : []
  const showPersonalLogout = isPersonal && routePath === personalPage && localTrail.length === 0
  const pageBack = localTrail.length ? workspaceTrail?.back : null
  const explicitRoot = localTrail.length ? workspaceTrail?.root : null
  const rootTarget = explicitRoot ?? pageBack
  const rootProps = target => target ? { ...(target.href && { href: target.href }),
    ...(target.onActivate && { onActivate: target.onActivate }), disabled: target.disabled } : {}
  const settingsTrail = isIdentityAdmin ? [{ label: workspaceHeading.label,
      ...(explicitRoot ? rootProps(explicitRoot) : { onActivate: localTrail.length ? () => setIdentityRootRevision(value => value + 1) : undefined }) }, ...localTrail]
    : isPluginManager && pluginId ? [{ label: workspaceHeading.label, href: '#settings/plugins' },
      ...(localTrail.length ? localTrail : [{ label: pluginId }])]
    : [{ label: workspaceHeading.label, ...rootProps(explicitRoot) }, ...localTrail]
  const hostLocation = !locationEditorId && !backupFolderId && fileView?.type === 'location' && location
  const pageTrail = docs.active ? [
    ...(!listOpen || !docs.selected.service && !docs.query ? [{ label: docsEntry.label, href: readerHref(docsEntry.href, docs.audience) }] : []),
    ...(docs.selected.service ? [{ label: docs.selected.service.title, href: readerHref('/app' + serviceLinks(docs.selected.service.id).html, docs.audience) }] : []),
    ...(docs.selected.page ? [{ label: docs.selected.page.title }] : docs.query ? [{ label: docs.labels.results }] : []),
  ] : locationEditorId === 'new' ? [{ label: workspaceHeading.label }] :
    [{ label: workspaceHeading.label, title: workspaceHeading.title, ariaLabel: workspaceHeading.ariaLabel,
      ariaDescribedBy: workspaceHeading.ariaDescribedBy, ...rootProps(rootTarget) }, ...localTrail]

  function navigateFileFolder(trail) {
    const galleryRoot = !location && fileOwnerId === principal.id && trail.length === 1 && trail[0].id === personalGalleryFolder?.id
    const path = galleryRoot ? filesPath + '/media' : location?.root ? hostFolderPath(location.root, trail) : userFolderPath(fileOwnerId, trail)
    const params = new URLSearchParams(navigation.search)
    params.delete('q')
    if (galleryRoot) params.set('type', 'image')
    navigation.navigate(path + (params.size ? '?' + params : ''))
  }

  function navigateRemoteFolder(trail) {
    const params = new URLSearchParams(navigation.search)
    params.delete('q')
    navigation.navigate(remoteFolderPath(fileView.remoteId, trail) + (params.size ? '?' + params : ''))
  }

  function safeRemoteReturn(sourceId, value, allowDetails = false) {
    try {
      const target = new URL(value, window.location.origin)
      const view = resolveFileView(target.pathname)
      if (target.origin !== window.location.origin || view?.remoteId !== sourceId) return null
      if (allowDetails && view.type === 'remote-details') {
        const returnTo = safeRemoteReturn(sourceId, target.searchParams.get('return-to'))
        return target.pathname + (returnTo ? '?' + new URLSearchParams({ 'return-to': returnTo }) : '')
      }
      if (view.type !== 'remote') return null
      for (const key of [...target.searchParams.keys()]) {
        if (!['view', 'sort', 'order', 'size', 'hidden', 'q'].includes(key)) target.searchParams.delete(key)
      }
      return target.pathname + target.search
    } catch { return null }
  }

  function openRemoteDetails(sourceId) {
    const returnTo = safeRemoteReturn(sourceId, navigation.pathname + navigation.search) ?? remoteLocationHref(sourceId).slice(1)
    closeOnMobile()
    navigation.navigate(remoteDetailsPath(sourceId) + '?' + new URLSearchParams({ 'return-to': returnTo }))
  }

  function closeRemoteDetails() {
    const returnTo = safeRemoteReturn(fileView.remoteId, new URLSearchParams(navigation.search).get('return-to'))
    navigation.navigate(returnTo ?? remoteLocationHref(fileView.remoteId))
  }

  function openRemoteTasks(sourceId) {
    const returnTo = safeRemoteReturn(sourceId, navigation.pathname + navigation.search, true) ?? remoteLocationHref(sourceId).slice(1)
    closeOnMobile()
    navigation.navigate(remoteTasksPath(sourceId) + '?' + new URLSearchParams({ 'return-to': returnTo }))
  }

  function closeRemoteTasks() {
    const fallback = remoteLocationHref(fileView.remoteId)
    const returnTo = safeRemoteReturn(fileView.remoteId, new URLSearchParams(navigation.search).get('return-to'), true)
    navigation.navigate(returnTo ?? fallback)
  }

  function toggleList() {
    pendingHistory.current = null
    restoreListFocus.current = true
    toggle()
  }

  const listToggle = hasList && (
    <ToolbarButton
      label={t(listOpen ? 'navigation.collapseList' : 'navigation.expandList')}
      icon={listOpen ? PanelLeftClose : PanelLeftOpen}
      expanded={listOpen}
      controls={listId}
      onClick={toggleList}
      buttonRef={listControl}
    />
  )
  const historyInList = standalone && listOpen
  const routeLocation = workspaceLocation.key

  function goHistory(direction, event) {
    pendingHistory.current = { direction, from: routeLocation, fromMobileList: compact && listOpen,
      focused: event.currentTarget === document.activeElement }
    if (direction === 'back') navigation.back()
    else navigation.forward()
  }

  useLayoutEffect(() => {
    const pending = pendingHistory.current
    if (!pending || pending.from === routeLocation) return
    if (pending.fromMobileList && compact && open) {
      closeOnMobile()
      return
    }
    pendingHistory.current = null
    if (!pending.focused) return
    const desired = pending.direction === 'back' ? historyBackControl.current : historyForwardControl.current
    const alternative = pending.direction === 'back' ? historyForwardControl.current : historyBackControl.current
    const target = [desired, alternative, listControl.current].find(element => element?.isConnected && !element.disabled)
    target?.focus()
  }, [routeLocation, compact, open, listOpen, navigation.canGoBack, navigation.canGoForward, Boolean(pageBack)])

  const pwaHistory = standalone && <>
    {!pageBack && !isComposingAnnouncement && <ToolbarButton label={t('navigation.back')} icon={ArrowLeft}
      disabled={!navigation.canGoBack} buttonRef={historyBackControl} onClick={event => goHistory('back', event)} />}
    <ToolbarButton label={t('navigation.forward')} icon={ArrowRight} disabled={!navigation.canGoForward}
      buttonRef={historyForwardControl} onClick={event => goHistory('forward', event)} />
  </>
  const statusPhase = online ? status.phase : 'offline'

  function follow(event) {
    pendingHistory.current = null
    navigation.follow(event)
    if (event.defaultPrevented) closeOnMobile()
  }

  function returnToInbox() {
    if (workspaceLegacyHash(window.location.pathname) !== composeAnnouncementHref) return
    if (navigation.canGoBack) navigation.back()
    else navigation.replace(inboxHref)
  }

  async function signOut() {
    if (signingOut) return
    setSigningOut(true)
    setLogoutFailed(false)
    try {
      await platform.session.logout()
    } catch {
      setLogoutFailed(true)
    } finally {
      setSigningOut(false)
    }
  }

  function editLocation(entry) {
    const url = new URL(window.location.href)
    url.searchParams.set('location-editor', entry?.id ?? 'new')
    closeOnMobile(); navigation.navigate(url.pathname + url.search + url.hash)
  }
  function closeLocationEditor() {
    const url = new URL(window.location.href)
    url.searchParams.delete('location-editor')
    navigation.navigate(url.pathname + url.search + url.hash)
  }
  function openBackupEditor(folder) {
    const url = new URL(window.location.href)
    url.searchParams.set('backup-folder', folder.id); setBackupTarget(folder)
    closeOnMobile(); navigation.navigate(url.pathname + url.search + url.hash)
  }
  function openGalleryBackupEditor(folder) {
    if (!personalGalleryFolder) return
    const params = new URLSearchParams(navigation.search)
    params.delete('type'); params.delete('photo-source'); params.delete('photo-virtual')
    params.set('backup-folder', folder.id); setBackupTarget(folder)
    closeOnMobile(); navigation.navigate(userFolderPath(principal.id, [personalGalleryFolder]) + '?' + params)
  }
  function closeBackupEditor() {
    const url = new URL(window.location.href)
    url.searchParams.delete('backup-folder'); setBackupTarget(null)
    navigation.navigate(url.pathname + url.search + url.hash)
  }

  return (
    <div
      className="app-shell"
      data-list-open={listOpen}
      data-inbox-unread={hasUnread || undefined}
      style={{ '--list-width': `${width}px` }}
    >
      <ActivityBar
        destinations={destinations}
        navigationPreferences={accountAppearance.appearance}
        navigationReady={accountAppearance.ready}
        onNavigationChange={accountAppearance.update}
        activeHref={activeHref}
        settings={settings}
        footerEntries={[inboxEntry, docsEntry, ...footerEntries]}
        compact={compact}
        brandIcon={brandIcon}
        onNavigate={follow}
        navigate={navigation.navigate}
      />
      {hasList && (
        <WorkspaceList
          heading={sectionHeading}
          secondaryHeading={useWorkspaceHeading && !(compact && listOpen)}
          collapseControl={listOpen ? listToggle : null}
          historyControls={historyInList ? pwaHistory : null}
          entries={entries}
          pinnedEntries={pinnedEntries}
          pinnedLabel={t('files.pinned')}
          fileOrder={fileView && canReadFiles ? accountAppearance.appearance : null}
          fileOrderReady={accountAppearance.ready}
          onFileOrderChange={(key, value) => accountAppearance.update({ [key]: value })}
          pinnedKnownIds={[...new Set(pinnedFolders.map(path => `folder:${path.at(-1).id}`))]}
          onPinnedOrderMove={accountAppearance.movePinned}
          fileDropBridge={fileDropBridge}
          onRecentDrop={rejectRecentDrop}
          onAddLocation={canManageLocations && !locationEditorId && !backupFolderId ? () => editLocation(null) : undefined}
          onEditLocation={canManageLocations && !locationEditorId && !backupFolderId ? editLocation : undefined}
          onRemoveLocation={canManageLocations && !locationEditorId && !backupFolderId ? entry => setWebDavRemove(entry) : undefined}
          onDetailsLocation={canReadFiles && remoteState.phase === 'ready' && !locationEditorId && !backupFolderId ? entry => openRemoteDetails(entry.id) : undefined}
          onSyncLocation={canReadFiles && remoteState.phase === 'ready' && !locationEditorId && !backupFolderId ? entry => openRemoteTasks(entry.id) : undefined}
          onRefreshLocation={canReadFiles && remoteState.phase === 'ready' && !locationEditorId && !backupFolderId ? entry => {
            refreshRemote(); refreshSource(entry.id); closeOnMobile()
          } : undefined}
          groupLabel={fileView ? t('files.quickAccess') : isSettings ? t('navigation.preferences') : undefined}
          groupIcon={isSettings ? SlidersHorizontal : undefined}
          extraEntries={extraEntries}
          extraLabel={t(fileView ? 'files.locations' : 'navigation.management')}
          extraIcon={isSettings ? ShieldCheck : undefined}
          open={listOpen}
          compact={compact}
          resizeProps={resizeProps}
          onNavigate={follow}
          onDismiss={toggleList}
          listSwipeProps={listSwipeProps}
        >{docs.active && <DocumentationDirectory docs={docs} navigation={navigation} onNavigate={follow} onChoose={closeOnMobile} />}</WorkspaceList>
      )}
      {locationNotice && <Notification>{locationNotice}</Notification>}
      {accountAppearance.failed && (accountAppearance.failed === 'file-order-save' || !isSettings || settingsSection !== 'appearance') && <Notification kind="error">
        {t(accountAppearance.failed === 'load' ? 'settings.appearanceLoadError' :
          accountAppearance.failed === 'file-order-save' ? 'files.sortSaveError' : 'settings.appearanceSaveError')}
      </Notification>}
      {webDavRemove && <WebDavRemove source={webDavRemove} onClose={() => setWebDavRemove(null)} onRemoved={id => {
        setWebDavRemove(null); refreshRemote(); announceSourceChange()
        setLocationNotice(t('webdav.removed'))
        if (fileView?.remoteId === id) navigation.navigate('#' + filesPath)
      }} />}
      <header className="app-header" inert={compact && listOpen || undefined} aria-hidden={compact && listOpen || undefined}>
        {rootDriveKey && <span id={rootStatusId} className="sr-only">{driveStatusLabel(t, rootStatus)}</span>}
        <div className="app-header-inner">
          {((standalone && !historyInList) || isComposingAnnouncement || (hasList && !listOpen)) && (
            <div className="app-toolbar app-history">
              {isComposingAnnouncement && (
                <ToolbarButton label={t('navigation.back')} icon={ArrowLeft}
                  onClick={returnToInbox} />
              )}
              {!historyInList && pwaHistory}
              {!listOpen && listToggle}
            </div>
          )}
          {isSettings ? <WorkspaceBreadcrumbs label={t('navigation.breadcrumb')} root={settings} items={settingsTrail}
              icon={workspaceHeading.icon} hideRoot onNavigate={follow} back={pageBack} />
            : (!listOpen || useWorkspaceHeading) && (hostLocation || hasFileToolbar
              ? <h1 className="sr-only">{location?.label ?? workspaceHeading.ariaLabel ?? workspaceHeading.label}</h1>
              : <WorkspaceBreadcrumbs label={t('navigation.breadcrumb')} root={workspaceHeading} items={pageTrail}
                  icon={workspaceHeading.icon} hideRoot onNavigate={follow} back={pageBack}
                  rootIconWithBack={Boolean(remoteLocation && (fileView?.type === 'remote' || isRemoteTasks || isRemoteDetails))} />)}
          {showOverview && <div className="status-indicator" data-phase={statusPhase} role="status" aria-label={t('status.platform')}>
            <span className="status-dot" aria-hidden="true" />{t(`status.${statusPhase}`)}
          </div>}
          {sessionUnavailable && <div className="status-indicator" data-phase="error" role="status">
            <span className="status-dot" aria-hidden="true" />{t('status.error')}
          </div>}
          {hasWorkspaceToolbar && <div className="app-header-file-tools"
            data-toolbar={hasFileToolbar ? 'files' : sdkPath === '/app/plugins/private-vault' ? 'vault' : 'page'} ref={setFileToolbarSlot} />}
          <div className="app-toolbar app-actions">
              {docs.active && <DocumentationTools docs={docs} />}
              {isInbox && (
                <>
                  {inbox.state.value?.canManage && <ToolbarButton label={t('inbox.announce')} icon={Megaphone}
                    onClick={() => navigation.navigate(composeAnnouncementHref)} />}
                  <ToolbarButton label={t('inbox.settings')} icon={Settings2}
                    onClick={() => { closeOnMobile(); navigation.navigate('#settings/notifications') }} />
                </>
              )}
              {showOverview && canManageDashboard && <div className="dashboard-toolbar-slot" ref={setDashboardToolbarSlot} />}
              {showOverview && canManageDashboard && <ToolbarButton label={t(editingDashboard ? 'dashboard.done' : 'dashboard.edit')}
                icon={editingDashboard ? Check : SlidersHorizontal} aria-pressed={editingDashboard}
                onClick={() => setEditingDashboard(value => !value)} />}
              {canPrompt && <ToolbarButton label={t('app.install')} icon={Download} onClick={() => installation.install()} />}
              {showPersonalLogout && <ToolbarButton className="cordiss-personal-logout" label={t('navigation.logout')}
                icon={LogOut} disabled={signingOut} onClick={signOut} />}
              {hasWorkspaceToolbar && <div className="app-header-global-tools" ref={setGlobalToolbarSlot} />}
          </div>
          {hasWorkspaceToolbar && <div className="app-header-search-trigger" ref={setSearchTriggerSlot} />}
        </div>
        <div className="app-header-search-slot" ref={setSearchToolbarSlot} />
        <div className="app-header-progress-slot" ref={setPageProgressSlot} />
      </header>
      {recentDropRejected && <Notification>{t('files.recentDropUnavailable')}</Notification>}
      <WorkspaceFileUploads bridge={fileDropBridge} principal={principal} onUpdated={refreshHome} />
      <WorkspaceNavigationContext.Provider value={{ ...navigation, cancelPendingHistory: () => { pendingHistory.current = null } }}>
      <WorkspaceBreadcrumbContext.Provider value={registerWorkspaceTrail}>
      <WorkspaceToolbar.Provider value={{ main: fileToolbarSlot, end: globalToolbarSlot, progress: pageProgressSlot,
        search: { target: searchToolbarSlot, trigger: searchTriggerSlot, active: activeToolbarSearch, setActive: setActiveToolbarSearch } }}>
      <main className="app-main" aria-label={isSettings ? settingsTrail.at(-1).label : pageTrail.at(-1).label}
        inert={compact && listOpen || undefined} aria-hidden={compact && listOpen || undefined}
        key={isTasks ? tasksPath : isPersonal ? personalPage : navigation.hash || '#overview'} {...(hasList ? swipeProps : undefined)}>
        {showPersonalLogout && logoutFailed && <p className="dashboard-empty" role="alert">{t('status.unavailable')}</p>}
        {locationEditorId ? (
          canManageLocations && (locationEditorId === 'new' || locationEditorSource) ?
            <WebDavEditor key={locationEditorId} source={locationEditorSource} onClose={closeLocationEditor}
              backLabel={isRemoteDetails ? t('location.detail') : undefined} onSaved={source => {
              refreshRemote(); announceSourceChange()
              setLocationNotice(t('webdav.saved')); closeOnMobile()
              if (isRemoteDetails && source.id === fileView.remoteId) closeLocationEditor()
              else navigation.navigate(remoteLocationHref(source.id))
            }} /> : <p className="dashboard-empty" role="status">{t(remoteState.phase === 'loading' ? 'status.loading' : 'status.unavailable')}</p>
        ) : backupFolderId ? (
          canScheduleBackup ? <CloudBackupEditor key={backupFolderId} principal={principal} folderId={backupFolderId}
            parentId={folderTrail?.at(-1)?.id ?? null} parentReady={Boolean(folderTrail)} initialFolder={backupTarget}
            sources={remoteLocations.filter(source => source.type !== 'sftp')} onClose={closeBackupEditor} /> : <p className="dashboard-empty" role="status">{t('status.unavailable')}</p>
        ) : isRemoteDetails ? (
          canReadFiles && remoteState.phase === 'ready' && remoteLocation ?
            <CloudLocationDetail key={`${principal.id}:${remoteLocation.id}`} source={remoteLocation}
              canConfigure={canManageLocations && remoteLocation.editable === true} onConfigure={() => editLocation(remoteLocation)}
              onSyncTasks={remoteLocation.type === 'sftp' ? undefined : () => openRemoteTasks(remoteLocation.id)} onClose={closeRemoteDetails} /> :
            <p className="dashboard-empty" role="status">{t(remoteState.phase === 'loading' && canReadFiles ? 'status.loading' : 'status.unavailable')}</p>
        ) : isRemoteTasks ? (
          canReadFiles && remoteState.phase === 'ready' && remoteLocation ?
            <CloudLocationTasks key={`${principal.id}:${remoteLocation.id}`} source={remoteLocation} principal={principal} onClose={closeRemoteTasks} /> :
            <p className="dashboard-empty" role="status">{t(remoteState.phase === 'loading' && canReadFiles ? 'status.loading' : 'status.unavailable')}</p>
        ) : docs.active ? (
          <DocumentationReader docs={docs} navigation={navigation} onNavigate={follow} />
        ) : inboxPage ? (
          <InboxPage page={inboxPage} inbox={inbox} onPublished={returnToInbox} />
        ) : (isIdentityAdmin && !canManageIdentity) || (isPluginManager && !canManagePlugins) ? (
          <p className="dashboard-empty" role="status">{t('status.unavailable')}</p>
        ) : fileView?.type === 'invalid' ? (
          <p className="dashboard-empty" role="status">{t('status.unavailable')}</p>
        ) : (fileView?.type === 'location' || fileView?.type === 'host-path') && !location ? (
          <p className="dashboard-empty" role="status">{t(locationState.phase === 'loading' && canReadFiles ? 'status.loading' : 'status.unavailable')}</p>
        ) : (fileView?.type === 'folder' || fileView?.type === 'user-path' || fileView?.type === 'host-path' || isRecentFile) && !folderTrail ? (
          <p className="dashboard-empty" role="status">{t(folderLoading && canReadFiles ? 'status.loading' : 'status.unavailable')}</p>
        ) : sdkPath ? (
          <WorkspaceToolbar.Provider value={hasWorkspaceToolbar ? { main: fileToolbarSlot, end: globalToolbarSlot, progress: pageProgressSlot,
            search: { target: searchToolbarSlot, trigger: searchTriggerSlot, active: activeToolbarSearch, setActive: setActiveToolbarSearch } } : null}>
          <FileWorkspace.Provider value={hasFileToolbar || fileView?.type === 'remote' ? {
            specialType: isRecent ? 'recent' : isTrash ? 'trash' : undefined,
            recentRecords: isRecent ? recentVisits : undefined,
            remoteSourceId: fileView?.remoteId,
            remoteRootIcon,
            remoteRootSourceId: remoteLocation?.id,
            remoteRootSourceType: remoteLocation?.type,
            remoteRootDescriptionId: rootDriveKey ? rootStatusId : undefined,
            remoteTrail: fileView?.type === 'remote' ? fileView.parts : undefined,
            onRemoteFolderNavigate: fileView?.type === 'remote' ? navigateRemoteFolder : undefined,
            onRemoteSyncTasks: fileView?.type === 'remote' ? openRemoteTasks : undefined,
            onRemoteLocationDetail: fileView?.type === 'remote' ? openRemoteDetails : undefined,
            location, ownerId: fileOwnerId, compact, clipboard: fileOwnerId === principal.id ? fileClipboard : undefined, initialTrail: folderTrail ?? undefined,
            onFolderNavigate: location && !location.root ? undefined : navigateFileFolder,
            onReturnHome: folderTrail ? () => navigation.navigate('#' + filesPath) : undefined,
            onHomeChanged: fileOwnerId === principal.id ? refreshHome : undefined,
            onVisitFolder: location || fileOwnerId !== principal.id ? undefined : visitFolder,
            onVisitFile: location || fileOwnerId !== principal.id ? undefined : visitFile,
            initialPreviewId: previewId,
            showHiddenFiles, setShowHiddenFiles,
            pinnedIds, onTogglePinned: location || fileOwnerId !== principal.id ? undefined : togglePinned,
            onScheduleBackup: canScheduleBackup ? openBackupEditor : undefined,
            onGalleryScheduleBackup: canScheduleBackup ? openGalleryBackupEditor : undefined,
            fileDropBridge: fileOwnerId === principal.id ? fileDropBridge : undefined,
          } : null}>
            <TaskWorkspace.Provider value={isTasks ? { taskId: taskId ?? null,
              onTaskChange: id => navigation.navigate('#' + tasksPath + (id ? '/' + id : '')) } : null}>
              <PluginRouteOutlet
                key={isIdentityAdmin ? identityRootRevision : undefined}
                registry={platform.registry}
                path={sdkPath}
                mayAccess={mayAccess}
                fallback={() => <p className="dashboard-empty" role="status">{t('status.unavailable')}</p>}
              />
            </TaskWorkspace.Provider>
          </FileWorkspace.Provider>
          </WorkspaceToolbar.Provider>
        ) : isPluginManager ? (
          <PluginManagementPage syncPlugins={platform.syncPlugins} pluginId={pluginId} onNavigate={follow} />
        ) : isSettings ? (
          entryId === 'integrations' && panels.length > 0
            ? <PluginPanels registry={platform.registry} container="host:settings" mayAccess={mayAccess} />
            : <SettingsPage section={settingsSection} canManageServices={canManagePlugins}
                canManageNotices={mayAccess('identity:subjects:manage')}
                canManageAlerts={mayAccess('identity:subjects:manage') && mayAccess('plugins:develop')}
                accountAppearance={accountAppearance.failed === 'file-order-save' ? { ...accountAppearance, failed: null } : accountAppearance}
                destinations={destinations} {...preferences} />
        ) : (
          <OverviewPage owner={principal.id} editing={editingDashboard} onEditingChange={setEditingDashboard} canManage={canManageDashboard} panels={dashboardPanels} onNavigate={follow} toolbarTarget={dashboardToolbarSlot}
            canMonitorServices={mayAccess('device:read')} taskOwner={mayAccess('tasks:access') &&
            (mayAccess('tasks:read') || mayAccess(`tasks:read:user:${principal.id}`)) ? principal.id : undefined} />
        )}
      </main>
      </WorkspaceToolbar.Provider>
      </WorkspaceBreadcrumbContext.Provider>
      </WorkspaceNavigationContext.Provider>
    </div>
  )
}

function menuEntries(menus) {
  const destinations = new Map()
  for (const menu of menus) {
    const href = '#' + menu.href
    if (!destinations.has(href)) {
      destinations.set(href, { id: menu.id, href, label: menu.label, icon: menu.icon ?? Puzzle, pinnable: true,
        ...(menu.group && { group: menu.group }) })
    }
  }
  return [...destinations.values()]
}

