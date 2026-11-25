import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createLocalPluginCatalog } from '../host/local-catalog.mjs'
import { catalogPath, pluginAssetPath } from '../host/asset-path.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-local-catalog-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const staging = join(root, 'staging')
  await mkdir(join(source, 'dist'), { recursive: true })
  await mkdir(staging)
  const manifest = {
    id: 'demo', version: '1.0.0', sdkVersion: '1.0.0',
    entries: {
      backend: 'dist/backend.mjs', browser: 'dist/browser.mjs',
      styles: ['dist/style.css'], assets: ['dist/resource.json'],
    },
    permissions: ['demo:read'], routeScopes: ['settings.integrations'],
  }
  for (const [path, bytes] of Object.entries({
    'cordiss.plugin.json': JSON.stringify(manifest),
    'dist/backend.mjs': 'export default "backend"',
    'dist/browser.mjs': 'export default "browser"',
    'dist/style.css': '@import url(./resource.json);',
    'dist/resource.json': '{"test":true}',
    'dist/unlisted.txt': 'hidden',
  })) await writeFile(join(source, path), bytes)
  const options = { trusted: true, permissions: manifest.permissions, scopes: manifest.routeScopes }
  return { root, source, staging, options }
}

async function serve(t, catalog) {
  const server = createServer(async (request, response) => {
    if (await catalog.handle(request, response, request.url)) return
    response.writeHead(404)
    response.end()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options)
}

test('admission is explicit, exposes only the declared browser assets, and rolls revisions on style changes', async t => {
  const { source, staging, options } = await fixture(t)
  let stopped = 0
  const catalog = createLocalPluginCatalog({
    temporaryDirectory: staging,
    async mountBackend({ modulePath }) {
      assert.match(modulePath, /staging[/\\]cordiss-local-/)
      assert.equal(await readFile(modulePath, 'utf8'), 'export default "backend"')
      return async () => { stopped++ }
    },
  })
  t.after(() => catalog.dispose())
  const fetchPath = await serve(t, catalog)
  await assert.rejects(catalog.install(source), /Explicit trust/)
  await assert.rejects(catalog.install(source, { ...options, permissions: [] }), /host grants/)
  await assert.rejects(catalog.install(source, { ...options, scopes: [...options.scopes, 'unknown'] }), /host grants/)
  assert.deepEqual(await (await fetchPath(catalogPath)).json(), { plugins: [] })
  const urls = revision => file => pluginAssetPath('demo', revision, file)

  const results = await Promise.allSettled(Array.from({ length: 2 }, () => catalog.install(source, options)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.match(results.find(result => result.status === 'rejected').reason.message, /already installed/)
  const { plugins: [record] } = await (await fetchPath(catalogPath)).json()
  const asset = urls(record.revision)
  assert.match(record.revision, /^[a-f0-9]{64}$/)
  const js = await fetchPath(asset('dist/browser.mjs'))
  assert.match(js.headers.get('Content-Type'), /^text\/javascript/)
  assert.equal(js.headers.get('Cache-Control'), 'public, max-age=31536000, immutable')
  assert.equal(await js.text(), 'export default "browser"')
  const head = await fetchPath(asset('dist/style.css'), { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  assert.equal((await fetchPath(asset('dist/resource.json'))).status, 200)
  assert.equal((await fetchPath(asset('dist/backend.mjs'))).status, 404)
  assert.equal((await fetchPath(asset('dist/unlisted.txt'))).status, 404)

  await writeFile(join(source, 'dist/style.css'), 'input { color: red }')
  assert.equal(await (await fetchPath(asset('dist/style.css'))).text(), '@import url(./resource.json);')
  await Promise.all([catalog.uninstall('demo'), catalog.uninstall('demo')])
  assert.equal(stopped, 1)
  assert.deepEqual(await readdir(staging), [])
  assert.equal((await fetchPath(asset('dist/browser.mjs'))).status, 404)
  await catalog.install(source, options)
  const [updated] = catalog.list()
  assert.notEqual(updated.revision, record.revision)
  assert.equal(await (await fetchPath(urls(updated.revision)('dist/style.css'))).text(), 'input { color: red }')
})

test('a failed backend registration withdraws the incomplete package, removes staging and permits retry', async t => {
  const { source, staging, options } = await fixture(t)
  let fail = true
  let release
  const pending = new Promise(resolve => { release = resolve })
  const catalog = createLocalPluginCatalog({
    temporaryDirectory: staging,
    async mountBackend() {
      if (fail) {
        await pending
        throw new Error('Cannot activate')
      }
      return () => {}
    },
  })
  t.after(() => { release(); return catalog.dispose() })
  const installation = catalog.install(source, options)
  assert.deepEqual(catalog.list(), [])
  release()
  await assert.rejects(installation, /Cannot activate/)
  assert.deepEqual(catalog.list(), [])
  assert.deepEqual(await readdir(staging), [])
  fail = false
  await catalog.install(source, options)
  assert.equal(catalog.list().length, 1)
  await catalog.dispose()
  await assert.rejects(catalog.install(source, options), /catalog is closing/)
})
