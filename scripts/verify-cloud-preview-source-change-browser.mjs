import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { openPluginState } from '../src/plugin-state.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')

test('source changes hide and cancel old previews in the same and another tab, then revalidate', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-source-change-'))
  const credentials = { username: 'preview-owner', password: 'fixture-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const initial = await openPluginState(dir)
  initial.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, removed: [], overrides: [{
    id: 'gdrive-change', type: 'google-drive', label: 'Google 示例', subjects: [owner.id], revision: 1,
    google: { clientId: 'synthetic-client', refreshToken: 'synthetic-refresh-old', accessToken: 'synthetic-old',
      expiresAt: Date.now() + 3_600_000, grantId: 'grant-old' },
  }] })); initial.close()
  async function changeSource(update) {
    const state = await openPluginState(dir)
    state.forPlugin('external-storage').update(root => update(root.overrides.find(source => source.id === 'gdrive-change')))
    state.close()
  }
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname !== 'www.googleapis.com') {
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Unexpected external network request')
      return previousFetch(input, options)
    }
    const newer = options.headers?.Authorization === 'Bearer synthetic-new'
    const item = { id: 'picture', name: newer ? 'New.png' : 'Old.png', mimeType: 'image/png', size: String(png.length),
      version: '1', thumbnailVersion: '1', thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: true } }
    if (url.pathname === '/drive/v3/about') return Response.json({ storageQuota: { usage: '12', limit: '100' },
      user: { displayName: newer ? 'New account' : 'Old account' } })
    if (url.pathname === '/drive/v3/files') return Response.json({ files: [item] })
    if (url.pathname === '/drive/v3/files/picture' && url.searchParams.get('alt') === 'media') return new Response(png, {
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length) },
    })
    if (url.pathname === '/drive/v3/files/picture') return Response.json(item)
    throw new Error('unexpected_google_request')
  }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); globalThis.fetch = previousFetch; await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  await context.route('**/v1/plugins/external-storage/thumbnail?*', route => route.fulfill({ status: 200, body: png,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }).catch(() => {}))
  const sourceHelper = await readFile(new URL('../plugins/external-storage/source-change.js', import.meta.url), 'utf8')
  await context.route('**/__source_change_fixture.js', route => route.fulfill({ contentType: 'application/javascript', body: sourceHelper }))
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  const oldItem = p => p.locator('.storage-canvas').getByRole('button', { name: 'Old.png', exact: true })
  const newItem = p => p.locator('.storage-canvas').getByRole('button', { name: 'New.png', exact: true })
  await oldItem(page).locator('img.storage-file-thumbnail').waitFor()
  const peer = await context.newPage(); peer.setDefaultTimeout(8000)
  await peer.goto(origin + '/app/plugins/storage')
  const liveListing = peer.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/external-storage/listing' && response.status() === 200)
  await peer.locator('#module-list').getByRole('link', { name: 'Google 示例', exact: true }).click()
  await liveListing
  await peer.getByRole('region', { name: '当前文件夹' }).getByText('正在显示上次读取的内容。', { exact: true }).waitFor({ state: 'hidden' })
  await oldItem(peer).locator('img.storage-file-thumbnail').waitFor()

  async function holdOldAndNew(tab) {
    const saved = await (await tab.request.get(origin + '/v1/plugins/external-storage/listing?source=gdrive-change')).json()
    let oldStarted, releaseOld, releaseNew, count = 0
    const started = new Promise(resolveStarted => { oldStarted = resolveStarted })
    const oldGate = new Promise(resolveGate => { releaseOld = resolveGate })
    const newGate = new Promise(resolveGate => { releaseNew = resolveGate })
    const delayed = []
    await tab.route('**/v1/plugins/external-storage/listing?*', async route => {
      count++
      if (count === 1) {
        oldStarted(); await oldGate
        await route.fulfill({ status: 200, json: saved }).catch(() => {})
        return
      }
      delayed.push('listing'); await newGate; await route.continue().catch(() => {})
    })
    await tab.route('**/v1/plugins/external-storage/thumbnail-cache-context?*', async route => {
      delayed.push('context'); await newGate; await route.continue().catch(() => {})
    })
    await tab.bringToFront()
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')))
    await started
    return { releaseOld, releaseNew, delayed }
  }
  async function announce(tab) {
    await tab.evaluate(async () => (await import('/__source_change_fixture.js')).announceSourceChange())
  }
  async function doneGating(tab) {
    await tab.unroute('**/v1/plugins/external-storage/listing?*')
    await tab.unroute('**/v1/plugins/external-storage/thumbnail-cache-context?*')
  }

  let gates = await holdOldAndNew(peer)
  await oldItem(peer).dblclick()
  await peer.getByRole('dialog', { name: 'Old.png' }).locator('img.media-image-preview').waitFor()
  await changeSource(source => { source.label = '仅改名称' })
  await announce(peer)
  await peer.getByRole('dialog', { name: 'Old.png' }).waitFor({ state: 'detached' })
  await oldItem(peer).waitFor({ state: 'detached' })
  gates.releaseOld(); await peer.waitForTimeout(300)
  assert.equal(await oldItem(peer).count(), 0, 'A delayed old response cannot refill the hidden view')
  gates.releaseNew()
  await oldItem(peer).locator('img.storage-file-thumbnail').waitFor()
  await peer.getByRole('region', { name: '当前文件夹' }).getByText('正在显示上次读取的内容。', { exact: true }).waitFor({ state: 'hidden' })
  await doneGating(peer)

  gates = await holdOldAndNew(peer)
  await oldItem(peer).dblclick()
  await peer.getByRole('dialog', { name: 'Old.png' }).locator('img.media-image-preview').waitFor()
  await changeSource(source => {
    source.label = '另一个账户'; source.google.grantId = 'grant-new'
    source.google.refreshToken = 'synthetic-refresh-new'; source.google.accessToken = 'synthetic-new'
  })
  await announce(page)
  await peer.getByRole('dialog', { name: 'Old.png' }).waitFor({ state: 'detached' })
  await oldItem(peer).waitFor({ state: 'detached' })
  gates.releaseOld(); await peer.waitForTimeout(300)
  assert.equal(await oldItem(peer).count(), 0, 'Cross-tab reauthorization cannot show the old account')
  gates.releaseNew()
  await newItem(peer).locator('img.storage-file-thumbnail').waitFor()
  assert.equal(await oldItem(peer).count(), 0)
  await doneGating(peer)
})
