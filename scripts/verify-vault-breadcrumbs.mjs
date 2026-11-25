import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'

test('private vault folder paths use shared breadcrumbs and navigate to ancestors', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-vault-breadcrumbs-'))
  let app, browser
  t.after(async () => { try { await browser?.close(); await app?.close() } finally { await rm(directory, { recursive: true, force: true }) } })
  const credentials = { username: 'vault-breadcrumb-fixture', password: 'temporary-vault-breadcrumb-password' }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }); identity.close()
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  const executablePath = process.env.CORDISS_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10000)
  await page.goto(`http://127.0.0.1:${app.address.port}/#/app/plugins/private-vault`)
  await page.getByLabel('用户名', { exact: true }).fill(credentials.username)
  await page.getByLabel('密码', { exact: true }).fill(credentials.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const main = page.getByRole('main'), header = page.locator('header.app-header')
  await main.getByRole('button', { name: '创建空间' }).waitFor()
  for (const digit of '123456123456') await main.getByRole('button', { name: digit, exact: true }).click()
  await main.getByRole('button', { name: '创建空间' }).click()
  await main.getByRole('heading', { name: '保存恢复码' }).waitFor({ timeout: 15000 })
  await main.getByRole('button', { name: '已保存' }).click()
  await main.getByText('没有文件', { exact: true }).waitFor()
  async function createFolder(name) {
    await header.getByRole('button', { name: '新建文件夹' }).click()
    const dialog = page.getByRole('dialog', { name: '新建文件夹' })
    await dialog.getByLabel('名称', { exact: true }).fill(name)
    await dialog.getByRole('button', { name: '创建', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await main.getByRole('button', { name, exact: true }).dblclick()
  }
  await createFolder('一级文件夹')
  await createFolder('二级文件夹')
  const trail = main.getByRole('navigation', { name: '私密空间路径' })
  await trail.getByText('二级文件夹', { exact: true }).waitFor()
  assert.equal(await trail.getByRole('button', { name: '一级文件夹', exact: true }).count(), 1)
  await page.setViewportSize({ width: 390, height: 844 })
  await trail.getByRole('button', { name: '当前空间', exact: true }).click()
  await trail.waitFor({ state: 'hidden' })
  await main.getByRole('button', { name: '一级文件夹', exact: true }).waitFor()
  assert.equal(await trail.count(), 0)
  assert.deepEqual(errors, [])
})
