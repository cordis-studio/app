import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const zh = '模型 API Key 暂时无法新建，请联系管理员检查模型授权或服务状态。已有 Key 仍受现有授权和状态约束。'
const en = 'Model API keys cannot currently be created. Contact an administrator to check model access or service status. Existing keys remain subject to their current access and status.'

async function fixture(t) {
  const server = await createServer({ root, configFile: false, server: { host: '127.0.0.1', port: 0, hmr: false } })
  t.after(() => server.close())
  await server.listen()
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ headless: true, executablePath })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(5000)
  const errors = [], external = [], origin = `http://127.0.0.1:${server.httpServer.address().port}`
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) { external.push(url.origin); return route.abort() }
    return route.continue()
  })
  await page.goto(origin + '/test/fixtures/credential-model-guidance.html')
  const scenario = async state => {
    const before = await page.evaluate(() => window.credentialFixture.reads)
    await page.evaluate(value => window.credentialFixture.scenario(value), state)
    await page.waitForFunction(value => window.credentialFixture.reads > value, before)
  }
  const options = async combo => {
    await combo.press('Space')
    const menu = page.getByRole('listbox')
    await menu.waitFor()
    return (await menu.getByRole('option').allTextContents()).map(label => label.trim())
  }
  return { page, scenario, options, errors, external }
}

test('unavailable model guidance appears in list and creation, then clears when explicitly issuable', { timeout: 30000 }, async t => {
  const { page, scenario, options, errors, external } = await fixture(t)
  const hint = page.getByText(zh, { exact: true })
  await hint.waitFor()
  assert.equal(await page.getByRole('button', { name: '新建凭证', exact: true }).count(), 1)
  await page.getByRole('button', { name: '新建凭证', exact: true }).click()
  await hint.waitFor()
  const type = page.getByRole('combobox', { name: '凭证类型' })
  assert.deepEqual(await options(type), ['平台 API Key'])
  await page.keyboard.press('Escape')
  await scenario('enabled')
  await hint.waitFor({ state: 'detached' })
  assert.deepEqual(await options(type), ['平台 API Key', '模型 API Key'])
  await page.keyboard.press('Escape')
  await scenario('unavailable')
  await hint.waitFor()
  assert.deepEqual(await options(type), ['平台 API Key'])
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.credentialFixture.attempted), 0)
  assert.deepEqual(errors, []); assert.deepEqual(external, [])
})

test('legacy key remains listed while the notice explains no new issuance', { timeout: 30000 }, async t => {
  const { page, scenario, options, errors, external } = await fixture(t)
  await page.getByText(zh, { exact: true }).waitFor()
  await scenario('legacy')
  await page.getByRole('link', { name: 'Legacy key', exact: true }).waitFor()
  assert.equal(await page.getByText(zh, { exact: true }).count(), 1)
  await page.getByRole('button', { name: '新建凭证', exact: true }).click()
  await page.getByText(zh, { exact: true }).waitFor()
  assert.deepEqual(await options(page.getByRole('combobox', { name: '凭证类型' })), ['平台 API Key'])
  assert.equal(await page.evaluate(() => window.credentialFixture.attempted), 0)
  assert.deepEqual(errors, []); assert.deepEqual(external, [])
})

test('no issuable type and unavailable service do not show an empty creation picker', { timeout: 30000 }, async t => {
  const { page, scenario, errors, external } = await fixture(t)
  await page.getByText(zh, { exact: true }).waitFor()
  await scenario('none')
  await page.getByRole('button', { name: '新建凭证', exact: true }).waitFor({ state: 'detached' })
  assert.equal(await page.getByRole('combobox', { name: '凭证类型' }).count(), 0)
  assert.equal(await page.getByText(zh, { exact: true }).count(), 1)
  await scenario('failure')
  await page.getByText(zh, { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '新建凭证', exact: true }).count(), 0)
  assert.deepEqual(errors, []); assert.deepEqual(external, [])
})

test('English guidance remains readable on a narrow viewport and is absent when models are issuable', { timeout: 30000 }, async t => {
  const { page, scenario, errors, external } = await fixture(t)
  await page.getByText(zh, { exact: true }).waitFor()
  await page.evaluate(() => window.credentialFixture.locale('en'))
  const hint = page.getByText(en, { exact: true })
  await hint.waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  await scenario('model-only')
  await hint.waitFor({ state: 'detached' })
  assert.equal(await page.getByRole('button', { name: 'New credential', exact: true }).count(), 1)
  assert.deepEqual(errors, []); assert.deepEqual(external, [])
})
