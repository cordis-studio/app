import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, open, readlink, readdir, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import Ajv2020 from 'ajv/dist/2020.js'
import ts from 'typescript'
import { readLocalPlugin } from '../packages/plugin-sdk/sdk/local-package.mjs'
import { PLUGIN_MANIFEST_FILENAME } from '../packages/plugin-sdk/sdk/manifest.mjs'
import { identitySchemaVersion } from '../plugins/identity/src/database.js'

const factories = { 'model-services': 'createModelServicesPlugin', 'proxy-services': 'createProxyServicesPlugin' }
const packageLimit = 64 * 1024 * 1024
const selectionFile = 'selection.json'
const requiredSourceFiles = ['identity/identity.sqlite', 'plugin-state/state.sqlite', 'plugin-state/master.key']
const identityApplicationId = 0x43494453
const backupDirectory = /^\.cordiss-credential-backup-[A-Za-z0-9]{6}$/

class CutoverError extends Error {}
function fail(message) { throw new CutoverError(message) }

function inside(root, child) {
  const suffix = relative(root, child)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`)
}

async function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('Directory arguments must be absolute paths.')
  const actual = await realpath(path)
  if (!(await lstat(actual)).isDirectory()) fail('A required directory is unavailable.')
  return actual
}

async function exists(path) {
  try { await lstat(path); return true } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

async function withLock(path, operation) {
  try { await mkdir(path, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') fail('Cutover is locked. Confirm the prior offline command has stopped before clearing a stale lock.')
    throw error
  }
  try { return await operation() } finally { await rmdir(path) }
}

async function syncPath(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

async function tree(root, { sync = false } = {}) {
  const entries = new Map()
  async function visit(path) {
    const info = await lstat(path, { bigint: true })
    let target = ''
    if (info.isSymbolicLink()) {
      target = await readlink(path)
      if (isAbsolute(target) || !inside(root, resolve(dirname(path), target))) fail('Data contains an absolute or escaping symbolic link. Snapshot the target separately before cutover.')
      if (!inside(root, await realpath(path))) fail('Data contains a symbolic link to an external path.')
    } else if (info.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await visit(join(path, child))
    } else if (!info.isFile()) {
      fail('Data contains a socket, FIFO, or other special file. Stop all writers and resolve external mounts before staging.')
    }
    if (sync && !info.isSymbolicLink()) await syncPath(path)
    entries.set(relative(root, path), [info.dev, info.ino, info.size, info.mode, info.mtimeNs, info.ctimeNs, target].join(':'))
  }
  await visit(root)
  return entries
}

function sameTree(before, after) {
  return before.size === after.size && [...before].every(([path, signature]) => after.get(path) === signature)
}

function treeFingerprint(entries) {
  const digest = createHash('sha256')
  for (const entry of entries) digest.update(JSON.stringify(entry))
  return digest.digest('hex')
}

async function readRegular(path, limit) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(limit)) fail('A required manifest, record, or artifact is invalid or exceeds its size limit.')
    const bytes = await handle.readFile()
    const after = await lstat(path, { bigint: true })
    if (bytes.length !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
      fail('A staged file changed while being read. Freeze the release and stop all services before retrying.')
    }
    return bytes
  } finally { await handle.close() }
}

function verifyBackend(bytes, id) {
  const ast = ts.createSourceFile(`${id}.mjs`, bytes.toString('utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const bindings = new Map()
  const namedExports = new Map()
  for (const statement of ast.statements) {
    const exported = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
    if (ts.isVariableStatement(statement)) {
      for (const entry of statement.declarationList.declarations) {
        if (!ts.isIdentifier(entry.name)) continue
        const name = entry.name.text
        bindings.set(name, entry.initializer)
        if (exported) namedExports.set(name, name)
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      const name = statement.name.text
      bindings.set(name, statement)
      if (exported) namedExports.set(name, name)
    } else if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier &&
        statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const entry of statement.exportClause.elements) namedExports.set(entry.name.text, (entry.propertyName ?? entry.name).text)
    }
  }
  const marker = bindings.get(namedExports.get('credentialContractVersion'))
  const factory = bindings.get(namedExports.get(factories[id]))
  if (ast.parseDiagnostics.length || !marker || !ts.isNumericLiteral(marker) || marker.text !== '1' || !factory ||
      !(ts.isFunctionDeclaration(factory) || ts.isFunctionExpression(factory) || ts.isArrowFunction(factory))) {
    fail(`The built ${id} backend must export credentialContractVersion 1 and its plugin factory.`)
  }
}

async function snapshot(release, id) {
  const root = join(release, 'plugins', id)
  const { manifest, files } = await readLocalPlugin(root)
  if (manifest.id !== id || !files.backend) fail('The release does not contain the expected plugin package.')
  const paths = [
    [manifest.entries.backend, files.backend], [manifest.entries.browser, files.browser],
    ...manifest.entries.styles.map((name, index) => [name, files.styles[index]]),
    ...manifest.entries.assets.map((name, index) => [name, files.assets[index]]),
  ]
  let budget = packageLimit
  const parts = new Map()
  for (const [path, file] of paths) {
    if (!file) continue
    const bytes = await readRegular(file, budget)
    budget -= bytes.length
    parts.set(path, bytes)
  }
  verifyBackend(parts.get(manifest.entries.backend), id)
  return { manifest, parts }
}

function matchingGrants(declared, saved = []) {
  return Array.isArray(saved) && new Set(saved).size === declared.length && declared.every(grant => saved.includes(grant))
}

function validateRecord(record, manifest) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.enabled !== 'boolean' ||
      !matchingGrants(manifest.permissions, record.permissions) || !matchingGrants(manifest.routeScopes, record.scopes) ||
      (record.packageRevision !== undefined && (typeof record.packageRevision !== 'string' ||
        !/^revision-[A-Za-z0-9]{6}$/.test(record.packageRevision)))) {
    fail('An installed plugin record has invalid or different grants. Review it before cutover.')
  }
  const schema = manifest.configSchema
  if (!schema) {
    if (record.settings !== undefined) fail('The release omits a schema for existing plugin settings.')
    return
  }
  if (record.config !== undefined && (!record.config || typeof record.config !== 'object' || Array.isArray(record.config) ||
      Object.keys(schema.properties).some(name => Object.hasOwn(record.config, name)))) {
    fail('Editable plugin settings require separate, valid host configuration.')
  }
  if (record.settingsRevision !== undefined && (!Number.isSafeInteger(record.settingsRevision) || record.settingsRevision < 0)) {
    fail('The saved settings revision is invalid.')
  }
  const defaults = Object.fromEntries(Object.entries(schema.properties)
    .filter(([, field]) => Object.hasOwn(field, 'default')).map(([name, field]) => [name, field.default]))
  const validate = new Ajv2020({ addUsedSchema: false, ownProperties: true }).compile(schema)
  if (!validate(record.settings ?? defaults)) fail('Existing plugin settings do not match the new package schema.')
}

async function jsonFile(path) {
  try { return JSON.parse(await readRegular(path, 1024 * 1024)) } catch (error) {
    if (error instanceof CutoverError || error.code === 'ENOENT') throw error
    fail('A cutover control file or installed record is invalid.')
  }
}

async function stageInstallation(data, { manifest, parts }, { modelOnly = false } = {}) {
  const root = join(data, 'plugin-manager', manifest.id)
  const recordPath = join(root, 'installed.json')
  if (!await exists(root)) return { id: manifest.id, version: manifest.version, installed: false }
  if (await realpath(root) !== root || await realpath(recordPath) !== recordPath) fail('Installed plugin records cannot use symbolic links.')
  const record = await jsonFile(recordPath)
  validateRecord(record, manifest)
  const previousPackage = join(root, record.packageRevision ?? '', 'package')
  if (await realpath(previousPackage) !== previousPackage) fail('Installed package revisions cannot use symbolic links.')
  const { manifest: previousManifest } = await readLocalPlugin(previousPackage)
  if (previousManifest.id !== manifest.id) fail('An installed package does not match its plugin ID.')
  if (modelOnly) validateRecord(record, previousManifest)

  const revision = await mkdtemp(join(root, 'revision-'))
  const destination = join(revision, 'package')
  await mkdir(destination, { mode: 0o700 })
  for (const [path, bytes] of parts) {
    const output = join(destination, path)
    await mkdir(dirname(output), { recursive: true, mode: 0o700 })
    await writeFile(output, bytes, { mode: 0o600, flag: 'wx' })
  }
  await writeFile(join(destination, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' })
  // The cloned data directory is still private and unpublished here.
  await writeFile(recordPath, JSON.stringify({ ...record, packageRevision: basename(revision) }), { mode: 0o600 })
  return { id: manifest.id, version: manifest.version, installed: true, enabled: record.enabled }
}

export async function prepareCredentialCutover({ data, previousRelease, release, stage, modelOnly = false }, { afterStagePlugin } = {}) {
  if (typeof modelOnly !== 'boolean') fail('The model-only selection must be a boolean.')
  const [sourceData, previous, next] = await Promise.all([directory(data), directory(previousRelease), directory(release)])
  if (typeof stage !== 'string' || !isAbsolute(stage) || !basename(stage) || ['.', '..'].includes(basename(stage))) {
    fail('Stage must be a new absolute directory path.')
  }
  const stagePath = join(await directory(dirname(stage)), basename(stage))
  if (previous === next || [sourceData, previous, next].some(path => inside(path, stagePath) || inside(stagePath, path))) {
    fail('Retain distinct release directories and create the stage outside both releases and the source data.')
  }
  for (const path of [previous, next]) {
    if (!(await lstat(join(path, 'src', 'main.js'))).isFile()) fail('A release must contain its CordisS entry point.')
  }
  for (const name of requiredSourceFiles) {
    const path = join(sourceData, name)
    if (!await exists(path) || !(await lstat(path)).isFile()) fail('Source data must contain the identity database, plugin-state database and master key.')
  }
  return withLock(stagePath + '.prepare-lock', async () => {
    if (await exists(stagePath)) fail('The stage directory already exists.')
    const ids = modelOnly ? ['model-services'] : Object.keys(factories)
    const snapshots = await Promise.all(ids.map(id => snapshot(next, id)))
    const before = await tree(sourceData)
    const temp = await mkdtemp(join(dirname(stagePath), '.credential-cutover-'))
    try {
      const clone = join(temp, 'data')
      await cp(sourceData, clone, { recursive: true, force: false, errorOnExist: true,
        preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
      const plugins = []
      for (const packageSnapshot of snapshots) {
        const result = await stageInstallation(clone, packageSnapshot, { modelOnly })
        plugins.push(result)
        await afterStagePlugin?.(result.id)
      }
      if (!sameTree(before, await tree(sourceData))) fail('Source data changed during staging. Stop every writer and retry from a consistent snapshot.')
      const selector = { version: 1, selected: 'candidate', sealed: false, previous: { release: previous, data: sourceData },
        candidate: { release: next, data: join(stagePath, 'data') }, sourceFingerprint: treeFingerprint(before), plugins }
      await writeFile(join(temp, selectionFile), JSON.stringify(selector), { mode: 0o600, flag: 'wx' })
      await tree(temp, { sync: true })
      if (await exists(stagePath)) fail('The stage directory already exists.')
      await rename(temp, stagePath)
      await syncPath(dirname(stagePath))
      return selector.candidate
    } finally { await rm(temp, { recursive: true, force: true }) }
  })
}

async function writeSelection(root, record) {
  const work = await mkdtemp(join(root, '.selector-'))
  try {
    const path = join(work, selectionFile)
    await writeFile(path, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
    await syncPath(path)
    await rename(path, join(root, selectionFile))
    await syncPath(root)
  } finally { await rm(work, { recursive: true, force: true }) }
}

async function checkCandidateIdentity(data) {
  const file = join(data, 'identity', 'identity.sqlite')
  try {
    if (await realpath(data) !== data || await realpath(file) !== file || !(await lstat(file)).isFile()) throw new Error()
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(file, { readOnly: true })
    try {
      if (database.prepare('PRAGMA application_id').get().application_id !== identityApplicationId ||
          database.prepare('PRAGMA user_version').get().user_version !== identitySchemaVersion) throw new Error()
    } finally { database.close() }
  } catch {
    fail(`The stopped candidate must have a CordisS identity database already migrated to schema v${identitySchemaVersion}.`)
  }
}

async function aliasReady(path, target, conflict) {
  if (!await exists(path)) return false
  if ((await lstat(path)).isSymbolicLink() && await realpath(path).catch(() => undefined) === target) return true
  fail(conflict)
}

async function publicationArchive(source, journal) {
  if (typeof journal.backup !== 'string' || dirname(journal.backup) !== dirname(source) || !backupDirectory.test(basename(journal.backup)) ||
      typeof journal.sourceDevice !== 'string' || !/^\d+$/.test(journal.sourceDevice) ||
      typeof journal.sourceInode !== 'string' || !/^\d+$/.test(journal.sourceInode) || typeof journal.defaultReady !== 'boolean' ||
      !['publishing', 'restoring', 'published'].includes(journal.phase)) fail('The publication journal is invalid.')
  const backupInfo = await lstat(journal.backup)
  if (!backupInfo.isDirectory() || backupInfo.mode & 0o077) fail('The publication backup must remain a private directory.')
  const archived = join(journal.backup, 'data')
  const isOriginal = info => info.isDirectory() && String(info.dev) === journal.sourceDevice && String(info.ino) === journal.sourceInode
  const archivedExists = await exists(archived)
  if (archivedExists && !isOriginal(await lstat(archived, { bigint: true }))) fail('The private archive does not match the original data journal.')
  return { archived, archivedExists, isOriginal }
}

async function publish(root, record, afterStep) {
  if (record.selected !== 'candidate') fail('Only the candidate selector can be published.')
  const source = record.previous.data
  const target = record.candidate.data
  const parent = dirname(source)
  const defaultData = join(record.candidate.release, 'data')
  const conflict = 'Candidate release data must be absent or already point to the staged data.'
  if (await realpath(parent) !== parent || await realpath(record.candidate.release) !== record.candidate.release) {
    fail('Publication requires the original, canonical data and release paths.')
  }
  const defaultReady = defaultData !== source && await aliasReady(defaultData, target, conflict)
  await checkCandidateIdentity(target)

  let journal = record.publication
  const resuming = journal !== undefined
  if (journal?.phase === 'restoring') fail('Offline restore is incomplete. Retry restore before preparing another publication.')
  if (!journal) {
    const original = await lstat(source, { bigint: true })
    const sourceParent = await lstat(parent, { bigint: true })
    if (!original.isDirectory() || original.dev !== sourceParent.dev) {
      fail('Original data must be a directory that can be renamed within its parent filesystem. Leave mounted data offline and resolve the mount first.')
    }
    if (record.sourceFingerprint && treeFingerprint(await tree(source)) !== record.sourceFingerprint) {
      fail('Original data changed after staging. Prepare a new offline snapshot before publication.')
    }
    const backup = await mkdtemp(join(parent, '.cordiss-credential-backup-'))
    await syncPath(backup)
    await syncPath(parent)
    journal = { backup, sourceDevice: String(original.dev), sourceInode: String(original.ino), defaultReady, phase: 'publishing' }
    record.publication = journal
    await writeSelection(root, record)
    await afterStep?.('journal')
  }
  const { archived, archivedExists, isOriginal } = await publicationArchive(source, journal)
  if (!archivedExists) {
    if (journal.phase === 'published' || !isOriginal(await lstat(source, { bigint: true }))) fail('The original data no longer matches the publication journal.')
    if (resuming && record.sourceFingerprint && treeFingerprint(await tree(source)) !== record.sourceFingerprint) {
      fail('Original data changed after staging. Restore without publishing and prepare a new offline snapshot.')
    }
    try { await rename(source, archived) } catch (error) {
      if (['EXDEV', 'EBUSY', 'EPERM'].includes(error.code)) {
        fail('The offline data directory could not be renamed on its parent filesystem. Resolve the mount before retrying publication; do not launch an old release.')
      }
      throw error
    }
    await syncPath(journal.backup)
    await syncPath(parent)
    await afterStep?.('archive')
  }
  if (!isOriginal(await lstat(archived, { bigint: true }))) fail('The private archive does not match the original data journal.')

  for (const alias of new Set([source, defaultData])) {
    if (!await aliasReady(alias, target, 'A published data alias is occupied. No existing directory or file was replaced.')) {
      await symlink(target, alias, 'dir')
      await syncPath(dirname(alias))
      await afterStep?.('alias')
    }
  }
  if (journal.phase !== 'published') {
    journal.phase = 'published'
    record.sealed = true
    await writeSelection(root, record)
  }
  return record.candidate
}

async function restorePublication(root, record) {
  const journal = record.publication
  const source = record.previous.data
  const target = record.candidate.data
  const defaultData = join(record.candidate.release, 'data')
  const { archived, archivedExists, isOriginal } = await publicationArchive(source, journal)
  const conflict = 'An offline restore path is occupied. No existing directory or file was replaced.'
  const sourceLinked = archivedExists && await aliasReady(source, target, conflict)
  if (!archivedExists && !isOriginal(await lstat(source, { bigint: true }))) fail('The original data no longer matches the publication journal.')
  const removeDefault = defaultData !== source && !journal.defaultReady && await aliasReady(defaultData, target, conflict)
  if (journal.phase !== 'restoring') {
    journal.phase = 'restoring'
    await writeSelection(root, record)
  }
  if (removeDefault) {
    await unlink(defaultData)
    await syncPath(dirname(defaultData))
  }
  if (archivedExists) {
    if (sourceLinked) await unlink(source)
    await rename(archived, source)
    await syncPath(journal.backup)
    await syncPath(dirname(source))
  }
  delete record.publication
  record.selected = 'previous'
  await writeSelection(root, record)
  await rmdir(journal.backup).catch(() => {})
  return record.previous
}

export async function selectCredentialCutover(stage, command = 'selection', { afterPublishStep } = {}) {
  const root = await directory(stage)
  async function readSelection() {
    const record = await jsonFile(join(root, selectionFile))
    if (record?.version !== 1 || !['candidate', 'previous'].includes(record.selected) || typeof record.sealed !== 'boolean' ||
        (record.sealed || record.publication) && record.selected !== 'candidate' || record.publication?.phase === 'published' && !record.sealed ||
        record.sourceFingerprint !== undefined && (typeof record.sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(record.sourceFingerprint)) ||
        record.candidate?.data !== join(root, 'data') ||
        ![record.previous, record.candidate].every(pair => typeof pair?.release === 'string' && isAbsolute(pair.release) &&
          typeof pair.data === 'string' && isAbsolute(pair.data))) fail('The cutover selector is invalid.')
    return record
  }

  if (command === 'selection') {
    const record = await readSelection()
    if (record.publication && record.publication.phase !== 'published') fail('Offline cutover is incomplete. Retry the interrupted publish or restore before starting CordisS.')
    return record[record.selected]
  }
  if (!['restore', 'seal', 'publish'].includes(command)) fail('Unknown cutover selector operation.')
  return withLock(join(root, '.selection-lock'), async () => {
    const record = await readSelection()
    if (command === 'publish') return publish(root, record, afterPublishStep)
    if (command === 'restore') {
      if (record.sealed) fail('The stage is sealed. Restore forward with the newest data and a compatible release.')
      if (record.publication) return restorePublication(root, record)
      record.selected = 'previous'
    } else {
      if (record.selected !== 'candidate') fail('Only the candidate selector can be sealed.')
      if (record.publication && record.publication.phase !== 'published') fail('Offline publication is incomplete. Retry publish before starting CordisS.')
      record.sealed = true
    }
    await writeSelection(root, record)
    return record[record.selected]
  })
}

async function main() {
  let args
  try {
    args = parseArgs({ allowPositionals: true, options: {
      offline: { type: 'boolean' }, data: { type: 'string' }, 'previous-release': { type: 'string' },
      release: { type: 'string' }, stage: { type: 'string' }, 'model-only': { type: 'boolean' },
    } })
  } catch { fail('Invalid CLI arguments.') }
  const { positionals: [command, ...extra], values } = args
  if (extra.length || !values.stage || !['prepare', 'selection', 'seal', 'restore', 'publish'].includes(command)) {
    fail('Use prepare, selection, seal, restore, or publish with --stage. Prepare also requires --data, --previous-release, and --release.')
  }
  if (command !== 'selection' && values.offline !== true) fail('Mutating commands require --offline after every service and writer is stopped.')
  if (command === 'prepare' && (!values.data || !values['previous-release'] || !values.release)) fail('Prepare requires all four directory arguments.')
  if (command !== 'prepare' && (values.data || values['previous-release'] || values.release || values['model-only'])) fail('Only prepare takes source and release directories or --model-only.')
  const selected = command === 'prepare'
    ? await prepareCredentialCutover({ ...values, previousRelease: values['previous-release'], modelOnly: values['model-only'] === true })
    : await selectCredentialCutover(values.stage, command)
  process.stdout.write(JSON.stringify(selected) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main() } catch (error) {
    process.stderr.write((error instanceof CutoverError ? error.message : 'Cutover failed. Check the offline paths, permissions and built packages.') + '\n')
    process.exitCode = 1
  }
}
