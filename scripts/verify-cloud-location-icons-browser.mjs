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

test('cloud location icons use stable types and shared selectors retain their behavior', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-cloud-icons-'))
  const credentials = { username: 'icons-admin', password: 'fixture-icons-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const account = await identity.bootstrapAdministrator({ ...credentials,
    permissions: [...new Set([...administratorPermissions, 'identity:keys:self'])] })
  identity.close()
  let app, browser
  t.after(async () => { await browser?.close(); await app?.close(); await rm(dir, { recursive: true, force: true }) })
  const webRoot = pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT ?? 'dist') + '/')
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  const executablePath = process.env.CORDISS_CHROME_PATH ||
    (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const sources = [
    { id: 'fixture-google', label: 'Google 样本', type: 'google-drive', editable: true },
    { id: 'fixture-dav', label: 'Google Drive 名称的 WebDAV', type: 'webdav', editable: true },
    { id: 'fixture-one', label: 'OneDrive 样本', type: 'onedrive', editable: false },
    { id: 'fixture-unknown', label: '未知来源', type: 'future-provider', editable: false },
  ]
  await context.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: sources }))
  await context.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries: [], truncated: false } }))
  await context.route('**/v1/actions/external-storage.google-details', route => route.fulfill({ json: { result: {
    id: 'fixture-google', label: 'Google 样本', type: 'google-drive', clientId: 'fixture.apps.googleusercontent.com',
    hasClientSecret: false, connected: true, revision: 1,
  } } }))
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const sidebar = page.locator('#module-list')
  const googleLink = sidebar.getByRole('link', { name: 'Google 样本', exact: true })
  await googleLink.waitFor()
  const googleIcon = googleLink.locator('svg[data-cloud-provider="google-drive"]')
  assert.equal(await googleIcon.count(), 1)
  assert.equal(await googleIcon.getAttribute('aria-hidden'), 'true')
  assert.equal(await googleLink.locator('svg title').count(), 0)
  const fakeBrand = sidebar.getByRole('link', { name: 'Google Drive 名称的 WebDAV', exact: true })
  assert.equal(await fakeBrand.locator('svg[data-cloud-provider]').count(), 0)
  assert.equal(await fakeBrand.locator('svg.lucide-cloud').count(), 1)
  assert.equal(await sidebar.getByRole('link', { name: '未知来源', exact: true }).locator('svg.lucide-cloud').count(), 1)
  assert.equal(await sidebar.getByRole('link', { name: 'OneDrive 样本', exact: true }).locator('svg[data-cloud-provider="onedrive"]').count(), 1)
  for (const color of ['rgb(22, 22, 22)', 'rgb(238, 238, 238)']) {
    const rendered = await googleLink.evaluate((element, value) => {
      element.style.transition = 'none'
      element.style.color = value
      const icon = element.querySelector('svg')
      return getComputedStyle(icon).fill
    }, color)
    assert.equal(rendered, color)
  }
  await googleLink.evaluate(element => { element.style.removeProperty('color'); element.style.removeProperty('transition') })
  if (process.env.CORDISS_ICON_SCREENSHOTS) await page.screenshot({ path: join(process.env.CORDISS_ICON_SCREENSHOTS, 'cloud-icons-desktop.png') })
  await googleLink.click()
  const breadcrumbIcon = page.getByRole('banner').locator('.storage-breadcrumbs svg[data-cloud-provider="google-drive"]')
  await breadcrumbIcon.waitFor()
  assert.equal(await page.getByRole('main').locator('.storage-breadcrumbs').count(), 0)

  await sidebar.getByRole('button', { name: '新建位置' }).click()
  const type = page.getByRole('combobox', { name: '位置类型' })
  await type.waitFor()
  assert.equal(await type.getAttribute('data-value'), 'webdav')
  assert.equal(await type.locator('svg.lucide-cloud').count(), 1)
  await type.focus(); await page.keyboard.press('Enter')
  const driveOption = page.getByRole('option', { name: 'Google Drive', exact: true })
  await driveOption.waitFor()
  assert.equal(await driveOption.locator('svg[data-cloud-provider="google-drive"]').count(), 1)
  assert.equal(await page.getByRole('option', { name: /OneDrive/ }).count(), 0)
  await page.keyboard.press('ArrowDown')
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-option-value') === 'google-drive')
  await page.keyboard.press('Enter')
  assert.equal(await type.getAttribute('data-value'), 'google-drive')
  assert.equal(await type.locator('svg[data-cloud-provider="google-drive"]').count(), 1)

  const editPage = await context.newPage(); editPage.setDefaultTimeout(8000)
  await editPage.goto(origin + `/app/plugins/storage/users/${account.id}?location-editor=fixture-google`)
  const editedType = editPage.getByRole('combobox', { name: '位置类型' })
  await editedType.waitFor()
  assert.equal(await editedType.isDisabled(), true)
  assert.equal(await editedType.getAttribute('data-value'), 'google-drive')
  assert.equal(await editedType.locator('svg[data-cloud-provider="google-drive"]').count(), 1)

  const created = await page.request.post(origin + `/v1/plugins/storage/user/${account.id}/entries`, {
    headers: { Origin: origin }, data: { name: '备份样本' },
  })
  assert.equal(created.status(), 201)
  const folder = await created.json()
  const backupPage = await context.newPage(); backupPage.setDefaultTimeout(8000)
  await backupPage.goto(origin + `/app/plugins/storage/users/${account.id}?backup-folder=${folder.id}`)
  const destination = backupPage.getByRole('combobox', { name: '目标位置' })
  await destination.waitFor()
  await backupPage.waitForFunction(() => document.querySelector('[aria-label="目标位置"]')?.getAttribute('data-value') === 'fixture-google')
  assert.equal(await destination.locator('svg[data-cloud-provider="google-drive"]').count(), 1)
  await destination.click()
  const targetOne = backupPage.getByRole('option', { name: 'OneDrive 样本', exact: true })
  await targetOne.waitFor()
  const align = await targetOne.evaluate(element => {
    const text = element.querySelector('.cordiss-select-option-text').getBoundingClientRect()
    const icon = element.querySelector('svg').getBoundingClientRect()
    return { gap: text.left - icon.right, aligned: Math.abs((text.top + text.bottom) - (icon.top + icon.bottom)) }
  })
  assert.ok(align.gap >= 0 && align.gap <= 12 && align.aligned < 2)
  assert.equal(await backupPage.getByRole('option', { name: '请先添加云盘位置。' }).count(), 0)
  assert.equal(await targetOne.locator('svg[data-cloud-provider="onedrive"]').count(), 1)
  const targetDav = backupPage.getByRole('option', { name: 'Google Drive 名称的 WebDAV', exact: true })
  assert.equal(await targetDav.locator('svg.lucide-cloud').count(), 1)
  await targetDav.click()
  assert.equal(await destination.getAttribute('data-value'), 'fixture-dav')
  assert.equal(await destination.locator('svg.lucide-cloud').count(), 1)
  const frequency = backupPage.getByRole('combobox', { name: '备份频率' })
  assert.equal(await frequency.getAttribute('data-value'), '24')
  await frequency.focus(); await backupPage.keyboard.press('Enter')
  await backupPage.getByRole('option', { name: '每小时', exact: true }).waitFor()
  assert.equal(await backupPage.getByRole('option', { name: '每小时', exact: true }).locator('svg[data-cloud-provider]').count(), 0)
  await backupPage.keyboard.press('Home')
  await backupPage.waitForFunction(() => document.activeElement?.getAttribute('data-option-value') === '1')
  await backupPage.keyboard.press('Enter')
  assert.equal(await frequency.getAttribute('data-value'), '1')
  await backupPage.setViewportSize({ width: 390, height: 844 })
  const box = await destination.boundingBox()
  assert.ok(box.height >= 44)
  await destination.click()
  const mobileOption = backupPage.getByRole('option', { name: 'Google 样本', exact: true })
  assert.ok((await mobileOption.boundingBox()).height >= 44)
  assert.equal(await backupPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  if (process.env.CORDISS_ICON_SCREENSHOTS) await backupPage.screenshot({ path: join(process.env.CORDISS_ICON_SCREENSHOTS, 'cloud-icons-mobile.png') })

  const emptyContext = await browser.newContext({ locale: 'zh-CN', storageState: await context.storageState() })
  await emptyContext.route('**/v1/plugins/external-storage/sources', route => route.fulfill({ json: [] }))
  const emptyPage = await emptyContext.newPage(); emptyPage.setDefaultTimeout(8000)
  await emptyPage.goto(origin + `/app/plugins/storage/users/${account.id}?backup-folder=${folder.id}`)
  const emptyDestination = emptyPage.getByRole('combobox', { name: '目标位置' })
  await emptyDestination.waitFor()
  await emptyDestination.click()
  await emptyPage.getByRole('option', { name: '请先添加云盘位置。', exact: true }).waitFor()
  assert.equal(await emptyPage.getByRole('option').count(), 1)
})
