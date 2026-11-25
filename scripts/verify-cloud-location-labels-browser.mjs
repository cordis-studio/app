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

test('sidebar display keeps source labels for tooltips, accessibility, and editing', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-cloud-labels-'))
  const credentials = { username: 'labels-admin', password: 'fixture-labels-password' }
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
    { id: 'fixture-google', label: 'Google Drive · 账号甲', type: 'google-drive', editable: true },
    { id: 'fixture-spaces', label: 'Google Drive ·   自定义 · 名称  ', type: 'google-drive', editable: false },
    { id: 'fixture-empty', label: 'Google Drive · ', type: 'google-drive', editable: false },
    { id: 'fixture-other', label: 'Google Drive · WebDAV 名称', type: 'webdav', editable: false },
    { id: 'fixture-dav', label: '同名', type: 'webdav', editable: false },
    { id: 'fixture-one', label: '同名', type: 'onedrive', editable: false },
    { id: 'fixture-unknown', label: 'Google Drive · 未知', type: 'future-provider', editable: false },
  ]
  let sourceWrites = 0
  await context.route('**/v1/plugins/external-storage/sources', route => {
    if (route.request().method() !== 'GET') sourceWrites++
    return route.fulfill({ json: sources })
  })
  await context.route('**/v1/actions/external-storage.google-details', route => route.fulfill({ json: { result: {
    id: 'fixture-google', label: sources[0].label, type: 'google-drive', clientId: 'fixture.apps.googleusercontent.com',
    hasClientSecret: false, connected: true, revision: 1,
  } } }))
  await context.route('**/v1/plugins/external-storage/listing?*', route => route.fulfill({ json: { entries: [], truncated: false } }))
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  await page.goto(origin + '/app/plugins/storage')
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const sidebar = page.locator('#module-list')
  const byId = id => sidebar.locator(`a[href*="${id}"]`)
  const google = byId('fixture-google')
  await google.waitFor()
  async function check(id, visible, name, tooltip, provider) {
    const link = byId(id)
    assert.equal(await link.locator(':scope > span').last().textContent(), visible)
    assert.equal(await link.getAttribute('aria-label'), name)
    assert.equal(await link.getAttribute('title'), tooltip)
    const descriptionId = await link.getAttribute('aria-describedby')
    const description = descriptionId ? await page.locator(`[id="${descriptionId}"]`).textContent() : null
    if (provider === 'Google Drive') assert.match(description, /^Google Drive · (状态未知|正在读取|连接正常|连接失败)$/)
    else assert.equal(description, provider)
    assert.equal(await link.locator('svg').first().getAttribute('aria-hidden'), 'true')
  }
  await check('fixture-google', '账号甲', sources[0].label, sources[0].label, 'Google Drive')
  await check('fixture-spaces', '  自定义 · 名称  ', sources[1].label, sources[1].label, 'Google Drive')
  await check('fixture-empty', sources[2].label, sources[2].label, sources[2].label, 'Google Drive')
  await check('fixture-other', sources[3].label, sources[3].label, sources[3].label, 'WebDAV')
  await check('fixture-dav', '同名', '同名', '同名 · WebDAV', 'WebDAV')
  await check('fixture-one', '同名', '同名', '同名 · OneDrive', 'OneDrive')
  await check('fixture-unknown', sources[6].label, sources[6].label, sources[6].label, null)
  assert.equal(await sidebar.getByRole('link', { name: sources[0].label, exact: true }).count(), 1)
  assert.equal(await sidebar.getByRole('link', { name: '同名', exact: true }).count(), 2)
  const cdp = await context.newCDPSession(page)
  const { root } = await cdp.send('DOM.getDocument')
  for (const [id, name, description] of [
    ['fixture-google', sources[0].label, 'Google Drive'],
    ['fixture-dav', '同名', 'WebDAV'],
    ['fixture-one', '同名', 'OneDrive'],
  ]) {
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: `a[href*="${id}"]` })
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })
    const link = nodes.find(node => node.role?.value === 'link')
    assert.equal(link?.name?.value, name)
    if (description === 'Google Drive') assert.match(link?.description?.value, /^Google Drive · (状态未知|正在读取|连接正常|连接失败)$/)
    else assert.equal(link?.description?.value, description)
  }
  await cdp.detach()
  assert.equal(await page.evaluate(() => {
    const description = document.querySelector('a[href*="fixture-google"]').getAttribute('aria-describedby')
    const style = getComputedStyle(document.getElementById(description))
    return style.position === 'absolute' && style.width === '1px'
  }), true)

  const editPage = await context.newPage(); editPage.setDefaultTimeout(8000)
  await editPage.goto(origin + `/app/plugins/storage/users/${account.id}?location-editor=fixture-google`)
  await editPage.getByRole('combobox', { name: '位置类型' }).waitFor()
  const editLabel = editPage.locator('.location-editor input').first()
  await editLabel.waitFor()
  assert.equal(await editLabel.inputValue(), sources[0].label)

  await sidebar.getByRole('button', { name: '新建位置' }).click()
  const type = page.getByRole('combobox', { name: '位置类型' })
  await type.click()
  await page.getByRole('option', { name: 'Google Drive', exact: true }).click()
  const newLabel = page.locator('.location-editor input').first()
  assert.equal(await newLabel.inputValue(), '')
  assert.equal(await newLabel.getAttribute('required'), '')
  await newLabel.fill('Google Drive · 手动填写')
  assert.equal(await newLabel.inputValue(), 'Google Drive · 手动填写')
  assert.equal(sourceWrites, 0)
})
