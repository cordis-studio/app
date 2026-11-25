import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { prepareCredentialCutover, selectCredentialCutover } from '../scripts/credential-cutover.mjs'

const run = promisify(execFile)
const commandFile = fileURLToPath(new URL('../scripts/credential-cutover.mjs', import.meta.url))
const identities = [['model-services', 'createModelServicesPlugin'], ['proxy-services', 'createProxyServicesPlugin']]
const identityPath = 'identity/identity.sqlite'
const identityApplication = 0x43494453
const offlineFiles = [
  'identity/identity.sqlite', 'identity/identity.sqlite-wal', 'identity/identity.sqlite-shm', 'identity/identity.sqlite.credential-key',
  'plugin-state/state.sqlite', 'plugin-state/state.sqlite-wal', 'plugin-state/state.sqlite-shm', 'plugin-state/master.key',
  'model-services/cli-proxy/auth/google.json', 'storage/.hidden', 'storage/folder/user.txt', 'tasks/queue.json',
  'private-vault/store', 'other-plugin/.settings',
]

async function put(path, bytes) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, bytes, { mode: 0o600 })
}

async function createPackage(root, id, factory, candidate) {
  const model = id === 'model-services'
  const permissions = model ? ['device:read'] : ['device:read', 'plugins:develop']
  const defaultPort = 9090
  const configSchema = model ? {} : { configSchema: { type: 'object', properties: {
    localPort: { type: 'integer', title: 'Port', default: defaultPort },
  }, required: ['localPort'], additionalProperties: false } }
  const version = candidate ? '1.3.0' : '1.2.0'
  const manifest = { id, version, sdkVersion: '1.0.0', permissions, ...configSchema,
    entries: { backend: 'dist/backend.mjs', browser: 'dist/browser.mjs', styles: ['dist/style.css'] } }
  const marker = !candidate ? 'export const credentialContractVersion = 0;' : model
    ? 'var v = 1; export { v as credentialContractVersion };' : 'export const credentialContractVersion = 1;'
  // Offline verification must parse and copy these packages without importing them.
  await Promise.all([
    put(join(root, 'cordiss.plugin.json'), JSON.stringify(manifest)),
    put(join(root, 'dist', 'backend.mjs'), `${marker}\nexport function ${factory}() {}\nthrow new Error('Executable fixture must stay offline');`),
    put(join(root, 'dist', 'browser.mjs'), `// browser release ${version}`),
    put(join(root, 'dist', 'style.css'), `/* ${version} */`),
  ])
  return permissions
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'credential-cutover-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dirs = { data: join(root, 'original-data'), previousRelease: join(root, 'previous'), release: join(root, 'candidate'), stage: join(root, 'stage') }
  const originalFiles = new Map()
  for (const relative of offlineFiles) {
    const data = Buffer.from(`binary fixture\0${relative}\n`)
    await put(join(dirs.data, relative), data)
    originalFiles.set(relative, data)
  }
  await put(join(dirs.previousRelease, 'src', 'main.js'), '// retained old release')
  await put(join(dirs.release, 'src', 'main.js'), '// new release')
  await chmod(join(dirs.data, 'identity'), 0o700)
  await symlink('folder/user.txt', join(dirs.data, 'storage', 'internal-link'))
  for (const [id, factory] of identities) {
    const root = join(dirs.data, 'plugin-manager', id)
    const packageRevision = 'revision-ABC321'
    const permissions = await createPackage(join(root, packageRevision, 'package'), id, factory, false)
    await createPackage(join(dirs.release, 'plugins', id), id, factory, true)
    const prior = { enabled: id === 'model-services', permissions, scopes: [], config: { privateValue: 'fixture-value' },
      ...(id === 'proxy-services' && { settings: { localPort: 49090 }, settingsRevision: 7 }),
      packageRevision, label: 'Retain label' }
    const relative = `plugin-manager/${id}/installed.json`
    const record = Buffer.from(JSON.stringify(prior))
    await put(join(dirs.data, relative), record)
    originalFiles.set(relative, record)
  }
  return { root, dirs, originalFiles }
}

async function assertSourceUnchanged({ dirs, originalFiles }) {
  for (const [relative, expected] of originalFiles) assert.deepEqual(await readFile(join(dirs.data, relative)), expected)
  for (const [id] of identities) {
    assert.deepEqual((await readdir(join(dirs.data, 'plugin-manager', id))).sort(), ['installed.json', 'revision-ABC321'])
  }
  assert.equal(await readFile(join(dirs.previousRelease, 'src', 'main.js'), 'utf8'), '// retained old release')
}

test('failed first staging leaves both original releases and all source data intact; retry stages both packages', async t => {
  const setup = await fixture(t)
  const { dirs, root, originalFiles } = setup
  await assert.rejects(prepareCredentialCutover(dirs, { afterStagePlugin(id) {
    assert.equal(id, 'model-services')
    throw new Error('simulated failure between plugin snapshots')
  } }), /simulated failure/)
  await assert.rejects(lstat(dirs.stage), { code: 'ENOENT' })
  assert.deepEqual((await readdir(root)).sort(), ['candidate', 'original-data', 'previous'])
  await assertSourceUnchanged(setup)

  const selected = await prepareCredentialCutover(dirs)
  assert.deepEqual(selected, { release: dirs.release, data: join(dirs.stage, 'data') })
  assert.deepEqual(await selectCredentialCutover(dirs.stage), selected)
  for (const relative of offlineFiles) {
    assert.deepEqual(await readFile(join(selected.data, relative)), originalFiles.get(relative))
    assert.equal((await lstat(join(selected.data, relative))).mode & 0o777, 0o600)
  }
  assert.equal(await readlink(join(selected.data, 'storage', 'internal-link')), 'folder/user.txt')
  assert.equal(await readFile(join(selected.data, 'storage', 'internal-link'), 'utf8'), originalFiles.get('storage/folder/user.txt').toString())
  for (const [id] of identities) {
    const packageDir = join(selected.data, 'plugin-manager', id)
    const next = JSON.parse(await readFile(join(packageDir, 'installed.json')))
    const { packageRevision, ...unchanged } = next
    const { packageRevision: previous, ...original } = JSON.parse(originalFiles.get(`plugin-manager/${id}/installed.json`))
    assert.deepEqual(unchanged, original)
    assert.notEqual(packageRevision, previous)
    assert.match(packageRevision, /^revision-[A-Za-z0-9]{6}$/)
    assert.ok((await lstat(join(packageDir, previous, 'package'))).isDirectory())
    const nextPackage = join(packageDir, packageRevision, 'package')
    const manifest = JSON.parse(await readFile(join(nextPackage, 'cordiss.plugin.json')))
    assert.equal(manifest.version, '1.3.0')
    assert.deepEqual(await readFile(join(nextPackage, 'dist', 'backend.mjs')),
      await readFile(join(dirs.release, 'plugins', id, 'dist', 'backend.mjs')))
  }
  await assertSourceUnchanged(setup)
})

test('model-only preparation preserves an installed enabled proxy package and grants byte for byte', async t => {
  const { dirs } = await fixture(t)
  const proxyRoot = join(dirs.data, 'plugin-manager', 'proxy-services')
  const recordPath = join(proxyRoot, 'installed.json')
  const prior = JSON.parse(await readFile(recordPath, 'utf8'))
  prior.enabled = true
  await writeFile(recordPath, JSON.stringify(prior), { mode: 0o600 })
  const paths = ['installed.json', 'revision-ABC321/package/cordiss.plugin.json',
    'revision-ABC321/package/dist/backend.mjs', 'revision-ABC321/package/dist/browser.mjs',
    'revision-ABC321/package/dist/style.css']
  const before = new Map(await Promise.all(paths.map(async path => [path, await readFile(join(proxyRoot, path))])))
  await rm(join(dirs.release, 'plugins', 'proxy-services'), { recursive: true })
  const { stdout } = await run(process.execPath, [commandFile, 'prepare', '--offline', '--model-only', '--data', dirs.data,
    '--previous-release', dirs.previousRelease, '--release', dirs.release, '--stage', dirs.stage], { env: {} })
  const selected = JSON.parse(stdout)
  assert.equal(selected.data, join(dirs.stage, 'data'))
  const copy = join(selected.data, 'plugin-manager', 'proxy-services')
  assert.deepEqual((await readdir(copy)).sort(), ['installed.json', 'revision-ABC321'])
  for (const [path, bytes] of before) {
    assert.deepEqual(await readFile(join(proxyRoot, path)), bytes)
    assert.deepEqual(await readFile(join(copy, path)), bytes)
  }
  const selection = JSON.parse(await readFile(join(dirs.stage, 'selection.json'), 'utf8'))
  assert.deepEqual(selection.plugins.map(item => item.id), ['model-services'])
})

test('model-only preparation refuses an installed model record with grants unlike its old package', async t => {
  const { dirs } = await fixture(t)
  const manifestPath = join(dirs.data, 'plugin-manager/model-services/revision-ABC321/package/cordiss.plugin.json')
  const before = JSON.parse(await readFile(manifestPath, 'utf8'))
  before.permissions = []
  await writeFile(manifestPath, JSON.stringify(before))
  const recordPath = join(dirs.data, 'plugin-manager/model-services/installed.json')
  const originalRecord = await readFile(recordPath)
  await assert.rejects(prepareCredentialCutover({ ...dirs, modelOnly: true }), /invalid or different grants/)
  await assert.rejects(lstat(dirs.stage), { code: 'ENOENT' })
  assert.deepEqual(await readFile(recordPath), originalRecord)
})

test('offline restore selects the old pair only before seal; selector CLI emits no records or secrets', async t => {
  const { dirs, root } = await fixture(t)
  const cli = (...args) => run(process.execPath, [commandFile, ...args], { env: {} })
  await assert.rejects(cli('prepare', '--data', dirs.data, '--previous-release', dirs.previousRelease,
    '--release', dirs.release, '--stage', dirs.stage), /require --offline/)
  const first = await cli('prepare', '--offline', '--data', dirs.data, '--previous-release', dirs.previousRelease,
    '--release', dirs.release, '--stage', dirs.stage)
  assert.deepEqual(JSON.parse(first.stdout), { release: dirs.release, data: join(dirs.stage, 'data') })
  const old = { release: dirs.previousRelease, data: dirs.data }
  assert.deepEqual(JSON.parse((await cli('restore', '--offline', '--stage', dirs.stage)).stdout), old)
  assert.deepEqual(JSON.parse((await cli('selection', '--stage', dirs.stage)).stdout), old)
  await assert.rejects(cli('seal', '--offline', '--stage', dirs.stage), /Only the candidate/)

  const candidateStage = join(root, 'sealed-stage')
  await prepareCredentialCutover({ ...dirs, stage: candidateStage })
  const candidate = { release: dirs.release, data: join(candidateStage, 'data') }
  assert.deepEqual(await selectCredentialCutover(candidateStage, 'seal'), candidate)
  await assert.rejects(selectCredentialCutover(candidateStage, 'restore'), /sealed/)
  assert.deepEqual(await selectCredentialCutover(candidateStage), candidate)
})

test('offline preparation rejects a fake credential marker and escaped symlinks', async t => {
  const { dirs, root } = await fixture(t)
  const backend = join(dirs.release, 'plugins', 'proxy-services', 'dist', 'backend.mjs')
  const correct = await readFile(backend)
  await put(backend, 'const pretend = "export const credentialContractVersion = 1"; export function createProxyServicesPlugin() {}')
  await assert.rejects(prepareCredentialCutover(dirs), /must export credentialContractVersion 1/)
  await put(backend, correct)
  await symlink(join(root, 'previous'), join(dirs.data, 'unsafe-absolute-link'))
  await assert.rejects(prepareCredentialCutover(dirs), /symbolic link/)
  await assert.rejects(lstat(dirs.stage), { code: 'ENOENT' })
})

function withIdentity(data, fn, { readOnly = false } = {}) {
  const database = new DatabaseSync(join(data, identityPath), { readOnly })
  try { return fn(database) } finally { database.close() }
}

async function preparePublication(t) {
  const { dirs, root } = await fixture(t)
  for (const suffix of ['', '-wal', '-shm']) await rm(join(dirs.data, identityPath + suffix))
  withIdentity(dirs.data, database => database.exec(`PRAGMA application_id = ${identityApplication}; PRAGMA user_version = 10;
    CREATE TABLE publication_probe (value TEXT NOT NULL); INSERT INTO publication_probe VALUES ('original fixture');`))
  const original = await lstat(dirs.data, { bigint: true })
  const candidate = await prepareCredentialCutover(dirs)
  return { dirs, root, original, candidate }
}

test('publish resumes after an interruption and both canonical paths reopen the same v11 data', async t => {
  const { dirs, root, original, candidate } = await preparePublication(t)
  const cli = (...args) => run(process.execPath, [commandFile, ...args], { env: {} })
  await assert.rejects(cli('publish', '--stage', dirs.stage), /require --offline/)
  await assert.rejects(selectCredentialCutover(dirs.stage, 'publish'), /already migrated to schema v12/)

  withIdentity(candidate.data, database => database.exec('PRAGMA user_version = 12'))
  const defaultData = join(dirs.release, 'data')
  await put(join(defaultData, 'existing'), 'retain this existing default directory')
  await assert.rejects(selectCredentialCutover(dirs.stage, 'publish'), /release data must be absent/)
  assert.equal((await lstat(dirs.data, { bigint: true })).ino, original.ino)
  assert.equal(await readFile(join(defaultData, 'existing'), 'utf8'), 'retain this existing default directory')
  await rm(defaultData, { recursive: true })

  await assert.rejects(selectCredentialCutover(dirs.stage, 'publish', { afterPublishStep(step) {
    if (step === 'archive') throw new Error('simulated interruption after original data was archived')
  } }), /simulated interruption/)
  await assert.rejects(lstat(dirs.data), { code: 'ENOENT' })
  await assert.rejects(selectCredentialCutover(dirs.stage), /cutover is incomplete/)
  const archives = (await readdir(root)).filter(name => name.startsWith('.cordiss-credential-backup-'))
  assert.equal(archives.length, 1)
  const backup = join(root, archives[0])

  const published = await cli('publish', '--offline', '--stage', dirs.stage)
  assert.deepEqual(JSON.parse(published.stdout), candidate)
  assert.deepEqual(await selectCredentialCutover(dirs.stage, 'publish'), candidate)
  assert.deepEqual(await selectCredentialCutover(dirs.stage, 'selection'), candidate)
  await assert.rejects(cli('restore', '--offline', '--stage', dirs.stage), /stage is sealed/)
  assert.equal(await realpath(dirs.data), candidate.data)
  assert.equal(await realpath(defaultData), candidate.data)
  assert.equal((await lstat(backup)).mode & 0o077, 0)
  assert.equal((await lstat(join(backup, 'data'), { bigint: true })).ino, original.ino)
  assert.equal(withIdentity(join(backup, 'data'), database => database.prepare('PRAGMA user_version').get().user_version,
    { readOnly: true }), 10)

  withIdentity(dirs.data, database => {
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 12)
    database.prepare('INSERT INTO publication_probe VALUES (?)').run('new-launch data')
  })
  withIdentity(defaultData, database => {
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 12)
    assert.equal(database.prepare('SELECT value FROM publication_probe ORDER BY rowid DESC LIMIT 1').get().value, 'new-launch data')
  }, { readOnly: true })
})

test('unsealed incomplete publication restores the original inode without removing a preexisting valid alias', async t => {
  const { dirs, original, candidate } = await preparePublication(t)
  withIdentity(candidate.data, database => database.exec('PRAGMA user_version = 12'))
  const defaultData = join(dirs.release, 'data')
  await symlink(candidate.data, defaultData, 'dir')
  await assert.rejects(selectCredentialCutover(dirs.stage, 'publish', { afterPublishStep(step) {
    if (step === 'alias') throw new Error('simulated interruption while publishing aliases')
  } }), /simulated interruption/)
  assert.equal(await realpath(dirs.data), candidate.data)

  const expected = { release: dirs.previousRelease, data: dirs.data }
  assert.deepEqual(await selectCredentialCutover(dirs.stage, 'restore'), expected)
  assert.deepEqual(await selectCredentialCutover(dirs.stage), expected)
  assert.equal((await lstat(dirs.data, { bigint: true })).ino, original.ino)
  assert.equal(await realpath(defaultData), candidate.data)
  assert.equal(withIdentity(dirs.data, database => database.prepare('PRAGMA user_version').get().user_version,
    { readOnly: true }), 10)
})
