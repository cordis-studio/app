import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer as createVite } from 'vite'
const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')

test('shared Avatar safely displays identity PNG, fallback and accessible status', async t => {
  const vite = await createVite({ root: fileURLToPath(new URL('../../', import.meta.url)), configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false }, logLevel: 'silent' })
  t.after(() => vite.close())
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/test/fixture/avatar-client.mjs"></script>')
    } else vite.middlewares(request, response, () => response.writeHead(404).end())
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const executablePath = process.env.CORDISS_TEST_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(3000)
  const external = [], errors = []
  page.on('pageerror', error => { if (error.message !== 'WebSocket closed without opened.') errors.push(error.message) })
  page.on('request', request => { const url = new URL(request.url()); if (!['127.0.0.1', 'localhost'].includes(url.hostname)) external.push(url.href) })
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  const valid = page.locator('#valid .cordiss-ui-avatar')
  await page.getByRole('img', { name: '用户甲, 已启用' }).waitFor()
  assert.equal(await valid.getAttribute('data-enabled'), 'true')
  assert.equal(await valid.locator('img').getAttribute('alt'), '')
  assert.equal(await valid.locator('.cordiss-ui-avatar__status').getAttribute('data-tone'), 'success')
  assert.equal(await page.getByRole('img', { name: 'alice, 已停用' }).count(), 1)
  assert.equal(await page.locator('#name .cordiss-ui-avatar__fallback').textContent(), 'A')
  assert.equal(await page.locator('#service [data-kind="service"] .cordiss-ui-avatar__fallback svg').count(), 1)
  assert.equal(await page.locator('#empty .cordiss-ui-avatar__fallback svg').count(), 1)
  for (const selector of ['#external', '#script', '#invalid']) assert.equal(await page.locator(selector + ' img').count(), 0)
  await page.locator('#loading-error .cordiss-ui-avatar__fallback').waitFor()
  assert.equal(await page.locator('#loading-error .cordiss-ui-avatar').getAttribute('aria-hidden'), 'true')
  await page.getByRole('button', { name: 'restore' }).click()
  await page.locator('#loading-error img').waitFor()
  await page.getByRole('button', { name: 'break' }).click()
  await page.locator('#loading-error .cordiss-ui-avatar__fallback').waitFor()
  await page.getByRole('button', { name: 'clear' }).click()
  assert.equal(await page.locator('#loading-error img').count(), 0)
  await page.getByRole('button', { name: 'restore' }).click()
  await page.locator('#loading-error img').waitFor()
  const layout = await valid.evaluate(element => {
    const root = element.getBoundingClientRect(), dot = element.querySelector('.cordiss-ui-avatar__status').getBoundingClientRect()
    return { width: root.width, height: root.height, dotWidth: dot.width, dotHeight: dot.height, right: dot.right - root.right, bottom: dot.bottom - root.bottom }
  })
  assert.deepEqual(layout, { width: 20, height: 20, dotWidth: 8, dotHeight: 8, right: 2, bottom: 2 })
  assert.deepEqual(external, []); assert.deepEqual(errors, [])
})
