import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { browserBinary } from './chrome-harness.js'

test('Chromium streams through a real file-system writable and aborts an interrupted synthetic save', { timeout: 90_000 }, async t => {
  const binary = await browserBinary()
  if (!binary) return t.skip('A Chromium-family browser is required; set VAULT_TEST_CHROME to its binary')
  const temp = await mkdtemp(join(tmpdir(), 'cordiss-vault-download-browser-'))
  let vite
  let browser
  t.after(async () => {
    await browser?.close()
    await vite?.close()
    await rm(temp, { recursive: true, force: true })
  })
  vite = await createServer({ configFile: false, root: fileURLToPath(new URL('../../../', import.meta.url)),
    cacheDir: join(temp, 'vite-cache'), logLevel: 'silent', appType: 'custom',
    server: { host: '127.0.0.1', port: 0, hmr: false } })
  vite.middlewares.use((req, res, next) => {
    if (req.url !== '/vault-fixture') return next()
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    res.end('<!doctype html><title>Isolated synthetic download fixture</title>')
  })
  await vite.listen()
  const address = vite.httpServer.address()
  browser = await chromium.launch({ executablePath: binary, headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${address.port}/vault-fixture`)

  const result = await page.evaluate(async () => {
    const { saveDownload } = await import('/plugins/private-vault/vault-page.js')
    const directory = await navigator.storage.getDirectory()
    const file = await directory.getFileHandle('synthetic.bin', { create: true })
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => file })
    const chunkSize = 1024 * 1024
    const size = 70 * chunkSize + 31
    let pulls = 0
    const layer = { async download() {
      let offset = 0
      return new ReadableStream({ pull(controller) {
        if (offset === size) return controller.close()
        const bytes = new Uint8Array(Math.min(chunkSize, size - offset)).fill(offset / chunkSize % 251 + 1)
        offset += bytes.length
        pulls++
        controller.enqueue(bytes)
      } }, { highWaterMark: 0 })
    } }
    await saveDownload(layer, { id: 'synthetic', size }, 'synthetic.bin', new AbortController().signal,
      () => { throw new Error('Native save should not publish a Blob') })
    let saved = await file.getFile()
    const savedSize = saved.size
    const reader = saved.stream().getReader()
    let offset = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      for (let i = 0; i < value.length; i++) {
        if (value[i] !== Math.floor((offset + i) / chunkSize) % 251 + 1) throw new Error('Saved synthetic bytes differ')
      }
      offset += value.length
    }
    const reset = await file.createWritable()
    await reset.write('original synthetic file')
    await reset.close()
    const aborter = new AbortController()
    let abortedPulls = 0
    let sourceCancelled = false
    const interrupted = { async download() { return new ReadableStream({
      pull(controller) {
        if (++abortedPulls === 4) { aborter.abort(); return }
        controller.enqueue(new Uint8Array(chunkSize).fill(42))
      },
      cancel() { sourceCancelled = true },
    }, { highWaterMark: 0 }) } }
    let error
    try { await saveDownload(interrupted, { id: 'synthetic', size: 10 * chunkSize }, 'synthetic.bin', aborter.signal, () => {}) }
    catch (failure) { error = failure.name }
    saved = await file.getFile()
    const retained = await saved.text()

    // Model the pagehide abort used by VaultPage while a real writable is open.
    const closeController = new AbortController()
    window.addEventListener('pagehide', () => closeController.abort(), { once: true })
    window.__tabClosePulls = 0
    const disconnecting = { async download() { return new ReadableStream({
      pull(controller) {
        if (++window.__tabClosePulls > 3) return new Promise(() => {})
        controller.enqueue(new Uint8Array(chunkSize).fill(64))
      },
    }, { highWaterMark: 0 }) } }
    void saveDownload(disconnecting, { id: 'synthetic', size: 10 * chunkSize }, 'synthetic.bin',
      closeController.signal, () => {}).catch(() => {})
    return { savedSize, checkedBytes: offset, pulls, error, abortedPulls, sourceCancelled, retained }
  })
  assert.deepEqual(result, { savedSize: 70 * 1024 ** 2 + 31, checkedBytes: 70 * 1024 ** 2 + 31,
    pulls: 71, error: 'AbortError', abortedPulls: 4, sourceCancelled: true, retained: 'original synthetic file' })
  await page.waitForFunction(() => window.__tabClosePulls > 3)
  await page.close()
  const reopened = await context.newPage()
  await reopened.goto(`http://127.0.0.1:${address.port}/vault-fixture`)
  assert.equal(await reopened.evaluate(async () => {
    const directory = await navigator.storage.getDirectory()
    const file = await directory.getFileHandle('synthetic.bin')
    const contents = await (await file.getFile()).text()
    await directory.removeEntry('synthetic.bin')
    return contents
  }), 'original synthetic file')
})
