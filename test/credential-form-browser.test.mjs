import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))

test('the credential chooser shows only labeled, currently available types and preserves the draft on revocation', { timeout: 30000 }, async t => {
  const server = await createServer({ root, configFile: false, server: { host: '127.0.0.1', port: 0, hmr: false } })
  t.after(() => server.close())
  await server.listen()
  const executablePath = process.env.CORDISS_CHROME_PATH ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  const browser = await chromium.launch({ headless: true, executablePath })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const { port } = server.httpServer.address()
  await page.goto(`http://127.0.0.1:${port}/test/fixtures/credential-form-widget.html`)

  async function options(combo) {
    await combo.press('Space')
    const menu = page.getByRole('listbox')
    await menu.waitFor()
    return (await menu.getByRole('option').allTextContents()).map(label => label.trim())
  }

  await page.getByRole('button', { name: '新建凭证', exact: true }).click()
  assert.deepEqual(await options(page.getByRole('combobox', { name: '凭证类型' })), ['平台 API Key'])
  await page.keyboard.press('Escape')
  const createView = page.locator('.cordiss-credential-create')
  function measureLayout() {
    return createView.evaluate(form => {
      const fields = [...form.querySelectorAll('.cordiss-credential-basic-fields .cordiss-ui-field')]
      const permissions = [...form.querySelectorAll('.cordiss-credential-permission')]
      const scroll = form.querySelector('.cordiss-credential-permission-scroll')
      const distinctColumns = nodes => new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left))).size
      return { fields: distinctColumns(fields), permissions: distinctColumns(permissions),
        scroll: scroll.scrollHeight > scroll.clientHeight, overflow: form.scrollWidth > form.clientWidth }
    })
  }
  const mobile = await measureLayout()
  assert.equal(mobile.fields, 1)
  assert.equal(mobile.permissions, 1)
  assert.equal(mobile.overflow, false)
  await page.setViewportSize({ width: 1280, height: 800 })
  const desktop = await measureLayout()
  assert.equal(desktop.fields, 2)
  assert.ok(desktop.permissions > 1 && desktop.scroll && !desktop.overflow)
  const reader = page.getByRole('checkbox', { name: '读取存储内容' })
  const describedBy = await reader.getAttribute('aria-describedby')
  assert.ok(describedBy)
  assert.equal(await page.evaluate(ids => ids.split(' ').map(id => document.getElementById(id).textContent).join(' '), describedBy),
    'storage:read 列出并读取已获授权的存储条目。')
  await reader.press('Space')
  const selectAll = page.getByRole('checkbox', { name: '全选权限' })
  assert.equal(await selectAll.evaluate(box => box.indeterminate), true)
  assert.equal(await page.getByRole('checkbox', { name: 'fixture:unknown' }).getAttribute('aria-describedby'), null)
  assert.equal(await page.getByRole('checkbox', { name: 'identity:test' }).count(), 0)
  await page.getByRole('checkbox', { name: 'fixture:unknown' }).focus()
  assert.ok(await page.locator('.cordiss-credential-permission-scroll').evaluate(region => region.scrollTop > 0))
  await page.setViewportSize({ width: 390, height: 844 })

  await page.evaluate(() => window.credentialFixture.selectModelPolicy('enabled'))
  await page.waitForFunction(() => window.credentialFixture.reads >= 3)
  assert.deepEqual(await options(page.getByRole('combobox', { name: '凭证类型' })), ['平台 API Key', '模型 API Key'])
  await page.keyboard.press('Escape')

  await page.evaluate(() => window.credentialFixture.locale('en'))
  const type = page.getByRole('combobox', { name: 'Credential type' })
  assert.deepEqual(await options(type), ['Platform API key', 'Model API key'])
  await page.getByRole('option', { name: 'Model API key' }).click()
  const name = page.getByRole('textbox', { name: 'Name', exact: true })
  await name.fill('Fixture draft')
  await page.evaluate(() => window.credentialFixture.selectModelPolicy('disabled'))
  await page.waitForFunction(() => document.querySelector('.cordiss-credential-create [role=combobox]')?.dataset.value === '')
  assert.equal(await name.inputValue(), 'Fixture draft')
  await name.fill('Fixture draft edited')
  assert.deepEqual(await options(type), ['Platform API key'])
  await page.keyboard.press('Escape')

  await page.evaluate(() => window.credentialFixture.selectModelPolicy('absent'))
  await page.waitForFunction(() => window.credentialFixture.reads >= 5)
  assert.deepEqual(await options(type), ['Platform API key'])
  await page.keyboard.press('Escape')
  await page.locator('.cordiss-credential-create form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  assert.equal(await page.evaluate(() => window.credentialFixture.attempted), 0)

  await page.evaluate(() => window.credentialFixture.selectModelPolicy('enabled'))
  await page.waitForFunction(() => document.querySelector('.cordiss-credential-create [role=combobox]')?.textContent.includes('Model API key'))
  assert.equal(await name.inputValue(), 'Fixture draft edited')
  await options(type)
  await page.getByRole('option', { name: 'Platform API key' }).click()
  assert.equal(await page.getByRole('checkbox', { name: 'Read storage contents' }).isChecked(), true)
  await options(type)
  await page.getByRole('option', { name: 'Model API key' }).click()
  await page.evaluate(() => window.credentialFixture.selectModelPolicy('disabled'))
  await page.waitForFunction(() => document.querySelector('.cordiss-credential-create [role=combobox]')?.dataset.value === '')
  await name.fill('Final fixture draft')
  await options(type)
  await page.getByRole('option', { name: 'Platform API key' }).click()
  await page.evaluate(() => window.credentialFixture.selectModelPolicy('enabled'))
  await page.waitForFunction(() => window.credentialFixture.reads >= 8)
  assert.match(await type.textContent(), /Platform API key/)
  assert.equal(await name.inputValue(), 'Final fixture draft')
  assert.equal(await page.getByRole('checkbox', { name: 'Read storage contents' }).isChecked(), true)

  const allEnglish = page.getByRole('checkbox', { name: 'Select all permissions' })
  await allEnglish.check()
  await page.evaluate(() => window.credentialFixture.setPermissions(window.credentialFixture.initialPermissions.filter(value => value !== 'example:read')))
  await page.getByRole('checkbox', { name: 'Read the example greeting' }).waitFor({ state: 'detached' })
  await page.evaluate(() => window.credentialFixture.setPermissions(window.credentialFixture.initialPermissions))
  const example = page.getByRole('checkbox', { name: 'Read the example greeting' })
  await example.waitFor()
  assert.equal(await example.isChecked(), false, 'Restoring authority must not silently restore selection')
  await allEnglish.check()
  await page.evaluate(() => window.credentialFixture.setPermissions(window.credentialFixture.initialPermissions.filter(value => value !== 'fixture:unknown')))
  await page.getByRole('checkbox', { name: 'fixture:unknown' }).waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await page.waitForFunction(() => window.credentialFixture.issued.length === 1)
  const issued = await page.evaluate(() => ({ body: window.credentialFixture.issued[0],
    expected: window.credentialFixture.initialPermissions.filter(value => value !== 'fixture:unknown' && !value.startsWith('identity:')).sort() }))
  assert.deepEqual(issued.body, { type: 'platform-api', name: 'Final fixture draft', permissions: issued.expected, expiresInDays: 30 })

  await page.getByRole('button', { name: 'Manage Final fixture draft' }).click()
  await page.getByRole('menuitem', { name: 'Rotate' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rotate' })
  await dialog.waitFor()
  assert.equal(await dialog.getByRole('checkbox', { name: 'Read storage contents' }).isChecked(), true)
  await page.evaluate(() => window.credentialFixture.setPermissions(window.credentialFixture.initialPermissions.filter(value => !['fixture:unknown', 'storage:read'].includes(value))))
  await dialog.getByRole('checkbox', { name: 'Read storage contents' }).waitFor({ state: 'detached' })
  await page.evaluate(() => window.credentialFixture.setPermissions(window.credentialFixture.initialPermissions.filter(value => value !== 'fixture:unknown')))
  const restored = dialog.getByRole('checkbox', { name: 'Read storage contents' })
  await restored.waitFor()
  assert.equal(await restored.isChecked(), false, 'Rotation must not silently restore a revoked selection')
  await page.evaluate(() => window.credentialFixture.setPermissions(window.credentialFixture.initialPermissions.filter(value => !['fixture:unknown', 'example:read'].includes(value))))
  await dialog.getByRole('checkbox', { name: 'Read the example greeting' }).waitFor({ state: 'detached' })
  await dialog.getByRole('button', { name: 'Rotate', exact: true }).click()
  await page.waitForFunction(() => window.credentialFixture.managed.length === 1)
  const managed = await page.evaluate(() => window.credentialFixture.managed[0])
  assert.deepEqual(managed, { type: 'platform-api', id: 'synthetic-key', operation: 'rotate',
    permissions: issued.expected.filter(value => !['storage:read', 'example:read'].includes(value)) })

  const required = page.getByRole('combobox', { name: 'Required shared' })
  assert.equal((await required.textContent()).trim(), 'Choose a color')
  assert.deepEqual(await options(required), ['Blue', 'Green'])
  await page.getByRole('option', { name: 'Green' }).click()
  assert.equal(await page.evaluate(() => window.credentialFixture['Required shared']), 'green')

  const optional = page.getByRole('combobox', { name: 'Optional shared' })
  assert.deepEqual(await options(optional), ['Clear choice', 'Blue', 'Green'])
  await page.getByRole('option', { name: 'Clear choice' }).click()
  assert.equal(await page.evaluate(() => window.credentialFixture['Optional shared']), null)

  const native = page.getByRole('combobox', { name: 'Required native' })
  assert.equal(await native.evaluate(select => select.validity.valueMissing && select.options[0].hidden && select.options[0].disabled), true)
  await native.selectOption('1')
  assert.equal(await native.evaluate(select => select.validity.valid), true)
  assert.deepEqual(errors, [])
})
