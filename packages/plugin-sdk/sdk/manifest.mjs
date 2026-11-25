import { normalizeConfigSchema } from './config-schema.mjs'

export const SDK_VERSION = '1.0.0'
export const PLUGIN_MANIFEST_FILENAME = 'cordiss.plugin.json'

const pluginIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const permissionPattern = /^[a-z0-9]+(?:[.:-][a-z0-9]+)*$/
const scopePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)*$/
const servicePattern = /^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*$/
const fileSegmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const versionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/
const manifestKeys = ['id', 'version', 'sdkVersion', 'entries', 'permissions', 'requires', 'provides', 'routeScopes', 'configSchema']
const entryKeys = ['backend', 'browser', 'styles', 'assets']

function requireRecord(value, field, allowedKeys) {
  if (value === null || typeof value !== 'object' ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(`${field} must be an object`)
  }
  if (allowedKeys) {
    for (const key of Reflect.ownKeys(value)) {
      if (!allowedKeys.includes(key)) throw new TypeError(`Unknown ${field} field: ${String(key)}`)
    }
  }
  return value
}

function requireToken(value, field, pattern) {
  if (typeof value !== 'string' || value.trim() !== value || !pattern.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

function requireVersion(value, field) {
  const match = typeof value === 'string' && value.trim() === value && versionPattern.exec(value)
  if (!match || match[1]?.split('.').some(part => /^0[0-9]+$/.test(part))) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

function requireFile(value, field, extension) {
  if (typeof value !== 'string' || (extension && !value.endsWith(extension)) ||
      !value.split('/').every(part => fileSegmentPattern.test(part) && !part.endsWith('.') && part.trim() === part)) {
    throw new TypeError(`${field} must be a package-relative ${extension ? `${extension} ` : ''}file`)
  }
  return value
}

function uniqueList(input, field, read) {
  if (input === undefined) return Object.freeze([])
  if (!Array.isArray(input)) throw new TypeError(`${field} must be an array`)
  const results = new Set()
  for (const item of input) {
    const value = read(item, `${field} item`)
    if (results.has(value)) throw new TypeError(`Duplicate ${field} item: ${value}`)
    results.add(value)
  }
  return Object.freeze([...results])
}

function serviceVersions(input, field) {
  if (input === undefined) return Object.freeze({})
  const versions = requireRecord(input, field)
  const entries = Reflect.ownKeys(versions).map(service => {
    requireToken(service, `${field} service name`, servicePattern)
    if (Object.hasOwn(Object.prototype, service)) throw new TypeError(`Invalid ${field} service name`)
    return [service, requireVersion(versions[service], `${field}.${service} version`)]
  })
  return Object.freeze(Object.fromEntries(entries))
}

export function validateManifest(input) {
  const source = requireRecord(input, 'plugin manifest', manifestKeys)
  const id = requireToken(source.id, 'plugin ID', pluginIdPattern)
  const version = requireVersion(source.version, 'plugin version')
  const { sdkVersion } = source
  if (sdkVersion !== SDK_VERSION) throw new TypeError(`Plugin ${id} must target CordisS SDK ${SDK_VERSION}`)

  const entries = requireRecord(source.entries, 'plugin entries', entryKeys)
  const normalizedEntries = {
    styles: uniqueList(entries.styles, 'plugin entry styles', (value, field) => requireFile(value, field, '.css')),
    assets: uniqueList(entries.assets, 'plugin entry assets', requireFile),
  }
  for (const side of ['backend', 'browser']) {
    if (entries[side] !== undefined) normalizedEntries[side] = requireFile(entries[side], `${side} entry`, '.mjs')
  }
  if (!normalizedEntries.backend && !normalizedEntries.browser) {
    throw new TypeError('Plugin entries must include a backend or browser module')
  }
  if ((normalizedEntries.styles.length || normalizedEntries.assets.length) && !normalizedEntries.browser) {
    throw new TypeError('Plugin styles and assets require a browser entry')
  }

  const declaredFiles = [normalizedEntries.backend, normalizedEntries.browser, ...normalizedEntries.styles, ...normalizedEntries.assets]
  const uniqueFiles = new Set([PLUGIN_MANIFEST_FILENAME])
  for (const file of declaredFiles.filter(Boolean)) {
    const key = file.toLowerCase()
    if (uniqueFiles.has(key)) throw new TypeError(`Plugin file names must be distinct: ${file}`)
    uniqueFiles.add(key)
  }

  const permissions = uniqueList(source.permissions, 'plugin permissions', (value, field) => requireToken(value, field, permissionPattern))
  const routeScopes = uniqueList(source.routeScopes, 'plugin route scopes', (value, field) => requireToken(value, field, scopePattern))
  const requires = serviceVersions(source.requires, 'required services')
  const provides = serviceVersions(source.provides, 'provided services')
  const configSchema = source.configSchema === undefined ? undefined : normalizeConfigSchema(source.configSchema)
  if (configSchema && !normalizedEntries.backend) throw new TypeError('Plugin configuration requires a backend entry')
  return Object.freeze({ id, version, sdkVersion, entries: Object.freeze(normalizedEntries), permissions, routeScopes, requires, provides,
    ...(configSchema && { configSchema }),
  })
}

export function assertServiceRequirements(manifest, availableServices = {}) {
  for (const [name, required] of Object.entries(manifest.requires)) {
    const requirement = `Plugin ${manifest.id} requires service ${name}@${required}`
    if (!Object.hasOwn(availableServices, name)) throw new Error(requirement)
    if (availableServices[name] !== required) throw new Error(`${requirement}. Incompatible service version.`)
  }
}
