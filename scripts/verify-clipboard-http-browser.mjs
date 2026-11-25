import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright-core'

const moduleText = await readFile(new URL('../packages/storage/clipboard-text.js', import.meta.url), 'utf8')
const html = `<!doctype html><meta charset="utf-8"><button id="copy">Copy</button><span id="result"></span><script type="module">
import { copyText } from '/helper.js'
window.__ready = true
const button = document.querySelector('#copy')
button.onclick = async () => {
  try { await copyText('synthetic /测试路径'); document.querySelector('#result').textContent = 'ok' }
  catch { document.querySelector('#result').textContent = 'failed' }
}
</script>`

test('clipboard fallback on nonsecure HTTP and explicit denial on HTTPS', { timeout: 25_000 }, async t => {
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    args: ['--disable-background-networking', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())
  for (const [origin, secure] of [['http://lan-clipboard.invalid', false], ['https://secure-clipboard.invalid', true]]) {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort('blockedbyclient')
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html })
      if (url.pathname === '/helper.js') return route.fulfill({ contentType: 'application/javascript', body: moduleText })
      return route.abort('blockedbyclient')
    })
    const page = await context.newPage(); await page.goto(origin + '/')
    await page.waitForFunction(() => window.__ready)
    assert.equal(await page.evaluate(() => window.isSecureContext), secure)
    await page.evaluate(() => {
      window.__calls = 0; window.__captured = null; window.__mode = 'ok'
      document.execCommand = command => {
        if (command !== 'copy') throw new Error('unexpected_command')
        window.__calls++
        const input = document.activeElement
        window.__captured = input.value.slice(input.selectionStart, input.selectionEnd)
        if (window.__mode === 'throw') throw new Error('synthetic_denial')
        return window.__mode === 'ok'
      }
    })
    if (!secure) {
      assert.equal(await page.evaluate(() => typeof navigator.clipboard), 'undefined')
      await page.click('#copy')
      await page.waitForFunction(() => document.querySelector('#result').textContent === 'ok')
      assert.deepEqual(await page.evaluate(() => ({ count: window.__calls, value: window.__captured,
        active: document.activeElement.id, remaining: document.querySelectorAll('textarea').length })),
      { count: 1, value: 'synthetic /测试路径', active: 'copy', remaining: 0 })
      for (const mode of ['false', 'throw']) {
        await page.evaluate(value => { window.__mode = value; document.querySelector('#result').textContent = '' }, mode)
        await page.click('#copy')
        await page.waitForFunction(() => document.querySelector('#result').textContent === 'failed')
        assert.equal(await page.locator('textarea').count(), 0)
      }
      const count = await page.evaluate(() => window.__calls)
      await page.evaluate(() => {
        window.__mode = 'ok'; document.querySelector('#result').textContent = ''
        HTMLTextAreaElement.prototype.focus = () => {}
        HTMLTextAreaElement.prototype.select = () => {}
      })
      await page.click('#copy')
      await page.waitForFunction(() => document.querySelector('#result').textContent === 'failed')
      assert.equal(await page.evaluate(() => window.__calls), count, 'no command or success without focused selected text')
      assert.equal(await page.locator('textarea').count(), 0)
    } else {
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          async writeText(value) { window.__modern = value },
        } })
      })
      await page.click('#copy'); await page.waitForFunction(() => document.querySelector('#result').textContent === 'ok')
      assert.equal(await page.evaluate(() => window.__modern), 'synthetic /测试路径')
      assert.equal(await page.evaluate(() => window.__calls), 0)
      await page.evaluate(() => {
        document.querySelector('#result').textContent = ''
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          async writeText() { throw new DOMException('denied', 'NotAllowedError') },
        } })
      })
      await page.click('#copy'); await page.waitForFunction(() => document.querySelector('#result').textContent === 'failed')
      assert.equal(await page.evaluate(() => window.__calls), 0, 'do not bypass explicit modern clipboard denial')
    }
    await context.close()
  }
})
