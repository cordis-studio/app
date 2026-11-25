import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateHostFileLocations } from './host-files.js'
import { normalizeExternalSources } from '../plugins/external-storage/server.js'
import { normalizeDownloadOrigins } from '../plugins/downloads/index.js'
import { canonicalOrigin, normalizeOriginSettings } from './trusted-listeners.js'
import { protectedConfigurationMatches } from './https-certificate.js'

const projectData = fileURLToPath(new URL('../data/', import.meta.url))
const configKeys = new Set(['port', 'origin', 'dataDirectory', 'quotas', 'device', 'plugins', 'pluginStore', 'pluginHmr', 'oidcProviders',
  'hostFiles', 'externalStorage', 'downloadOrigins', 'bindHost', 'proxyDnsSocket', 'trustedListeners',
  'passkeyOrigins', 'oidcOrigins', 'allowLoopbackSecureContext', 'loopbackOrigins', 'googleCallbackOrigin', 'httpsCertificate'])

export const administratorPermissions = Object.freeze([
  'actions:discover', 'example:read', 'device:read', 'docker:read', 'docker:manage',
  'storage:access', 'storage:read', 'storage:write', 'storage:delete', 'storage:quota',
  'storage:read:plugin:private-vault', 'storage:write:plugin:private-vault',
  'storage:delete:plugin:private-vault', 'tasks:access', 'tasks:start', 'tasks:read',
  'tasks:cancel', 'private-vault:use',
  'plugins:develop', 'dashboard:manage',
])

export async function readConfiguration(env = process.env) {
  const file = env.CORDISS_SERVER_CONFIG && resolve(env.CORDISS_SERVER_CONFIG)
  const raw = file ? await readFile(file, 'utf8') : '{}'
  const config = JSON.parse(raw)
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).some(key => !configKeys.has(key))) {
    throw new Error('Invalid CordisS configuration')
  }
  const rawPort = env.PORT ?? config.port ?? 3000
  if (!/^\d+$/.test(String(rawPort)) || Number(rawPort) > 65535) throw new Error('Invalid CordisS port')
  const bindHost = env.CORDISS_BIND_HOST ?? config.bindHost ?? '127.0.0.1'
  if (!['127.0.0.1', '::1', '0.0.0.0', '::'].includes(bindHost)) throw new Error('Invalid CordisS bind address')
  const proxyDnsSocket = env.CORDISS_PROXY_DNS_SOCKET ?? config.proxyDnsSocket
  if (proxyDnsSocket !== undefined && (typeof proxyDnsSocket !== 'string' || !isAbsolute(proxyDnsSocket) ||
      proxyDnsSocket.length > 1000 || /[\p{Cc}]/u.test(proxyDnsSocket))) throw new Error('Invalid proxy DNS socket')
  const configuredOrigin = env.CORDISS_ORIGIN ?? config.origin
  const origin = configuredOrigin === undefined ? undefined : new URL(configuredOrigin)
  if (origin && (!['http:', 'https:'].includes(origin.protocol) ||
      origin.href !== origin.origin + '/')) throw new Error('Invalid CordisS origin')
  if (config.plugins !== undefined && (!Array.isArray(config.plugins) ||
      config.plugins.some(plugin => plugin?.trusted !== true || typeof plugin.directory !== 'string'))) {
    throw new Error('Local plugins require an explicitly trusted package directory')
  }
  if (config.pluginStore !== undefined && (!Array.isArray(config.pluginStore) ||
      config.pluginStore.some(plugin => plugin?.trusted !== true || typeof plugin.directory !== 'string'))) {
    throw new Error('Plugin store entries require explicitly trusted package directories')
  }
  if (config.pluginHmr !== undefined && typeof config.pluginHmr !== 'boolean') {
    throw new Error('Plugin HMR requires a boolean setting')
  }
  if (config.oidcProviders !== undefined && !Array.isArray(config.oidcProviders)) {
    throw new Error('OIDC providers must be configured as a list')
  }

  const settings = normalizeOriginSettings({ origin: origin?.origin, trustedListeners: config.trustedListeners,
    passkeyOrigins: config.passkeyOrigins, oidcOrigins: config.oidcOrigins, loopbackOrigins: config.loopbackOrigins,
    allowLoopbackSecureContext: config.allowLoopbackSecureContext })
  if (settings.trustedListeners && env.CORDISS_ORIGIN !== undefined && !settings.origins.includes(env.CORDISS_ORIGIN)) {
    throw new Error('Configured origin is not a listener origin')
  }
  return {
    ...settings,
    ...(config.httpsCertificate !== undefined && {
      httpsCertificate: file && await protectedConfigurationMatches(file, raw) ? config.httpsCertificate : null,
    }),
    ...(config.googleCallbackOrigin !== undefined && { googleCallbackOrigin: canonicalOrigin(config.googleCallbackOrigin) }),
    port: Number(rawPort),
    bindHost,
    ...(proxyDnsSocket && { proxyDnsSocket }),
    origin: settings.origin ?? (Number(rawPort) === 0 ? undefined : `http://localhost:${Number(rawPort)}`),
    dataDirectory: resolve(env.CORDISS_DATA_DIR ?? config.dataDirectory ?? projectData),
    quotas: config.quotas,
    device: config.device,
    plugins: config.plugins ?? [],
    pluginStore: config.pluginStore,
    pluginHmr: config.pluginHmr ?? false,
    oidcProviders: config.oidcProviders,
    hostFiles: validateHostFileLocations(config.hostFiles),
    externalStorage: normalizeExternalSources(config.externalStorage),
    downloadOrigins: normalizeDownloadOrigins(config.downloadOrigins),
    exampleMessage: env.EXAMPLE_MESSAGE,
  }
}
