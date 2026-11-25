import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { openPluginState } from '../src/plugin-state.js'

test('remote capacity remains independent of directory loading and safely shows authorized cache', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-capacity-fixture-'))
  const credentials = { username: 'capacity-fixture', password: 'synthetic-password-only' }
  const db = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const account = await db.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); db.close()
  const store = await openPluginState(dir)
  store.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, removed: [], overrides: [{
    id: 'gdrive-fixture', type: 'google-drive', label: '示例 Google 云盘', subjects: [account.id], revision: 1,
    google: { grantId: 'synthetic-grant', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access', expiresAt: Date.now() + 3_600_000 },
  }] }))
  store.close()
  const originalFetch = globalThis.fetch
  const held = [], requests = []; let aboutCount = 0, delayAbout = true
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (url.hostname === 'www.googleapis.com') {
      requests.push([url.pathname, url.searchParams.get('fields')])
      if (url.pathname === '/drive/v3/files') return Response.json({ files: [] })
      if (url.pathname === '/drive/v3/about') {
        if (url.searchParams.get('fields') === 'user(photoLink)') return Response.json({ user: {} })
        const current = ++aboutCount
        if (delayAbout) await new Promise(resolve => held.push(resolve))
        return Response.json({ storageQuota: { usage: current === 1 ? '1073741824' : '3221225472', limit: '4294967296', usageInDrive: '1' },
          user: { displayName: '合成账号', emailAddress: 'fixture@example.invalid' } })
      }
      throw new Error('unexpected_google_path')
    }
    if (url.hostname === 'dav.invalid') {
      assert.equal(options.method, 'PROPFIND')
      const props = options.headers.Depth === '0' ? '<d:quota-used-bytes>1073741824</d:quota-used-bytes>' : '<d:resourcetype><d:collection/></d:resourcetype>'
      return new Response(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>/vault/</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207 })
    }
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('unexpected_external_request')
    return originalFetch(input, options)
  }
  let app, browser
  t.after(async () => { held.splice(0).forEach(release => release()); await browser?.close(); await app?.close(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [], externalStorage: [
    { id: 'dav-fixture', label: '示例 WebDAV 云盘', url: 'https://dav.invalid/vault/', subjects: [account.id] },
  ] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage(); page.setDefaultTimeout(8_000)
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const sidebar = page.locator('#module-list'), main = page.getByRole('main')
  await sidebar.getByRole('link', { name: '示例 Google 云盘', exact: true }).click()
  const capacity = main.locator('.external-storage-capacity')
  await capacity.getByRole('status').waitFor()
  assert.equal((await capacity.getByRole('status').textContent()).trim(), '正在读取')
  assert.equal(await capacity.locator('progress').count(), 0)
  assert.equal(await capacity.locator('.external-storage-capacity-meter').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  await main.getByText('暂无文件', { exact: true }).waitFor()
  assert.equal(aboutCount, 1); assert.equal(held.length, 1)
  held.shift()()
  await capacity.getByText('已用 1 GiB / 4 GiB', { exact: true }).waitFor()
  assert.equal(await capacity.locator('progress').getAttribute('value'), '250000000')
  assert.equal(await capacity.locator('progress').getAttribute('max'), '1000000000')
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme })
    for (const theme of ['blue', 'green', 'purple', 'pink', 'gray', 'sand']) {
      const [actual, expected] = await page.evaluate(theme => {
        document.documentElement.dataset.theme = theme
        const reference = document.createElement('span')
        reference.style.color = 'var(--accent)'
        document.body.append(reference)
        const progress = document.querySelector('.external-storage-capacity progress')
        const result = [getComputedStyle(progress).accentColor, getComputedStyle(reference).color]
        reference.remove()
        return result
      }, theme)
      assert.equal(actual, expected, `${theme} in ${colorScheme} preference`)
      const contrast = await page.evaluate(() => {
        const styles = getComputedStyle(document.documentElement)
        const rgb = name => {
          const node = document.createElement('span'); node.style.color = styles.getPropertyValue(name)
          document.body.append(node); const result = getComputedStyle(node).color.match(/\d+/g).map(Number); node.remove(); return result
        }
        const luminance = values => values.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
          .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
        const ratio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05) }
        return [ratio(rgb('--surface'), rgb('--accent')), ratio(rgb('--foreground'), rgb('--border')), ratio(rgb('--accent'), rgb('--border'))]
      })
      assert.ok(contrast[0] >= 4.5 && contrast[1] >= 4.5 && contrast[2] >= 3, `${theme}: ${contrast}`)
      await page.evaluate(() => new Promise(requestAnimationFrame))
      const box = await capacity.locator('progress').boundingBox()
      const screenshot = await page.screenshot({ clip: box })
      const painted = await page.evaluate(async encoded => {
        const img = new Image(); img.src = 'data:image/png;base64,' + encoded; await img.decode()
        const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height
        const context = canvas.getContext('2d'); context.drawImage(img, 0, 0)
        const [r, g, b] = context.getImageData(Math.floor(img.width / 8), Math.floor(img.height / 2), 1, 1).data
        return `rgb(${r}, ${g}, ${b})`
      }, screenshot.toString('base64'))
      assert.equal(painted, expected, `${theme} progress fill in ${colorScheme} preference`)
    }
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'blue' })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.emulateMedia({ forcedColors: 'active' })
  assert.equal(await capacity.locator('progress').evaluate(element => getComputedStyle(element).forcedColorAdjust), 'none')
  assert.equal(await capacity.locator('progress').getAttribute('aria-valuetext'), '已用 1 GiB / 4 GiB')
  const forcedBar = await capacity.locator('progress').screenshot()
  const forcedPixels = await page.evaluate(async encoded => {
    const img = new Image(); img.src = 'data:image/png;base64,' + encoded; await img.decode()
    const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0)
    return [.125, .5].map(x => Array.from(ctx.getImageData(Math.floor(img.width * x), 3, 1, 1).data))
  }, forcedBar.toString('base64'))
  assert.notDeepEqual(forcedPixels[0], forcedPixels[1], 'forced colors must distinguish filled and unfilled regions')
  if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, 'capacity-forced-colors.png') })
  await page.emulateMedia({ forcedColors: 'none' })
  const googleScope = 'Google 服务总占用；组织共享存储时为组织用量。'
  assert.equal(await capacity.locator('.external-storage-capacity-scope').count(), 0)
  const scopeHelp = capacity.getByRole('button', { name: googleScope, exact: true })
  await scopeHelp.focus()
  await page.locator('.field-help-content').getByText(googleScope, { exact: true }).waitFor()
  const cdp = await context.newCDPSession(page)
  const root = (await cdp.send('DOM.getDocument')).root
  const nodeId = (await cdp.send('DOM.querySelector', { nodeId: root.nodeId,
    selector: '.external-storage-capacity .field-help-trigger' })).nodeId
  const accessible = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })
  assert.ok(accessible.nodes.some(node => !node.ignored && node.name?.value === googleScope))
  const progressNode = (await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.external-storage-capacity progress' })).nodeId
  const progressAx = await cdp.send('Accessibility.getPartialAXTree', { nodeId: progressNode, fetchRelatives: false })
  assert.ok(progressAx.nodes.some(node => !node.ignored && node.role?.value === 'progressbar' && node.name?.value === '存储空间' &&
    node.description?.value === '已用 1 GiB / 4 GiB'))
  await cdp.detach()
  if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, 'capacity-compact-desktop.png') })
  await page.keyboard.press('Escape')
  assert.ok(requests.some(([path, fields]) => path.endsWith('/about') && fields === 'storageQuota,user(displayName,emailAddress)'))
  // A new mount shows a verified old snapshot while exactly one forced refresh is pending.
  await sidebar.getByRole('link', { name: '示例 WebDAV 云盘', exact: true }).click()
  await main.locator('.external-storage-capacity').getByText('已用 1 GiB · 可用 未知', { exact: true }).waitFor()
  await sidebar.getByRole('link', { name: '示例 Google 云盘', exact: true }).click()
  const googleAgain = main.locator('.external-storage-capacity')
  await googleAgain.getByText('已用 1 GiB / 4 GiB', { exact: true }).waitFor()
  await googleAgain.getByRole('button', { name: /正在显示上次读取的内容。/ }).waitFor()
  if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, 'capacity-compact-cached.png') })
  for (let attempt = 0; attempt < 30 && held.length === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(held.length, 1); held.shift()()
  await googleAgain.getByText('已用 3 GiB / 4 GiB', { exact: true }).waitFor()
  assert.equal(await googleAgain.getByRole('button', { name: /正在显示上次读取的内容。/ }).count(), 0)
  // A different tab changes the same source ID while an older request is still in flight.
  const other = await context.newPage()
  const result = used => ({ quota: { provider: 'google-drive', kind: 'limited', used, limit: '8589934592' },
    account: null, refreshing: false, stale: false, cached: false, validForMs: 604_800_000 })
  await other.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: result('3221225472') }))
  await other.goto(page.url())
  await other.locator('.external-storage-capacity').waitFor()
  let intercepted = 0, releaseOld, firstStarted
  const oldStarted = new Promise(resolve => { firstStarted = resolve })
  await page.route('**/v1/plugins/external-storage/quota?*', async route => {
    const number = ++intercepted
    if (number === 1) { firstStarted(); await new Promise(resolve => { releaseOld = resolve }) }
    try { await route.fulfill({ json: result(number === 1 ? '3221225472' : '6442450944') }) } catch {}
  })
  const otherTabChanged = () => other.evaluate(() => {
    const channel = new BroadcastChannel('cordiss.external-storage.changed.v1')
    channel.postMessage({ changed: true }); setTimeout(() => channel.close(), 100)
  })
  await otherTabChanged(); await oldStarted
  assert.equal(await googleAgain.getByText('已用 3 GiB / 4 GiB').count(), 0)
  await otherTabChanged()
  await googleAgain.getByText('已用 6 GiB / 8 GiB', { exact: true }).waitFor()
  releaseOld(); await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await googleAgain.getByText('已用 6 GiB / 8 GiB').count(), 1)
  assert.equal(await googleAgain.getByText('已用 3 GiB / 8 GiB').count(), 0)
  await page.unroute('**/v1/plugins/external-storage/quota?*')
  let releaseInvalid, invalidStarted
  const invalidPending = new Promise(resolve => { invalidStarted = resolve })
  await page.route('**/v1/plugins/external-storage/quota?*', async route => {
    invalidStarted(); await new Promise(resolve => { releaseInvalid = resolve })
    try { await route.fulfill({ json: result('6442450944') }) } catch {}
  })
  await other.evaluate(() => {
    const channel = new BroadcastChannel('cordiss.remote-thumbnails.v1')
    channel.postMessage({ namespace: 'synthetic-namespace', authorizationInvalid: true })
    setTimeout(() => channel.close(), 100)
  })
  await invalidPending
  assert.equal(await googleAgain.getByText('已用 6 GiB / 8 GiB').count(), 0)
  releaseInvalid(); await googleAgain.getByText('已用 6 GiB / 8 GiB', { exact: true }).waitFor()
  await page.unroute('**/v1/plugins/external-storage/quota?*')
  await other.close()
  let expiryRequests = 0, releaseExpiry
  await page.route('**/v1/plugins/external-storage/quota?*', async route => {
    if (++expiryRequests === 1) return route.fulfill({ json: { ...result('7516192768'), validForMs: 500 } })
    await new Promise(resolve => { releaseExpiry = resolve })
    try { await route.fulfill({ status: 503, json: { error: 'unavailable' } }) } catch {}
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await googleAgain.getByText('已用 7 GiB / 8 GiB', { exact: true }).waitFor()
  await googleAgain.getByRole('button', { name: /存储空间暂不可用/ }).waitFor()
  if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, 'capacity-compact-failed.png') })
  assert.equal(await googleAgain.getByText('已用 7 GiB / 8 GiB').count(), 0)
  if (releaseExpiry) releaseExpiry()
  await page.unroute('**/v1/plugins/external-storage/quota?*')
  // Losing the local quota endpoint must clear the value, not retain a client fallback.
  await context.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await googleAgain.getByRole('button', { name: /存储空间暂不可用/ }).waitFor()
  assert.equal(await googleAgain.getByText('已用 6 GiB / 8 GiB').count(), 0)
  await context.unroute('**/v1/plugins/external-storage/quota?*')
  let shown = { provider: 'google-drive', kind: 'unlimited', used: '2147483648' }
  await page.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: {
    quota: shown, account: null, refreshing: false, stale: false, cached: false, validForMs: 604_800_000,
  } }))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await googleAgain.getByText('已用 2 GiB / 无限容量', { exact: true }).waitFor()
  assert.equal(await googleAgain.locator('progress').count(), 0)
  assert.equal(await googleAgain.locator('.external-storage-capacity-meter').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, 'capacity-unlimited.png') })
  const cases = [
    ['zero', '0', '1048576', '已用 0 B / 1 MiB', '0'],
    ['low', '1', '100', '已用 1 B / 100 B', '10000000'],
    ['tiny', '1', '10000', '已用 1 B / 9.8 KiB', '100000'],
    ['near-full', '9900', '10000', '已用 9.7 KiB / 9.8 KiB', '990000000'],
    ['over', '2', '1', '已用 2 B / 1 B', '1000000000'],
    ['large', '4611686018427387904', '9223372036854775807', '已用 4 EiB / 8 EiB', '500000000'],
  ]
  for (const [name, used, limit, text, expected] of cases) {
    shown = { provider: 'google-drive', kind: 'limited', used, limit }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await googleAgain.getByText(text, { exact: true }).waitFor()
    const progress = googleAgain.locator('progress')
    assert.equal(await progress.getAttribute('value'), expected, name)
    assert.equal(await progress.getAttribute('aria-valuetext'), text, name)
    const geometry = await googleAgain.evaluate(section => {
      const meter = section.querySelector('.external-storage-capacity-meter').getBoundingClientRect()
      const label = section.querySelector('.external-storage-capacity-meter small span').getBoundingClientRect()
      const bar = section.querySelector('progress').getBoundingClientRect()
      const help = section.querySelector('.field-help-trigger').getBoundingClientRect()
      return { meter: meter.toJSON(), label: label.toJSON(), bar: bar.toJSON(), help: help.toJSON(), section: section.getBoundingClientRect().toJSON() }
    })
    assert.ok(Math.abs(geometry.bar.width - geometry.meter.width) < .1 && Math.abs(geometry.meter.x - geometry.section.x) < .1, name)
    assert.ok(Math.abs(geometry.section.right - geometry.help.right) < .1 && Math.abs(geometry.label.right - (geometry.bar.right - 8)) < 1, name)
    assert.ok(geometry.label.left >= geometry.bar.left && geometry.label.right <= geometry.bar.right, name)
    if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR && ['zero', 'low', 'near-full', 'over', 'large'].includes(name))
      await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, `capacity-${name}.png`) })
  }
  shown = { provider: 'google-drive', kind: 'limited', used: '0', limit: '0' }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await googleAgain.getByText('已用 0 B / 0 B', { exact: true }).waitFor()
  assert.equal(await googleAgain.locator('progress').count(), 0)
  assert.equal(await googleAgain.locator('.external-storage-capacity-meter').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  shown = { provider: 'google-drive', kind: 'limited', used: '1', limit: '0' }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await googleAgain.getByText('已用 1 B / 0 B', { exact: true }).waitFor()
  assert.equal(await googleAgain.locator('progress').count(), 0)
  shown = { provider: 'google-drive', kind: 'unknown' }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await googleAgain.getByRole('button', { name: /容量未知/ }).waitFor()
  assert.equal(await googleAgain.locator('progress').count(), 0)
  assert.equal(await googleAgain.getByText('已用 0 B / 0 B', { exact: true }).count(), 0)
  assert.equal(await googleAgain.locator('.external-storage-capacity-meter').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  await page.unroute('**/v1/plugins/external-storage/quota?*')
  delayAbout = false
  await sidebar.getByRole('link', { name: '示例 WebDAV 云盘', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  const mobile = main.locator('.external-storage-capacity')
  await mobile.getByText('已用 1 GiB · 可用 未知', { exact: true }).waitFor()
  assert.equal(await mobile.locator('progress').count(), 0)
  assert.equal(await mobile.locator('.external-storage-capacity-meter').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  const davScope = 'WebDAV 报告的配额范围由服务端决定。'
  const davHelp = mobile.getByRole('button', { name: davScope, exact: true })
  const hit = await davHelp.boundingBox()
  assert.ok(hit && hit.width >= 44 && hit.height >= 44)
  await davHelp.hover()
  await page.locator('.field-help-content').getByText(davScope, { exact: true }).waitFor()
  if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, 'capacity-compact-mobile.png') })
  await page.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: {
    quota: shown, account: null, refreshing: false, stale: false, cached: false, validForMs: 604_800_000,
  } }))
  for (const [used, available, text] of [[null, '0', '已用 未知 · 可用 0 B'], ['0', null, '已用 0 B · 可用 未知'], ['0', '0', '已用 0 B · 可用 0 B']]) {
    shown = { provider: 'webdav', kind: 'reported', used, available }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await mobile.getByText(text, { exact: true }).waitFor()
    assert.equal(await mobile.locator('progress').count(), 0)
    assert.notEqual(await mobile.locator('small').getAttribute('aria-hidden'), 'true')
  }
  shown = { provider: 'webdav', kind: 'reported', used: '9'.repeat(128), available: '9'.repeat(128) }
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await mobile.locator('small').filter({ hasText: 'YiB' }).waitFor()
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport)
    const geometry = await mobile.evaluate(section => {
      const meter = section.querySelector('.external-storage-capacity-meter').getBoundingClientRect()
      const label = section.querySelector('small').getBoundingClientRect()
      return { meter: meter.toJSON(), label: label.toJSON(), scrollWidth: document.documentElement.scrollWidth, width: innerWidth }
    })
    assert.ok(geometry.scrollWidth <= geometry.width && geometry.label.width <= geometry.meter.width, JSON.stringify(geometry))
    assert.equal(await mobile.locator('progress').count(), 0)
    if (process.env.CORDISS_CAPACITY_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.CORDISS_CAPACITY_SCREENSHOT_DIR, `capacity-large-${viewport.width}.png`) })
  }
  await page.unroute('**/v1/plugins/external-storage/quota?*')

  // An existing, non-capacity FieldHelp keeps mouse, keyboard and touch behavior.
  const scopeText = '读取云盘文件，并管理由 CordisS 创建的文件。'
  const editor = await context.newPage(); editor.setDefaultTimeout(8000)
  await editor.goto(origin + `/app/plugins/storage/users/${account.id}?location-editor=new`)
  await editor.getByRole('combobox', { name: '位置类型' }).click()
  await editor.getByRole('option', { name: 'Google Drive', exact: true }).click()
  const editorHelp = editor.getByRole('button', { name: scopeText, exact: true })
  await editorHelp.hover()
  await editor.locator('.field-help-content').getByText(scopeText, { exact: true }).waitFor()
  await editor.mouse.move(1, 1)
  await editor.locator('.field-help-content').waitFor({ state: 'hidden' })
  await editorHelp.focus()
  await editor.locator('.field-help-content').getByText(scopeText, { exact: true }).waitFor()
  await editor.keyboard.press('Escape')
  await editor.locator('.field-help-content').waitFor({ state: 'hidden' })
  const touch = await browser.newContext({ locale: 'zh-CN', storageState: await context.storageState(),
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const touchPage = await touch.newPage(); touchPage.setDefaultTimeout(8000)
  await touchPage.goto(origin + '/app/plugins/storage/remote/dav-fixture')
  await touchPage.locator('.external-storage-capacity').getByText('已用 1 GiB · 可用 未知', { exact: true }).waitFor()
  await touchPage.locator('.external-storage-capacity').getByRole('button', { name: davScope, exact: true }).tap()
  await touchPage.locator('.field-help-content').getByText(davScope, { exact: true }).waitFor()
  await touchPage.locator('main').tap({ position: { x: 20, y: 200 } })
  await touchPage.locator('.field-help-content').waitFor({ state: 'hidden' })
  await touchPage.goto(origin + `/app/plugins/storage/users/${account.id}?location-editor=new`)
  await touchPage.getByRole('combobox', { name: '位置类型' }).tap()
  await touchPage.getByRole('option', { name: 'Google Drive', exact: true }).tap()
  await touchPage.getByRole('button', { name: scopeText, exact: true }).tap()
  await touchPage.locator('.field-help-content').getByText(scopeText, { exact: true }).waitFor()
  await touchPage.locator('.location-editor form').tap({ position: { x: 10, y: 10 } })
  await touchPage.locator('.field-help-content').waitFor({ state: 'hidden' })
  await touch.close(); await editor.close()

  // Each tab handles its own broadcast once, and another tab handles it once.
  const sourceChange = await readFile(new URL('../plugins/external-storage/source-change.js', import.meta.url), 'utf8')
  await context.route('**/__source-change-fixture.js', route => route.fulfill({ contentType: 'application/javascript', body: sourceChange }))
  await context.route('**/__blank-capacity-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fixture</title>' }))
  const a = await context.newPage(), b = await context.newPage()
  await Promise.all([a.goto(origin + '/__blank-capacity-fixture'), b.goto(origin + '/__blank-capacity-fixture')])
  for (const tab of [a, b]) await tab.evaluate(async () => {
    const module = await import('/__source-change-fixture.js')
    window.__sourceCount = 0; window.__announceSource = module.announceSourceChange
    window.__unsubscribeSource = module.onSourceChange(() => window.__sourceCount++)
  })
  await a.evaluate(() => window.__announceSource())
  await b.waitForFunction(() => window.__sourceCount === 1)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await a.evaluate(() => window.__sourceCount), 1)
  assert.equal(await b.evaluate(() => window.__sourceCount), 1)
  await Promise.all([a.close(), b.close()])
})
