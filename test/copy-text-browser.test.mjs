import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createServer } from 'vite'
import { chromium } from 'playwright-core'
import test from 'node:test'

const exec = promisify(execFile)
test('LAN HTTP fallback restores focus/selection; HTTPS honors native success and denial', { timeout: 30000 }, async t => {
  const lan = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address
  if (!lan) return t.skip('A non-loopback IPv4 interface is required')
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-copy-test-'))
  const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', keyPath, '-out', certPath])
  const http = await createServer({ configFile: false, root: process.cwd(), logLevel: 'silent', server: { host: lan, port: 0 } })
  const https = await createServer({ configFile: false, root: process.cwd(), logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, https: { key: await readFile(keyPath), cert: await readFile(certPath) } } })
  await http.listen(); await https.listen()
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), args: ['--no-proxy-server'] })
  t.after(async () => { await browser.close(); await http.close(); await https.close(); await rm(dir, { recursive: true, force: true }) })
  const page = await browser.newPage({ ignoreHTTPSErrors: true })
  await page.goto(`http://${lan}:${http.httpServer.address().port}/test/fixtures/model-copy.html`)
  await page.waitForFunction(() => window.fixtureCopy)
  assert.equal(await page.evaluate(() => isSecureContext), false)
  assert.equal(await page.evaluate(() => navigator.clipboard === undefined), true)
  await page.evaluate(() => { const input = document.querySelector('#source'); input.focus(); input.setSelectionRange(2, 8); document.querySelector('#copy').click() })
  await page.waitForFunction(() => window.fixtureCopy.result !== null)
  assert.equal(await page.evaluate(() => window.fixtureCopy.result), true)
  assert.deepEqual(await page.evaluate(() => window.fixtureCopy.calls), [{ value: 'synthetic-copy-secret', tag: 'TEXTAREA' }])
  assert.deepEqual(await page.evaluate(() => ({ focused: document.activeElement.id, start: document.querySelector('#source').selectionStart,
    end: document.querySelector('#source').selectionEnd, leftovers: document.querySelectorAll('textarea[aria-hidden="true"]').length })),
  { focused: 'source', start: 2, end: 8, leftovers: 0 })
  await page.evaluate(() => {
    window.fixtureCopy.result = null; document.querySelector('#copy').focus()
    const range = document.createRange(); range.selectNodeContents(document.querySelector('#selection'))
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range)
    document.querySelector('#copy').click()
  })
  await page.waitForFunction(() => window.fixtureCopy.result !== null)
  assert.equal(await page.evaluate(() => getSelection().toString()), 'synthetic-selected-text')
  assert.equal(await page.evaluate(() => document.activeElement.id), 'copy')
  await page.evaluate(() => { window.fixtureCopy.result = null; window.fixtureCopy.fallback = false; document.querySelector('#copy').click() })
  await page.waitForFunction(() => window.fixtureCopy.result !== null)
  assert.equal(await page.evaluate(() => window.fixtureCopy.result), false)
  await page.goto(`https://127.0.0.1:${https.httpServer.address().port}/test/fixtures/model-copy.html`)
  await page.waitForFunction(() => window.fixtureCopy)
  assert.equal(await page.evaluate(() => isSecureContext), true)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.fixtureCopy.native.push(text) } } })
  })
  await page.getByRole('button', { name: 'copy' }).click()
  await page.waitForFunction(() => window.fixtureCopy.result !== null)
  assert.deepEqual(await page.evaluate(() => ({ result: window.fixtureCopy.result, native: window.fixtureCopy.native, fallback: window.fixtureCopy.calls })),
    { result: true, native: ['synthetic-copy-secret'], fallback: [] })
  await page.evaluate(() => { window.fixtureCopy.result = null; navigator.clipboard.writeText = async () => { throw new Error('denied') } })
  await page.getByRole('button', { name: 'copy' }).click()
  await page.waitForFunction(() => window.fixtureCopy.result !== null)
  assert.equal(await page.evaluate(() => window.fixtureCopy.result), false)
  assert.deepEqual(await page.evaluate(() => window.fixtureCopy.calls), [])
})
