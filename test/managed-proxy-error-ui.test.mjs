import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
test('managed setting denials explain the recovery path in the UI', { timeout: 30000 }, async t => {
  const server = await createServer({ root, configFile: false, server: { host: '127.0.0.1', port: 0, hmr: false } })
  t.after(() => server.close()); await server.listen()
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ headless: true, executablePath }); t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), errors = [], outside = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`
  await page.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin !== origin) { outside.push(url.origin); return route.abort() } return route.continue() })
  await page.goto(origin + '/test/fixtures/managed-proxy-error-ui.html')
  await page.getByRole('button', { name: '编辑服务' }).click()
  await page.getByRole('button', { name: '保存' }).click()
  await page.getByText('这些连接设置由平台管理，暂时不能在此修改。', { exact: true }).waitFor()
  assert.deepEqual(errors, []); assert.deepEqual(outside, [])
})
