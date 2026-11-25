import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, resolve } from 'node:path'
import test from 'node:test'
const { chromium } = createRequire(import.meta.url)('playwright-core')
const output = resolve(process.env.CORDISS_WEB_BUILD ?? join(process.cwd(), 'dist'))

test('built host importmap exports the shared Avatar to a plugin', async t => {
  const html = await readFile(join(output, 'index.html'), 'utf8')
  const map = html.match(/<script type="importmap">(.*?)<\/script>/)?.[1]
  const css = html.match(/href="(\/assets\/shared-ui-[^"]+\.css)"/)?.[1]
  assert(map && css)
  const parsed = JSON.parse(map)
  assert.match(parsed.imports['@cordiss/plugin-sdk/ui'], /^\/assets\/cordiss-sdk-ui-/)
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname
      if (path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(`<!doctype html><script type="importmap">${map}</script><link rel="stylesheet" href="${css}"><div id="root"></div>`)
      } else if (/^\/assets\/[A-Za-z0-9_.-]+\.(?:js|css)$/.test(path)) {
        response.writeHead(200, { 'content-type': extname(path) === '.css' ? 'text/css' : 'text/javascript' })
        response.end(await readFile(join(output, path)))
      } else response.writeHead(404).end()
    } catch { response.writeHead(500).end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const executablePath = process.env.CORDISS_TEST_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage(); page.setDefaultTimeout(5000)
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  const type = await page.evaluate(async () => {
    const [ui, react, dom] = await Promise.all([import('@cordiss/plugin-sdk/ui'), import('@cordiss/plugin-sdk/react'), import('@cordiss/plugin-sdk/react-dom/client')])
    dom.createRoot(document.getElementById('root')).render(react.createElement(ui.Avatar,
      { name: '共享用户', status: { label: '已启用', tone: 'success' } }))
    return typeof ui.Avatar
  })
  assert.equal(type, 'function')
  const avatar = page.getByRole('img', { name: '共享用户, 已启用' })
  await avatar.waitFor()
  assert.equal(await avatar.locator('.cordiss-ui-avatar__fallback').textContent(), '共')
  const box = await avatar.boundingBox(); assert.equal(box.width, 20); assert.equal(box.height, 20)
})
