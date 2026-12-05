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
import { createStorageRoutesPlugin, createTaskRoutesPlugin, createTransferCommitGuard } from '@personal-platform/storage/routes'
import { mountDevice } from './device.js'
import { createHost, httpResponse } from './host.js'
import { openHostFiles } from './host-files.js'
import { createHostMetricsPlugin } from './host-metrics.js'
import { createPluginManager } from './plugin-management.js'
import { credentialPluginFactory } from './credential-plugin-factory.js'
import { preflightGoogleProxyUpdate, requireGoogleProxyBackend, requireGoogleProxyTlsContract } from './google-proxy-contract.js'
import { openPluginState } from './plugin-state.js'
import { createPlatformHealth } from './platform-health.js'
import { installPlatformHealthRoutes } from './platform-health-routes.js'
import { openPlatformInbox } from './platform-inbox.js'
import { installPlatformInboxRoutes } from './platform-inbox-routes.js'
import { createUserPreferences, installUserPreferenceRoutes } from './user-preferences.js'
import { installDashboardRoutes } from './platform-dashboard.js'
import { createDocumentationHandler } from './documentation/routes.js'
import { readLocalPlugin } from '../packages/plugin-sdk/sdk/local-package.mjs'
import { createMediaPlugin } from '../plugins/media/server.js'
import { createBackupsPlugin } from '../plugins/backups/index.js'
import { createDownloadsPlugin } from '../plugins/downloads/index.js'
import * as externalStorage from '../plugins/external-storage/server.js'
import { createFishMcpProxyFetch } from '../plugins/external-storage/google-proxy-fetch.js'
import { normalizeGoogleGatewayDnsTcp, requireGoogleApiResolution, requireGoogleImageResolution, validateGoogleEgress } from './google-egress.js'
import { validateReleaseManagedPlugins } from './release-managed-plugins.js'
import { readTrustedCacheProxyToken } from './trusted-cache-proxy.js'
import { readLocalPhotoConfiguration } from './local-photo-configuration.js'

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
  { id: 'media', label: { 'zh-CN': '图库与播放', en: 'Gallery & playback' } },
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
  if (id === 'private-vault') return new Set(principal.permissions).has('private-vault:use') ? { id, permissions: vaultGrants } : null
  if (id === 'device') return { id, permissions: [`tasks:start:${principal.kind}:${principal.id}`] }
  if (principal.kind === 'user') {
    const grants = {
      media: ['storage:read'],
      backups: ['storage:read', 'storage:write', 'storage:delete', 'tasks:start'],
      'host-files': ['storage:read', 'storage:write'],
      downloads: ['storage:write', 'tasks:start'],
      'external-storage': ['storage:read', 'storage:write', 'tasks:start'],
    }
    if (Object.hasOwn(grants, id)) return { id, permissions: grants[id].map(permission => `${permission}:user:${principal.id}`) }
  }
  return null
}

export async function startApplication(inputConfig, options = {}) {
  const optionsObject = Object(options)
  const inputObject = Object(inputConfig)
  if ('googleApiResolution' in optionsObject || 'googleImageResolution' in optionsObject ||
      ('serviceEgressPolicy' in optionsObject && !Object.hasOwn(optionsObject, 'serviceEgressPolicy')) ||
      ('googleGatewayDnsTcp' in optionsObject && !Object.hasOwn(optionsObject, 'googleGatewayDnsTcp')) ||
      ('fishMcpEgress' in optionsObject && !Object.hasOwn(optionsObject, 'fishMcpEgress')) ||
      ('guardGatewayImageResolutionContractVersion' in optionsObject && !Object.hasOwn(optionsObject, 'guardGatewayImageResolutionContractVersion')) ||
      'googleApiResolution' in inputObject || 'googleImageResolution' in inputObject || 'serviceEgressPolicy' in inputObject ||
      'googleGatewayDnsTcp' in inputObject || 'fishMcpEgress' in inputObject) {
    throw new Error('Invalid internal egress configuration')
  }
  const policyField = Object.getOwnPropertyDescriptor(optionsObject, 'serviceEgressPolicy')
  const imageGuardField = Object.getOwnPropertyDescriptor(optionsObject, 'guardGatewayImageResolutionContractVersion')
  if (policyField && !Object.hasOwn(policyField, 'value') || imageGuardField && !Object.hasOwn(imageGuardField, 'value')) {
    throw new Error('Invalid internal egress configuration')
  }
  const googleDnsTcpField = Object.getOwnPropertyDescriptor(optionsObject, 'googleGatewayDnsTcp')
  if (googleDnsTcpField && !Object.hasOwn(googleDnsTcpField, 'value')) throw new Error('Invalid internal egress configuration')
  const fishMcpEgressField = Object.getOwnPropertyDescriptor(optionsObject, 'fishMcpEgress')
  if (fishMcpEgressField && (!Object.hasOwn(fishMcpEgressField, 'value') || fishMcpEgressField.value !== true)) {
    throw new Error('Invalid Fish MCP egress configuration')
  }
  const sftpPolicyField = Object.getOwnPropertyDescriptor(optionsObject, 'verifySftpPolicy')
  if (sftpPolicyField && (!Object.hasOwn(sftpPolicyField, 'value') || typeof sftpPolicyField.value !== 'function')) {
    throw new Error('Invalid SFTP policy verifier')
  }
  const releaseManagedField = Object.getOwnPropertyDescriptor(optionsObject, 'releaseManagedPlugins')
  if (releaseManagedField && !Object.hasOwn(releaseManagedField, 'value')) throw new Error('Invalid release-managed plugins')
  const releaseManaged = validateReleaseManagedPlugins(releaseManagedField?.value)
  const googleGatewayDnsTcp = normalizeGoogleGatewayDnsTcp(googleDnsTcpField?.value)
  const { webRoot = new URL('../dist/', import.meta.url), internalEgress: requestedEgress,
    guardGatewayResolutionContractVersion } = options
  const guardGatewayImageResolutionContractVersion = imageGuardField?.value
  const serviceEgressPolicy = policyField?.value
  let internalEgress = requestedEgress
  internalEgress = internalEgress === undefined ? undefined : validateGoogleEgress(internalEgress)
  if (fishMcpEgressField && !internalEgress) throw new Error('Invalid Fish MCP egress configuration')
  if (internalEgress && externalStorage.internalEgressContractVersion !== 1) throw new Error('external-storage requires internal egress contract v1')
  const googleApiResolution = requireGoogleApiResolution({ serviceEgressPolicy, internalEgress, guardGatewayResolutionContractVersion,
    externalStorageGatewayResolutionContractVersion: externalStorage.googleApiGatewayResolutionContractVersion })
  if (fishMcpEgressField && googleApiResolution !== 'gateway-v1') throw new Error('Invalid Fish MCP egress configuration')
  const googleImageResolution = requireGoogleImageResolution({ serviceEgressPolicy, internalEgress, guardGatewayImageResolutionContractVersion,
    externalStorageGatewayImageResolutionContractVersion: externalStorage.googleThumbnailGatewayImageResolutionContractVersion })
  const googleDnsTcpSelected = googleGatewayDnsTcp !== undefined
  if (googleDnsTcpSelected && googleApiResolution !== 'gateway-v1') throw new Error('Google DNS TCP requires guarded gateway resolution')
  const configuredDataDirectory = inputConfig?.dataDirectory
  if (typeof configuredDataDirectory !== 'string' || !isAbsolute(configuredDataDirectory)) throw new TypeError('Data directory must be absolute')
  const dataDirectory = await prepareStorageDataDirectory(configuredDataDirectory)
  const config = { ...inputConfig, dataDirectory }
  let host
  let runtime
  let manager
  let pluginState
  let inbox
  let noticeAccess
  let subjectEligibility
  let lockedSession
  let lockedApiKey
  let dataRootLease
  let preacquiredRuntimeLocks
  let fishMcpProxy
  let closing
  const disposers = []
  const rawCatalog = createLocalPluginCatalog({
    async mountBackend({ manifest, modulePath, grants, config }) {
      const module = await import(pathToFileURL(modulePath).href)
      const options = { grants: grants.permissions, config }
      const factory = credentialPluginFactory(manifest.id, module)
      requireGoogleProxyTlsContract(manifest.id, module, internalEgress !== undefined, googleApiResolution, googleDnsTcpSelected, googleImageResolution, Boolean(fishMcpEgressField))
      if (manifest.id === 'proxy-services') {
        const plugin = factory({ dataDirectory, ...(googleDnsTcpSelected && { googleGatewayDnsTcp }),
          ...(fishMcpEgressField && { fishMcpGatewayResolveEnabled: true }),
          ...(googleImageResolution === 'gateway-image-v1' && { googleGatewayImageResolveEnabled: true }),
          canReceiveAccount: id => noticeAccess?.(id, 'device:read') === true,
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
        const plugin = factory({ dataDirectory, isActiveUser: id => noticeAccess?.(id, 'device:read') === true,
          ...(fishMcpProxy && { fishMcpFetcher: (url, options) => fishMcpProxy(url, options) }) })
        return mountServerPlugin(host, manifest, plugin, { ...options, credentials: 1 })
      }
      return mountServerPlugin(host, manifest, module.default, options)
    },
  })
  // SDK packages may be browser-only and then never enter mountBackend.
  // Require a backend for this proxy in Google mode on every catalog path.
  const catalog = {
    ...rawCatalog,
    async prepare(packageRoot, options) {
      const snapshot = await rawCatalog.prepare(packageRoot, options)
      requireGoogleProxyBackend(snapshot.manifest, internalEgress !== undefined, Boolean(fishMcpEgressField))
      return snapshot
    },
    async activate(snapshot) {
      requireGoogleProxyBackend(snapshot?.manifest, internalEgress !== undefined, Boolean(fishMcpEgressField))
      return rawCatalog.activate(snapshot)
    },
    async install(packageRoot, options) {
      return catalog.activate(await catalog.prepare(packageRoot, options))
    },
  }
  const developmentToken = config.pluginHmr ? randomBytes(32).toString('base64url') : undefined
  const development = developmentToken ? createDevPluginCoordinator({
    catalog, enabled: true, token: developmentToken,
    onError: () => console.error('CordisS could not reload a development plugin'),
  }) : undefined

  function close() {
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
    if (fishMcpEgressField) {
      fishMcpProxy = createFishMcpProxyFetch(internalEgress, { resolution: 'gateway-v1' })
      disposers.push(() => fishMcpProxy.close())
    }
    // The root lock must precede every open/migration of identity, plugin
    // state and inbox, not just the later storage and task service locks.
    dataRootLease = await acquireDataDirectoryLock(dataDirectory)
    preacquiredRuntimeLocks = await acquireStorageRuntimeLocks(dataDirectory)
    pluginState = await openPluginState(config.dataDirectory)
    const trustedProxyToken = config.origin?.startsWith('https://') ? await readTrustedCacheProxyToken(dataDirectory) : undefined
    const loopbackCache = config.allowLoopbackSecureContext ?? (process.env.CORDISS_ALLOW_LOOPBACK_SECURE_CONTEXT === '1')
    const documentation = await createDocumentationHandler({ listPlugins: catalog.listDocumentation, origin: config.origin })
    host = await createHost({ webRoot, pluginAssets: catalog.handle, devPlugins: development?.handle, documentation,
      browserOrigin: config.origin, trustedProxyToken, allowLoopbackSecureContext: loopbackCache,
      pluginState, inbox: { forPlugin(id) {
        if (!inbox) throw new Error('Platform inbox is unavailable')
        return inbox.forPlugin(id)
      } } })
    // Isolated tests use an ephemeral port; normal startup mounts before listening.
    let address = config.port === 0 ? await host.listen(0, config.bindHost) : undefined
    const origin = config.origin ?? `http://127.0.0.1:${address?.port ?? config.port}`
    let readGroupIds, backupDelegation
    disposers.push(host.installActionRoutes({ browserOrigin: origin }))
    disposers.push(await host.mountPlugin('identity', identity, {
      origin,
      oidcProviders: config.oidcProviders,
      databasePath: join(config.dataDirectory, 'identity', 'identity.sqlite'),
      respond: httpResponse,
      onGroupLookup: lookup => { readGroupIds = lookup },
      onNoticeAccess: lookup => { noticeAccess = lookup },
      onSubjectEligibility: check => { subjectEligibility = check },
      onLockedSession: guard => { lockedSession = guard },
      onLockedApiKey: guard => { lockedApiKey = guard },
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
      acquireLockedApiKey: principal => {
        if (typeof lockedApiKey !== 'function') throw new Error('Locked API key publication is unavailable')
        return lockedApiKey(principal)
      },
    })))
    let localPhoto
    try { localPhoto = await readLocalPhotoConfiguration(config.dataDirectory) }
    catch { console.error('Local photo configuration is unavailable; local photo locations are disabled') }
    const hostFiles = await openHostFiles(config.hostFiles, { origin, localPhoto })
    disposers.push(hostFiles.close)
    disposers.push(await host.mountPlugin('host-files', hostFiles.component))
    disposers.push(await host.mountPlugin('tasks', createTaskRoutesPlugin({
      tasks: runtime.tasks, respond: httpResponse,
    })))
    disposers.push(await mountDevice(host, config.device))
    disposers.push(await host.mountPlugin('private-vault', privateVault, { agentUploads: {
      origin, respond: httpResponse, verifyPrincipal,
      moveBackend: {
        storage: runtime.storage,
        guard(principal, signal) {
          return createTransferCommitGuard({ principal, signal, verifyPrincipal,
            reauthorize: async () => Boolean(await verifyPrincipal(principal)),
            acquireLockedSession: current => {
              if (typeof lockedSession !== 'function') throw new Error('Locked identity publication is unavailable')
              return lockedSession(current)
            },
          })
        },
      },
    } }))
    const externalStoragePlugin = externalStorage.createExternalStoragePlugin({
      sources: config.externalStorage, state: pluginState.forPlugin('external-storage'), respond: httpResponse, origin, googleCallbackOrigin: origin,
      getBackupDelegation: () => backupDelegation, internalEgress,
      ...(localPhoto && { localPhoto }),
      ...(sftpPolicyField && { verifySftpPolicy: sftpPolicyField.value }),
      ...(googleApiResolution !== undefined && { googleApiResolution }),
      ...(googleImageResolution !== undefined && { googleImageResolution }),
    })
    disposers.push(await host.mountPlugin('media', createMediaPlugin({ origin, photoProvider: externalStoragePlugin.photoProvider })))
    disposers.push(await host.mountPlugin('backups', createBackupsPlugin({ origin, respond: httpResponse })))
    disposers.push(await host.mountPlugin('downloads', createDownloadsPlugin({ allowedOrigins: config.downloadOrigins })))
    disposers.push(await host.mountPlugin('external-storage', externalStoragePlugin))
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
      store: config.pluginStore ?? bundledStore, excluded: ['service-health'],
      releaseManaged: config.pluginStore === undefined ? releaseManaged : undefined,
      preflightUpdate: details => preflightGoogleProxyUpdate(details, internalEgress !== undefined, googleApiResolution, googleDnsTcpSelected, googleImageResolution, Boolean(fishMcpEgressField)),
    })
    await manager.start()
    disposers.push(await host.mountPlugin('plugin-manager', manager.component))
    address ??= await host.listen(config.port, config.bindHost)
    return { address, close, host }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
