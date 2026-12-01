import React, { useContext, useMemo, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity, Archive, ArrowDown, ArrowDownUp, ArrowLeft, ArrowRight, ArrowUp, ArrowUpRight, Ban, Box, ChevronRight, ChevronUp, ClipboardPaste, Clock3, Cloud, CloudOff, Copy, Database, Download, Ellipsis,
  ExternalLink, Eye, EyeOff, FileImage, Fingerprint, FolderDown, FolderInput, FolderOpen, FolderPlus, HardDrive, Hash, House, Info, KeyRound, Layers,
  Film, Image, LayoutGrid, Link2, List, ListChecks, ListTodo, ListX, Lock, LogOut, Monitor, Music2, Network, Pencil, Pin, PinOff, Plus, RefreshCw, RotateCcw, Scaling,
  Scissors, Search, ShieldCheck, Tag, Trash2, Unlink2, Upload, UserRound, UsersRound, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { createBrowserRegistry } from '@cordiss/plugin-sdk/host/browser'
import { createBrowserPluginLoader, fetchLocalPlugins, preloadBrowserPlugin } from '@cordiss/plugin-sdk/host/loader'
import { connectBrowserPluginHmr } from '@cordiss/plugin-sdk/host/dev-browser'
import { useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import * as device from '@personal-platform/device-plugin/browser'
import * as identity from '@personal-platform/identity-plugin/browser'
import * as vault from '@personal-platform/private-vault/browser'
import { createVaultClient } from '@personal-platform/private-vault/client'
import { createMediaPage, createMediaPreview, mediaMessages } from '../../plugins/media/browser.jsx'
import { mediaFormat } from '../../plugins/media/formats.js'
import { createBackupsPage, backupsMessages } from '../../plugins/backups/browser.jsx'
import { createDownloadsPage, downloadsMessages } from '../../plugins/downloads/browser.jsx'
import { createExternalStoragePage, externalStorageMessages } from '../../plugins/external-storage/browser.jsx'
import { createFilePage, createTasksPage } from '@personal-platform/storage/browser'
import { browserMessages as storageMessages } from '@personal-platform/storage/browser-messages'
import { createFileCollection } from '@personal-platform/storage/file-collection'
import { createFileContextMenu } from '@personal-platform/storage/file-context-menu'
import { getFileIcon } from '@personal-platform/storage/file-icons'
import { createFileClipboard, createFileInteractions } from '@personal-platform/storage/file-interactions'
import '@personal-platform/identity-plugin/identity.css'
import * as shared from './shared-ui.jsx'
import DevicePage from './components/DevicePage.jsx'
import RecentFiles from './components/RecentFiles.jsx'
import FileTrash from './components/FileTrash.jsx'
import { useWorkspaceBreadcrumbs } from './components/WorkspaceBreadcrumbs.jsx'
import { localeStore, useLocale, useTranslation } from './i18n.js'
import { createSessionStore, invokeAction, requestPlugin } from './platform-client.js'
import { useRevalidatedResource } from './use-revalidated-resource.js'
import { FileWorkspace, remoteFolderPath } from './file-workspace.js'
import { TaskWorkspace } from './task-workspace.js'
import { WorkspaceToolbar, workspaceToolbarTarget } from './workspace-toolbar.js'
import { useWorkspaceRouteNavigation } from './use-workspace-navigation.js'
import { fileIcons } from './file-icons.js'

const ui = { ...shared, Feedback: shared.StatusMessage }
const fileActionsScope = 'files.actions'
const hostScopes = [
  { id: 'settings.integrations', path: '/settings/integrations' },
  { id: 'dashboard.widgets', path: '/dashboard/widgets' },
  { id: fileActionsScope, path: '/files/actions', panelsOnly: true },
]
const fileActionsPermission = 'storage:access'
const vaultTransferPermissions = [fileActionsPermission, 'storage:read', 'storage:delete', 'private-vault:use',
  'storage:read:plugin:private-vault', 'storage:write:plugin:private-vault']
const vaultFileUI = {
  FileCollection: createFileCollection(React, ui.ResourceTable),
  ...createFileContextMenu(React, ui),
  useFileInteractions: createFileInteractions(React),
  createFileClipboard,
  getFileIcon,
  icons: { ...fileIcons, Clock3, LayoutGrid, List, Download, Trash2, Info, Upload, FolderOpen, Search,
    ChevronRight, ClipboardPaste, FolderPlus, Scissors, X },
}

export function sessionMayAccess(principal, permission) {
  return principal?.credential?.kind === 'session' && principal.permissions?.includes(permission) === true
}

export function hostManagementLabels(t, configured = {}) {
  return {
    loading: t('status.loading'),
    unavailable: t('status.unavailable'),
    taskUnavailable: t('status.unavailable'),
    empty: t('management.empty'),
    actions: t('management.actions'),
    confirm: t('management.confirm'),
    cancel: t('management.cancel'),
    close: t('management.close'),
    taskStatuses: Object.fromEntries(
      ['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted']
        .map(status => [status, t(`task.${status}`)]),
    ),
    ...configured,
  }
}

export async function createPlatformBrowser(host, { authOutcome } = {}) {
  const session = createSessionStore()
  const controller = new AbortController()
  // Subscribe before starting the request, so a logout in another tab during
  // plugin initialization cannot leave a stale session snapshot.
  const unsubscribeStartupSession = session.subscribe(() => {})
  void session.me({ signal: controller.signal }).catch(() => {})
  const externalPlugins = fetchLocalPlugins(undefined, { signal: controller.signal }).catch(() => [])
  const admitted = new Map()
  admitted.set('private-vault', [fileActionsScope])
  let registry
  try { registry = await createBrowserRegistry({
    localeStore,
    hostScopes,
    authorizeHostScope: (scope, id) => admitted.get(id)?.includes(scope) === true,
    hostContainers: [
      { id: 'settings', scope: 'settings.integrations' }, { id: 'dashboard', scope: 'dashboard.widgets' },
      ...['file-actions', 'path-actions'].map(id => ({
        id, scope: fileActionsScope, presentation: 'menu', permissions: [fileActionsPermission],
      })),
    ],
  }) } catch (error) { controller.abort(); unsubscribeStartupSession(); throw error }
  const loader = createBrowserPluginLoader({ registry })
  const mountedExternal = new Map()
  let pendingPluginChange = Promise.resolve()
  function queuePluginChange(work) {
    const operation = pendingPluginChange.catch(() => {}).then(work)
    pendingPluginChange = operation
    return operation
  }
  const trackedLoader = {
    mount(plugin, config) {
      return queuePluginChange(async () => {
        const id = plugin.manifest.id
        if (id === 'private-vault') throw new Error('The private-vault plugin is built in')
        if (mountedExternal.get(id)?.revision === plugin.revision) return
        admitted.set(id, plugin.grants?.scopes ?? [])
        try {
          await loader.mount(plugin, config)
          mountedExternal.set(id, plugin)
        } catch (error) {
          const previous = mountedExternal.get(id)
          if (previous) admitted.set(id, previous.grants?.scopes ?? [])
          else admitted.delete(id)
          throw error
        }
      })
    },
    unmount(id) {
      return queuePluginChange(async () => {
        if (id === 'private-vault') return
        try { await loader.unmount(id) } finally {
          mountedExternal.delete(id)
          admitted.delete(id)
        }
      })
    },
  }
  const cleanup = []
  let SignIn
  let PublicProfilePage
  let SharedFilePage

  function useSession() {
    return useSyncExternalStore(session.subscribe, session.getSnapshot)
  }
  function useFileMenuContributions() {
    const { principal } = useSession()
    const revision = useSyncExternalStore(registry.subscribe, registry.getSnapshot)
    const locale = useLocale()
    return useMemo(() => {
      const mayAccess = permission => sessionMayAccess(principal, permission)
      const actions = id => registry.panels(`host:${id}`, mayAccess).map(({ id, label, icon, component, menuGroup }) => ({
        id, label, icon, component, ...(menuGroup && { menuGroup }),
      }))
      return { entry: actions('file-actions'), path: actions('path-actions') }
    }, [principal, revision, locale])
  }

  const MediaPreview = createMediaPreview(React, useSession)

  function AccountAvatar(props) {
    const { principal, profile } = useSession()
    const name = profile?.displayName || principal?.username
    if (profile?.avatar) return <img className="activity-account-avatar" src={profile.avatar} alt="" aria-hidden="true" />
    if (name) return <span className="activity-account-avatar" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>
    return <UserRound {...props} />
  }

  async function mountPage(id, { label, messages, labelKey, icon, permission, path = '', menu = true, create, subpages = [],
    routeScopes = [], contributionPermissions = [], defaultSubpage }) {
    const permissions = [...new Set([permission, ...subpages.map(page => page.permission), ...contributionPermissions].filter(Boolean))]
    const disposer = await registry.mount({
      id, version: '0.1.0', sdkVersion: '1.0.0', entries: { browser: 'browser.mjs' }, permissions, routeScopes,
    }, {
      name: id,
      messages,
      inject: ['platformBrowser', 'platformI18n'],
      apply(ctx) {
        const browser = ctx.platformBrowser
        const scope = ctx.platformI18n.scope()
        const translate = () => useBrowserI18n(scope)
        const translatedLabel = messages && labelKey ? { key: labelKey, fallback: label } : label
        const main = {
          id: 'main', path, title: translatedLabel, icon, component: create(translate, browser),
          permissions: permission ? [permission] : [],
        }
        if (subpages.length) browser.container(main)
        else browser.route(main)
        if (menu) browser.menu({ id: 'main', route: 'main', label: translatedLabel, icon })
        for (const subpage of subpages) {
          const title = { key: subpage.labelKey, fallback: subpage.label }
          browser.route({
            id: subpage.id, path: subpage.id, title, icon: subpage.icon,
            component: subpage.create(translate),
            permissions: subpage.permission ? [subpage.permission] : [],
          })
          browser.menu({ id: subpage.id, route: subpage.id, label: title, icon: subpage.icon, parent: 'main',
            ...(subpage.id === defaultSubpage && { isDefault: true }) })
        }
      },
    }, { permissions, scopes: routeScopes })
    cleanup.push(disposer)
  }

  function deviceRoute(view) {
    return useDeviceTranslation => {
      function DeviceView() {
        const { principal } = useSession()
        const translation = useDeviceTranslation()
        const { t } = useTranslation()
        const descriptor = useMemo(() => device.createDeviceManagement(translation), [translation.locale])
        return <DevicePage
          key={principal?.id}
          {...descriptor}
          view={view}
          locale={translation.locale}
          taskOwner={sessionMayAccess(principal, 'tasks:access') && sessionMayAccess(principal, 'tasks:read') ? principal.id : undefined}
          sections={descriptor.sections.filter(section => section.id !== 'docker' || sessionMayAccess(principal, 'docker:read'))}
          request={requestDeviceAction}
          watchTask={readTask}
          canManage={sessionMayAccess(principal, 'docker:manage')}
          ui={ui}
          labels={hostManagementLabels(t, descriptor.labels)}
          t={translation.t}
        />
      }
      return function DeviceRoute({ children }) {
        return children ?? <DeviceView />
      }
    }
  }

  try {
    await mountPage('identity', {
      label: '身份与权限', messages: identity.identityMessages, labelKey: 'moduleTitle', icon: UserRound,
      path: 'manage', menu: false,
      create: (useTranslation, pages) => {
        const views = identity.createIdentityViews({
          React, Button: shared.Button, shared: ui, session, invokeAction, useTranslation, authOutcome, useWorkspaceBreadcrumbs,
          useWorkspaceNavigation: useWorkspaceRouteNavigation,
          icons: { UserRound, UsersRound, KeyRound, Ellipsis, Plus, ArrowLeft, LogOut, ExternalLink, Fingerprint, ShieldCheck,
            Link2, Monitor, Pencil, Search, Trash2, Unlink2, Upload, Ban, Clock3, Copy, FileImage, RefreshCw, Tag, X },
        })
        SignIn = views.SignIn
        PublicProfilePage = views.PublicProfilePage
        pages.route({ id: 'personal', path: 'me', title: { key: 'personal', fallback: '我的' },
          icon: UserRound, component: views.PersonalPage })
        return views.IdentityPage
      },
    })
    cleanup.push(await host.mountPlugin('identity-entry', {
      inject: ['platformActivity'],
      messages: identity.identityMessages,
      apply(ctx) {
        ctx.platformActivity.registerFooterEntry({
          id: 'identity',
          label: { key: 'personal', fallback: '我的' },
          icon: AccountAvatar,
          href: '#/app/plugins/identity/me',
          onActivate: ({ navigate }) => navigate('#/app/plugins/identity/me'),
        })
      },
    }))

    await mountPage('device', {
      label: '设备与 Docker', messages: device.deviceMessages,
      labelKey: 'module.title', icon: HardDrive, permission: 'device:read',
      create: deviceRoute('overview'), defaultSubpage: 'overview',
      subpages: [
        { id: 'overview', label: '概览', labelKey: 'section.overview', icon: LayoutGrid, create: deviceRoute('overview') },
        { id: 'containers', label: '容器', labelKey: 'section.containers', icon: Box,
          permission: 'docker:read', create: deviceRoute('containers') },
        { id: 'images', label: '镜像', labelKey: 'section.images', icon: Layers,
          permission: 'docker:read', create: deviceRoute('images') },
        { id: 'volumes', label: '数据卷', labelKey: 'section.volumes', icon: Database,
          permission: 'docker:read', create: deviceRoute('volumes') },
        { id: 'networks', label: '网络', labelKey: 'section.networks', icon: Network,
          permission: 'docker:read', create: deviceRoute('networks') },
      ],
    })
    const vaultClient = createVaultClient({
      request: (input, { signal } = {}) => requestPlugin('private-vault', 'objects', { method: 'POST', input, signal }),
    })
    await mountPage('private-vault', {
      label: '私密空间', messages: vault.messages, labelKey: 'vault.title', icon: Lock, permission: 'private-vault:use',
      routeScopes: [fileActionsScope], contributionPermissions: vaultTransferPermissions,
      create: (useVaultTranslation, browser) => {
        vault.registerVaultFileActions(browser, {
          ui, icon: Lock, useTranslation: useVaultTranslation, permissions: vaultTransferPermissions,
          requestForPrincipal(principalId, plugin, path, options) {
            const { principal } = session.getSnapshot()
            if (principal?.id !== principalId || !vaultTransferPermissions.every(permission => sessionMayAccess(principal, permission))) {
              throw new Error('File action authorization changed')
            }
            return requestPlugin(plugin, path, options)
          },
        })
        return function VaultPage() {
          const { principal } = useSession()
          const slot = workspaceToolbarTarget(useContext(WorkspaceToolbar))
          if (!principal) return null
          const renderToolbar = slot ? toolbar => createPortal(toolbar, slot) : undefined
          return <vault.VaultPage key={principal.id} client={vaultClient} ui={ui} useTranslation={useVaultTranslation}
            fileUI={vaultFileUI} renderToolbar={renderToolbar} />
        }
      },
    })
    for (const [id, key, label, Icon, permission, createPage] of [
      ['storage', 'module.files', '文件', FolderOpen, 'storage:access', createFilePage],
      ['tasks', 'module.tasks', '任务', Activity, 'tasks:access', createTasksPage],
    ]) {
      await mountPage(id, {
        label, messages: storageMessages, labelKey: key, icon: Icon, permission,
        create: useModuleTranslation => {
          const Page = createPage({
            React, ui, useSession, requestPlugin, useRevalidatedResource, MediaPreview,
            canPreviewImage: file => mediaFormat(file)?.kind === 'image',
            icons: {
              ...fileIcons, FolderOpen, FolderPlus,
              ArrowDown, ArrowDownUp, ArrowLeft, ArrowRight, ArrowUp, ChevronRight, ChevronUp, ClipboardPaste, Clock3, Cloud, CloudOff, Copy, Download, Ellipsis, Eye, EyeOff, HardDrive,
              FolderInput, House, Info, LayoutGrid, List, ListChecks, ListTodo, ListX, Pencil, Pin, PinOff, RefreshCw, RotateCcw, Scaling, Scissors, Search, Trash2, Upload, X, ZoomIn, ZoomOut,
            },
            useTranslation: () => {
              const { t } = useModuleTranslation()
              return (key, fallback) => t(key, undefined, fallback)
            },
          })
          if (id === 'storage') SharedFilePage = Page
          if (id === 'tasks') return function TasksRoute() {
            const workspace = useContext(TaskWorkspace)
            return <Page {...workspace} />
          }
          return function FilesPage() {
            const source = useContext(FileWorkspace)
            const slot = workspaceToolbarTarget(useContext(WorkspaceToolbar))
            const fileMenuContributions = useFileMenuContributions()
            const { principal } = useSession()
            const navigation = useWorkspaceRouteNavigation()
            const renderToolbar = slot ? toolbar => createPortal(toolbar, slot) : undefined
            const specialProps = { FilePage: Page, renderToolbar, compact: source?.compact,
              showHiddenFiles: source?.showHiddenFiles, setShowHiddenFiles: source?.setShowHiddenFiles }
            if (source?.specialType === 'recent') return <RecentFiles key={principal.id} {...specialProps} ownerId={principal.id}
              records={source.recentRecords} navigate={navigation.navigate} onVisitFile={source.onVisitFile} />
            if (source?.specialType === 'trash') return <FileTrash key={principal.id} {...specialProps} principal={principal}
              mayAccess={permission => sessionMayAccess(principal, permission)} onStorageChanged={source.onHomeChanged} />
            return <Page location={source?.location} ownerId={source?.ownerId} onFolderNavigate={source?.onFolderNavigate}
              renderToolbar={renderToolbar} initialTrail={source?.initialTrail}
              fileMenuContributions={source?.ownerId && source.ownerId !== session.getSnapshot().principal?.id ? undefined : fileMenuContributions}
              onReturnHome={source?.onReturnHome} onHomeChanged={source?.onHomeChanged} compact={source?.compact}
              clipboard={source?.clipboard} onVisitFolder={source?.onVisitFolder}
              onVisitFile={source?.onVisitFile} initialPreviewId={source?.initialPreviewId}
              showHiddenFiles={source?.showHiddenFiles} setShowHiddenFiles={source?.setShowHiddenFiles}
              pinnedIds={source?.pinnedIds} onTogglePinned={source?.onTogglePinned} fileDropBridge={source?.fileDropBridge}
              onScheduleBackup={source?.onScheduleBackup} />
          }
        },
      })
    }

    for (const [id, labelKey, label, icon, messages, factory] of [
      ['media', 'module.media', '图库', Image, mediaMessages, createMediaPage],
      ['shared-gallery', 'media.sharedGallery', '共享图库', Image, mediaMessages, createMediaPage],
      ['backups', 'title', '备份', Archive, backupsMessages, createBackupsPage],
      ['downloads', 'module.title', '下载', Download, downloadsMessages, createDownloadsPage],
      ['external-storage', 'title', '外部存储', Cloud, externalStorageMessages, createExternalStoragePage],
    ]) {
      await mountPage(id, {
        label, labelKey, messages, icon, permission: id === 'shared-gallery' ? undefined : 'storage:access',
        menu: !['media', 'external-storage'].includes(id),
        create: useModuleTranslation => factory({
          React, ui, useSession, session, requestPlugin, invokeAction, readTask, useRevalidatedResource, useFileMenuContributions,
          sharedOnly: id === 'shared-gallery',
          ...(id === 'media' && { locationHref: remoteFolderPath }),
          FilePage: SharedFilePage,
          useFileToolbar: () => {
            const slot = workspaceToolbarTarget(useContext(WorkspaceToolbar))
            return slot ? toolbar => createPortal(toolbar, slot) : undefined
          },
          useWorkspace: () => useContext(FileWorkspace),
          useTranslation: useModuleTranslation,
          icons: { ...fileIcons, Archive, ArrowLeft, ArrowUpRight, Cloud, Download, Film, FolderDown, FolderOpen, HardDrive, Image, Info,
            Hash, Link2, Music2, Plus, RefreshCw, RotateCcw, Search, Trash2, X },
        }),
      })
    }
    const installed = await externalPlugins
    const preloads = []
    try {
      for (const plugin of installed.slice(0, 8)) {
        try { preloads.push(preloadBrowserPlugin(plugin)) } catch { /* Mount still validates the plugin. */ }
      }
      for (const plugin of installed) {
        try {
          await trackedLoader.mount(plugin)
        } catch {
          console.warn('CordisS could not activate a browser plugin')
        }
      }
    } finally { for (const dispose of preloads) dispose() }
  } catch (error) {
    controller.abort(); unsubscribeStartupSession()
    await Promise.allSettled([loader.dispose(), ...cleanup.reverse().map(dispose => dispose())])
    await registry.dispose()
    throw error
  }

  let currentSync = Promise.resolve()
  let development
  let checkingDevelopment
  function syncPlugins(managedId) {
    const operation = currentSync.catch(() => {}).then(async () => {
      const installed = await fetchLocalPlugins(undefined, { signal: controller.signal })
      const desired = new Map(installed.map(plugin => [plugin.manifest.id, plugin]))
      // The development stream owns candidate revisions. A manager action
      // touches only the locally managed package while that stream is open.
      const mayReconcile = id => !development || id === managedId
      for (const id of [...mountedExternal.keys()].reverse()) {
        if (mayReconcile(id) && mountedExternal.get(id)?.revision !== desired.get(id)?.revision) {
          await trackedLoader.unmount(id)
        }
      }
      for (const plugin of installed) {
        const id = plugin.manifest.id
        if (mayReconcile(id)) await trackedLoader.mount(plugin)
      }
    })
    currentSync = operation
    return operation
  }
  function updateDevelopment() {
    const { principal } = session.getSnapshot()
    if (!sessionMayAccess(principal, 'plugins:develop')) {
      checkingDevelopment?.abort()
      checkingDevelopment = undefined
      if (development) void development.dispose().catch(() => {})
      development = undefined
      return
    }
    if (development || checkingDevelopment) return
    const lookup = new AbortController()
    checkingDevelopment = lookup
    void requestPlugin('development', 'connection', { signal: lookup.signal }).then(({ token }) => {
      if (lookup.signal.aborted || controller.signal.aborted) return
      development = connectBrowserPluginHmr({
        enabled: true, token, loader: trackedLoader, initial: [...mountedExternal.values()], hostScopes: hostScopes.map(scope => scope.id),
        onError: () => console.warn('CordisS could not update a development plugin'),
      })
    }).catch(() => {}).finally(() => {
      if (checkingDevelopment === lookup) checkingDevelopment = undefined
    })
  }
  const unsubscribeSession = session.subscribe(updateDevelopment)
  unsubscribeStartupSession()
  updateDevelopment()
  const refresh = () => { void session.me({ signal: controller.signal }).catch(() => {}) }
  function refreshWorkspace() {
    refresh()
    if (!development && !checkingDevelopment) void syncPlugins().catch(() => {})
  }
  window.addEventListener('focus', refreshWorkspace, { signal: controller.signal })
  window.addEventListener('online', refreshWorkspace, { signal: controller.signal })
  return {
    registry, session, useSession, SignIn, PublicProfilePage, syncPlugins, refreshSession: refresh,
    async dispose() {
      controller.abort()
      unsubscribeSession()
      checkingDevelopment?.abort()
      await development?.dispose()
      await currentSync.catch(() => {})
      await loader.dispose()
      for (const dispose of cleanup.reverse()) await dispose()
      await registry.dispose()
    },
  }
}

function requestDeviceAction(name, input, options) {
  return invokeAction(`device.${name}`, input, options)
}

function readTask(id, { signal } = {}) {
  return requestPlugin('tasks', 'status', { parameters: { id }, signal })
}
