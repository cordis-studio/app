import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer as createVite } from 'vite'

test('SchemaForm renders declared password, read-only and enum fields and separates cancel from submit', async t => {
  const vite = await createVite({
    root: fileURLToPath(new URL('../../', import.meta.url)), configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false },
  })
  t.after(() => vite.close())
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end('<!doctype html><meta charset="utf-8"><div id="root"></div>' +
        '<script type="module" src="/test/fixture/schema-form-client.mjs"></script>')
      return
    }
    vite.middlewares(request, response, () => { response.writeHead(404).end() })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const browser = await chromium.launch({ executablePath: process.env.CORDISS_TEST_CHROMIUM })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5_000)
  await page.goto('http://127.0.0.1:' + server.address().port)

  const username = page.getByLabel('用户名')
  const password = page.getByLabel('新密码')
  const cancel = page.getByRole('button', { name: '取消' })
  const submit = page.getByRole('button', { name: '保存' })
  assert.equal(await username.inputValue(), 'fixture-user')
  assert.equal(await username.getAttribute('autocomplete'), 'username')
  assert.equal(await username.isEditable(), false)
  assert.equal(await password.getAttribute('type'), 'password')
  assert.equal(await password.getAttribute('autocomplete'), 'new-password')
  const groups = page.getByRole('group', { name: '用户组', exact: true })
  const legacy = groups.getByRole('checkbox', { name: '旧成员组' })
  assert.equal(await legacy.isDisabled(), true)
  assert.equal(await legacy.isChecked(), true)
  await groups.getByRole('checkbox', { name: '编辑成员' }).check()
  await page.getByRole('checkbox', { name: '等级二' }).check()
  await page.getByRole('checkbox', { name: '停用' }).check()
  await password.fill('fixture-secret')
  await cancel.click()
  assert.equal(await page.getByLabel('取消次数').textContent(), '1')
  assert.equal(await page.getByLabel('提交数据').textContent(), '')
  await submit.click()
  assert.deepEqual(JSON.parse(await page.getByLabel('提交数据').textContent()), {
    username: 'fixture-user', password: 'fixture-secret', groups: ['legacy', 'writers'],
    levels: [2, false], active: false, emptyGroups: [], attempts: 3,
  })
  await password.clear()
  await groups.getByRole('checkbox', { name: '编辑成员' }).uncheck()
  await submit.click()
  assert.deepEqual(JSON.parse(await page.getByLabel('提交数据').textContent()), {
    username: 'fixture-user', groups: ['legacy'], levels: [2, false], active: false, emptyGroups: [], attempts: 3,
  })

  await t.test('submits an integer above a fractional minimum', async () => {
    const minimumInteger = page.getByLabel('受限整数')
    try {
      await minimumInteger.fill('2')
      await submit.click()
      assert.equal(JSON.parse(await page.getByLabel('提交数据').textContent()).minimumInteger, 2)
    } finally {
      await minimumInteger.clear()
    }
  })

  await t.test('preserves two supplementary Unicode characters at the schema length limit', async () => {
    const shortText = page.getByLabel('简短文本')
    await shortText.focus()
    await page.keyboard.insertText('😀')
    await page.keyboard.insertText('🚀')
    assert.equal(await shortText.inputValue(), '😀🚀')
    await submit.click()
    assert.equal(JSON.parse(await page.getByLabel('提交数据').textContent()).shortText, '😀🚀')
  })

  await page.getByRole('button', { name: '切换等待' }).click()
  assert.equal(await submit.isDisabled(), true)
  assert.equal(await cancel.isDisabled(), true)
  assert.equal(await groups.getByRole('checkbox', { name: '编辑成员' }).isDisabled(), true)
})
