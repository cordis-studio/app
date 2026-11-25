import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { identityPermissions, openIdentityStore } from '@personal-platform/identity-plugin'
import { personalKeyDetailId } from '@personal-platform/identity-plugin/browser'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const personalHash = '#/app/plugins/identity/me'
const detailHash = id => `${personalHash}/keys/${id}`
const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)

test('personal key routes preserve navigation and isolate owners', { timeout: 90_000 }, async t => {
  const webRoot = process.env.CORDISS_TEST_WEB_ROOT
    ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT) + '/') : new URL('../dist/', import.meta.url)
  await access(new URL('index.html', webRoot))
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-key-routing-'))
  let app, browser
  t.after(async () => {
    try { await browser?.close(); await app?.close() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  const owner = { username: 'route-owner', password: 'temporary-route-owner-password' }
  const other = { username: 'route-other', password: 'temporary-route-other-password' }
  const limited = { username: 'route-limited', password: 'temporary-route-limited-password' }
  const store = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  let ownerKey, otherKey
  try {
    await store.bootstrapAdministrator({ ...owner, permissions: administratorPermissions })
    const ownerSession = await store.login(owner)
    const group = store.createGroup(ownerSession.principal, { name: 'Temporary key owners', permissions: [identityPermissions.ownKeys] })
    await store.createSubject(ownerSession.principal, { ...other, kind: 'user', groupIds: [group.id] })
    await store.createSubject(ownerSession.principal, { ...limited, kind: 'user', groupIds: [] })
    ownerKey = store.createKey(ownerSession.principal, { name: 'Routing owner key', permissions: ['actions:discover'] })
    store.createKey(ownerSession.principal, { name: 'Other search result', permissions: [] })
    const otherSession = await store.login(other)
    otherKey = store.createKey(otherSession.principal, { name: 'Private other key', permissions: [] }, { selfOnly: true })
    store.logout(ownerSession.principal)
    store.logout(otherSession.principal)
  } finally { store.close() }

  assert.equal(personalKeyDetailId(detailHash(ownerKey.key.id)), ownerKey.key.id)
  for (const invalid of [detailHash('invalid'), detailHash(ownerKey.key.id.toUpperCase()), detailHash(ownerKey.key.id) + '/extra']) {
    assert.equal(personalKeyDetailId(invalid), undefined)
  }
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] }, { webRoot })
  const origin = `http://127.0.0.1:${app.address.port}`
  assert.equal((await fetch(origin + '/v1/actions', { headers: { Authorization: `Bearer ${ownerKey.token}` } })).status, 200)
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  const errors = []
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(error.message))
  const login = async (target, credentials, hash = '#overview') => {
    await target.goto(origin + '/' + hash)
    await target.getByLabel('用户名', { exact: true }).fill(credentials.username)
    await target.getByLabel('密码', { exact: true }).fill(credentials.password)
    await target.getByRole('button', { name: '登录', exact: true }).click()
    await target.locator('.app-shell').waitFor()
  }
  const main = target => target.getByRole('main')
  const openList = async target => {
    await target.getByRole('navigation', { name: 'CordisS' }).getByRole('button', { name: '我的' }).click()
    const menu = target.getByRole('dialog', { name: '我的' })
    if (await menu.isVisible()) await menu.getByRole('button', { name: '我的', exact: true }).click()
    await target.waitForURL(url => url.hash === personalHash)
    await main(target).getByRole('tab', { name: 'API Key', exact: true }).click()
    await main(target).getByRole('link', { name: 'Routing owner key', exact: true }).waitFor()
  }
  const waitDetail = async target => {
    await target.waitForURL(url => url.hash === detailHash(ownerKey.key.id))
    await main(target).getByRole('heading', { name: 'Routing owner key', exact: true }).waitFor()
    await main(target).getByRole('heading', { name: '调用记录', exact: true }).waitFor()
    await main(target).getByRole('cell', { name: 'GET /v1/actions', exact: true }).waitFor()
  }

  await login(page, owner)
  await openList(page)
  const search = main(page).getByLabel('搜索 API Key')
  await search.fill('Routing')
  const keyLink = main(page).getByRole('link', { name: 'Routing owner key', exact: true })
  assert.equal(await keyLink.getAttribute('href'), detailHash(ownerKey.key.id))
  const more = main(page).getByLabel('Routing owner key · 更多操作')
  await page.mouse.move(1, 1)
  assert.equal(await more.evaluate(element => getComputedStyle(element).opacity), '1')
  assert.equal(await more.isVisible(), true)
  if (process.env.CORDISS_KEY_SCREENSHOTS) await page.screenshot({ path: join(process.env.CORDISS_KEY_SCREENSHOTS, 'desktop.png') })
  await more.click()
  await main(page).getByRole('button', { name: '停用', exact: true }).click()
  const confirm = page.getByRole('dialog')
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  await keyLink.click()
  await waitDetail(page)
  await page.goBack()
  await page.waitForURL(url => url.hash === personalHash)
  assert.equal(await search.inputValue(), 'Routing')
  await page.waitForFunction(id => document.activeElement?.dataset.keyId === id, ownerKey.key.id)
  await page.goForward()
  await waitDetail(page)
  await main(page).getByRole('button', { name: '返回', exact: true }).click()
  await page.waitForURL(url => url.hash === personalHash)
  assert.equal(await search.inputValue(), 'Routing')

  const direct = await context.newPage()
  direct.setDefaultTimeout(8000)
  direct.on('pageerror', error => errors.push(error.message))
  await direct.goto(origin + '/' + detailHash(ownerKey.key.id))
  await waitDetail(direct)
  await direct.reload()
  await waitDetail(direct)
  await main(direct).getByRole('button', { name: '返回', exact: true }).click()
  await direct.waitForURL(url => url.hash === personalHash)
  await main(direct).getByRole('link', { name: 'Routing owner key', exact: true }).waitFor()
  await direct.waitForFunction(id => document.activeElement?.dataset.keyId === id, ownerKey.key.id)
  await direct.goto(origin + '/' + detailHash(otherKey.key.id))
  await main(direct).getByText('找不到该记录。', { exact: true }).waitFor()
  assert.equal(await main(direct).getByText('Private other key', { exact: true }).count(), 0)
  await direct.goto(origin + '/' + detailHash(randomUUID()))
  await main(direct).getByText('找不到该记录。', { exact: true }).waitFor()
  await direct.goto(origin + '/' + detailHash('invalid'))
  await main(direct).getByText('暂不可用', { exact: true }).waitFor()

  const pwa = await browser.newContext({ locale: 'zh-CN', viewport: { width: 320, height: 760 }, hasTouch: true, isMobile: true })
  await pwa.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  const mobile = await pwa.newPage()
  mobile.setDefaultTimeout(8000)
  mobile.on('pageerror', error => errors.push(error.message))
  await login(mobile, owner)
  await openList(mobile)
  const mobileLayout = await mobile.evaluate(() => {
    const main = document.querySelector('.app-main')
    const list = document.querySelector('.cordiss-identity__toolbar [data-slot="tabs-list"]')
    return { scrollLeft: main.scrollLeft, scrollWidth: main.scrollWidth, clientWidth: main.clientWidth,
      tabWidth: list?.getBoundingClientRect().width, tabScrollWidth: list?.scrollWidth }
  })
  assert.equal(mobileLayout.scrollLeft, 0, JSON.stringify(mobileLayout))
  const mobileMore = main(mobile).getByLabel('Routing owner key · 更多操作')
  await mobile.waitForFunction(() => {
    const box = document.querySelector('[aria-label="Routing owner key · 更多操作"]')?.getBoundingClientRect()
    return box && box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth
  })
  const box = await mobileMore.boundingBox()
  assert.ok(box && box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 320, JSON.stringify(box))
  assert.equal(await mobileMore.evaluate(element => getComputedStyle(element).opacity), '1')
  if (process.env.CORDISS_KEY_SCREENSHOTS) await mobile.screenshot({ path: join(process.env.CORDISS_KEY_SCREENSHOTS, 'mobile.png') })
  await main(mobile).getByRole('link', { name: 'Routing owner key', exact: true }).click()
  await waitDetail(mobile)
  const detailLayout = await mobile.evaluate(() => {
    const main = document.querySelector('.app-main')
    return { scrollLeft: main.scrollLeft, scrollWidth: main.scrollWidth, clientWidth: main.clientWidth }
  })
  assert.equal(detailLayout.scrollLeft, 0, JSON.stringify(detailLayout))
  assert.ok(detailLayout.scrollWidth <= detailLayout.clientWidth, JSON.stringify(detailLayout))
  if (process.env.CORDISS_KEY_SCREENSHOTS) await mobile.screenshot({ path: join(process.env.CORDISS_KEY_SCREENSHOTS, 'mobile-detail.png') })
  const banner = mobile.getByRole('banner')
  const back = banner.getByRole('button', { name: '后退', exact: true })
  const forward = banner.getByRole('button', { name: '前进', exact: true })
  assert.equal(await back.isEnabled(), true)
  await back.click()
  await mobile.waitForURL(url => url.hash === personalHash)
  assert.equal(await forward.isEnabled(), true)
  await forward.click()
  await waitDetail(mobile)

  const switched = await mobile.request.post(origin + '/v1/plugins/identity/login', { headers: { Origin: origin }, data: other })
  assert.equal(switched.status(), 200)
  await mobile.evaluate(() => window.dispatchEvent(new Event('focus')))
  await main(mobile).getByText('找不到该记录。', { exact: true }).waitFor()
  assert.equal(await main(mobile).getByText('Routing owner key', { exact: true }).count(), 0)
  assert.equal(await main(mobile).getByRole('heading', { name: '调用记录', exact: true }).count(), 0)
  await mobile.goto(origin + '/' + detailHash(otherKey.key.id))
  await main(mobile).getByRole('heading', { name: 'Private other key', exact: true }).waitFor()
  await pwa.clearCookies()
  await mobile.evaluate(() => window.dispatchEvent(new Event('focus')))
  await mobile.getByRole('button', { name: '登录', exact: true }).waitFor()
  assert.equal(await mobile.locator('.cordiss-identity__key-detail').count(), 0)
  await login(mobile, limited, detailHash(ownerKey.key.id))
  await main(mobile).getByText('没有执行此操作的权限。', { exact: true }).waitFor()
  assert.equal(await main(mobile).getByText('Routing owner key', { exact: true }).count(), 0)
  assert.equal(await main(mobile).getByRole('heading', { name: '调用记录', exact: true }).count(), 0)
  const logout = await mobile.request.post(origin + '/v1/plugins/identity/logout', { headers: { Origin: origin } })
  assert.equal(logout.status(), 200)
  await mobile.evaluate(() => window.dispatchEvent(new Event('focus')))
  await mobile.getByRole('button', { name: '登录', exact: true }).waitFor()
  await login(mobile, owner, detailHash(ownerKey.key.id))
  await waitDetail(mobile)
  assert.deepEqual(errors, [])
})
