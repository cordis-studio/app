import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { discoverTests, isUiChange, kindFor, moduleFor, priorityFor, selectTests } from '../scripts/test-selection.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const tests = [
  'test/application.test.js',
  'test/host.test.js',
  'test/proxy-services.test.js',
  'test/proxy-egress-integration.test.js',
  'test/cloud-preview.test.js',
  'scripts/verify-proxy-agent-settings.mjs',
  'scripts/verify-proxy-navigation.mjs',
  'scripts/verify-proxy-preview.mjs',
  'scripts/verify-cloud-preview-browser.mjs',
]
const kinds = Object.fromEntries(tests.map(path => [path, kindFor(path)]))

test('a UI-only change keeps P0 without running unrelated backend tests', () => {
  const candidates = [...tests, 'test/proxy-gateway.test.js']
  const plan = selectTests({ tests: candidates, kinds, changed: ['plugins/proxy-services/browser.jsx'] })
  assert.deepEqual(plan.modules, ['proxy'])
  assert.deepEqual(plan.tests, ['test/application.test.js', 'test/host.test.js'])
  assert.equal(plan.tests.includes('test/cloud-preview.test.js'), false)
  assert.equal(plan.tests.includes('test/proxy-egress-integration.test.js'), false)
  assert.equal(plan.tests.includes('test/proxy-gateway.test.js'), false)
})

test('specific backend changes select related P1 files within the affected module', () => {
  const candidates = [...tests, 'test/proxy-gateway.test.js', 'test/proxy-subscriptions.test.js']
  const plan = selectTests({ tests: candidates, changed: ['plugins/proxy-services/gateway.js'] })
  assert.ok(plan.tests.includes('test/proxy-gateway.test.js'))
  assert.equal(plan.tests.includes('test/proxy-subscriptions.test.js'), false)
  assert.equal(plan.tests.includes('test/cloud-preview.test.js'), false)
  assert.deepEqual(plan.unmatched, [])
  const unknown = selectTests({ tests: candidates, changed: ['plugins/proxy-services/geoip.js'] })
  assert.deepEqual(unknown.unmatched, ['plugins/proxy-services/geoip.js'])
})

test('shared actions and plural source names select relevant module tests', () => {
  const candidates = [...tests, 'test/device.test.js', 'plugins/identity/test/credential-center.test.js']
  const actions = selectTests({ tests: candidates, changed: ['plugins/device/src/actions.js'] })
  assert.ok(actions.tests.includes('test/device.test.js'))
  const credentials = selectTests({ tests: candidates, changed: ['plugins/identity/src/credentials.js'] })
  assert.ok(credentials.tests.includes('plugins/identity/test/credential-center.test.js'))
  assert.equal(credentials.tests.includes('test/device.test.js'), false)
})

test('P2 is limited to the requested module unless full is explicit', () => {
  const scoped = selectTests({ tests, kinds, modules: ['proxy'], tier: 'p2', kind: 'all' })
  assert.ok(scoped.tests.includes('test/proxy-egress-integration.test.js'))
  assert.ok(scoped.tests.includes('scripts/verify-proxy-preview.mjs'))
  assert.equal(scoped.tests.includes('test/cloud-preview.test.js'), false)
  assert.deepEqual(selectTests({ tests, kinds, full: true, kind: 'all' }).tests, tests)
})

test('module P0 tests run for the affected backend without running other modules', () => {
  const candidates = [...tests, 'test/proxy-gateway.test.js', 'test/model-gateway-plugin.test.js']
  const plan = selectTests({ tests: candidates, changed: ['plugins/proxy-services/subscriptions.js'], tier: 'p0' })
  assert.ok(plan.tests.includes('test/proxy-gateway.test.js'))
  assert.equal(plan.tests.includes('test/model-gateway-plugin.test.js'), false)
  assert.equal(plan.tests.includes('test/proxy-services.test.js'), false)
})

test('a changed P2 test runs directly and documentation changes do not select a module', () => {
  const changedTest = selectTests({ tests, kinds, changed: ['test/proxy-egress-integration.test.js'] })
  assert.ok(changedTest.tests.includes('test/proxy-egress-integration.test.js'))
  assert.equal(selectTests({ tests, kinds, changed: ['test/proxy-egress-integration.test.js'], tier: 'p0' })
    .tests.includes('test/proxy-egress-integration.test.js'), false)
  const docs = selectTests({ tests, kinds, changed: ['docs/verification.md'] })
  assert.deepEqual(docs.modules, [])
  assert.deepEqual(docs.tests, ['test/application.test.js', 'test/host.test.js'])
})

test('browser checks are selected by module and can be skipped for non-UI changes', () => {
  const ui = selectTests({ tests, kinds, changed: ['plugins/proxy-services/browser.jsx'], kind: 'browser', ifUiChanged: true })
  assert.deepEqual(ui.tests, ['scripts/verify-proxy-agent-settings.mjs', 'scripts/verify-proxy-navigation.mjs'])
  const backend = selectTests({ tests, kinds, changed: ['plugins/proxy-services/server.js'], kind: 'browser', ifUiChanged: true })
  assert.deepEqual(backend.tests, [])
  assert.equal(isUiChange('web/src/App.jsx'), true)
  assert.equal(isUiChange('plugins/proxy-services/server.js'), false)
})

test('classification uses actual browser dependencies and maps changed paths to modules', () => {
  assert.equal(kindFor('packages/plugin-sdk/test/browser.test.mjs', 'import assert from "node:assert"'), 'unit')
  assert.equal(kindFor('test/model-group-ui.test.mjs', 'import { chromium } from "playwright-core"'), 'browser')
  assert.equal(priorityFor('scripts/verify-proxy-navigation.mjs', 'browser'), 'p1')
  assert.equal(priorityFor('scripts/verify-proxy-agent-settings.mjs', 'browser'), 'p1')
  assert.equal(priorityFor('scripts/verify-proxy-preview.mjs', 'browser'), 'p2')
  assert.equal(priorityFor('scripts/verify-browser.mjs', 'browser'), 'p2')
  assert.equal(moduleFor('packages/storage/index.js'), 'storage')
  assert.equal(moduleFor('plugins/private-vault/client.js'), 'vault')
  assert.equal(moduleFor('test/proxy-services.test.js'), 'proxy')
})

test('discovery excludes generated output and includes named browser fixtures', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cordiss-test-plan-'))
  try {
    for (const file of ['test/example.test.js', 'scripts/verify-example.mjs', 'plugins/demo/dist/generated.test.js',
      'packages/plugin-sdk/test/fixture/browser-e2e.mjs']) {
      mkdirSync(join(directory, file, '..'), { recursive: true })
      writeFileSync(join(directory, file), '')
    }
    assert.deepEqual(discoverTests(directory), [
      'packages/plugin-sdk/test/fixture/browser-e2e.mjs', 'scripts/verify-example.mjs', 'test/example.test.js',
    ])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('CLI exposes a scoped plan and refuses an unscoped P2 run', () => {
  const output = execFileSync(process.execPath, ['scripts/run-regression.mjs', '--module', 'proxy', '--list', '--json'],
    { cwd: root, encoding: 'utf8' })
  const plan = JSON.parse(output)
  assert.deepEqual(plan.modules, ['proxy'])
  assert.ok(plan.tests.includes('test/proxy-services.test.js'))
  assert.equal(plan.tests.includes('test/cloud-preview.test.js'), false)
  const rejected = spawnSync(process.execPath, ['scripts/run-regression.mjs', '--tier', 'p2', '--changed', 'docs/verification.md', '--list'],
    { cwd: root, encoding: 'utf8' })
  assert.equal(rejected.status, 2)
  assert.match(rejected.stderr, /P2 按范围运行/)
})

test('CLI infers changed files from a Git working tree and an explicit base', t => {
  const available = spawnSync('git', ['--version'], { encoding: 'utf8' })
  if (available.error || available.status !== 0) return t.skip('Git is not available')
  const directory = mkdtempSync(join(tmpdir(), 'cordiss-test-git-'))
  try {
    for (const file of ['scripts/run-regression.mjs', 'scripts/test-selection.mjs']) {
      mkdirSync(join(directory, file, '..'), { recursive: true })
      copyFileSync(join(root, file), join(directory, file))
    }
    for (const file of ['test/application.test.js', 'test/proxy-gateway.test.js',
      'test/cloud-preview.test.js', 'plugins/proxy-services/gateway.js']) {
      mkdirSync(join(directory, file, '..'), { recursive: true })
      writeFileSync(join(directory, file), '// fixture\n')
    }
    const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    git('init', '-q')
    git('add', '.')
    git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Test',
      '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
    const base = git('rev-parse', 'HEAD').trim()
    writeFileSync(join(directory, 'plugins/proxy-services/gateway.js'), '// changed\n')
    const env = { ...process.env }
    delete env.CORDISS_TEST_BASE
    const plan = (...args) => JSON.parse(execFileSync(process.execPath,
      ['scripts/run-regression.mjs', '--list', '--json', ...args], { cwd: directory, encoding: 'utf8', env }))
    const working = plan()
    assert.deepEqual(working.modules, ['proxy'])
    assert.ok(working.tests.includes('test/proxy-gateway.test.js'))
    assert.equal(working.tests.includes('test/cloud-preview.test.js'), false)
    git('add', 'plugins/proxy-services/gateway.js')
    git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Test',
      '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'change')
    const committed = plan('--base', base)
    assert.deepEqual(committed.modules, ['proxy'])
    assert.ok(committed.tests.includes('test/proxy-gateway.test.js'))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('browser execution runs only the selected module against the specified build', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cordiss-test-browser-plan-'))
  try {
    for (const file of ['scripts/run-regression.mjs', 'scripts/test-selection.mjs']) {
      mkdirSync(join(directory, file, '..'), { recursive: true })
      copyFileSync(join(root, file), join(directory, file))
    }
    mkdirSync(join(directory, 'dist'), { recursive: true })
    writeFileSync(join(directory, 'dist/index.html'), '<!doctype html>')
    writeFileSync(join(directory, 'scripts/verify-proxy-navigation.mjs'),
      `import test from 'node:test'; import assert from 'node:assert/strict'; import { writeFileSync } from 'node:fs';\n` +
      `test('selected proxy fixture', () => { assert.ok(process.env.CORDISS_TEST_WEB_ROOT.endsWith('/dist')); ` +
      `writeFileSync(process.env.CORDISS_TEST_MARKER, 'selected'); });\n`)
    writeFileSync(join(directory, 'scripts/verify-cloud-preview-browser.mjs'),
      `throw new Error('unrelated storage browser test must not run');\n`)
    const marker = join(directory, 'selected.txt')
    const env = { ...process.env, CORDISS_TEST_WEB_ROOT: join(directory, 'dist'), CORDISS_TEST_MARKER: marker }
    delete env.CORDISS_TEST_BASE
    const result = spawnSync(process.execPath, ['scripts/run-regression.mjs', '--browser', '--module', 'proxy'],
      { cwd: directory, encoding: 'utf8', env })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(marker, 'utf8'), 'selected')
    assert.doesNotMatch(result.stdout, /unrelated storage/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
