import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { isWorkspacePagePath } from '../../../src/web.js'
import { canonicalizeWorkspaceLocation, isWorkspacePath, legacyRoutePath, workspaceHref } from '../../../web/src/workspace-routes.js'
import { personalCredentialDetail } from '../browser.js'
import { personalCredentialDetailHash } from '../credential-browser.js'

const root = '/app/plugins/identity/me'
const detailRoot = `${root}/credentials`
const run = promisify(execFile)

test('personal credential links round-trip namespaced types through the browser and shell allowlists', () => {
  for (const [type, id] of [
    ['sample-service.access', 'fixture_id'],
    [`${'a'.repeat(63)}.${'b'.repeat(63)}`, `fixture_${'c'.repeat(120)}`],
  ]) {
    const pathname = `${detailRoot}/${type}/${id}`
    const hash = personalCredentialDetailHash(type, id)
    assert.equal(hash, `#${pathname}`)
    assert.deepEqual(personalCredentialDetail(hash), { type, id })
    assert.deepEqual(personalCredentialDetail(pathname), { type, id })
    assert.equal(legacyRoutePath(hash), pathname)
    assert.equal(isWorkspacePath(pathname), true)
    assert.equal(isWorkspacePagePath(pathname), true)
  }

  for (const suffix of [
    'sample-service-.access/fixture',
    'sample-service.access.more/fixture',
    'Sample-service.access/fixture',
    'model-services.extra/fixture',
    'sample-service.access/%2e%2e',
    'sample-service.access/fixture%2Fprivate',
    `sample-service.access/${'c'.repeat(129)}`,
    `${'a'.repeat(64)}.access/fixture`,
  ]) {
    const pathname = `${detailRoot}/${suffix}`
    assert.equal(personalCredentialDetail(`#${pathname}`), undefined)
    assert.equal(legacyRoutePath(`#${pathname}`), undefined)
    assert.equal(isWorkspacePath(pathname), false)
    assert.equal(isWorkspacePagePath(pathname), false)
  }
  assert.equal(personalCredentialDetailHash('proxy-connect', 'fixture'), undefined)
  assert.equal(isWorkspacePagePath('/v1/plugins/identity/me/credentials/sample-service.access/fixture/usage'), false)
})

test('the credentials tab has a canonical entry and a scoped compatible hash', () => {
  const path = `${root}?tab=credentials`
  const hash = `#${path}`
  assert.equal(workspaceHref(hash), path)
  assert.equal(legacyRoutePath(`#${root}?tab=other`), undefined)
  assert.equal(legacyRoutePath('#/app/plugins/identity/manage?tab=credentials'), undefined)

  const calls = []
  globalThis.window = {
    location: { pathname: '/', search: '?tab=other&theme=light', hash },
    history: {
      state: { idx: 1 },
      replaceState(state, _title, pathname) { calls.push({ state, pathname }) },
    },
  }
  try {
    canonicalizeWorkspaceLocation()
  } finally {
    delete globalThis.window
  }
  assert.deepEqual(calls, [{ state: { idx: 1 }, pathname: `${path}&theme=light` }])
})

test('an offline credential detail uses the cached shell and credential API requests stay outside it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-credential-worker-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all(['assets', 'icons', 'images'].map(name => mkdir(join(directory, name))))
  await Promise.all(['index.html', 'manifest.webmanifest', 'images/profile-cover.jpg'].map(name =>
    writeFile(join(directory, name), 'synthetic shell fixture')))
  await run(process.execPath, [fileURLToPath(new URL('../../../scripts/build-service-worker.js', import.meta.url)), directory])
  const worker = await readFile(join(directory, 'sw.js'), 'utf8')
  const origin = 'http://127.0.0.1'
  const handlers = new Map()
  const lookedUp = []
  runInNewContext(worker, {
    self: { location: { origin }, addEventListener: (event, handler) => handlers.set(event, handler) }, URL,
    fetch: async () => { throw new Error('Offline fixture') },
    caches: { open: async () => ({ match: async path => { lookedUp.push(path); return 'cached shell' } }) },
  })
  const navigation = pathname => {
    let result
    handlers.get('fetch')({ request: { mode: 'navigate', method: 'GET', url: origin + pathname },
      respondWith: response => { result = response } })
    return result
  }
  const credential = `${detailRoot}/sample-service.access/fixture_id`
  assert.equal(await navigation(credential), 'cached shell')
  assert.equal(navigation(credential.replace('/app/', '/v1/') + '/usage'), undefined)
  assert.equal(navigation(`${detailRoot}/sample-service.access.bad/fixture_id`), undefined)
  assert.deepEqual(lookedUp, ['/'])
})
