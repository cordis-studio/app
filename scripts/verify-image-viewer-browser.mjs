import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createStorageRuntime } from '@personal-platform/storage'
import { openPluginState } from '../src/plugin-state.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

function crc32(bytes) {
  let value = 0xffffffff
  for (const byte of bytes) {
    value ^= byte
    for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const label = Buffer.from(type), length = Buffer.alloc(4), crc = Buffer.alloc(4)
  length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([label, data])))
  return Buffer.concat([length, label, data, crc])
}
function makePng(width = 1280, height = 720, blue = 170) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6
  const rows = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = y * (width * 4 + 1) + 1 + x * 4
    rows[offset] = Math.floor(x * 255 / width); rows[offset + 1] = Math.floor(y * 255 / height)
    rows[offset + 2] = blue; rows[offset + 3] = 255
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

test('local, Google and WebDAV images open a large zoomable viewer without changing selection semantics', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(process.cwd(), '.cordiss-image-viewer-'))
  const credentials = { username: 'image-fixture', password: 'fixture-image-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const user = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const png = makePng(), alternate = makePng(1280, 720, 40), thumbnail = makePng(4, 4)
  const huge = Buffer.alloc(33 * 1024 * 1024, 0x5a); png.copy(huge)
  const runtime = await createStorageRuntime({ dataDirectory: dir })
  const actor = { id: user.id, kind: 'user', permissions: ['storage:read', 'storage:write'] }
  async function seed(name, bytes) {
    return runtime.storage.write(actor, `user:${user.id}`, { name, parentId: null, size: bytes.length, body: Readable.from([bytes]) })
  }
  await seed('Local.png', png); await seed('Second.png', alternate)
  await seed('Unsupported.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
  await seed('Notes.txt', Buffer.from('synthetic notes'))
  await runtime.close()
  const hostRoot = join(dir, 'synthetic-host')
  await mkdir(hostRoot, { mode: 0o700 })
  await writeFile(join(hostRoot, 'Host.png'), png)
  await writeFile(join(hostRoot, 'Spoof.png'), Buffer.from('<html>not an image</html>'))
  const large = await open(join(hostRoot, 'Large.png'), 'w')
  await large.truncate(16 * 1024 * 1024 + 1); await large.close()
  const state = await openPluginState(dir)
  state.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, removed: [], overrides: [{
    id: 'gdrive-images', type: 'google-drive', label: 'Google 图片', subjects: [user.id], revision: 1,
    google: { clientId: 'synthetic-client', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access',
      expiresAt: Date.now() + 3_600_000, grantId: 'synthetic-grant' },
  }] })); state.close()
  const dav = createServer((request, response) => {
    if (request.method === 'PROPFIND') {
      request.resume()
      return response.writeHead(207, { 'Content-Type': 'application/xml' }).end(`<d:multistatus xmlns:d="DAV:">
        <d:response><d:href>/fixture/Dav.png</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${png.length}</d:getcontentlength><d:getetag>"dav-v1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
        <d:response><d:href>/fixture/Dav33.png</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${huge.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
        <d:response><d:href>/fixture/DavAtLimit.png</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${2 * 1024 ** 3}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
        <d:response><d:href>/fixture/DavOverLimit.png</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${2 * 1024 ** 3 + 1}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
        <d:response><d:href>/fixture/DavUnsafe.png</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>9007199254740992</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
        <d:response><d:href>/fixture/DavUnknown.png</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
      </d:multistatus>`)
    }
    if (request.method === 'GET' && request.url === '/fixture/Dav.png') {
      return response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, ETag: '"dav-v1"' }).end(png)
    }
    if (request.method === 'GET' && request.url === '/fixture/Dav33.png') {
      return response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': huge.length }).end(huge)
    }
    return response.writeHead(404).end()
  })
  dav.listen(0, '127.0.0.1'); await once(dav, 'listening')
  const previousFetch = globalThis.fetch
  const googleFiles = [
    { id: 'cloud-image', name: 'Cloud.png', mimeType: 'image/png', size: String(png.length), version: '1', thumbnailVersion: '1',
      thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: true } },
    { id: 'cloud-second', name: 'Cloud2.png', mimeType: 'image/png', size: String(alternate.length), version: '1', thumbnailVersion: '1',
      thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: true } },
    { id: 'no-suffix', name: '没有后缀', mimeType: 'image/png', size: String(png.length), version: '1', thumbnailVersion: '1',
      thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: true } },
    { id: 'cloud-large', name: 'LargeCloud.png', mimeType: 'image/png', size: String(huge.length), version: '1', thumbnailVersion: '1',
      thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: true } },
    { id: 'cloud-at-limit', name: 'AtLimitCloud.png', mimeType: 'image/png', size: String(2 * 1024 ** 3), capabilities: { canDownload: true } },
    { id: 'cloud-over-limit', name: 'OverLimitCloud.png', mimeType: 'image/png', size: String(2 * 1024 ** 3 + 1), capabilities: { canDownload: true } },
    { id: 'cloud-unsafe', name: 'UnsafeCloud.png', mimeType: 'image/png', size: '9007199254740992', capabilities: { canDownload: true } },
    { id: 'cloud-unknown', name: 'UnknownCloud.png', mimeType: 'image/png', capabilities: { canDownload: true } },
    { id: 'no-access', name: 'NoAccess.png', mimeType: 'image/png', size: String(png.length), version: '1', thumbnailVersion: '1',
      thumbnailLink: 'https://lh3.googleusercontent.com/synthetic', capabilities: { canDownload: false } },
  ]
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname !== 'www.googleapis.com') {
      if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Unexpected external network request')
      return previousFetch(input, options)
    }
    if (url.pathname === '/drive/v3/about') return Response.json({ storageQuota: { usage: '10', limit: '100' } })
    if (url.pathname === '/drive/v3/files') return Response.json({ files: googleFiles })
    const file = googleFiles.find(item => url.pathname === `/drive/v3/files/${item.id}`)
    if (!file) return new Response(null, { status: 404 })
    if (url.searchParams.get('alt') === 'media') {
      const bytes = file.id === 'cloud-second' ? alternate : file.id === 'cloud-large' ? huge : png
      return new Response(bytes, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(bytes.length) } })
    }
    return Response.json(file)
  }
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); globalThis.fetch = previousFetch;
    await new Promise(resolveClose => dav.close(resolveClose)); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [],
    hostFiles: [{ id: 'host-images', label: '主机图片', root: hostRoot, subjects: [user.id], operations: ['download'] }],
    externalStorage: [{ id: 'dav-images', label: 'WebDAV 图片', url: `http://127.0.0.1:${dav.address().port}/fixture/`, subjects: [user.id] }],
  }, { webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/') })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  await context.addInitScript(() => {
    const revoke = URL.revokeObjectURL
    window.__revokedImages = []
    URL.revokeObjectURL = value => { window.__revokedImages.push(value); return revoke.call(URL, value) }
  })
  await context.route('**/v1/plugins/external-storage/thumbnail?*', route => route.fulfill({ status: 200, body: thumbnail,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }).catch(() => {}))
  async function login(page) {
    page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.locator('.storage-canvas').waitFor()
  }
  const page = await context.newPage(); await login(page)
  let downloadCount = 0
  let previewRequests = 0
  let remoteContentRequests = 0
  page.on('download', () => { downloadCount++ })
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path === '/v1/plugins/external-storage/preview') previewRequests++
    if (path === '/v1/plugins/external-storage/content') remoteContentRequests++
  })
  const canvas = page.locator('.storage-canvas'), item = name => canvas.getByRole('button', { name, exact: true })
  await item('Local.png').waitFor()
  await item('Local.png').click()
  assert.equal(await item('Local.png').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByRole('dialog').count(), 0, 'A normal desktop click only selects')
  await item('Second.png').click({ modifiers: ['Meta'] })
  assert.equal(await item('Local.png').getAttribute('aria-pressed'), 'true')
  assert.equal(await item('Second.png').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByRole('dialog').count(), 0, 'Modified multi-selection must not open')
  await item('Local.png').dblclick()
  const localViewer = page.getByRole('dialog', { name: 'Local.png' })
  await localViewer.locator('.storage-image-viewer-viewport img').waitFor()
  await page.waitForFunction(() => document.querySelector('.storage-image-viewer-viewport img')?.naturalWidth === 1280)
  await page.waitForFunction(() => Boolean(document.querySelector('.storage-image-viewer-viewport img')?.style.width))
  const dialogBox = await localViewer.boundingBox(), localImage = localViewer.locator('.storage-image-viewer-viewport img')
  const fitBox = await localImage.boundingBox()
  assert.ok(dialogBox.width > 1000 && dialogBox.height > 700, 'The image opens in a large viewer, not a 32rem details panel')
  assert.ok(fitBox.width > 800 && fitBox.height > 450, 'The image fits a substantial portion of the viewport')
  await localViewer.getByRole('group', { name: '图片画廊' }).getByRole('button', { name: 'Second.png' }).waitFor()
  await localViewer.getByRole('button', { name: '放大', exact: true }).click()
  await page.waitForFunction(previous => document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width > previous * 1.2, fitBox.width)
  assert.ok(await localViewer.locator('.storage-image-viewer-viewport').evaluate(element => element.scrollWidth > element.clientWidth), 'Zoomed image must be scrollable')
  await localViewer.getByRole('button', { name: '缩小', exact: true }).click()
  await page.waitForFunction(previous => Math.abs(document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width - previous) < 2, fitBox.width)
  await localViewer.getByRole('button', { name: '放大', exact: true }).click()
  await localViewer.getByRole('button', { name: '重置', exact: true }).click()
  await page.waitForFunction(previous => Math.abs(document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width - previous) < 2, fitBox.width)
  await page.screenshot({ path: join(dir, 'desktop.png') })
  await localViewer.getByRole('button', { name: '查看原图', exact: true }).click()
  await page.waitForFunction(() => Math.abs(document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width - 1280) < 2)
  const localDownload = page.waitForEvent('download')
  await localViewer.getByRole('button', { name: '下载原图', exact: true }).click()
  const localDownloaded = await localDownload
  assert.deepEqual(await readFile(await localDownloaded.path()), png, 'Download must contain the actual original bytes')
  assert.match(new URL(localDownloaded.url()).pathname, /^\/v1\/plugins\/storage\/user\/[^/]+\/entries\/[^/]+\/content$/,
    'Local original download must use the streaming attachment route')
  await localViewer.getByRole('button', { name: '下一张', exact: true }).click()
  const secondViewer = page.getByRole('dialog', { name: 'Second.png' })
  await secondViewer.locator('.storage-image-viewer-viewport img').waitFor()
  assert.equal(await secondViewer.getByRole('group', { name: '图片画廊' }).getByRole('button', { name: 'Second.png' }).getAttribute('aria-pressed'), 'true')
  await secondViewer.getByRole('button', { name: '上一张', exact: true }).click()
  await localViewer.locator('.storage-image-viewer-viewport img').waitFor()
  await localViewer.getByRole('button', { name: '查看详情', exact: true }).click()
  const imageDetails = page.getByRole('dialog', { name: '文件信息' })
  await imageDetails.getByText('Local.png', { exact: true }).waitFor()
  await imageDetails.getByRole('button', { name: '关闭' }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Local.png')
  await item('Local.png').dblclick(); await localViewer.locator('.storage-image-viewer-viewport img').waitFor()
  await localViewer.getByRole('button', { name: '关闭', exact: true }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Local.png')
  await item('Local.png').press('Enter')
  await localViewer.locator('.storage-image-viewer-viewport img').waitFor(); await page.keyboard.press('Escape')
  await localViewer.waitFor({ state: 'detached' })
  await item('Local.png').click(); await item('Local.png').press('Space')
  const quick = page.getByRole('dialog', { name: '快速预览 · Local.png' })
  await quick.locator('img').waitFor()
  assert.equal(await quick.getByRole('group', { name: '图片画廊' }).count(), 0)
  assert.equal(await quick.getByText('文件信息', { exact: true }).count(), 0)
  await page.keyboard.press('Space'); await quick.waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Local.png')
  await item('Local.png').press('Space'); await quick.locator('img').waitFor()
  await page.keyboard.press('Escape'); await quick.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '搜索文件', exact: true }).click()
  await page.getByRole('searchbox', { name: '搜索文件' }).fill('Local.png')
  await item('Second.png').waitFor({ state: 'hidden' })
  await item('Local.png').dblclick()
  await localViewer.getByRole('group', { name: '图片画廊' }).getByRole('button', { name: 'Second.png' }).waitFor()
  await localViewer.getByRole('button', { name: '关闭' }).click()
  await page.getByRole('button', { name: '清除搜索' }).click()
  await page.getByRole('searchbox', { name: '搜索文件' }).press('Enter')
  await item('Second.png').waitFor()
  await item('Local.png').click({ button: 'right' })
  await page.getByRole('dialog', { name: '更多 · Local.png' }).getByRole('button', { name: '管理' }).click()
  await page.getByRole('dialog', { name: '管理' }).getByRole('button', { name: '文件信息' }).click()
  await page.getByRole('dialog', { name: '文件信息' }).getByText('Local.png', { exact: true }).waitFor()
  await page.getByRole('dialog', { name: '文件信息' }).getByRole('button', { name: '关闭' }).click()
  await item('Notes.txt').dblclick()
  await page.getByRole('dialog', { name: '文件信息' }).waitFor()
  await page.getByRole('dialog', { name: '文件信息' }).getByRole('button', { name: '关闭' }).click()
  await item('Unsupported.svg').dblclick()
  const unavailable = page.getByRole('dialog', { name: 'Unsupported.svg' })
  await unavailable.getByText('此图片暂无法预览，可下载原图后查看。').waitFor()
  await unavailable.getByRole('button', { name: '关闭' }).click()

  await page.setViewportSize({ width: 390, height: 844 })
  await item('Local.png').click()
  assert.equal(await page.getByRole('dialog').count(), 0, 'A mouse click still only selects in a narrow desktop window')
  await item('Local.png').dblclick()
  await localViewer.locator('.storage-image-viewer-viewport img').waitFor()
  await localViewer.getByRole('button', { name: '关闭' }).click()
  await page.setViewportSize({ width: 1280, height: 850 })

  await page.locator('#module-list').getByRole('link', { name: 'Google 图片', exact: true }).click()
  await item('Cloud.png').dblclick()
  const cloudViewer = page.getByRole('dialog', { name: 'Cloud.png' })
  const cloudImage = cloudViewer.locator('.storage-image-viewer-viewport img')
  await cloudImage.waitFor()
  await page.waitForFunction(() => document.querySelector('.storage-image-viewer-viewport img')?.naturalWidth === 1280)
  await page.waitForFunction(() => Boolean(document.querySelector('.storage-image-viewer-viewport img')?.style.width))
  const cloudUrl = await cloudImage.getAttribute('src')
  assert.ok(cloudUrl.startsWith('blob:'))
  assert.deepEqual(await cloudImage.evaluate(async image => Array.from(new Uint8Array(await (await fetch(image.src)).arrayBuffer()))), [...png],
    'The main cloud image must be original bytes, not the thumbnail')
  const cloudFit = await cloudImage.boundingBox()
  await cloudViewer.getByRole('button', { name: '放大', exact: true }).click()
  await page.waitForFunction(previous => document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width > previous * 1.2, cloudFit.width)
  await cloudViewer.getByRole('button', { name: '查看原图', exact: true }).click()
  await page.waitForFunction(() => Math.abs(document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width - 1280) < 2)
  const cloudDownload = page.waitForEvent('download')
  await cloudViewer.getByRole('button', { name: '下载原图', exact: true }).click()
  assert.deepEqual(await readFile(await (await cloudDownload).path()), png)
  await cloudViewer.getByRole('button', { name: '下一张', exact: true }).click()
  const cloudNext = page.getByRole('dialog', { name: 'Cloud2.png' })
  await cloudNext.locator('.storage-image-viewer-viewport img').waitFor()
  await page.waitForFunction(url => window.__revokedImages.includes(url), cloudUrl)
  assert.deepEqual(await cloudNext.locator('.storage-image-viewer-viewport img').evaluate(async image =>
    Array.from(new Uint8Array(await (await fetch(image.src)).arrayBuffer()))), [...alternate])
  await cloudNext.getByRole('button', { name: '上一张', exact: true }).click()
  await cloudViewer.locator('.storage-image-viewer-viewport img').waitFor()
  const cloudReturnUrl = await cloudViewer.locator('.storage-image-viewer-viewport img').getAttribute('src')
  await cloudViewer.getByRole('button', { name: '关闭', exact: true }).click()
  await page.waitForFunction(url => window.__revokedImages.includes(url), cloudReturnUrl)
  await item('没有后缀').dblclick()
  const extensionless = page.getByRole('dialog', { name: '没有后缀' })
  await extensionless.locator('.storage-image-viewer-viewport img').waitFor()
  await extensionless.getByRole('button', { name: '关闭' }).click()
  await item('NoAccess.png').dblclick()
  const denied = page.getByRole('dialog', { name: 'NoAccess.png' })
  await denied.getByText('此图片暂无法预览。').waitFor()
  assert.equal(await denied.getByRole('button', { name: '查看原图' }).isDisabled(), true)
  assert.equal(await denied.getByRole('button', { name: '下载原图' }).isDisabled(), true)
  assert.equal(downloadCount, 2, 'Opening or viewing an unavailable image must never trigger a download')
  await denied.getByRole('button', { name: '关闭' }).click()

  const beforeLargePreview = previewRequests
  await item('LargeCloud.png').dblclick()
  const largeCloud = page.getByRole('dialog', { name: 'LargeCloud.png' })
  await largeCloud.getByText('此图片暂无法预览，可下载原图后查看。').waitFor()
  assert.equal(await largeCloud.getByRole('button', { name: '查看原图' }).isDisabled(), true)
  assert.equal(await largeCloud.getByRole('button', { name: '下载原图' }).isEnabled(), true)
  assert.equal(previewRequests, beforeLargePreview, 'A cloud image over 32 MiB must not be prefetched for preview')
  const hugeDownload = page.waitForEvent('download')
  await largeCloud.getByRole('button', { name: '下载原图' }).click()
  const hugeDownloaded = await readFile(await (await hugeDownload).path())
  assert.equal(hugeDownloaded.length, huge.length)
  assert.equal(createHash('sha256').update(hugeDownloaded).digest('hex'), createHash('sha256').update(huge).digest('hex'))
  await largeCloud.getByRole('button', { name: '关闭' }).click()

  const beforeLimits = { previews: previewRequests, downloads: downloadCount, contents: remoteContentRequests }
  for (const name of ['OverLimitCloud.png', 'UnsafeCloud.png']) {
    await item(name).dblclick()
    const viewer = page.getByRole('dialog', { name })
    await viewer.getByText('此图片暂无法预览。', { exact: true }).waitFor()
    assert.equal(await viewer.getByRole('button', { name: '下载原图' }).isDisabled(), true)
    await viewer.getByRole('button', { name: '关闭' }).click()
    await item(name).focus(); await item(name).press('Shift+F10')
    const menu = page.getByRole('dialog', { name: `更多 · ${name}` })
    await menu.waitFor()
    assert.equal(await menu.getByRole('button', { name: '下载', exact: true }).count(), 0)
    assert.equal(await menu.getByRole('button', { name: '保存到文件', exact: true }).count(), 0)
    await page.keyboard.press('Escape')
  }
  for (const name of ['AtLimitCloud.png', 'UnknownCloud.png']) {
    await item(name).dblclick()
    const viewer = page.getByRole('dialog', { name })
    await viewer.getByText('此图片暂无法预览，可下载原图后查看。').waitFor()
    assert.equal(await viewer.getByRole('button', { name: '下载原图' }).isEnabled(), true)
    await viewer.getByRole('button', { name: '关闭' }).click()
  }
  assert.deepEqual({ previews: previewRequests, downloads: downloadCount, contents: remoteContentRequests }, beforeLimits,
    'Opening, navigating and opening menus for unavailable previews must not fetch originals or download')

  await page.route('**/v1/plugins/external-storage/preview?*', route => route.fulfill({ status: 403, json: { error: 'forbidden' } }))
  await item('Cloud.png').dblclick()
  await canvas.getByText('此图片暂无法预览。', { exact: true }).waitFor()
  await cloudViewer.waitFor({ state: 'detached' })
  await page.unroute('**/v1/plugins/external-storage/preview?*')
  const liveReload = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/external-storage/listing' && response.status() === 200)
  await page.reload(); await liveReload; await item('Cloud.png').waitFor()
  await page.getByRole('progressbar', { name: '正在读取' }).waitFor({ state: 'hidden' })

  await item('Cloud.png').dblclick(); await cloudImage.waitFor()
  const changedUrl = await cloudImage.getAttribute('src')
  const liveChange = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/plugins/external-storage/listing' && response.status() === 200)
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await cloudViewer.waitFor({ state: 'detached' })
  await page.waitForFunction(url => window.__revokedImages.includes(url), changedUrl)
  await liveChange; await item('Cloud.png').waitFor()
  await page.getByRole('progressbar', { name: '正在读取' }).waitFor({ state: 'hidden' })
  let previewStarted, releasePreview
  const started = new Promise(resolveStarted => { previewStarted = resolveStarted })
  const held = new Promise(resolveHeld => { releasePreview = resolveHeld })
  await page.route('**/v1/plugins/external-storage/preview?*', async route => {
    previewStarted(); await held
    await route.fulfill({ status: 200, body: png, headers: { 'Content-Type': 'image/png' } }).catch(() => {})
  })
  await item('Cloud.png').dblclick(); await started
  await page.evaluate(() => window.dispatchEvent(new Event('cordiss:webdav-changed')))
  await cloudViewer.waitFor({ state: 'detached' }); releasePreview()
  await page.waitForTimeout(250)
  assert.equal(await cloudViewer.count(), 0, 'An old in-flight preview cannot reopen after its source changes')
  await page.unroute('**/v1/plugins/external-storage/preview?*')
  await page.locator('#module-list').getByRole('link', { name: 'WebDAV 图片', exact: true }).click()
  await item('Dav.png').dblclick()
  const davViewer = page.getByRole('dialog', { name: 'Dav.png' })
  await davViewer.locator('.storage-image-viewer-viewport img').waitFor()
  assert.ok((await davViewer.boundingBox()).width > 1000)
  await davViewer.getByRole('button', { name: '关闭' }).click()

  const beforeDavLimits = { previews: previewRequests, downloads: downloadCount, contents: remoteContentRequests }
  for (const name of ['DavOverLimit.png', 'DavUnsafe.png']) {
    await item(name).dblclick()
    const viewer = page.getByRole('dialog', { name })
    await viewer.getByText('此图片暂无法预览。', { exact: true }).waitFor()
    assert.equal(await viewer.getByRole('button', { name: '下载原图' }).isDisabled(), true)
    await viewer.getByRole('button', { name: '关闭' }).click()
    await item(name).click({ button: 'right' })
    const menu = page.getByRole('dialog', { name: `更多 · ${name}` })
    await menu.waitFor()
    assert.equal(await menu.getByRole('button', { name: '下载', exact: true }).count(), 0)
    assert.equal(await menu.getByRole('button', { name: '保存到文件', exact: true }).count(), 0)
    await page.keyboard.press('Escape')
  }
  for (const name of ['DavAtLimit.png', 'DavUnknown.png', 'Dav33.png']) {
    await item(name).dblclick()
    const viewer = page.getByRole('dialog', { name })
    await viewer.getByText('此图片暂无法预览，可下载原图后查看。').waitFor()
    assert.equal(await viewer.getByRole('button', { name: '下载原图' }).isEnabled(), true)
    await viewer.getByRole('button', { name: '关闭' }).click()
  }
  assert.deepEqual({ previews: previewRequests, downloads: downloadCount, contents: remoteContentRequests }, beforeDavLimits)
  await item('Dav33.png').dblclick()
  const dav33 = page.getByRole('dialog', { name: 'Dav33.png' })
  const dav33Download = page.waitForEvent('download')
  await dav33.getByRole('button', { name: '下载原图' }).click()
  const dav33Bytes = await readFile(await (await dav33Download).path())
  assert.equal(createHash('sha256').update(dav33Bytes).digest('hex'), createHash('sha256').update(huge).digest('hex'))
  await dav33.getByRole('button', { name: '关闭' }).click()

  const manyRemote = Array.from({ length: 180 }, (_, index) => {
    const id = `gallery-${String(index).padStart(3, '0')}`, name = `Gallery ${String(index).padStart(3, '0')}.png`
    return { id, name, kind: 'file', size: png.length, pathSegment: 'gd-' + Buffer.from(JSON.stringify([id, name])).toString('base64url'),
      cacheId: id, cacheVersion: '1:1', capabilities: { download: true, thumbnail: true, preview: true } }
  })
  let remoteThumbReads = 0
  await page.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries: manyRemote, truncated: false } }))
  await page.route('**/v1/plugins/external-storage/thumbnail?*', route => { remoteThumbReads++; return route.fulfill({ status: 200, body: thumbnail,
    headers: { 'Content-Type': 'image/png' } }).catch(() => {}) })
  await page.route('**/v1/plugins/external-storage/preview?*', route => route.fulfill({ status: 200, body: png,
    headers: { 'Content-Type': 'image/png' } }).catch(() => {}))
  await page.locator('#module-list').getByRole('link', { name: 'Google 图片', exact: true }).click()
  await item('Gallery 000.png').dblclick()
  const largeGallery = page.getByRole('dialog', { name: 'Gallery 000.png' })
  await largeGallery.locator('.storage-image-viewer-viewport img').waitFor()
  assert.ok(await largeGallery.locator('.storage-image-gallery-item').count() <= 31, 'A large directory must not render an unbounded gallery')
  await page.waitForTimeout(300)
  assert.ok(remoteThumbReads < 100, 'Only visible or nearby remote thumbnails should be requested')
  await largeGallery.getByRole('group', { name: '图片画廊' }).getByRole('button', { name: 'Gallery 030.png' }).click()
  const nearEdge = page.getByRole('dialog', { name: 'Gallery 030.png' })
  await nearEdge.locator('.storage-image-viewer-viewport img').waitFor()
  await nearEdge.getByRole('button', { name: '下一张' }).click()
  const nextWindow = page.getByRole('dialog', { name: 'Gallery 031.png' })
  await nextWindow.locator('.storage-image-viewer-viewport img').waitFor()
  assert.ok(await nextWindow.locator('.storage-image-gallery-item').count() <= 31)
  await nextWindow.getByRole('button', { name: '关闭' }).click()
  await page.unroute('**/v1/plugins/external-storage/listing?*')
  await page.unroute('**/v1/plugins/external-storage/thumbnail?*')
  await page.unroute('**/v1/plugins/external-storage/preview?*')

  let localReads = 0
  const manyLocal = Array.from({ length: 180 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name: `Local ${String(index).padStart(3, '0')}.png`, kind: 'file', size: png.length, updatedAt: null,
  }))
  await page.route('**/v1/plugins/storage/user/*/entries*', route => route.request().method() === 'GET'
    ? route.fulfill({ json: manyLocal }) : route.continue())
  await page.route('**/v1/plugins/media/content/*', route => { localReads++; return route.fulfill({ status: 200, body: png,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } }) })
  await page.locator('#module-list').getByRole('link', { name: '主目录', exact: true }).click()
  const firstLocal = item('Local 000.png')
  await firstLocal.click(); await firstLocal.press('Space')
  const largeQuick = page.getByRole('dialog', { name: '快速预览 · Local 000.png' })
  await largeQuick.locator('.storage-image-viewer-viewport img').waitFor()
  await page.waitForTimeout(300)
  assert.equal(await largeQuick.locator('.storage-image-gallery-item').count(), 0)
  assert.equal(localReads, 1, 'Space must not mount or fetch a gallery')
  await largeQuick.getByRole('button', { name: '关闭' }).click()
  await firstLocal.dblclick()
  const localGallery = page.getByRole('dialog', { name: 'Local 000.png' })
  await localGallery.locator('.storage-image-viewer-viewport img').waitFor()
  assert.ok(await localGallery.locator('.storage-image-gallery-item').count() <= 31)
  await page.waitForTimeout(300)
  assert.ok(localReads < 50, 'Local gallery thumbnails should load only in or near view')
  await localGallery.getByRole('button', { name: '关闭' }).click()
  await page.unroute('**/v1/plugins/storage/user/*/entries*')
  await page.unroute('**/v1/plugins/media/content/*')

  await page.locator('#module-list').getByRole('link', { name: '主机图片', exact: true }).click()
  let hostReads = 0
  page.on('request', request => { if (new URL(request.url()).pathname === '/v1/plugins/host-files/download') hostReads++ })
  await item('Host.png').dblclick()
  const hostViewer = page.getByRole('dialog', { name: 'Host.png' }), hostImage = hostViewer.locator('.storage-image-viewer-viewport img')
  await hostImage.waitFor()
  await page.waitForFunction(() => Boolean(document.querySelector('.storage-image-viewer-viewport img')?.style.width))
  const hostUrl = await hostImage.getAttribute('src')
  assert.deepEqual(await hostImage.evaluate(async image => Array.from(new Uint8Array(await (await fetch(image.src)).arrayBuffer()))), [...png])
  await hostViewer.getByRole('button', { name: '查看原图' }).click()
  await page.waitForFunction(() => Math.abs(document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width - 1280) < 2)
  const hostDownload = page.waitForEvent('download')
  await hostViewer.getByRole('button', { name: '下载原图' }).click()
  assert.deepEqual(await readFile(await (await hostDownload).path()), png)
  await hostViewer.getByRole('button', { name: '关闭' }).click()
  await page.waitForFunction(url => window.__revokedImages.includes(url), hostUrl)
  let hostStarted, releaseHost
  const hostWaiting = new Promise(resolveStarted => { hostStarted = resolveStarted })
  const hostHeld = new Promise(resolveHeld => { releaseHost = resolveHeld })
  await page.route('**/v1/plugins/host-files/download?*', async route => {
    hostStarted(); await hostHeld
    await route.fulfill({ status: 200, body: png, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(png.length) } }).catch(() => {})
  })
  await item('Host.png').dblclick(); await hostWaiting
  await hostViewer.getByRole('button', { name: '关闭' }).click(); releaseHost()
  await page.waitForTimeout(250)
  assert.equal(await hostViewer.count(), 0, 'A late host preview must not reopen after close')
  await page.unroute('**/v1/plugins/host-files/download?*')
  await item('Spoof.png').dblclick()
  const spoof = page.getByRole('dialog', { name: 'Spoof.png' })
  await spoof.getByText('此图片暂无法预览，可下载原图后查看。').waitFor()
  await spoof.getByRole('button', { name: '关闭' }).click()
  const beforeLarge = hostReads
  await item('Large.png').dblclick()
  const tooLarge = page.getByRole('dialog', { name: 'Large.png' })
  await tooLarge.getByText('此图片暂无法预览。').waitFor()
  assert.equal(await tooLarge.getByRole('button', { name: '查看原图' }).isDisabled(), true)
  assert.equal(await tooLarge.getByRole('button', { name: '下载原图' }).isDisabled(), true)
  assert.equal(hostReads, beforeLarge, 'Oversize host files must not be read for preview')
  await tooLarge.getByRole('button', { name: '关闭' }).click()

  const mobileContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const mobile = await mobileContext.newPage(); await login(mobile)
  const mobileCanvas = mobile.locator('.storage-canvas'), mobileImage = mobileCanvas.getByRole('button', { name: 'Local.png', exact: true })
  await mobileImage.tap()
  const mobileViewer = mobile.getByRole('dialog', { name: 'Local.png' })
  await mobileViewer.locator('.storage-image-viewer-viewport img').waitFor()
  await mobile.waitForFunction(() => Boolean(document.querySelector('.storage-image-viewer-viewport img')?.style.width))
  const mobileFit = await mobileViewer.locator('.storage-image-viewer-viewport img').boundingBox()
  for (const name of ['放大', '缩小', '重置', '查看原图', '下载原图', '查看详情', '关闭']) {
    const box = await mobileViewer.getByRole('button', { name, exact: true }).boundingBox()
    assert.ok(box.width >= 43.99 && box.height >= 43.99, `${name} must have a 44px touch target`)
  }
  await mobileViewer.getByRole('button', { name: '放大', exact: true }).tap()
  await mobile.waitForFunction(previous => document.querySelector('.storage-image-viewer-viewport img').getBoundingClientRect().width > previous * 1.2, mobileFit.width)
  assert.ok(await mobileViewer.locator('.storage-image-viewer-viewport').evaluate(element => element.scrollWidth > element.clientWidth))
  await mobile.screenshot({ path: join(dir, 'mobile.png') })
  await mobileViewer.getByRole('button', { name: '关闭', exact: true }).tap()
  await mobileViewer.waitFor({ state: 'detached' })
  await mobile.getByRole('button', { name: '文件夹操作', exact: true }).tap()
  await mobile.getByRole('dialog', { name: '文件夹操作' }).getByRole('button', { name: '选择文件', exact: true }).tap()
  await mobileImage.tap()
  assert.equal(await mobile.getByRole('dialog', { name: 'Local.png' }).count(), 0, 'Selection mode must not open an image on touch')
  await mobileImage.tap()
  await mobile.getByRole('group', { name: '选择文件' }).getByText('已选 1 项').waitFor()
  await mobile.getByRole('group', { name: '选择文件' }).getByRole('button', { name: '取消选择' }).tap()
  await mobile.goto(origin + '/app/plugins/storage/remote/gdrive-images')
  await mobile.locator('.storage-canvas').getByRole('button', { name: 'OverLimitCloud.png', exact: true }).tap()
  const mobileOversize = mobile.getByRole('dialog', { name: 'OverLimitCloud.png' })
  await mobileOversize.getByText('此图片暂无法预览。', { exact: true }).waitFor()
  assert.equal(await mobileOversize.getByRole('button', { name: '下载原图' }).isDisabled(), true)
  await mobileOversize.getByRole('button', { name: '关闭' }).tap()
  await mobileContext.close()

  const largeTouchContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, hasTouch: true })
  const largeTouch = await largeTouchContext.newPage(); await login(largeTouch)
  await largeTouch.locator('.storage-canvas').getByRole('button', { name: 'Local.png', exact: true }).tap()
  await largeTouch.getByRole('dialog', { name: 'Local.png' }).locator('.storage-image-viewer-viewport img').waitFor()
  await largeTouch.getByRole('dialog', { name: 'Local.png' }).getByRole('button', { name: '关闭' }).tap()
  await largeTouchContext.close()
})
