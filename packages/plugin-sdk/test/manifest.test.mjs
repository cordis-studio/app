import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SDK_VERSION, PLUGIN_MANIFEST_FILENAME, assertServiceRequirements, validateManifest } from '../sdk/manifest.mjs'
import { readLocalPlugin } from '../sdk/local-package.mjs'

function manifest(overrides = {}) {
  return {
    id: 'sdk-example',
    version: '0.1.0-rc.1+pack.7',
    sdkVersion: SDK_VERSION,
    entries: { backend: 'dist/server.mjs' },
    ...overrides,
  }
}

async function fixture(testContext, input = manifest()) {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-package-'))
  testContext.after(() => rm(temporary, { force: true, recursive: true }))
  const root = join(await realpath(temporary), 'package')
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, PLUGIN_MANIFEST_FILENAME), JSON.stringify(input))
  return root
}

test('normalizes and freezes manifest records without retaining mutable input', () => {
  const input = manifest({
    entries: { browser: 'dist/browser.mjs', styles: ['dist/main.css'], assets: ['dist/fonts/sans.woff2'] },
    requires: { platformUi: '1.0.0' },
  })
  const result = validateManifest(input)
  assert.deepEqual(result, {
    ...input,
    permissions: [],
    provides: {},
    routeScopes: [],
  })
  input.entries.styles[0] = 'changed.css'
  input.requires.platformUi = '2.0.0'
  assert.equal(result.entries.styles[0], 'dist/main.css')
  assert.equal(result.requires.platformUi, '1.0.0')
  assert.throws(() => result.entries.assets.push('new.png'), TypeError)
  assert.throws(() => { result.entries.browser = 'changed.mjs' }, TypeError)
  assert.throws(() => { result.sdkVersion = '2.0.0' }, TypeError)
})

test('rejects malformed protocol, plugin metadata and undeclared entry kinds', () => {
  assert.throws(() => validateManifest(manifest({ id: 'sdk-example\n' })), /plugin ID/)
  assert.throws(() => validateManifest(manifest({ sdkVersion: '2.0.0' })), /must target CordisS SDK 1\.0\.0/)
  assert.throws(() => validateManifest(manifest({ version: '1.0.0-01' })), /plugin version/)
  assert.throws(() => validateManifest(manifest({ capabilities: [] })), /Unknown plugin manifest field/)
  assert.throws(() => validateManifest(manifest({ entries: { app: 'app.mjs' } })), /Unknown plugin entries field/)
  assert.throws(() => validateManifest(manifest({ entries: {} })), /must include a backend or browser/)
  assert.throws(() => validateManifest(manifest({ entries: { backend: 'server.mjs', styles: ['main.css'] } })), /require a browser entry/)
  assert.throws(() => validateManifest(manifest({ entries: { browser: 'web.mjs', styles: ['styles.mjs'] } })), /\.css file/)
  assert.throws(() => validateManifest(manifest({ entries: { backend: 'dist/server.js' } })), /\.mjs file/)
})

test('rejects path escapes, encoded paths and browser paths aliasing backend files', () => {
  const paths = [
    '../server.mjs', '/tmp/server.mjs', 'dist//server.mjs', 'dist/./server.mjs',
    'dist/../server.mjs', 'dist\\server.mjs', 'dist/%2e%2e/server.mjs', 'dist\n/server.mjs',
    'https://example.test/server.mjs', 'dist/server.mjs?ref=x.mjs', 'dist/x#server.mjs', 'dist./server.mjs',
  ]
  for (const backend of paths) {
    assert.throws(() => validateManifest(manifest({ entries: { backend } })), /package-relative/, backend)
  }
  assert.throws(() => validateManifest(manifest({ entries: { backend: 'Server.mjs', browser: 'server.mjs' } })), /distinct/)
  assert.throws(() => validateManifest(manifest({ entries: { backend: 'server.mjs', browser: 'web.mjs', assets: ['server.mjs'] } })), /distinct/)
  assert.throws(() => validateManifest(manifest({ entries: { browser: 'web.mjs', assets: [PLUGIN_MANIFEST_FILENAME] } })), /distinct/)
})

test('validates permissions, requested scopes and exact service requirements', () => {
  const result = validateManifest(manifest({
    permissions: ['sdk-example:read'],
    routeScopes: ['settings.integrations'],
    requires: { platformStorage: '1.2.0' },
    provides: { exampleData: '0.1.0' },
  }))
  assert.deepEqual(result.permissions, ['sdk-example:read'])
  assert.deepEqual(result.routeScopes, ['settings.integrations'])
  assert.doesNotThrow(() => assertServiceRequirements(result, { platformStorage: '1.2.0' }))
  assert.throws(() => assertServiceRequirements(result), /requires service platformStorage@1.2.0/)
  assert.throws(() => assertServiceRequirements(result, Object.create({ platformStorage: '1.2.0' })), /requires service/)
  assert.throws(() => assertServiceRequirements(result, { platformStorage: '1.3.0' }), /Incompatible service version/)
  assert.throws(() => validateManifest(manifest({ requires: { platformStorage: '^1.2.0' } })), /required services.platformStorage version/)
  assert.throws(() => validateManifest(manifest({ provides: { constructor: '1.0.0' } })), /Invalid provided services service name/)
  assert.throws(() => validateManifest(manifest({ permissions: ['sdk-example:read', 'sdk-example:read'] })), /Duplicate plugin permissions/)
  assert.throws(() => validateManifest(manifest({ routeScopes: ['settings/../store'] })), /Invalid plugin route scopes item/)
})

test('inspects real package files without importing their code', async t => {
  const root = await fixture(t, manifest({
    entries: { backend: 'dist/server.mjs', browser: 'dist/web.mjs', styles: ['dist/main.css'], assets: ['dist/img.svg'] },
  }))
  const contents = {
    'server.mjs': 'throw new Error("must not run at admission")',
    'web.mjs': 'throw new Error("must not run at admission")',
    'main.css': '.example { background-image: url(./img.svg) }',
    'img.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  }
  await Promise.all(Object.entries(contents).map(([file, source]) => writeFile(join(root, 'dist', file), source)))
  const admitted = await readLocalPlugin(root)
  assert.equal(admitted.root, root)
  assert.equal(admitted.manifest.id, 'sdk-example')
  assert.deepEqual(admitted.files, {
    backend: join(root, 'dist', 'server.mjs'),
    browser: join(root, 'dist', 'web.mjs'),
    styles: [join(root, 'dist', 'main.css')],
    assets: [join(root, 'dist', 'img.svg')],
  })
})

test('rejects missing files and symlinks at file and directory positions', async t => {
  const root = await fixture(t)
  const outside = join(root, '..', 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'server.mjs'), 'export default {}')
  const entry = join(root, 'dist', 'server.mjs')
  await assert.rejects(readLocalPlugin(root), { code: 'ENOENT' })
  await symlink(join(outside, 'server.mjs'), entry)
  await assert.rejects(readLocalPlugin(root), /must use package files and directories/)
  await rm(join(root, 'dist'), { recursive: true })
  await symlink(outside, join(root, 'dist'), 'dir')
  await assert.rejects(readLocalPlugin(root), /must use package files and directories/)
})

test('rejects a symlinked or malformed manifest', async t => {
  const root = await fixture(t)
  const file = join(root, PLUGIN_MANIFEST_FILENAME)
  await writeFile(file, '{ malformed')
  await assert.rejects(readLocalPlugin(root), /Invalid JSON in cordiss\.plugin\.json/)
  await rm(file)
  const outside = join(root, '..', PLUGIN_MANIFEST_FILENAME)
  await writeFile(outside, JSON.stringify(manifest()))
  await symlink(outside, file)
  await assert.rejects(readLocalPlugin(root), /must use package files and directories/)
})
