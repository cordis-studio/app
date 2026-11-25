import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const google = { id: 'gdrive-editor', label: 'Google Drive · 测试甲', type: 'google-drive', editable: true, configured: true }
const dav = { id: 'dav-editor', label: 'WebDAV 测试', type: 'webdav', editable: true, configured: true }
const segment = 'gd-' + Buffer.from(JSON.stringify(['folder-fixture', '嵌套目录'])).toString('base64url')
const scope = '读取云盘文件，并管理由 CordisS 创建的文件。'
const setup = '在 Google Cloud 启用 Drive API，并创建桌面应用 OAuth 客户端。'

test('new location is a root page and Google help stays alongside its correct labels', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-editor-fixture-'))
  const credentials = { username: 'editor-fixture', password: 'fixture-password-only' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, {
    webRoot: pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/'),
  })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: 'chrome', headless: true })
  let writes = 0, allowSave = false
  async function login(options = {}) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 }, ...options })
    await context.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: [google, dav] }))
    await context.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries: [], truncated: false } }))
    await context.route('**/v1/plugins/external-storage/backup-plans?*', route => route.fulfill({ json: { plans: [] } }))
    await context.route('**/v1/plugins/external-storage/quota?*', route => route.fulfill({ json: {
      quota: { provider: 'google-drive', kind: 'unknown' }, account: null, refreshing: false, cached: false, stale: false, validForMs: 60000,
    } }))
    await context.route('**/v1/actions/external-storage.google-details', route => route.fulfill({ json: { result: {
      id: google.id, label: google.label, type: 'google-drive', clientId: 'synthetic.apps.googleusercontent.com',
      hasClientSecret: false, connected: true, revision: 1,
    } } }))
    for (const action of ['save-source', 'google-start', 'google-update']) await context.route(`**/v1/actions/external-storage.${action}`, route => {
      writes++
      return action === 'save-source' && allowSave ? route.fulfill({ json: { result: {
        id: 'dav-created', label: '合成位置', url: 'https://fixture.invalid/', username: '', hasPassword: false, revision: 1,
      } } }) : route.abort()
    })
    const page = await context.newPage(); page.setDefaultTimeout(8000)
    await page.goto(origin + '/app/plugins/storage')
    await page.getByLabel('用户名', { exact: true }).fill(credentials.username); await page.getByLabel('密码', { exact: true }).fill(credentials.password)
    await page.getByRole('button', { name: '登录', exact: true }).click(); await page.locator('.app-shell').waitFor()
    return page
  }
  const page = await login(), banner = page.getByRole('banner'), nested = `/app/plugins/storage/remote/${google.id}/${segment}`
  await page.goto(origin + nested)
  const add = page.locator('#module-list').getByRole('button', { name: '新建位置' })
  await add.click(); await page.waitForURL(url => url.searchParams.get('location-editor') === 'new')
  const trail = banner.locator('.workspace-breadcrumbs ol')
  await trail.getByText('新建位置', { exact: true }).waitFor()
  assert.equal(await trail.locator('li').count(), 1)
  assert.equal(await trail.getByText('测试甲', { exact: true }).count(), 0)
  const type = page.getByRole('combobox', { name: '位置类型' })
  await type.click(); await page.getByRole('option', { name: 'Google Drive', exact: true }).click()
  const scopeHelp = page.getByRole('button', { name: scope, exact: true }), setupHelp = page.getByRole('button', { name: setup, exact: true })
  await scopeHelp.waitFor(); await setupHelp.waitFor()
  for (const [help, text] of [[scopeHelp, '位置类型'], [setupHelp, 'OAuth 客户端 ID']]) {
    const heading = help.locator('xpath=..'), label = heading.locator('label')
    assert.equal(await label.innerText(), text)
    assert.equal(await help.evaluate(el => el.closest('label')), null)
    const a = await label.boundingBox(), b = await help.boundingBox()
    assert.ok(b.x >= a.x + a.width && Math.abs((a.y + a.height / 2) - (b.y + b.height / 2)) <= 2)
  }
  const input = page.getByLabel('OAuth 客户端 ID', { exact: true })
  assert.equal(await input.getAttribute('id'), await setupHelp.locator('xpath=..').locator('label').getAttribute('for'))
  await setupHelp.focus(); await page.locator('.field-help-content').getByText(setup, { exact: true }).waitFor()
  assert.equal(await input.evaluate(el => document.activeElement === el), false)
  await page.keyboard.press('Escape')
  await page.getByLabel('名称', { exact: true }).fill('未保存的测试位置')
  await page.waitForTimeout(150)
  await page.locator('#module-list').getByRole('link', { name: dav.label, exact: true }).click()
  const guard = page.getByRole('dialog', { name: '保存未保存的更改？' }); await guard.waitFor()
  await guard.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '未保存的测试位置')
  let beforeUnload = false
  page.once('dialog', async dialog => { beforeUnload = dialog.type() === 'beforeunload'; await dialog.dismiss() })
  await page.reload().catch(() => {})
  assert.equal(beforeUnload, true)
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '未保存的测试位置')
  await page.goBack()
  await guard.waitFor()
  await guard.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(new URL(page.url()).searchParams.get('location-editor'), 'new')
  await banner.locator('.workspace-breadcrumbs > button').click(); await guard.waitFor()
  await guard.getByRole('button', { name: '放弃更改' }).click()
  await page.waitForURL(url => url.pathname === nested && !url.searchParams.has('location-editor'))
  await page.goto(origin + nested + '?location-editor=new'); await trail.getByText('新建位置', { exact: true }).waitFor()
  await page.reload(); await trail.getByText('新建位置', { exact: true }).waitFor()
  assert.equal(await trail.locator('li').count(), 1)
  await banner.locator('.workspace-breadcrumbs > button').click()
  await page.waitForURL(url => url.pathname === nested && !url.searchParams.has('location-editor'))
  const davNested = `/app/plugins/storage/remote/${dav.id}/folder-one/folder-two`
  await page.goto(origin + davNested + '?location-editor=new'); await trail.getByText('新建位置', { exact: true }).waitFor()
  assert.equal(await trail.locator('li').count(), 1)
  await banner.locator('.workspace-breadcrumbs > button').click()
  await page.waitForURL(url => url.pathname === davNested && !url.searchParams.has('location-editor'))
  await page.locator('#module-list').getByRole('button', { name: '新建位置' }).click()
  await page.waitForURL(url => url.pathname === davNested && url.searchParams.get('location-editor') === 'new')
  await trail.getByText('新建位置', { exact: true }).waitFor()
  assert.equal(await trail.locator('li').count(), 1)
  await banner.locator('.workspace-breadcrumbs > button').click()
  await page.waitForURL(url => url.pathname === davNested && !url.searchParams.has('location-editor'))
  const taskPath = `/app/plugins/storage/remote-tasks/${google.id}?return-to=${encodeURIComponent(nested)}`
  await page.goto(origin + taskPath)
  await page.locator('#module-list').getByRole('button', { name: '新建位置' }).click()
  await page.waitForURL(url => url.pathname.endsWith(`/remote-tasks/${google.id}`) && url.searchParams.get('location-editor') === 'new')
  await trail.getByText('新建位置', { exact: true }).waitFor()
  assert.equal(await trail.locator('li').count(), 1)
  await banner.locator('.workspace-breadcrumbs > button').click()
  await page.waitForURL(url => url.pathname.endsWith(`/remote-tasks/${google.id}`) && !url.searchParams.has('location-editor') && url.searchParams.get('return-to') === nested)
  await page.goto(origin + nested)
  await page.locator('#module-list').getByRole('button', { name: '新建位置' }).click()
  await page.getByLabel('名称', { exact: true }).fill('合成位置')
  await page.getByLabel('服务器地址', { exact: true }).fill('https://fixture.invalid/')
  await page.locator('#module-list').getByRole('link', { name: dav.label, exact: true }).click()
  await guard.waitFor(); allowSave = true
  await guard.getByRole('button', { name: '保存并离开' }).click()
  await page.waitForURL(url => url.pathname.endsWith('/remote/dav-editor'))
  assert.equal(writes, 1)
  await page.goto(origin + `/app/plugins/storage/remote-details/${google.id}?location-editor=${google.id}`)
  await trail.getByText('编辑位置', { exact: true }).waitFor()
  assert.equal(await trail.locator('li').count(), 2)
  assert.equal(await trail.locator('li').first().innerText(), '测试甲')
  await page.goto(origin + '/settings')
  await page.getByRole('link', { name: '通知', exact: true }).click()
  await page.getByRole('tab', { name: '系统发件邮箱', exact: true }).click()
  await page.getByLabel('SMTP 服务器', { exact: true }).fill('fixture.invalid')
  await page.goBack(); await guard.waitFor()
  await guard.getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await page.getByLabel('SMTP 服务器', { exact: true }).inputValue(), 'fixture.invalid')
  await page.goBack(); await guard.waitFor()
  await guard.getByRole('button', { name: '放弃更改' }).click()
  await page.waitForURL(url => url.pathname === '/settings')
  const mobile = await login({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await mobile.goto(origin + nested + '?location-editor=new')
  const mobileTrail = mobile.getByRole('banner').locator('.workspace-breadcrumbs ol')
  await mobileTrail.getByText('新建位置', { exact: true }).waitFor(); assert.equal(await mobileTrail.locator('li').count(), 1)
  await mobile.getByRole('combobox', { name: '位置类型' }).tap()
  await mobile.getByRole('option', { name: 'Google Drive', exact: true }).tap()
  const touchHelp = mobile.getByRole('button', { name: setup, exact: true })
  const bounds = await touchHelp.boundingBox(); assert.ok(bounds.width >= 44 && bounds.height >= 44)
  await touchHelp.tap(); await mobile.locator('.field-help-content').getByText(setup, { exact: true }).waitFor()
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await mobile.screenshot({ path: resolve(process.env.CORDISS_EDITOR_SCREENSHOT ?? '../cloud-location-editor-mobile.png') })
  assert.equal(writes, 1)
})
