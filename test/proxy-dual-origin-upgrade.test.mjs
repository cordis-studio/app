import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { prepareCredentialCutover } from '../scripts/credential-cutover.mjs'

const archive = process.env.CORDISS_TEST_PROXY_1102_PACKAGE
const run = promisify(execFile)
const release = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')

test('staging the built proxy package preserves a synthetic installed 1.10.2 snapshot and grants', {
  skip: !archive, timeout: 15_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-real-package-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'data'), previousRelease = join(root, 'previous'), stage = join(root, 'stage')
  const pluginRoot = join(data, 'plugin-manager', 'proxy-services')
  const previousPackageParent = join(pluginRoot, 'revision-ABC321')
  await mkdir(previousPackageParent, { recursive: true })
  await run('tar', ['-xzf', archive, '-C', previousPackageParent])
  const oldPackage = join(previousPackageParent, 'package')
  const oldManifest = JSON.parse(await readFile(join(oldPackage, 'cordiss.plugin.json'), 'utf8'))
  assert.equal(oldManifest.id, 'proxy-services')
  assert.equal(oldManifest.version, '1.10.2')
  const record = { enabled: true, permissions: oldManifest.permissions, scopes: oldManifest.routeScopes ?? [],
    settings: { refreshSeconds: 25, localEnabled: false, localPort: 9090 }, settingsRevision: 4, packageRevision: 'revision-ABC321' }
  await writeFile(join(pluginRoot, 'installed.json'), JSON.stringify(record), { mode: 0o600 })
  for (const [name, content] of [['identity/identity.sqlite', 'synthetic identity'],
    ['plugin-state/state.sqlite', 'synthetic encrypted state'], ['plugin-state/master.key', 'synthetic master key']]) {
    const file = join(data, name)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, content, { mode: 0o600 })
  }
  await mkdir(join(previousRelease, 'src'), { recursive: true })
  await writeFile(join(previousRelease, 'src', 'main.js'), '// synthetic previous release')
  const selected = await prepareCredentialCutover({ data, previousRelease, release, stage })
  const stagedRoot = join(selected.data, 'plugin-manager', 'proxy-services')
  const next = JSON.parse(await readFile(join(stagedRoot, 'installed.json'), 'utf8'))
  const { packageRevision, ...unchanged } = next
  const { packageRevision: oldRevision, ...original } = record
  assert.deepEqual(unchanged, original)
  assert.notEqual(packageRevision, oldRevision)
  const newPackage = join(stagedRoot, packageRevision, 'package')
  const manifest = JSON.parse(await readFile(join(newPackage, 'cordiss.plugin.json'), 'utf8'))
  assert.equal(manifest.version, '1.10.3')
  assert.deepEqual(manifest.permissions, oldManifest.permissions)
  assert.deepEqual(await readFile(join(newPackage, 'dist/backend.mjs')),
    await readFile(join(release, 'plugins/proxy-services/dist/backend.mjs')))
  assert.deepEqual(await readFile(join(stagedRoot, oldRevision, 'package', 'dist/backend.mjs')),
    await readFile(join(oldPackage, 'dist/backend.mjs')))
  assert.equal(await readFile(join(selected.data, 'plugin-state/state.sqlite'), 'utf8'), 'synthetic encrypted state')
  assert.deepEqual(JSON.parse(await readFile(join(pluginRoot, 'installed.json'), 'utf8')), record)
  const loaded = await import(pathToFileURL(join(newPackage, 'dist/backend.mjs')).href)
  assert.equal(loaded.credentialContractVersion, 1)
  assert.equal(typeof loaded.createProxyServicesPlugin, 'function')
})
