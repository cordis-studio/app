import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context, FiberState, Service } from 'cordis'
import { chromium } from 'playwright'
import { build } from 'vite'
import { cordissBrowserBuild } from '../../host/vite.mjs'
import { createLocalPluginCatalog } from '../../host/local-catalog.mjs'
import { createDevPluginCoordinator } from '../../host/dev-server.mjs'
import { publishDevPluginBuild } from '../../host/dev-build.mjs'
import { mountServerPlugin } from '../../server/runtime.mjs'

const id = 'sdk-example'
const fixtureBuild = new URL('./dist/', import.meta.url)
const manifest = {
  id, version: '1.0.0', sdkVersion: '1.0.0',
  entries: { browser: 'dist/browser.mjs', backend: 'dist/backend.mjs', styles: ['dist/style.css'] },
}

async function until(check) {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (await check()) return
    await setTimeout(25)
  }
  assert.fail('Timed out waiting for plugin reconciliation')
}

async function createTestHost() {
  if (process.env.CORDISS_TEST_HOST_MODULE) {
    const { createHost } = await import(pathToFileURL(process.env.CORDISS_TEST_HOST_MODULE))
    const host = await createHost()
    const { address, port } = await host.listen(0)
    return { ...host, request: () => fetch('http://' + address + ':' + port + '/v1/plugins/' + id + '/probe') }
  }

  const context = new Context()
  const routes = new Map()
  class Routes extends Service {
    constructor(ctx) { super(ctx, 'platformRoutes') }
    register(name, _options, handler) {
      this.ctx.effect(() => {
        if (routes.has(name)) throw new Error('Route conflict')
        routes.set(name, handler)
        return () => { routes.delete(name) }
      })
    }
  }
  await context.use(Routes)
  return {
    context,
    async mountPlugin(_id, plugin, config) {
      const fiber = context.use(plugin, config)
      try {
        await fiber
        if (fiber.state !== FiberState.ACTIVE) throw new Error('Inactive backend plugin')
      } catch (error) {
        await fiber.dispose()
        throw error
      }
      return () => fiber.dispose()
    },
    async request() {
      const handler = routes.get('probe')
      return handler ? Response.json(await handler()) : new Response(null, { status: 404 })
    },
    close: () => context.fiber.dispose(),
  }
}

async function buildRevision(root, packageRoot, version, color, { backendFailure, browserFailure } = {}) {
  const source = join(root, 'browser.jsx')
  const styles = join(root, 'style.css')
  // Every version is a real external plugin build. Plugin source uses ordinary Cordis setup and effects.
  await writeFile(styles, '.sdk-example-page { border-inline-start: ' + color + 'px solid currentColor }')
  await writeFile(source, [
    "import { defineBrowserPlugin } from '@cordiss/plugin-sdk/browser'",
    "import { useState } from '@cordiss/plugin-sdk/react'",
    "import { Button } from '@cordiss/plugin-sdk/ui'",
    "import './style.css'",
    "function View() { const [number, setNumber] = useState(0); return <Button onClick={() => setNumber(number + 1)}>版本 " + version + " {number}</Button> }",
    "export default defineBrowserPlugin({ inject:['platformBrowser'], apply(ctx) {",
    "const browser = ctx.platformBrowser",
    "const view = {id:'counter',path:'counter',component:View}",
    "browser.container({id:'root',path:'',component:({children})=><section className='sdk-example-page'>{children}</section>})",
    "browser.route(view)",
    "browser.menu({id:'counter',route:'counter',label:'SDK 示例'})",
    "browser.onDispose(() => { const counters = globalThis.__fixtureHotCleaned ??= {}; counters['" + version + "'] = (counters['" + version + "'] || 0) + 1 })",
    browserFailure ? 'browser.route(view)' : '',
    '} })',
  ].join('\n'))
  const generation = await mkdtemp(join(root, 'generation-'))
  const staging = join(generation, 'dist')
  await build({ ...cordissBrowserBuild({ entry: source, outDir: staging }), configFile: false, logLevel: 'silent' })
  await writeFile(join(staging, 'backend.mjs'), [
    "export default { id: 'sdk-example', setup(ctx) {",
    "ctx.route('probe', {public:true}, () => ({version:'" + version + "'}))",
    "ctx.effect(() => () => globalThis.__fixtureHotBackCleaned.push('" + version + "'))",
    backendFailure ? "throw new Error('fixture backend could not start')" : '',
    '} }',
  ].join('\n'))
  await writeFile(join(generation, 'cordiss.plugin.json'), JSON.stringify(manifest))
  await publishDevPluginBuild(generation, packageRoot)
}

test('HMR watches real frontend builds, rolls both Cordis sides back and repairs in the same browser shell', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-hmr-e2e-'))
  const packageRoot = join(root, 'plugin')
  globalThis.__fixtureHotBackCleaned = []

  const host = await createTestHost()
  let dev
  let catalog
  let browser
  let server
  t.after(async () => {
    try {
      await browser?.close()
      await dev?.dispose()
      await catalog?.dispose()
      await host.close()
    } finally {
      if (server?.listening) await new Promise(resolve => server.close(resolve))
      await rm(root, { recursive: true, force: true })
      delete globalThis.__fixtureHotBackCleaned
    }
  })

  const transitions = []
  catalog = createLocalPluginCatalog({
    temporaryDirectory: root,
    async mountBackend({ manifest: pluginManifest, modulePath }) {
      const { default: definition } = await import(pathToFileURL(modulePath).href)
      const stop = await mountServerPlugin(host, pluginManifest, definition)
      transitions.push((await (await host.request()).json()).version)
      return stop
    },
  })
  const token = randomBytes(28).toString('hex')
  const backendErrors = []
  dev = createDevPluginCoordinator({
    enabled: true, token, catalog, debounceMs: 175, watchIntervalMs: 20, onError: error => backendErrors.push(error.message),
  })
  await buildRevision(root, packageRoot, 'initial', 4)
  const tracked = await dev.watch(packageRoot, { trusted: true })

  server = createServer((request, response) => {
    const pathname = request.url.split('?', 1)[0]
    async function dispatch() {
      if (await dev.handle(request, response, pathname) || await catalog.handle(request, response, pathname)) return
      if (pathname.startsWith('/_cordiss/')) {
        response.writeHead(404)
        response.end()
        return
      }
      const asset = /^\/assets\/[a-z0-9_.-]+\.(js|css)$/i.exec(pathname)
      const type = asset?.[1] === 'css' ? 'text/css' : asset ? 'text/javascript' : 'text/html'
      const body = await readFile(new URL(asset ? pathname.slice(1) : 'index.html', fixtureBuild))
      response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' })
      response.end(body)
    }
    dispatch().catch(error => {
      response.writeHead(500)
      response.end(error.message)
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  browser = await chromium.launch({ executablePath: process.env.CORDISS_TEST_CHROMIUM })
  const page = await browser.newPage()
  page.setDefaultTimeout(8_000)
  await page.addInitScript(secret => { globalThis.__cordissFixtureDevToken = secret }, token)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto('http://127.0.0.1:' + server.address().port)
  await page.getByRole('link', { name: 'SDK 示例' }).click()
  await page.getByRole('textbox', { name: '宿主输入' }).fill('保留宿主状态')
  await page.getByRole('button', { name: '版本 initial 0' }).click()
  await page.getByRole('button', { name: '版本 initial 1' }).waitFor()

  async function expectVersion(version, border) {
    await page.getByRole('button', { name: '版本 ' + version + ' 0' }).waitFor()
    await page.waitForFunction(size =>
      getComputedStyle(document.querySelector('.sdk-example-page')).borderLeftWidth === size, border + 'px')
    const response = await host.request()
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { version })
    assert.equal(await page.getByRole('textbox', { name: '宿主输入' }).inputValue(), '保留宿主状态')
    assert.equal(await page.locator('link[href*="/_cordiss/plugins/"]').count(), 1)
  }

  const catalogRevision = () => catalog.list()[0]?.revision
  const initialRevision = catalogRevision()
  await buildRevision(root, packageRoot, 'updated', 7)
  await expectVersion('updated', 7)
  const updatedRevision = catalogRevision()
  assert.notEqual(updatedRevision, initialRevision)
  assert.equal(await page.evaluate(() => globalThis.__fixtureHotCleaned.initial), 1)
  assert.ok(globalThis.__fixtureHotBackCleaned.includes('initial'))

  await buildRevision(root, packageRoot, 'back-failed', 8, { backendFailure: true })
  await until(() => globalThis.__fixtureHotBackCleaned.includes('back-failed') && transitions.at(-1) === 'updated')
  assert.equal(catalogRevision(), updatedRevision)
  await expectVersion('updated', 7)

  await buildRevision(root, packageRoot, 'web-failed', 9, { browserFailure: true })
  await until(() => transitions.includes('web-failed') && transitions.at(-1) === 'updated')
  assert.equal(catalogRevision(), updatedRevision)
  await expectVersion('updated', 7)
  assert.equal(await page.evaluate(() => globalThis.__fixtureHotCleaned['web-failed']), 1)
  assert.ok(globalThis.__fixtureHotBackCleaned.includes('web-failed'))

  await buildRevision(root, packageRoot, 'repaired', 10)
  await expectVersion('repaired', 10)
  await tracked.stop()
  await page.getByRole('link', { name: 'SDK 示例' }).waitFor({ state: 'detached' })
  await page.locator('link[href*="/_cordiss/plugins/"]').waitFor({ state: 'detached' })
  assert.equal((await host.request()).status, 404)
  const before = transitions.length
  await buildRevision(root, packageRoot, 'stopped', 12)
  await setTimeout(450)
  assert.equal(transitions.length, before)
  assert.deepEqual(pageErrors, [])
})
