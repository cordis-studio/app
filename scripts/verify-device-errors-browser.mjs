import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { createDeviceErrorFixture } from '../test/fixtures/device-errors.js'
import { chooseSelect } from './browser-select.mjs'

const executablePath = process.env.CORDISS_CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
const chromeOptions = executablePath ? { executablePath } : { channel: 'chrome' }
const buildDirectory = process.env.CORDISS_TEST_WEB_ROOT
const webRoot = buildDirectory ? pathToFileURL(resolve(buildDirectory) + '/') : new URL('../dist/', import.meta.url)
const exact = (scope, role, name) => scope.getByRole(role, { name, exact: true })

async function signIn(page, fixture) {
  await page.goto(fixture.origin + '/')
  const main = page.getByRole('main')
  await main.getByLabel('用户名', { exact: true }).fill(fixture.credentials.username)
  await main.getByLabel('密码', { exact: true }).fill(fixture.credentials.password)
  await exact(main, 'button', '登录').click()
  await exact(page.getByRole('navigation', { name: 'CordisS' }), 'link', '设备与 Docker').waitFor()
}

test('device errors remain clear in the browser using a simulated NAS and Engine', { timeout: 55_000 }, async t => {
  await access(new URL('index.html', webRoot))
  const browser = await chromium.launch({ ...chromeOptions, headless: true })
  const errors = []
  try {
    const unconfigured = await createDeviceErrorFixture(t, { nas: false, docker: false, webRoot })
    const first = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
    first.setDefaultTimeout(10_000)
    first.on('pageerror', error => errors.push(error.message))
    await signIn(first, unconfigured)
    await exact(first.getByRole('navigation', { name: 'CordisS' }), 'link', '设备与 Docker').click()
    await exact(first.getByRole('main'), 'heading', '还没有连接 Docker 或 NAS').waitFor()
    await first.getByText('连接本机 Docker 可查看容器和镜像。连接 NAS 可查看设备状态。', { exact: true }).waitFor()
    await first.close()

    const noBudget = await createDeviceErrorFixture(t, { nas: false, budget: false, webRoot })
    const second = await browser.newPage({ locale: 'zh-CN', viewport: { width: 430, height: 932 } })
    second.setDefaultTimeout(10_000)
    second.on('pageerror', error => errors.push(error.message))
    await signIn(second, noBudget)
    await second.goto(noBudget.origin + '/#/app/plugins/device/containers')
    await second.getByText('Docker 磁盘空间检查尚未配置，暂时只能停止或删除受控容器。', { exact: true }).waitFor()
    assert.equal(await second.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await second.close()

    const fixture = await createDeviceErrorFixture(t, { webRoot })
    fixture.state.nasTimeout = true
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await signIn(page, fixture)
    const [nasResponse] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/v1/actions/device.status'),
      exact(page.getByRole('navigation', { name: 'CordisS' }), 'link', '设备与 Docker').click(),
    ])
    assert.equal(nasResponse.status(), 504)
    assert.deepEqual(await nasResponse.json(), { error: 'device_timeout' })
    await page.getByRole('alert').filter({ hasText: '读取设备状态超时，请检查设备连接后重试。' }).waitFor()

    fixture.state.nasTimeout = false
    fixture.state.engineTimeout = true
    const [dockerResponse] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/v1/actions/device.docker-status'),
      page.goto(fixture.origin + '/#/app/plugins/device/images'),
    ])
    assert.equal(dockerResponse.status(), 503)
    assert.deepEqual(await dockerResponse.json(), { error: 'engine_timeout' })
    await page.getByRole('alert').filter({ hasText: '读取 Docker 状态超时，请检查 Docker 连接后重试。' }).waitFor()

    fixture.state.engineTimeout = false
    await exact(page.getByRole('main'), 'button', '重试').click()
    const pullButton = exact(page.getByRole('banner'), 'button', '拉取镜像')
    await pullButton.waitFor()

    const release = Promise.withResolvers()
    const slowStatus = async route => {
      await release.promise
      await route.continue().catch(() => {})
    }
    await page.route('**/v1/actions/device.docker-status', slowStatus)
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await page.getByRole('alert').filter({ hasText: '读取设备或 Docker 状态超时，请检查连接后重试。' }).waitFor()
      await page.getByText('暂无数据', { exact: true }).waitFor()
    } finally {
      release.resolve()
      await page.unroute('**/v1/actions/device.docker-status', slowStatus)
    }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await pullButton.waitFor()
    await page.getByRole('alert').filter({ hasText: '读取设备或 Docker 状态超时，请检查连接后重试。' }).waitFor({ state: 'hidden' })

    fixture.state.freeBlocks = 0n
    await pullButton.click()
    const dialog = exact(page, 'dialog', '拉取镜像')
    await chooseSelect(exact(dialog, 'combobox', '镜像'), fixture.image)
    const [submitted] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/v1/actions/device.pull'),
      exact(dialog, 'button', '拉取镜像').click(),
    ])
    assert.equal(submitted.status(), 200)
    const { result: { taskId } } = await submitted.json()
    await page.getByRole('alert').filter({ hasText: 'Docker 磁盘空间不足，请清理空间后重试。' }).waitFor()
    const snapshot = await page.evaluate(async id => {
      const response = await fetch('/v1/plugins/tasks/status?' + new URLSearchParams({ id }))
      return response.json()
    }, taskId)
    assert.equal(snapshot.status, 'failed')
    assert.deepEqual(snapshot.error, { code: 'task_insufficient_space' })
    assert.equal(fixture.calls.some(call => call.startsWith('POST ')), false)

    await exact(page.getByRole('navigation', { name: 'CordisS' }), 'link', '任务').click()
    const row = page.getByRole('row').filter({ hasText: '拉取镜像' })
    await exact(row, 'button', '详情').click()
    await page.getByRole('dialog').getByRole('alert').filter({ hasText: '磁盘空间不足，请清理空间后重试。' }).waitFor()
    await exact(page.getByRole('dialog'), 'button', '关闭').click()

    fixture.state.freeBlocks = 1000n
    await page.goto(fixture.origin + '/#/app/plugins/device/images')
    await pullButton.click()
    await chooseSelect(exact(dialog, 'combobox', '镜像'), fixture.image)
    fixture.state.engineTimeout = true
    const [timedOut] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/v1/actions/device.pull'),
      exact(dialog, 'button', '拉取镜像').click(),
    ])
    const { result: { taskId: timedOutTask } } = await timedOut.json()
    await page.getByRole('alert').filter({ hasText: 'Docker 操作超时，请检查 Docker 连接后重试。' }).waitFor()
    const timeoutSnapshot = await page.evaluate(async id => {
      const response = await fetch('/v1/plugins/tasks/status?' + new URLSearchParams({ id }))
      return response.json()
    }, timedOutTask)
    assert.deepEqual(timeoutSnapshot.error, { code: 'task_timed_out' })
    assert.equal(fixture.calls.some(call => call.startsWith('POST ')), false)

    fixture.state.engineTimeout = false
    fixture.state.pullSpaceError = true
    await page.goto(fixture.origin + '/#/app/plugins/device/images')
    await pullButton.click()
    await chooseSelect(exact(dialog, 'combobox', '镜像'), fixture.image)
    const [failedPull] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/v1/actions/device.pull'),
      exact(dialog, 'button', '拉取镜像').click(),
    ])
    const { result: { taskId: failedPullTask } } = await failedPull.json()
    await page.getByRole('alert').filter({ hasText: 'Docker 磁盘空间不足，请清理空间后重试。' }).waitFor()
    const failedPullSnapshot = await page.evaluate(async id => {
      const response = await fetch('/v1/plugins/tasks/status?' + new URLSearchParams({ id }))
      return response.json()
    }, failedPullTask)
    assert.deepEqual(failedPullSnapshot.error, { code: 'task_insufficient_space' })
    assert.equal(fixture.calls.filter(call => call.startsWith('POST ')).length, 1)
    assert.deepEqual(errors, [])
    await page.close()
  } finally {
    await browser.close()
  }
})
