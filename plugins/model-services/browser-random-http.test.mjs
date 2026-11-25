import assert from 'node:assert/strict'
import { readFile, rm, mkdtemp } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { createManagedIdentity } from './managed-proxy-identity.js'

const root = fileURLToPath(new URL('.', import.meta.url))
const address = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal &&
  /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(item.address))?.address

async function launchFixture(t, https = false) {
  if (!address) { t.skip('No private IPv4 interface for the non-localhost browser test'); return null }
  let directory, identity, tls, server, browser
  t.after(async () => { await browser?.close(); await server?.close(); await identity?.dispose(); if (directory) await rm(directory, { recursive: true, force: true }) })
  if (https) {
    directory = await mkdtemp(join(tmpdir(), 'cordiss-browser-tls-fixture-'))
    identity = await createManagedIdentity(directory, 1)
    tls = { cert: await readFile(identity.certificatePath), key: await readFile(identity.privateKeyPath) }
  }
  server = await createServer({ configFile: false, root, appType: 'custom', cacheDir: join(root, '../../work/browser-random-vite-cache'),
    oxc: { jsx: { runtime: 'automatic', importSource: 'react' } },
    server: { host: address, port: 0, hmr: false, ...(tls && { https: tls }) },
    plugins: [{ name: 'synthetic-fixture-page', configureServer(vite) {
      vite.middlewares.use('/__random_fixture__', (_request, response) => {
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end('<!doctype html><div id="root"></div><script type="module" src="/browser-random-http-fixture.jsx"></script>')
      })
    } }] })
  await server.listen()
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), args: ['--no-proxy-server'] })
  const context = await browser.newContext({ locale: 'zh-CN', ...(https && { ignoreHTTPSErrors: true }) })
  const page = await context.newPage(), errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`${https ? 'https' : 'http'}://${address}:${server.httpServer.address().port}/__random_fixture__`)
  const row = page.getByRole('listitem').filter({ hasText: '路由' }); await row.waitFor()
  const open = async () => row.getByRole('button', { name: '编辑', exact: true }).click()
  return { page, open, errors }
}

test('private HTTP configuration editor uses secure bytes and fails without saving when unavailable', { timeout: 30_000 }, async t => {
  const fixture = await launchFixture(t)
  if (!fixture) return
  const { page, open, errors } = fixture
  assert.deepEqual(await page.evaluate(() => ({ secure: isSecureContext, uuid: typeof crypto.randomUUID, bytes: typeof crypto.getRandomValues })),
    { secure: false, uuid: 'undefined', bytes: 'function' })
  await open()
  let dialog = page.getByRole('dialog', { name: '路由' }); await dialog.waitFor()
  await dialog.getByRole('button', { name: '添加字段', exact: true }).click()
  await dialog.getByLabel('字段名').fill('fixture-field')
  await dialog.getByRole('button', { name: '添加字段', exact: true }).click()
  await dialog.getByLabel('fixture-field').fill('synthetic-value')
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.__fixture.writes), [{ strategy: 'round-robin', retry: 1, 'fixture-field': 'synthetic-value' }])

  await open(); dialog = page.getByRole('dialog', { name: '路由' }); await dialog.waitFor()
  await page.evaluate(() => { window.__originalCrypto = window.crypto; Object.defineProperty(window, 'crypto', { configurable: true,
    value: { getRandomValues() { throw new Error('synthetic RNG failure') } } }) })
  await dialog.getByRole('button', { name: '添加字段', exact: true }).click()
  await dialog.getByLabel('字段名').fill('another-field')
  await dialog.getByRole('button', { name: '添加字段', exact: true }).click()
  await dialog.getByText('操作未完成，请检查结果后重试。').waitFor()
  await dialog.getByRole('button', { name: '保存' }).click()
  assert.equal(await page.evaluate(() => window.__fixture.writes.length), 1)
  await dialog.getByRole('button', { name: '关闭' }).click(); await dialog.waitFor({ state: 'hidden' })

  for (const mode of ['missing', 'no-method', 'throws']) {
    await page.evaluate(value => Object.defineProperty(window, 'crypto', { configurable: true,
      value: value === 'missing' ? undefined : value === 'no-method' ? {} : { getRandomValues() { throw new Error('synthetic RNG failure') } } }), mode)
    await open()
    await page.getByText('操作未完成，请检查结果后重试。').waitFor()
    assert.equal(await page.getByRole('dialog', { name: '路由' }).count(), 0)
    assert.equal(await page.evaluate(() => window.__fixture.writes.length), 1)
  }
  await page.evaluate(() => Object.defineProperty(window, 'crypto', { configurable: true, value: window.__originalCrypto }))
  await open(); dialog = page.getByRole('dialog', { name: '路由' }); await dialog.waitFor()
  await page.evaluate(() => { window.__fixture.flipAfterRead = true })
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.getByText('操作未完成，请检查结果后重试。').waitFor()
  assert.equal(await page.evaluate(() => window.__fixture.writes.length), 1)
  assert.deepEqual(errors, [])
})

test('HTTPS configuration editor retains the native randomUUID path', { timeout: 30_000 }, async t => {
  const fixture = await launchFixture(t, true)
  if (!fixture) return
  const { page, open, errors } = fixture
  assert.deepEqual(await page.evaluate(() => ({ secure: isSecureContext, uuid: typeof crypto.randomUUID })), { secure: true, uuid: 'function' })
  await page.evaluate(() => {
    const native = crypto.randomUUID.bind(crypto); window.__uuidCalls = 0
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: () => { window.__uuidCalls++; return native() } })
  })
  await open()
  const dialog = page.getByRole('dialog', { name: '路由' }); await dialog.waitFor()
  await dialog.getByRole('button', { name: '保存' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.ok(await page.evaluate(() => window.__uuidCalls > 0))
  assert.equal(await page.evaluate(() => window.__fixture.writes.length), 1)
  assert.deepEqual(errors, [])
})
