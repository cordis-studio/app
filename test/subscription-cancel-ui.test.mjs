import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'
import test from 'node:test'

test('Strict Mode never cancels live or completed sessions and real unmount cancels once', { timeout: 30000 }, async t => {
  const vite = await createServer({ configFile: false, root: process.cwd(), logLevel: 'silent', server: { host: '127.0.0.1', port: 0 } })
  await vite.listen()
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  t.after(async () => { await browser.close(); await vite.close() })
  const page = await browser.newPage()
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/test/fixtures/subscription-cancel.html`)
  await page.waitForFunction(() => window.fixture)
  assert.equal(await page.evaluate(() => window.fixture.mode('localhost')), 'automatic')
  assert.equal(await page.evaluate(() => window.fixture.mode('nas.example')), 'manual')
  await page.evaluate(() => window.fixture.mount({ sourceId: 'a', session: { id: 'one' }, status: 'wait' }))
  await page.locator('#mounted').waitFor(); await page.waitForTimeout(50)
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [])
  await page.evaluate(() => window.fixture.change({ sourceId: 'a', session: { id: 'one' }, status: 'ok' }))
  await page.getByText('ok').waitFor(); await page.evaluate(() => window.fixture.unmount()); await page.waitForTimeout(30)
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [])
  await page.evaluate(() => window.fixture.mount({ sourceId: 'a', session: { id: 'two' }, status: 'wait' }))
  await page.locator('#mounted').waitFor(); await page.waitForTimeout(30)
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [])
  await page.evaluate(() => { window.fixture.unmount(); window.fixture.unmount() })
  await page.waitForFunction(() => window.fixture.calls.length === 1)
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [{ path: 'gateway/subscriptions/a/session/two', method: 'DELETE' }])
  assert.deepEqual(errors, [])
})
