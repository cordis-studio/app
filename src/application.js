import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLocalPluginCatalog } from '@cordiss/plugin-sdk/host/local'
import { createDevPluginCoordinator } from '@cordiss/plugin-sdk/host/dev-server'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import example from '@personal-platform/example-plugin'
import identity from '@personal-platform/identity-plugin'
import privateVault from '@personal-platform/private-vault'
import { acquireDataDirectoryLock, acquireStorageRuntimeLocks, createStorageRuntime, prepareStorageDataDirectory } from '@personal-platform/storage'
import storagePlugin from '@personal-platform/storage/cordis'
import { createStorageRoutesPlugin, createTaskRoutesPlugin } from '@personal-platform/storage/routes'
import { mountDevice } from './device.js'
import { createHost, httpResponse } from './host.js'
import { installPublicCertificateRoutes } from './https-certificate.js'
import { canonicalOrigin, normalizeOriginSettings } from './trusted-listeners.js'
import { openHostFiles } from './host-files.js'
import { createHostMetricsPlugin } from './host-metrics.js'
import { createPluginManager } from './plugin-management.js'
import { credentialPluginFactory, preflightCredentialPluginUpdate } from './credential-plugin-factory.js'
import { openPluginState } from './plugin-state.js'
import { createPlatformHealth } from './platform-health.js'
import { installPlatformHealthRoutes } from './platform-health-routes.js'
import { openPlatformInbox } from './platform-inbox.js'
import { installPlatformInboxRoutes } from './platform-inbox-routes.js'
import { createUserPreferences, installUserPreferenceRoutes } from './user-preferences.js'
import { installDashboardRoutes } from './platform-dashboard.js'
import { readLocalPlugin } from '../packages/plugin-sdk/sdk/local-package.mjs'
import { createMediaPlugin } from '../plugins/media/server.js'
import { createBackupsPlugin } from '../plugins/backups/index.js'
import { createDownloadsPlugin } from '../plugins/downloads/index.js'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'

const vaultGrants = Object.freeze([
  'storage:read:plugin:private-vault',
  'storage:write:plugin:private-vault',
  'storage:delete:plugin:private-vault',
])

const corePlugins = [
  { id: 'identity', label: { 'zh-CN': '身份与权限', en: 'Identity & permissions' } },
  { id: 'device', label: { 'zh-CN': '设备与 Docker', en: 'Device & Docker' } },
  { id: 'private-vault', label: { 'zh-CN': '私密空间', en: 'Private vault' } },
  { id: 'storage', label: { 'zh-CN': '文件', en: 'Files' } },
  { id: 'tasks', label: { 'zh-CN': '任务', en: 'Tasks' } },
  { id: 'media', label: { 'zh-CN': '媒体库', en: 'Media library' } },
  { id: 'backups', label: { 'zh-CN': '备份', en: 'Backups' } },
  { id: 'downloads', label: { 'zh-CN': '下载', en: 'Downloads' } },
  { id: 'external-storage', label: { 'zh-CN': '外部存储', en: 'External storage' } },
].map(plugin => ({ ...plugin, version: '0.1.0' }))

const legacyExample = { id: 'example', version: '0.1.0', label: { 'zh-CN': '示例插件', en: 'Example plugin' } }

const bundledStore = [{
  directory: fileURLToPath(new URL('../packages/plugin-sdk/example/', import.meta.url)),
  label: { 'zh-CN': 'SDK 示例', en: 'SDK example' },
  permissions: ['example:read', 'identity:verify'],
  scopes: ['settings.integrations'],
}, {
  directory: fileURLToPath(new URL('../examples/dashboard-plugin/', import.meta.url)),
  label: { 'zh-CN': '系统负载看板示例', en: 'System load widget example' },
  description: { 'zh-CN': '在首页显示本机系统负载。', en: 'Show local system load on the dashboard.' },
  permissions: ['device:read'],
  scopes: ['dashboard.widgets'],
}, {
  directory: fileURLToPath(new URL('../plugins/media-subscriptions/', import.meta.url)),
  label: { 'zh-CN': '影音订阅', en: 'Media subscriptions' },
  description: { 'zh-CN': '搜索并播放视频、音乐、电台和共享媒体库。', en: 'Search and play video, music, radio, and shared media libraries.' },
  permissions: ['storage:access'],
}, {
  directory: fileURLToPath(new URL('../plugins/model-services/', import.meta.url)),
  label: { 'zh-CN': '模型服务', en: 'Model services' },
  description: { 'zh-CN': '统一管理模型上游、访问密钥与额度。', en: 'Manage model providers, access keys, and quotas in one place.' },
  permissions: ['device:read'],
}, {
  directory: fileURLToPath(new URL('../plugins/services-dashboard/', import.meta.url)),
  label: { 'zh-CN': '服务状态看板', en: 'Service status widgets' },
  description: { 'zh-CN': '在首页查看模型与代理服务状态。', en: 'Show model and proxy service status on the dashboard.' },
  permissions: ['device:read'],
  scopes: ['dashboard.widgets'],
}, {
  directory: fileURLToPath(new URL('../plugins/proxy-services/', import.meta.url)),
  label: { 'zh-CN': '代理服务', en: 'Proxy services' },
  description: { 'zh-CN': '管理代理控制器、上游订阅和账号的节点访问。', en: 'Manage proxy controllers, upstream subscriptions, and node access by account.' },
  permissions: ['device:read', 'plugins:develop'],
}]

function pluginScope(host, useSite, principal) {
  const id = host.getPluginId(useSite)
  if (id === 'private-vault') return { id, permissions: vaultGrants }
  if (id === 'device') return { id, permissions: [`tasks:start:${principal.kind}:${principal.id}`] }
  if (principal.kind === 'user') {
    const grants = {
      media: ['storage:read'],
      backups: ['storage:read', 'storage:write', 'storage:delete', 'tasks:start'],
      downloads: ['storage:write', 'tasks:start'],
      'external-storage': ['storage:read', 'storage:write', 'tasks:start'],
    }
    if (Object.hasOwn(grants, id)) return { id, permissions: grants[id].map(permission => `${permission}:user:${principal.id}`) }
  }
  return null
}

export async function startApplication(inputConfig, { webRoot = new URL('../dist/', import.meta.url) } = {}) {
  const configuredDataDirectory = inputConfig?.dataDirectory
  if (typeof configuredDataDirectory !== 'string' || !isAbsolute(configuredDataDirectory)) throw new TypeError('Data directory must be absolute')
  const dataDirectory = await prepareStorageDataDirectory(configuredDataDirectory)
  const config = { ...inputConfig, ...normalizeOriginSettings(inputConfig), dataDirectory }
  let host
  let runtime
  let manager
  let pluginState
  let inbox
  let noticeAccess
  let subjectEligibility
  let lockedSession
  let dataRootLease
  let preacquiredRuntimeLocks
  let closing
  const disposers = []
  const catalog = createLocalPluginCatalog({
    async mountBackend({ manifest, modulePath, grants, config }) {
      const module = await import(pathToFileURL(modulePath).href)
      const options = { grants: grants.permissions, config }
      const factory = credentialPluginFactory(manifest.id, module)
      if (manifest.id === 'proxy-services') {
        const plugin = factory({ dataDirectory, canReceiveAccount: id => noticeAccess?.(id, 'device:read') === true,
          canAssignAccount: (principal, id) => {
            if (typeof subjectEligibility !== 'function') throw new Error('Identity authorization is unavailable')
            return subjectEligibility(principal, id, 'device:read')
          },
          canAssignCredentialAccount(principal, id) {
            if (typeof subjectEligibility !== 'function') throw new Error('Identity authorization is unavailable')
            return subjectEligibility(principal, id)
          } })
        return mountServerPlugin(host, manifest, plugin, { ...options, credentials: 1 })
      }
      if (manifest.id === 'model-services') {
        const plugin = factory({ dataDirectory, isActiveUser: id => noticeAccess?.(id, 'device:read') === true })
        return mountServerPlugin(host, manifest, plugin, { ...options, credentials: 1 })
      }
      return mountServerPlugin(host, manifest, module.default, options)
    },
  })
  const developmentToken = config.pluginHmr ? randomBytes(32).toString('base64url') : undefined
  const development = developmentToken ? createDevPluginCoordinator({
    catalog, enabled: true, token: developmentToken,
    onError: () => console.error('CordisS could not reload a development plugin'),
  }) : undefined

  function close() {
    host?.beginDrain()
    closing ??= (async () => {
      const failures = []
      const cleanups = [
        () => development?.dispose(),
        () => manager?.close(),
        () => catalog.dispose(),
        ...disposers.reverse(),
        () => host?.close(),
        () => pluginState?.close(),
        () => runtime?.close(),
        () => preacquiredRuntimeLocks?.close(),
      ]
      for (const cleanup of cleanups) {
        try { await cleanup() } catch (error) { failures.push(error) }
      }
      if (failures.length) throw new AggregateError(failures, 'CordisS shutdown failed')
      // A failed cleanup may leave a writer alive. Keep the root lease until
      // process exit rather than admit another instance after a failed close.
      await dataRootLease?.close()
    })()
    return closing
  }

  try {
    // The root lock must precede every open/migration of identity, plugin
    // state and inbox, not just the later storage and task service locks.
    dataRootLease = await acquireDataDirectoryLock(dataDirectory)
    preacquiredRuntimeLocks = await acquireStorageRuntimeLocks(dataDirectory)
    pluginState = await openPluginState(config.dataDirectory)
    host = await createHost({ webRoot, pluginAssets: catalog.handle, devPlugins: development?.handle,
      browserOrigin: config.origin, trustedListeners: config.trustedListeners, allowLoopbackSecureContext: config.allowLoopbackSecureContext, loopbackOrigins: config.loopbackOrigins, pluginState, inbox: { forPlugin(id) {
        if (!inbox) throw new Error('Platform inbox is unavailable')
        return inbox.forPlugin(id)
      } } })
    disposers.push(await installPublicCertificateRoutes(host, config.httpsCertificate, config.trustedListeners, httpResponse))
    // Isolated tests use an ephemeral port; normal startup mounts before listening.
    let address = !config.trustedListeners && config.port === 0 ? await host.listen(0, config.bindHost) : undefined
    const origin = config.origin ?? `http://127.0.0.1:${address?.port ?? config.port}`
    if (config.googleCallbackOrigin !== undefined) {
      const callback = canonicalOrigin(config.googleCallbackOrigin)
      const url = new URL(callback)
      const origins = config.origins.length ? config.origins : [origin]
      if (!origins.includes(callback) || (url.protocol !== 'https:' &&
          !(config.allowLoopbackSecureContext && !config.trustedListeners &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
        throw new Error('Invalid Google callback origin')
      }
    }
    let readGroupIds, backupDelegation
    disposers.push(host.installActionRoutes({ browserOrigin: origin }))
    disposers.push(await host.mountPlugin('identity', identity, {
      origin, origins: config.origins.length ? config.origins : [origin],
      passkeyOrigins: config.passkeyOrigins, oidcOrigins: config.oidcOrigins,
      resolveRequestOrigin: host.resolveRequestOrigin,
      oidcProviders: config.oidcProviders,
      databasePath: join(config.dataDirectory, 'identity', 'identity.sqlite'),
      respond: httpResponse,
      onGroupLookup: lookup => { readGroupIds = lookup },
      onNoticeAccess: lookup => { noticeAccess = lookup },
      onSubjectEligibility: check => { subjectEligibility = check },
      onLockedSession: guard => { lockedSession = guard },
      onBackupDelegation: service => { backupDelegation = service },
    }))
    inbox = await openPlatformInbox({ dataDirectory: config.dataDirectory, state: pluginState.forPlugin('platform-inbox'),
      canReceive: (id, permission) => noticeAccess?.(id, permission) === true })
    disposers.push(() => inbox.close())
    disposers.push(installPlatformInboxRoutes(host, inbox, origin))
    disposers.push(installUserPreferenceRoutes(host, createUserPreferences(pluginState.forPlugin('user-preferences')), origin))
    disposers.push(installDashboardRoutes(host, pluginState.forPlugin('dashboard-layouts'), origin, principal => {
      if (typeof lockedSession !== 'function') throw new Error('Identity authorization is unavailable')
      return lockedSession(principal)
    }))
    if (development) {
      disposers.push(await host.mountPlugin('development', {
        inject: ['platformRoutes'],
        apply(ctx) {
          ctx.platformRoutes.register('connection', { permission: 'plugins:develop' }, (_request, { principal }) => {
            return principal?.credential?.kind === 'session'
              ? { token: developmentToken }
              : httpResponse(403, { error: 'forbidden' })
          })
        },
      }))
    }

    const verifyPrincipal = principal => host.context.get('platformRefreshPrincipal', false)?.(principal) ?? null
    runtime = await createStorageRuntime({
      dataDirectory: config.dataDirectory,
      quotas: config.quotas,
      getGroupIds: id => readGroupIds?.(id),
      initializeUserHomes: true,
      preacquiredLocks: preacquiredRuntimeLocks,
    })
    preacquiredRuntimeLocks = undefined
    disposers.push(await host.mountPlugin('host-metrics', createHostMetricsPlugin({ dataDirectory: config.dataDirectory,
      onSnapshot: snapshot => inbox.observeSnapshot(snapshot) })))
    const storageFiber = await host.context.use(storagePlugin, {
      runtime,
      verifyPrincipal,
      getPluginScope: (ctx, principal) => pluginScope(host, ctx, principal),
    })
    disposers.push(() => storageFiber.dispose())
    disposers.push(await host.mountPlugin('storage', createStorageRoutesPlugin({
      storage: runtime.storage, respond: httpResponse, verifyPrincipal, origin,
      acquireLockedSession: principal => {
        if (typeof lockedSession !== 'function') throw new Error('Locked identity publication is unavailable')
        return lockedSession(principal)
      },
    })))
    const hostFiles = await openHostFiles(config.hostFiles, { origin })
    disposers.push(hostFiles.close)
    disposers.push(await host.mountPlugin('host-files', hostFiles.component))
    disposers.push(await host.mountPlugin('tasks', createTaskRoutesPlugin({
      tasks: runtime.tasks, respond: httpResponse,
    })))
    disposers.push(await mountDevice(host, config.device))
    disposers.push(await host.mountPlugin('private-vault', privateVault))
    disposers.push(await host.mountPlugin('media', createMediaPlugin({ origin })))
    disposers.push(await host.mountPlugin('backups', createBackupsPlugin({ origin, respond: httpResponse })))
    disposers.push(await host.mountPlugin('downloads', createDownloadsPlugin({ allowedOrigins: config.downloadOrigins })))
    disposers.push(await host.mountPlugin('external-storage', createExternalStoragePlugin({
      sources: config.externalStorage, state: pluginState.forPlugin('external-storage'), respond: httpResponse, origin, googleCallbackOrigin: config.googleCallbackOrigin,
      getBackupDelegation: () => backupDelegation,
    })))
    const enableLegacyExample = config.exampleMessage !== undefined
    if (enableLegacyExample) {
      disposers.push(await host.mountPlugin('example', example, { message: config.exampleMessage }))
    }

    let configuredHealth
    for (const plugin of config.plugins ?? []) {
      const installer = development?.watch ?? catalog.install
      try {
        const { manifest } = await readLocalPlugin(plugin.directory)
        if (manifest.id === 'service-health') { configuredHealth = plugin.config; continue }
        await installer(plugin.directory, {
          trusted: plugin.trusted === true,
          permissions: plugin.permissions,
          scopes: plugin.scopes,
          config: plugin.config,
        })
      } catch {
        console.error('CordisS could not activate a configured local plugin')
      }
    }
    const health = await createPlatformHealth({ dataDirectory: config.dataDirectory,
      state: pluginState.forPlugin('platform-health'), configured: configuredHealth })
    disposers.push(() => health.close())
    disposers.push(installPlatformHealthRoutes(host, health, origin))
    manager = createPluginManager({
      catalog, dataDirectory: config.dataDirectory, core: enableLegacyExample ? [...corePlugins, legacyExample] : corePlugins,
      store: config.pluginStore ?? bundledStore, excluded: ['service-health'], preflightUpdate: preflightCredentialPluginUpdate,
    })
    await manager.start()
    disposers.push(await host.mountPlugin('plugin-manager', manager.component))
    address ??= config.trustedListeners ? await host.listenSockets() : await host.listen(config.port, config.bindHost)
    return { address, close, host }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
