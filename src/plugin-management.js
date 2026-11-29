import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { PLUGIN_MANIFEST_FILENAME } from '@cordiss/plugin-sdk'
import Ajv2020 from 'ajv/dist/2020.js'
import { readLocalPlugin } from '../packages/plugin-sdk/sdk/local-package.mjs'
import { httpResponse } from './host.js'
import { validateReleaseManagedPlugins } from './release-managed-plugins.js'

const pluginId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const packageLimit = 64 * 1024 * 1024
const optionsFile = 'installed.json'
const packageFolder = 'package'
const permission = 'plugins:develop'
const ajv = new Ajv2020({ addUsedSchema: false, ownProperties: true })
const validators = new WeakMap()

class ManagementError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

function safeText(value, fallback, limit) {
  if (typeof value === 'string') return value.trim().slice(0, limit) || fallback
  const translations = Object.fromEntries(['zh-CN', 'en'].map(locale =>
    [locale, typeof value?.[locale] === 'string' ? value[locale].trim().slice(0, limit) : ''])
    .filter(([, text]) => text))
  return Object.keys(translations).length ? translations : fallback
}

function display(manifest, options = {}) {
  return {
    id: manifest.id,
    version: manifest.version,
    label: safeText(options.label, manifest.id, 120),
    description: safeText(options.description, '', 1200),
  }
}

function installOptions(entry) {
  return {
    trusted: true,
    permissions: entry.permissions ?? [],
    scopes: entry.scopes ?? [],
    config: entry.settings === undefined ? entry.config : { ...entry.config, ...entry.settings },
  }
}

function recordObject(value) {
  return value !== null && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))
}

function validateSettings(schema, candidate) {
  if (!validators.has(schema)) validators.set(schema, ajv.compile(schema))
  if (!recordObject(candidate) || !validators.get(schema)(candidate)) throw new ManagementError(400, 'invalid_configuration')
  return structuredClone(candidate)
}

function initialSettings(manifest, record) {
  const { configSchema: schema } = manifest
  if (!schema) return {}
  if (record.config !== undefined && (!recordObject(record.config) ||
      Object.keys(schema.properties).some(key => Object.hasOwn(record.config, key)))) {
    throw new Error('Editable plugin settings must be separate from host-supplied configuration')
  }
  const defaults = Object.fromEntries(Object.entries(schema.properties).filter(([, field]) => Object.hasOwn(field, 'default'))
    .map(([name, field]) => [name, field.default]))
  const settingsRevision = record.settingsRevision ?? 0
  if (settingsRevision < 0 || !Number.isSafeInteger(settingsRevision)) throw new Error('Invalid plugin settings revision')
  return { settings: validateSettings(schema, record.settings ?? defaults), settingsRevision }
}

function equalGrants(declared, configured) {
  if (!Array.isArray(configured)) return false
  const grants = new Set(configured)
  return grants.size === declared.length && declared.every(grant => grants.has(grant))
}

function requireGrants(manifest, entry) {
  if (!equalGrants(manifest.permissions, entry.permissions ?? []) ||
      !equalGrants(manifest.routeScopes, entry.scopes ?? [])) {
    throw new Error('Plugin source must have explicitly matching grants')
  }
}

async function readPackageBytes(file, limit) {
  // The publisher may rebuild while the store is open. Never copy a symlink,
  // an unbounded replacement, or bytes from an unexpected path.
  if (await realpath(file) !== file) throw new Error('Plugin source changed path')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error('Invalid plugin package file size')

    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new Error('Plugin source changed while copying')
      offset += bytesRead
    }
    const after = await lstat(file, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || await realpath(file) !== file) {
      throw new Error('Plugin source changed while copying')
    }
    return bytes
  } finally {
    await handle.close()
  }
}

async function stagePackage(source, destination) {
  const { manifest, files } = await readLocalPlugin(source.directory)
  requireGrants(manifest, source)
  if (manifest.id !== source.manifest.id || manifest.version !== source.manifest.version) {
    throw new ManagementError(409, 'conflict')
  }
  const declared = [
    [manifest.entries.backend, files.backend],
    [manifest.entries.browser, files.browser],
    ...manifest.entries.styles.map((name, index) => [name, files.styles[index]]),
    ...manifest.entries.assets.map((name, index) => [name, files.assets[index]]),
  ]
  let budget = packageLimit
  await mkdir(destination, { mode: 0o700 })
  for (const [name, file] of declared) {
    if (!file) continue
    const bytes = await readPackageBytes(file, budget)
    budget -= bytes.length
    const output = join(destination, name)
    await mkdir(dirname(output), { mode: 0o700, recursive: true })
    await writeFile(output, bytes, { mode: 0o600, flag: 'wx' })
  }
  await writeFile(join(destination, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' })
  return manifest
}

async function writeInstalled(directory, record) {
  const temporary = await mkdtemp(join(directory, '.state-'))
  try {
    const path = join(temporary, optionsFile)
    const handle = await open(path, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(record))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(path, join(directory, optionsFile))
  } finally {
    await rm(temporary, { force: true, recursive: true }).catch(() => {})
  }
}

function requireId(id) {
  if (typeof id !== 'string' || id.length > 120 || !pluginId.test(id)) {
    throw new ManagementError(400, 'invalid_input')
  }
  return id
}

function requestedId(input) {
  if (!recordObject(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'id')) {
    throw new ManagementError(400, 'invalid_input')
  }
  return requireId(input.id)
}

function newerVersion(next, current) {
  const parse = value => {
    const [withoutBuild] = value.split('+', 1)
    const dash = withoutBuild.indexOf('-')
    return { numbers: (dash < 0 ? withoutBuild : withoutBuild.slice(0, dash)).split('.').map(BigInt),
      pre: dash < 0 ? null : withoutBuild.slice(dash + 1).split('.') }
  }
  const a = parse(next), b = parse(current)
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i]
  if (a.pre === null || b.pre === null) return a.pre === null && b.pre !== null
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === b.pre[i]) continue
    const x = /^\d+$/.test(a.pre[i]), y = /^\d+$/.test(b.pre[i])
    if (x && y) return BigInt(a.pre[i]) > BigInt(b.pre[i])
    if (x !== y) return !x
    return a.pre[i] > b.pre[i]
  }
  return a.pre.length > b.pre.length
}

function installedPackageRoot(root, record) {
  if (record.packageRevision === undefined) return join(root, packageFolder)
  if (typeof record.packageRevision !== 'string' || !/^revision-[A-Za-z0-9]{6}$/.test(record.packageRevision)) {
    throw new Error('Invalid installed package revision')
  }
  return join(root, record.packageRevision, packageFolder)
}

export function createPluginManager({ catalog, dataDirectory, store = [], core = [], bundledCore = [], excluded = [], preflightUpdate, releaseManaged }) {
  const directory = join(dataDirectory, 'plugin-manager')
  const sources = new Map()
  const installed = new Map()
  const enabled = new Set()
  const system = new Map(core.map(entry => [entry.id, display(entry, entry)]))
  const excludedIds = new Set(excluded)
  const releaseManagedPlugins = validateReleaseManagedPlugins(releaseManaged)
  let startPromise
  let queue = Promise.resolve()
  let closed = false

  function configured() {
    const locked = new Map(system)
    for (const manifest of catalog.listActiveManifests()) {
      if (!excludedIds.has(manifest.id) && !installed.has(manifest.id)) locked.set(manifest.id, display(manifest))
    }
    return locked
  }

  function view() {
    const locked = configured()
    return {
      installed: [
        ...[...locked.values()].map(entry => ({ ...entry, enabled: installed.get(entry.id)?.builtin ? enabled.has(entry.id) : true,
          mutable: false, core: system.has(entry.id) })),
        ...[...installed.values()].filter(entry => !entry.builtin).map(({ manifest, record }) => ({
          ...display(manifest, record), enabled: enabled.has(manifest.id), mutable: true,
          ...(sources.has(manifest.id) && newerVersion(sources.get(manifest.id).manifest.version, manifest.version) &&
            equalGrants(sources.get(manifest.id).manifest.permissions, record.permissions ?? []) &&
            equalGrants(sources.get(manifest.id).manifest.routeScopes, record.scopes ?? []) &&
            { updateAvailable: true }),
        })),
      ],
      store: [...sources.values()].filter(({ manifest }) => !locked.has(manifest.id))
        .map(source => ({ ...display(source.manifest, source), installed: installed.has(source.manifest.id) })),
    }
  }

  function detail(id) {
    const entry = installed.get(id)
    if (!entry) {
      const metadata = configured().get(id)
      if (!metadata) throw new ManagementError(404, 'not_found')
      return { plugin: { ...metadata, enabled: true, mutable: false, core: system.has(id) }, configuration: null }
    }
    const { manifest, record } = entry
    return {
      plugin: { ...display(manifest, record), enabled: enabled.has(id), mutable: !entry.builtin, core: Boolean(entry.builtin) },
      configuration: manifest.configSchema ? {
        schema: manifest.configSchema, value: record.settings, revision: record.settingsRevision,
      } : null,
    }
  }

  function start() {
    startPromise ??= (async () => {
      await mkdir(directory, { mode: 0o700, recursive: true })
      if (!(await lstat(directory)).isDirectory()) throw new Error('Plugin installation storage must be a directory')

      const bundledCoreIds = new Set(bundledCore.map(source => source.id))
      for (const source of store) {
        let manifest
        try {
          ({ manifest } = await readLocalPlugin(source.directory))
        } catch (error) {
          if (error.code === 'ENOENT') continue
          throw error
        }
        if (bundledCoreIds.has(manifest.id) || excludedIds.has(manifest.id)) continue
        requireGrants(manifest, source)
        initialSettings(manifest, { config: source.config })
        if (system.has(manifest.id) || sources.has(manifest.id)) throw new Error('Duplicate plugin store entry')
        sources.set(manifest.id, { ...source, manifest })
      }

      // A bundled core plugin keeps the regular SDK lifecycle and settings
      // editor, but cannot be installed, disabled, or removed by mistake.
      // Read legacy installed settings in place, leaving their package and
      // record untouched until an administrator changes configuration.
      for (const source of bundledCore) {
        const { manifest } = await readLocalPlugin(source.directory)
        if (manifest.id !== source.id || !system.has(manifest.id) || sources.has(manifest.id)) {
          throw new Error('Invalid bundled core plugin')
        }
        requireGrants(manifest, source)
        system.set(manifest.id, display(manifest, source))
        if (catalog.listActiveManifests().some(active => active.id === manifest.id)) continue
        const root = join(directory, manifest.id)
        let record
        try {
          const info = await lstat(root)
          if (!info.isDirectory()) throw new Error('Invalid bundled core settings directory')
          record = JSON.parse(await readFile(join(root, optionsFile), 'utf8'))
          requireGrants(manifest, record)
          if (manifest.configSchema) Object.assign(record, initialSettings(manifest, record))
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          try {
            await lstat(root)
            throw new Error('Bundled core settings record is missing')
          } catch (rootError) {
            if (rootError.code !== 'ENOENT') throw rootError
          }
          record = { label: source.label, description: source.description,
            permissions: source.permissions ?? [], scopes: source.scopes ?? [], config: source.config,
            enabled: true, ...initialSettings(manifest, { config: source.config }) }
        }
        const entry = { manifest, record, root, packageRoot: source.directory, builtin: true }
        installed.set(manifest.id, entry)
        await catalog.install(source.directory, installOptions(record))
        enabled.add(manifest.id)
      }

      const locked = configured()
      for (const id of (await readdir(directory)).sort()) {
        if (!pluginId.test(id) || locked.has(id) || excludedIds.has(id)) continue
        const root = join(directory, id)
        try {
          if (!(await lstat(root)).isDirectory()) continue
          const metadata = join(root, optionsFile)
          if (!(await lstat(metadata)).isFile()) continue
          const record = JSON.parse(await readFile(metadata, 'utf8'))
          const packageRoot = installedPackageRoot(root, record)
          if (!(await lstat(packageRoot)).isDirectory()) continue
          const { manifest } = await readLocalPlugin(packageRoot)
          if (manifest.id !== id || typeof record.enabled !== 'boolean') continue
          requireGrants(manifest, record)
          if (manifest.configSchema) Object.assign(record, initialSettings(manifest, record))
          else {
            delete record.settings
            delete record.settingsRevision
          }
          installed.set(id, { manifest, record, root, packageRoot })
        } catch {
          console.error('CordisS skipped an invalid installed plugin record:', id)
        }
      }
      // Only a package whose installed revision matches the release's sealed
      // baseline may use the corresponding bundled build. Its record and
      // data stay in place, so an older Host can still load the old package.
      for (const [id, expectedRevision] of Object.entries(releaseManagedPlugins)) {
        const entry = installed.get(id), source = sources.get(id)
        if (!entry || entry.builtin || !source) continue
        const previous = await catalog.prepare(entry.packageRoot, installOptions(entry.record))
        if (previous.revision !== expectedRevision) continue
        requireGrants(source.manifest, entry.record)
        if (Boolean(source.manifest.configSchema) !== Boolean(entry.manifest.configSchema)) throw new Error('Release plugin configuration changed')
        if (source.manifest.configSchema) validateSettings(source.manifest.configSchema, entry.record.settings)
        const next = await catalog.prepare(source.directory, installOptions(entry.record))
        if (next.revision === previous.revision) continue
        if (preflightUpdate) {
          const backend = next.manifest.entries.backend
          await preflightUpdate({ manifest: next.manifest, modulePath: backend && join(source.directory, backend) })
        }
        entry.manifest = next.manifest
        entry.packageRoot = source.directory
        entry.releaseSnapshot = next
      }
      for (const [id, entry] of installed) {
        const { record, packageRoot, builtin } = entry
        if (builtin || !record.enabled) continue
        try {
          if (entry.releaseSnapshot) await catalog.activate(entry.releaseSnapshot)
          else await catalog.install(packageRoot, installOptions(record))
          enabled.add(id)
        } catch {
          if (entry.releaseSnapshot) throw new Error('Release-managed plugin could not start: ' + id)
          console.error('CordisS could not activate an installed plugin:', id)
        }
      }
    })()
    return startPromise
  }

  async function stillAuthorized(context) {
    if (typeof context.reauthorize !== 'function' || !await context.reauthorize()) {
      throw new ManagementError(403, 'forbidden')
    }
  }

  async function install(id, context) {
    if (installed.has(id) || configured().has(id)) throw new ManagementError(409, 'conflict')
    const source = sources.get(id)
    if (!source) throw new ManagementError(404, 'not_found')
    const root = join(directory, id)
    try {
      await lstat(root)
      throw new ManagementError(409, 'conflict')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const staged = await mkdtemp(join(directory, '.install-'))
    try {
      const packageRoot = join(staged, packageFolder)
      const manifest = await stagePackage(source, packageRoot)
      const record = {
        label: safeText(source.label, id, 120),
        description: safeText(source.description, '', 1200),
        permissions: source.permissions ?? [],
        scopes: source.scopes ?? [],
        config: source.config,
        enabled: true,
        ...initialSettings(manifest, { config: source.config }),
      }
      await writeInstalled(staged, record)
      const snapshot = await catalog.prepare(packageRoot, installOptions(record))
      await stillAuthorized(context)
      await catalog.activate(snapshot)
      try {
        await stillAuthorized(context)
        await rename(staged, root)
      } catch (error) {
        await catalog.uninstall(id).catch(() => {})
        throw error
      }
      installed.set(id, { manifest, record, root, packageRoot: join(root, packageFolder) })
      enabled.add(id)
    } finally {
      await rm(staged, { force: true, recursive: true }).catch(() => {})
    }
  }

  async function changeEnabled(id, active, context) {
    const entry = installed.get(id)
    if (entry?.builtin) throw new ManagementError(403, 'forbidden')
    if (!entry) {
      if (configured().has(id)) throw new ManagementError(403, 'forbidden')
      throw new ManagementError(404, 'not_found')
    }
    const record = { ...entry.record, enabled: active }
    if (active) {
      if (enabled.has(id)) return
      if (!(await lstat(entry.packageRoot)).isDirectory()) throw new ManagementError(409, 'conflict')
      const snapshot = await catalog.prepare(entry.packageRoot, installOptions(record))
      if (snapshot.manifest.id !== id || snapshot.manifest.version !== entry.manifest.version) {
        throw new ManagementError(409, 'conflict')
      }
      await stillAuthorized(context)
      await catalog.activate(snapshot)
      try {
        await stillAuthorized(context)
        await writeInstalled(entry.root, record)
      } catch (error) {
        await catalog.uninstall(id).catch(() => {})
        throw error
      }
      entry.record = record
      enabled.add(id)
    } else {
      await stillAuthorized(context)
      await writeInstalled(entry.root, record)
      entry.record = record
      try {
        if (enabled.has(id)) await catalog.uninstall(id)
      } finally {
        enabled.delete(id)
      }
    }
  }

  async function update(id, context) {
    const entry = installed.get(id)
    const source = sources.get(id)
    if (!entry || entry.builtin || !source) throw new ManagementError(404, 'not_found')
    if (!newerVersion(source.manifest.version, entry.manifest.version)) throw new ManagementError(409, 'conflict')
    // Updates may not silently acquire new host privileges or discard settings.
    if (!equalGrants(source.manifest.permissions, entry.record.permissions ?? []) ||
        !equalGrants(source.manifest.routeScopes, entry.record.scopes ?? [])) throw new ManagementError(409, 'conflict')
    if (Boolean(source.manifest.configSchema) !== Boolean(entry.manifest.configSchema)) {
      throw new ManagementError(409, 'conflict')
    }
    if (source.manifest.configSchema) validateSettings(source.manifest.configSchema, entry.record.settings)
    const revisionRoot = await mkdtemp(join(entry.root, 'revision-'))
    let committed = false
    try {
      const candidateRoot = join(revisionRoot, packageFolder)
      const manifest = await stagePackage(source, candidateRoot)
      const nextRecord = { ...entry.record, label: safeText(source.label, id, 120),
        description: safeText(source.description, '', 1200), packageRevision: basename(revisionRoot) }
      const next = await catalog.prepare(candidateRoot, installOptions(nextRecord))
      const previous = enabled.has(id) ? await catalog.prepare(entry.packageRoot, installOptions(entry.record)) : null
      await stillAuthorized(context)
      if (preflightUpdate) {
        const entry = next.manifest.entries.backend
        await preflightUpdate({ manifest: next.manifest, modulePath: entry && join(candidateRoot, entry) })
        await stillAuthorized(context)
      }
      try {
        if (previous) {
          await catalog.uninstall(id)
          enabled.delete(id)
          await catalog.activate(next)
          enabled.add(id)
        }
        await stillAuthorized(context)
        await writeInstalled(entry.root, nextRecord)
      } catch (error) {
        if (previous) {
          try {
            await catalog.uninstall(id)
            await catalog.activate(previous)
            enabled.add(id)
          } catch {
            enabled.delete(id)
            console.error('CordisS could not restore the previous plugin version:', id)
          }
        }
        throw error
      }
      entry.manifest = manifest
      entry.record = nextRecord
      entry.packageRoot = candidateRoot
      committed = true
    } finally {
      if (!committed) await rm(revisionRoot, { force: true, recursive: true }).catch(() => {})
    }
  }

  async function replaceConfig(id, context) {
    const entry = installed.get(id)
    if (!entry || !entry.manifest.configSchema) {
      if (!entry && !configured().has(id)) throw new ManagementError(404, 'not_found')
      throw new ManagementError(403, 'forbidden')
    }
    const input = context.input
    if (!recordObject(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'value') || !Object.hasOwn(input, 'revision') ||
        !Number.isSafeInteger(input.revision) || input.revision < 0) throw new ManagementError(400, 'invalid_input')
    if (input.revision !== entry.record.settingsRevision) throw new ManagementError(409, 'conflict')
    const settings = validateSettings(entry.manifest.configSchema, input.value)
    if (isDeepStrictEqual(settings, entry.record.settings)) return detail(id)
    if (input.revision === Number.MAX_SAFE_INTEGER) throw new ManagementError(409, 'conflict')
    const record = { ...entry.record, settings, settingsRevision: input.revision + 1 }

    if (entry.builtin) {
      // The first settings edit creates state without creating or replacing a
      // user-installed package. Never overwrite an existing invalid record.
      try { await mkdir(entry.root, { mode: 0o700 }) } catch (error) {
        if (error.code !== 'EEXIST' || !(await lstat(entry.root)).isDirectory()) throw error
      }
    }

    if (enabled.has(id)) {
      const previous = await catalog.prepare(entry.packageRoot, installOptions(entry.record))
      const next = await catalog.prepare(entry.packageRoot, installOptions(record))
      if (!isDeepStrictEqual(previous.manifest, entry.manifest) || !isDeepStrictEqual(next.manifest, entry.manifest)) {
        throw new ManagementError(409, 'conflict')
      }
      await stillAuthorized(context)
      try {
        await catalog.uninstall(id)
        enabled.delete(id)
        await catalog.activate(next)
        enabled.add(id)
        await stillAuthorized(context)
        await writeInstalled(entry.root, record)
      } catch (error) {
        try {
          await catalog.uninstall(id)
          await catalog.activate(previous)
          enabled.add(id)
        } catch {
          enabled.delete(id)
          console.error('CordisS could not restore the previous plugin configuration:', id)
        }
        throw error
      }
    } else {
      await stillAuthorized(context)
      await writeInstalled(entry.root, record)
    }
    entry.record = record
    return detail(id)
  }

  function run(operation) {
    const result = queue.then(async () => {
      if (closed) throw new ManagementError(503, 'unavailable')
      await start()
      return operation()
    })
    queue = result.catch(() => {})
    return result
  }

  function route(operation) {
    return async (_request, context) => {
      if (context.principal?.kind !== 'user' || context.principal.credential?.kind !== 'session') {
        return httpResponse(403, { error: 'forbidden' })
      }
      try {
        return await run(async () => {
          await stillAuthorized(context)
          return operation ? operation(context) : view()
        })
      } catch (error) {
        return error instanceof ManagementError
          ? httpResponse(error.status, { error: error.code })
          : httpResponse(500, { error: 'operation_failed' })
      }
    }
  }

  function managementAction(operation) {
    return route(async context => {
      await operation(requestedId(context.input), context)
      return view()
    })
  }

  return {
    start,
    close() {
      closed = true
      return queue
    },
    component: {
      name: 'plugin-manager',
      inject: ['platformRoutes'],
      apply(ctx) {
        const options = { permission, method: 'POST', body: 'json' }
        ctx.platformRoutes.register('catalog', { permission }, route())
        ctx.platformRoutes.register('install', options, managementAction(install))
        ctx.platformRoutes.register('enable', options, managementAction((id, context) => changeEnabled(id, true, context)))
        ctx.platformRoutes.register('disable', options, managementAction((id, context) => changeEnabled(id, false, context)))
        ctx.platformRoutes.register('update', options, managementAction(update))
        ctx.platformRoutes.register('detail/:id', { permission }, route(context => detail(requireId(context.params.id))))
        ctx.platformRoutes.register('config/:id', options, route(context => replaceConfig(requireId(context.params.id), context)))
      },
    },
  }
}
