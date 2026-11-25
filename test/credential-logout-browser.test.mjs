import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'

test('personal logout remains at the root and hides in credential subpages', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-personal-logout-'))
  const password = randomBytes(24).toString('base64url')
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  try { await identity.bootstrapAdministrator({ username: 'logout-fixture', password, permissions: [] }) }
  finally { identity.close() }
  let app, browser
  t.after(async () => {
    try { await browser?.close(); await app?.close() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] },
    { webRoot: pathToFileURL(join(process.cwd(), 'dist') + '/') })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch({ headless: true, executablePath })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(8000)
  const credential = { type: 'model-api', id: 'synthetic-model', name: '旧模型凭证', issuer: 'model-services', permissions: [] }
  const types = [{ type: 'platform-api', issuer: 'identity', canIssue: true, actions: [] },
    { type: 'model-api', issuer: 'model-services', canIssue: false, actions: [] }]
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/v1/plugins/identity/me/credentials' && request.method() === 'GET') {
      return route.fulfill({ json: { types, credentials: [credential] } })
    }
    if (url.pathname === '/v1/plugins/identity/me/credentials/model-api/synthetic-model/usage') {
      return route.fulfill({ json: { credential, summary: {}, events: [], nextCursor: null } })
    }
    return route.continue()
  })
  const login = await page.request.post(origin + '/v1/plugins/identity/login', {
    headers: { Origin: origin }, data: { username: 'logout-fixture', password },
  })
  assert.equal(login.status(), 200)
  await page.goto(origin + '/#/app/plugins/identity/me?tab=credentials')
  const logout = page.getByRole('banner').getByRole('button', { name: '退出登录' })
  await logout.waitFor()
  await page.getByRole('link', { name: '旧模型凭证' }).waitFor()
  await page.getByRole('button', { name: '新建凭证' }).click()
  await page.getByRole('combobox', { name: '凭证类型' }).waitFor()
  assert.equal(await logout.count(), 0)
  await page.getByRole('banner').getByRole('button', { name: '取消' }).click()
  await logout.waitFor()
  await page.getByRole('link', { name: '旧模型凭证' }).click()
  await page.waitForURL(url => url.pathname === '/app/plugins/identity/me/credentials/model-api/synthetic-model')
  await page.getByRole('tab', { name: '详情' }).waitFor()
  assert.equal(await logout.count(), 0)
  await page.goto(origin + '/#/app/plugins/identity/me?tab=credentials')
  await logout.waitFor()
  await logout.click()
  await page.getByRole('button', { name: '登录', exact: true }).waitFor()
  assert.deepEqual(errors, [])
})
