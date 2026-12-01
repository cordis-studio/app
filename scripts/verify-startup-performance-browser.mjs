import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('startup overlaps session and plugin downloads while preserving plugin mount order', { timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-startup-performance-'))
  const credentials = { username: 'startup-fixture', password: 'synthetic-startup-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  try { await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  const app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }) })
  const context = await browser.newContext({ locale: 'zh-CN' }), page = await context.newPage()
  const origin = 'http://127.0.0.1:' + app.address.port
  assert.equal((await context.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: credentials })).status(), 200)
  await page.addInitScript(() => { window.__fixtureMountOrder = [] })
  const revision = 'c'.repeat(64)
  const plugin = id => ({ manifest: { id, version: '1.0.0', sdkVersion: '1.0.0', entries: { browser: 'browser.mjs', styles: ['style.css'] },
    routeScopes: [], permissions: [] }, revision, grants: { scopes: [], permissions: [] } })
  const catalogStarted = Promise.withResolvers(), sessionStarted = Promise.withResolvers(), catalogGate = Promise.withResolvers()
  const slowStarted = Promise.withResolvers(), fastStarted = Promise.withResolvers(), slowGate = Promise.withResolvers()
  const assetRequests = new Map(), styleRequests = new Map()
  await page.route('**/_cordiss/plugins', async route => {
    const response = await route.fetch(), value = await response.json()
    value.plugins.push(plugin('slow-fixture'), plugin('fast-fixture'))
    catalogStarted.resolve(); await catalogGate.promise
    await route.fulfill({ response, json: value }).catch(() => {})
  })
  await page.route('**/v1/plugins/identity/me', route => { sessionStarted.resolve(); return route.continue() })
  for (const [id, started, gate] of [['slow-fixture', slowStarted, slowGate], ['fast-fixture', fastStarted, null]]) {
    await page.route(`**/_cordiss/plugins/${id}/${revision}/style.css`, route => {
      styleRequests.set(id, (styleRequests.get(id) ?? 0) + 1)
      return route.fulfill({ contentType: 'text/css', body: '/* synthetic plugin */' })
    })
    await page.route(`**/_cordiss/plugins/${id}/${revision}/browser.mjs`, async route => {
      assetRequests.set(id, (assetRequests.get(id) ?? 0) + 1)
      started.resolve()
      if (gate) await gate.promise
      await route.fulfill({ contentType: 'text/javascript', body: `export default { name: '${id}', apply() { window.__fixtureMountOrder.push('${id}') } }` }).catch(() => {})
    })
  }
  const timeout = (promise, label) => {
    let timer
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 5000) })])
      .finally(() => clearTimeout(timer))
  }
  const navigation = page.goto(origin + '/overview', { waitUntil: 'domcontentloaded' })
  try {
    await timeout(catalogStarted.promise, 'catalog did not start')
    await timeout(sessionStarted.promise, 'session waited for the plugin catalog')
    catalogGate.resolve()
    await timeout(slowStarted.promise, 'first plugin did not start')
    await timeout(fastStarted.promise, 'later plugin waited for the first download')
    slowGate.resolve()
    await navigation
    await page.getByRole('navigation', { name: 'CordisS', exact: true }).waitFor({ timeout: 10_000 })
    assert.deepEqual(await page.evaluate(() => window.__fixtureMountOrder), ['slow-fixture', 'fast-fixture'])
    assert.equal(assetRequests.get('slow-fixture'), 1)
    assert.equal(assetRequests.get('fast-fixture'), 1, 'preloading must not download the same module twice')
    assert.equal(styleRequests.get('slow-fixture'), 1)
    assert.equal(styleRequests.get('fast-fixture'), 1, 'preloading must not download the same stylesheet twice')
    assert.equal(await page.locator('link[rel="modulepreload"][href*="-fixture/"]').count(), 0, 'temporary preload links are removed')
  } finally { catalogGate.resolve(); slowGate.resolve(); await navigation.catch(() => {}) }

  // A session change in another tab while the catalog is slow must not let an
  // already-resolved startup request expose the old account.
  const secondContext = await browser.newContext({ locale: 'zh-CN' })
  assert.equal((await secondContext.request.post(origin + '/v1/plugins/identity/login', {
    headers: { Origin: origin }, data: credentials,
  })).status(), 200)
  const second = await secondContext.newPage(), delayedCatalog = Promise.withResolvers(), enteredCatalog = Promise.withResolvers()
  const firstSession = Promise.withResolvers(), refreshedSession = Promise.withResolvers()
  let sessionReads = 0
  await second.route('**/_cordiss/plugins', async route => {
    const response = await route.fetch(); enteredCatalog.resolve(); await delayedCatalog.promise
    await route.fulfill({ response }).catch(() => {})
  })
  await second.route('**/v1/plugins/identity/me', async route => {
    const response = await route.fetch(); sessionReads++
    await route.fulfill({ response }).catch(() => {})
    if (sessionReads === 1) firstSession.resolve(); else refreshedSession.resolve()
  })
  const secondNavigation = second.goto(origin + '/overview', { waitUntil: 'domcontentloaded' })
  try {
    await timeout(enteredCatalog.promise, 'second catalog did not start')
    await timeout(firstSession.promise, 'initial session did not resolve')
    assert.equal((await secondContext.request.post(origin + '/v1/plugins/identity/logout', { headers: { Origin: origin }, data: {} })).status(), 200)
    await second.evaluate(() => { const channel = new BroadcastChannel('cordiss.session.changed.v1'); channel.postMessage({ changed: true }); channel.close() })
    await timeout(refreshedSession.promise, 'session change was missed during startup')
    delayedCatalog.resolve(); await secondNavigation
    await second.getByRole('button', { name: '登录', exact: true }).waitFor({ timeout: 10_000 })
    assert.equal(await second.getByRole('navigation', { name: 'CordisS', exact: true }).count(), 0)
  } finally { delayedCatalog.resolve(); await secondNavigation.catch(() => {}); await secondContext.close() }
})
