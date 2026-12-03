import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLocalPluginCatalog } from '@cordiss/plugin-sdk/host/local'
import { validateManifest } from '@cordiss/plugin-sdk'
import { createDocumentationHandler } from '../src/documentation/routes.js'
import { createHost } from '../src/host.js'

test('an active plugin publishes the same guide and Skill through HTML and raw HTTP throughout its lifecycle', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordiss-docs-'))
  const catalog = createLocalPluginCatalog()
  const origin = 'https://docs.example.test'
  const documentation = await createDocumentationHandler({ listPlugins: catalog.listDocumentation, origin })
  const host = await createHost({ documentation })
  const { port } = await host.listen(0, '127.0.0.1')
  const get = (path, init) => fetch('http://127.0.0.1:' + port + path, init)
  t.after(async () => { await host.close(); await catalog.dispose(); await rm(root, { recursive: true, force: true }) })

  const manifest = { id: 'library', version: '1.0.0', sdkVersion: '1.0.0', entries: { browser: 'browser.mjs' },
    documentation: { title: '书库', pages: [
      { path: 'guide.md', title: '开始阅读' }, { path: 'reading/SKILL.md', title: '查书' },
      { path: 'api.md', title: '借阅协议', audience: 'agent' },
    ] } }
  const options = { trusted: true }
  const skill = '\uFEFF---\r\nname: library-lookup\r\n---\r\n# 查书\r\n\r\n用 **书名** 查询。<em>示例</em>\r\n'
  await mkdir(join(root, 'handbook/reading'), { recursive: true })
  await writeFile(join(root, 'browser.mjs'), 'export default {}')
  await writeFile(join(root, 'cordiss.plugin.json'), JSON.stringify(manifest))
  await writeFile(join(root, 'handbook/guide.md'), '# 开始阅读\n\n[查书](reading/SKILL.md)\n')
  await writeFile(join(root, 'handbook/reading/SKILL.md'), skill)
  await writeFile(join(root, 'handbook/api.md'), '# 借阅协议\n')
  await writeFile(join(root, 'handbook/draft.md'), '# 未发表')
  const snap = await catalog.prepare(root, options)
  assert.equal((await get('/docs/raw/library/')).status, 404)
  await catalog.activate(snap)
  const releaseAssets = catalog.retain(snap)
  t.after(releaseAssets)
  assert.equal('documentation' in catalog.list()[0].manifest, false)

  const directory = await (await get('/docs/index.json')).json()
  const entry = directory.services.find(s => s.id === 'library')
  assert.equal(directory.services.find(s => s.id === 'storage').source, 'builtin')
  assert.equal(entry.source, 'plugin')
  assert.equal(entry.pages[0].audience, 'human')
  assert.deepEqual(entry.pages[1], { path: 'reading/SKILL.md', title: '查书', kind: 'skill', audience: 'agent',
    raw: origin + '/docs/raw/library/reading/SKILL.md', html: origin + '/docs/services/library/reading/SKILL.md' })
  const rawPath = new URL(entry.pages[1].raw).pathname
  const pagePath = new URL(entry.pages[1].html).pathname
  for (const path of ['/docs/raw', '/docs/raw/library/']) {
    const index = await get(path)
    assert.match(index.headers.get('content-type'), /^text\/plain/)
    assert.ok((await index.text()).includes(entry.pages[1].raw))
  }
  const raw = await get(rawPath)
  assert.match(raw.headers.get('content-type'), /^text\/plain/)
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), Buffer.from(skill))
  const page = await get(pagePath)
  assert.match(page.headers.get('content-type'), /^text\/html/)
  const html = await page.text()
  assert.match(html, /<strong>书名<\/strong>/)
  assert.match(html, /&lt;em&gt;示例&lt;\/em&gt;/)
  assert.ok(html.includes('href="' + rawPath + '"'))
  assert.ok(!html.includes('name: library-lookup'))
  assert.ok(html.includes('内置文档') && html.includes('插件文档') && html.includes('reading/SKILL.md'))
  const result = await (await get('/docs/index.json?q=' + encodeURIComponent('查书'))).json()
  assert.deepEqual(result.services.map(s => s.id), ['library'])
  const home = await (await get('/docs/')).text()
  assert.ok(home.includes('/docs/services/library/guide.md') && !home.includes(pagePath))
  const search = '/docs/?q=' + encodeURIComponent('借阅协议')
  assert.ok(!(await (await get(search)).text()).includes('/docs/services/library/api.md'))
  assert.ok((await (await get(search + '&audience=agent')).text()).includes('/docs/services/library/api.md'))
  const ai = await (await get('/docs/ai/index.json')).json()
  assert.equal(ai.audience, 'agent')
  assert.ok(ai.services.every(s => s.pages.length && s.pages.every(p => p.audience === 'agent')))
  const aiLibrary = ai.services.find(s => s.id === 'library')
  assert.equal(aiLibrary.raw, origin + '/docs/ai/library/')
  assert.deepEqual(aiLibrary.pages.map(p => [p.path, p.kind]), [['reading/SKILL.md', 'skill'], ['api.md', 'markdown']])
  for (const path of ['/docs/ai/', '/docs/ai/library/']) {
    const index = await get(path, { headers: { Cookie: 'unrelated=fixture' } })
    assert.match(index.headers.get('content-type'), /^text\/plain/)
    const text = await index.text()
    assert.ok(aiLibrary.pages.every(p => text.includes(p.raw)))
    assert.ok(!text.includes(entry.pages[0].raw) && !text.includes('<script'))
  }
  assert.equal((await get('/docs/ai/identity/')).status, 404)
  const headIndex = await get('/docs/ai/', { method: 'HEAD' })
  assert.equal(headIndex.status, 200)
  assert.equal(await headIndex.text(), '')
  assert.equal((await get('/docs/raw/library/draft.md')).status, 404)
  assert.equal((await get('/docs/services/library/draft.md')).status, 404)
  assert.equal((await get('/docs/raw/library/guide.md', { method: 'POST' })).status, 405)
  const head = await get(rawPath, { method: 'HEAD' })
  assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(skill))
  assert.equal(await head.text(), '')

  const conditional = { headers: { 'If-None-Match': raw.headers.get('etag') } }
  assert.equal((await get(rawPath, conditional)).status, 304)
  await catalog.uninstall('library')
  assert.equal((await get('/docs/ai/library/')).status, 404)
  assert.ok(!(await (await get('/docs/ai/')).text()).includes('/library/'))
  assert.equal((await get(rawPath, conditional)).status, 404)
  assert.equal((await get(pagePath)).status, 404)
  assert.ok(!(await (await get('/docs/raw/')).text()).includes('/library/'))
  await writeFile(join(root, 'handbook/reading/SKILL.md'), '# 第二版\n')
  const updated = await catalog.prepare(root, options)
  assert.notEqual(updated.revision, snap.revision)
  await catalog.activate(updated)
  assert.equal(await (await get(rawPath, conditional)).text(), '# 第二版\n')
})

test('published pages must use distinct package documents', () => {
  const manifest = { id: 'book', version: '1.0.0', sdkVersion: '1.0.0', entries: { backend: 'server.mjs' } }
  const check = paths => validateManifest({ ...manifest, documentation: { title: '书', pages: paths.map(path => ({ path, title: '页' })) } })
  for (const path of ['../draft.md', 'https://example.test/guide.md', 'server.mjs', 'draft.md?download']) {
    assert.throws(() => check([path]), TypeError)
  }
  assert.throws(() => check(['Guide.md', 'guide.md']), TypeError)
  assert.throws(() => check([]), TypeError)
  const legacy = check(['guide.md', 'SKILL.md'])
  assert.ok(legacy.documentation.pages.every(page => !Object.hasOwn(page, 'audience')))
  for (const audience of ['everyone', false, null]) {
    assert.throws(() => validateManifest({ ...manifest, documentation: {
      title: '书', pages: [{ path: 'api.md', title: '页', audience }],
    } }), /audience/)
  }
})
