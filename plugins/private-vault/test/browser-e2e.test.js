import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { createVaultClient } from '../client.js'
import { startVaultDemo } from '../demo/server.js'
import { browserBinary, launchChrome, until } from './chrome-harness.js'

const endpoint = '/v1/plugins/private-vault/objects'

test('browser setup, locale changes, hidden entry, isolation, download and recovery through the Cordis demo', { timeout: 90_000 }, async t => {
  const binary = await browserBinary()
  if (!binary) return t.skip('A Chromium-family browser is required; set VAULT_TEST_CHROME to its binary')

  const callbacks = []
  const cleanup = callback => callbacks.push(callback)
  t.after(async () => {
    const errors = []
    for (const callback of callbacks.reverse()) {
      try { await callback() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Browser demo cleanup failed')
  })
  const temp = await mkdtemp(join(tmpdir(), 'cordiss-vault-browser-'))
  cleanup(() => rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }))
  const profile = join(temp, 'profile')
  const fixtures = join(temp, 'fixtures')
  const downloads = join(temp, 'downloads')
  await Promise.all([mkdir(profile), mkdir(fixtures), mkdir(downloads)])

  const demo = await startVaultDemo()
  cleanup(demo.close)
  const api = new URL(endpoint, demo.url)
  const wrongOrigin = await fetch(api, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://other.invalid' },
    body: JSON.stringify({ op: 'get', id: 'root' }),
  })
  assert.equal(wrongOrigin.status, 403)
  assert.equal(wrongOrigin.headers.get('cache-control'), 'no-store')
  await wrongOrigin.body.cancel()

  const chrome = await launchChrome(binary, profile, cleanup)
  const requestBodies = []
  chrome.on('Network.requestWillBeSent', ({ request }) => {
    if (request.url === api.href && request.postData) requestBodies.push(request.postData)
  })
  await chrome.send('Network.enable', { maxPostDataSize: 128_000 })
  await chrome.send('Page.enable')
  // Exercise the verified Blob fallback in headless mode; it has no desktop save dialog.
  await chrome.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined })",
  })
  await chrome.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  const browserUrl = new URL(demo.url)
  browserUrl.searchParams.set('test-locale', '1')
  await chrome.send('Page.navigate', { url: browserUrl.href })

  const browserText = () => chrome.evaluate(() => document.body.innerText)
  const waitText = label => until(async () => (await browserText()).includes(label), `visible ${label}`)
  const waitGone = label => until(async () => !(await browserText()).includes(label), `removal of ${label}`)

  async function click(label) {
    await until(() => chrome.evaluate(wanted => {
      const button = [...document.querySelectorAll('button')].find(element =>
        (element.getAttribute('aria-label') || element.textContent.trim()) === wanted &&
        !element.disabled && element.getClientRects().length > 0)
      if (!button) return false
      button.click()
      return true
    }, label), `button ${label}`)
  }

  async function fillPasswords(...passwords) {
    const mode = await until(() => chrome.evaluate(() => document.querySelector('.vault-keypad') ? 'numeric'
      : document.querySelector('input[type=password]') ? 'keyboard' : false), 'credential input mode')
    if (mode === 'numeric') await click('使用键盘输入')
    await until(() => chrome.evaluate(values => {
      const inputs = [...document.querySelectorAll('input[type=password]')].filter(input => input.getClientRects().length > 0)
      if (inputs.length < values.length || inputs.some(input => input.disabled)) return false
      const assign = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      values.forEach((value, index) => {
        const input = inputs[index]
        assign.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      return true
    }, passwords), 'credential fields')
  }

  async function enterPin(pin) {
    for (const digit of pin) await click(digit)
  }

  async function fileMenu(name) {
    await until(() => chrome.evaluate(wanted => {
      const file = [...document.querySelectorAll('.storage-file-name')].find(button =>
        button.getAttribute('aria-label') === wanted && !button.disabled)
      if (!file) return false
      file.focus()
      file.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }))
      return true
    }, name), 'file context menu')
  }

  async function fillRecovery(code, password) {
    await until(() => chrome.evaluate(values => {
      const inputs = [...document.querySelectorAll('input')].filter(input => !input.disabled && input.getClientRects().length > 0)
      const assign = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      const fields = Object.entries(values).map(([label, value]) => [inputs.find(input =>
        input.getAttribute('aria-label') === label || [...input.labels].some(item => item.textContent.trim() === label)), value])
      if (fields.some(([input]) => !input)) return false
      for (const [input, value] of fields) {
        assign.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      return true
    }, { 恢复码: code, 新密码: password, 确认新密码: password }), 'recovery fields')
  }

  async function readRecovery() {
    return until(() => chrome.evaluate(() => document.querySelector('code')?.textContent.trim()), 'recovery material')
  }

  async function chooseFile(name, bytes) {
    const file = join(fixtures, name)
    await writeFile(file, bytes)
    const input = await until(async () => {
      const { root } = await chrome.send('DOM.getDocument')
      const { nodeId } = await chrome.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' })
      return nodeId
    }, 'file input')
    await chrome.send('DOM.setFileInputFiles', { nodeId: input, files: [file] })
  }

  async function upload(name, bytes) {
    await chooseFile(name, bytes)
    await waitText(name)
  }

  async function titlePoint(focus = false) {
    return until(() => chrome.evaluate(shouldFocus => {
      const title = document.querySelector('.vault-lock-button:enabled')
      if (!title) return
      if (shouldFocus) title.focus()
      const { x, y, width, height } = title.getBoundingClientRect()
      return { x: x + width / 2, y: y + height / 2 }
    }, focus), 'focusable lock action')
  }

  async function mouse(type, point) {
    const button = type === 'mouseMoved' ? 'none' : 'left'
    await chrome.send('Input.dispatchMouseEvent', { type, ...point, button, buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  }

  async function enterPinWithPointer(pin) {
    for (const digit of pin) {
      const point = await until(() => chrome.evaluate(value => {
        const button = [...document.querySelectorAll('.vault-keypad button')].find(item => item.textContent.trim() === value && !item.disabled)
        if (!button) return null
        const { x, y, width, height } = button.getBoundingClientRect()
        return { x: x + width / 2, y: y + height / 2 }
      }, digit), 'enabled PIN digit')
      await mouse('mousePressed', point)
      await mouse('mouseReleased', point)
    }
  }

  async function pressEnter() {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    await chrome.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  }

  async function shiftF10() {
    await titlePoint(true)
    const keys = { key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 }
    await chrome.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...keys })
    await chrome.send('Input.dispatchKeyEvent', { type: 'keyUp', ...keys })
  }

  const viewportWidth = () => chrome.evaluate(() => window.innerWidth)
  async function waitForViewport(width) {
    await until(async () => await viewportWidth() === width, `viewport width ${width}`)
  }

  const outerPassword = String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, '0')
  const innerPassword = randomBytes(21).toString('base64url')
  await until(() => chrome.evaluate(() => document.querySelector('.vault-keypad') !== null), 'default setup PIN')
  assert.equal(await chrome.evaluate(() => document.querySelector('.vault-form h2')?.textContent), '设置新的私密空间密码')
  assert.equal(await chrome.evaluate(() => document.querySelector('.vault-pin-display')?.getAttribute('aria-label')), '设置密码')
  assert.equal(await chrome.evaluate(() => document.querySelector('.vault-setup-heading p')?.textContent), '输入 6 位数字，再输入一次确认。')
  const desktopWidth = await viewportWidth()
  await chrome.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 680, deviceScaleFactor: 1, mobile: true })
  await waitForViewport(320)
  await until(() => chrome.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
    [...document.querySelectorAll('.vault-keypad button')].every(button => button.getBoundingClientRect().height >= 44)),
    'mobile keypad sizing')
  await chrome.send('Emulation.clearDeviceMetricsOverride')
  await waitForViewport(desktopWidth)
  await enterPin(outerPassword)
  await until(() => chrome.evaluate(() =>
    document.querySelector('.vault-pin-display')?.getAttribute('aria-label') === '再次输入密码'), 'PIN confirmation')
  await enterPin(outerPassword)
  assert.equal(await chrome.evaluate(() => !document.querySelector('.vault-page h1, .vault-lock-button') &&
    !document.querySelector('.vault-form').getAttribute('aria-hidden')), true, 'The setup form stays accessible without an inner shortcut')
  assert.ok(await chrome.evaluate(() => globalThis.isSecureContext && Boolean(globalThis.crypto.subtle)))
  await click('创建空间')
  const outerRecovery = await readRecovery()
  await click('已保存')
  await waitGone(outerRecovery)
  const toolbarGeometry = () => chrome.evaluate(() => {
    const buttons = [...document.querySelectorAll('.vault-toolbar .storage-tool-group button')]
    if (buttons.length !== 4) return null
    const boxes = buttons.map(button => {
      const { width, height } = button.getBoundingClientRect()
      return { width, height }
    })
    const lock = document.querySelector('.vault-toolbar .vault-lock-button')
    return { boxes, lockIcon: Boolean(lock?.querySelector('svg[aria-hidden="true"]')),
      lockLabel: lock?.getAttribute('aria-label'), lockText: lock?.textContent.trim(),
      fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth }
  })
  const assertToolbar = (geometry, minimum) => {
    assert.ok(geometry.fits, 'Toolbar fits within the viewport')
    assert.equal(geometry.lockLabel, '锁定')
    assert.equal(geometry.lockText, '', 'The lock action shows only its icon')
    assert.equal(geometry.lockIcon, true, 'The lock action includes an accessible decorative icon')
    for (const { width, height } of geometry.boxes) {
      assert.ok(Math.abs(width - height) < 0.5, 'Each icon action is square')
      assert.ok(width >= minimum && height >= minimum, 'Each icon action has the expected target size')
    }
  }
  assertToolbar(await until(toolbarGeometry, 'vault toolbar'), 36)
  assert.equal(await chrome.evaluate(() => document.querySelectorAll('.vault-toolbar > button').length), 0,
    'The toolbar does not expose a separate control for the hidden gesture')
  await chrome.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 680, deviceScaleFactor: 1, mobile: true })
  await waitForViewport(320)
  assertToolbar(await until(toolbarGeometry, 'mobile vault toolbar'), 44)
  await chrome.send('Emulation.clearDeviceMetricsOverride')
  await waitForViewport(desktopWidth)
  const normalLock = await titlePoint()
  await mouse('mousePressed', normalLock)
  await mouse('mouseReleased', normalLock)
  await until(() => chrome.evaluate(() => [...document.querySelectorAll('button')].some(button =>
    button.textContent.trim() === '解锁')), 'normal click locks the vault')
  assert.equal(await chrome.evaluate(() => document.querySelector('.vault-form h2')), null, 'Unlock does not display the setup heading')
  await pause(200) // Let the unlock panel finish entering before real pointer coordinates are sampled.
  await enterPinWithPointer(outerPassword === '000000' ? '111111' : '000000')
  await until(() => chrome.evaluate(() => document.activeElement === document.querySelector('.vault-pin-display')),
    'keyboard focus after pointer PIN entry')
  await until(() => chrome.evaluate(() => document.querySelector('.vault-pin-display output')?.dataset.length === '6'),
    'completed PIN after pointer entry')
  await pressEnter()
  await until(() => chrome.evaluate(() => document.querySelector(
    '.workspace-notification[data-placement="bottom-end"][role="alert"]')?.textContent.includes('无法解锁') &&
    !document.querySelector('.vault-form [role="alert"]')), 'shared wrong-PIN notification')
  await enterPin(outerPassword)
  await until(() => chrome.evaluate(() => document.querySelector('.vault-pin-display output')?.dataset.length === '6'),
    'completed PIN after retry')
  await pressEnter()

  const outerBytes = Buffer.from(`outer-fixture-${randomBytes(12).toString('hex')}`)
  // The private filename is also a real UI catalog key, so accidental translation is observable.
  const outerName = 'vault.title'
  await upload(outerName, outerBytes)
  await chrome.evaluate(() => {
    window.__vaultTestPage = document.querySelector('.vault-page')
    window.dispatchEvent(new CustomEvent('vault-demo-locale', { detail: 'en' }))
  })
  await until(() => chrome.evaluate(() => document.documentElement.lang === 'en' &&
    document.querySelector('.vault-lock-button')?.getAttribute('aria-label') === 'Lock'), 'English lock action')
  assert.equal(await chrome.evaluate(name => document.querySelector('.vault-page') === window.__vaultTestPage &&
    document.querySelector('.storage-file-name span')?.textContent === name &&
    !document.querySelector('input[type=password]'), outerName), true)
  assert.equal(await chrome.evaluate(() => document.querySelector('.vault-lock-button')?.textContent.trim()), '',
    'The lock action is icon-only and retains its accessible label')
  await click('List view')
  await until(() => chrome.evaluate(() => Boolean(document.querySelector('.vault-file-canvas table'))), 'shared file list')
  await click('Icon view')
  await until(() => chrome.evaluate(() => Boolean(document.querySelector('.vault-file-canvas .storage-file-grid'))), 'shared file grid')
  const privateQuery = 'browser-only-' + randomBytes(10).toString('hex')
  async function searchVault(value) {
    if (!await chrome.evaluate(() => Boolean(document.querySelector('.vault-search input')))) {
      await click('Search current folder')
    }
    await until(() => chrome.evaluate(query => {
      const input = document.querySelector('.vault-search input')
      if (!input) return false
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }, value), 'vault search field')
  }
  await searchVault(privateQuery)
  await waitText('No matching files')
  await waitGone(outerName)
  assert.equal(await chrome.evaluate(term => !location.href.includes(term) &&
    !JSON.stringify({ ...localStorage, ...sessionStorage }).includes(term), privateQuery), true)
  assert.ok(requestBodies.every(body => !body.includes(privateQuery)))
  await chrome.evaluate(() => document.querySelector('.vault-search input')
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await until(() => chrome.evaluate(() => !document.querySelector('.vault-search input')), 'closed vault search')
  await click('Search current folder')
  await click('Clear search')
  await waitText(outerName)
  await searchVault('VAULT')
  await chrome.evaluate(() => document.querySelector('.vault-search input')
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await waitText(outerName)
  await fileMenu(outerName)
  await click('File information')
  await waitText('File information')
  await click('Close')
  await fileMenu(outerName)
  await click('Download')
  const downloaded = await until(async () => {
    try { return await readFile(join(downloads, outerName)) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }, 'the outer file download')
  assert.deepEqual(downloaded, outerBytes)

  // Cancel a blocked native save through the actual vault controls.
  await chrome.evaluate(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => ({
      async createWritable() { return new WritableStream({
        write() { window.__vaultWriteStarted = true; return new Promise(resolve => { window.__releaseVaultWrite = resolve }) },
        abort() { window.__vaultWriteAborted = true },
        close() { window.__vaultWriteClosed = true },
      }) },
    }) })
  })
  await fileMenu(outerName)
  await click('Download')
  await until(() => chrome.evaluate(() => window.__vaultWriteStarted), 'native save to start')
  await click('Cancel')
  await chrome.evaluate(() => window.__releaseVaultWrite())
  await until(() => chrome.evaluate(() => window.__vaultWriteAborted), 'cancelled native save to abort')
  assert.equal(await chrome.evaluate(() => Boolean(window.__vaultWriteClosed)), false)
  await chrome.evaluate(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined })
    delete window.__vaultWriteStarted
    delete window.__releaseVaultWrite
    delete window.__vaultWriteAborted
    delete window.__vaultWriteClosed
  })
  await chrome.evaluate(() => window.dispatchEvent(new CustomEvent('vault-demo-locale', { detail: 'zh-CN' })))
  await until(() => chrome.evaluate(name => document.documentElement.lang === 'zh-CN' &&
    document.querySelector('.vault-lock-button')?.getAttribute('aria-label') === '锁定' &&
    document.querySelector('.vault-page') === window.__vaultTestPage &&
    document.querySelector('.storage-file-name span')?.textContent === name, outerName), 'Chinese vault title and unchanged filename')
  await chrome.evaluate(() => { delete window.__vaultTestPage })

  // A dragged press is cancelled before it can reveal or lock anything.
  const requestsBeforeAccidentalGestures = requestBodies.length
  assert.equal(await chrome.evaluate(() => document.querySelector('input[type=password]') === null), true)
  assert.ok(!(await browserText()).includes('下一层'))
  const title = await titlePoint()
  await mouse('mousePressed', title)
  await mouse('mouseMoved', { x: title.x + 40, y: title.y + 20 })
  await pause(800)
  await mouse('mouseReleased', { x: title.x + 40, y: title.y + 20 })
  const knownOuterIds = new Set(requestBodies.slice(0, requestsBeforeAccidentalGestures)
    .map(body => JSON.parse(body)).filter(input => input.op === 'get').map(input => input.id))
  for (const body of requestBodies.slice(requestsBeforeAccidentalGestures)) {
    const input = JSON.parse(body)
    assert.equal(input.op, 'get')
    assert.ok(knownOuterIds.has(input.id), 'A cancelled drag can refresh only known outer data')
  }
  assert.equal(await chrome.evaluate(() => document.querySelector('input[type=password]') === null), true)

  // Desktop hold reaches the inner setup without invoking the ordinary lock.
  const desktopHold = await titlePoint()
  await mouse('mousePressed', desktopHold)
  await pause(800)
  await mouse('mouseReleased', desktopHold)
  await waitText('设置新的私密空间密码')
  await click('返回')
  await waitText(outerName)

  await chrome.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await waitForViewport(390)
  assert.ok(await chrome.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
    document.querySelector('.vault-toolbar .storage-tool-group button').getBoundingClientRect().height >= 44 &&
    document.querySelector('.vault-lock-button').getBoundingClientRect().height >= 44))
  const mobileTitle = await titlePoint()
  await chrome.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [mobileTitle] })
  await pause(800)
  await chrome.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await fillPasswords(innerPassword, innerPassword)
  await click('创建空间')
  const innerRecovery = await readRecovery()
  assert.ok(innerRecovery !== outerRecovery, 'Recovery material is independent for each layer')
  await click('已保存')
  await waitGone(innerRecovery)
  await waitGone(outerName)
  const innerBytes = Buffer.from(`inner-fixture-${randomBytes(12).toString('hex')}`)
  await upload('inner-synthetic.txt', innerBytes)
  await click('返回')
  await waitText(outerName)
  await waitGone('inner-synthetic.txt')
  assert.equal(await chrome.evaluate(() => document.querySelector('.vault-search input')?.value ?? ''), '')

  await chrome.send('Emulation.clearDeviceMetricsOverride')
  await waitForViewport(desktopWidth)
  await shiftF10()
  await fillPasswords(outerPassword)
  await click('解锁')
  await waitText('无法解锁')
  await click('返回')
  await waitGone('无法解锁')

  await click('锁定')
  await waitGone(outerName)
  assert.equal(await chrome.evaluate(() => Boolean(document.querySelector('.vault-search input'))), false)
  await click('恢复访问')
  const newOuterPassword = randomBytes(21).toString('base64url')
  await fillRecovery(outerRecovery, newOuterPassword)
  await click('恢复访问')
  await waitText(outerName)

  const remote = createVaultClient({
    async request(input, { signal }) {
      const response = await fetch(api, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: api.origin },
        body: JSON.stringify(input), signal,
      })
      assert.equal(response.status, 200)
      return response.json()
    },
  })
  const thirdPassword = randomBytes(21).toString('base64url')
  await shiftF10()
  await click('创建空间')
  await fillPasswords(thirdPassword, thirdPassword)
  await click('创建空间')
  const thirdRecovery = await readRecovery()
  await click('已保存')
  await waitGone(thirdRecovery)
  await upload('third-space-only.txt', Buffer.from('third space fixture'))
  const direct = await remote.unlockSpace(thirdPassword)
  assert.deepEqual((await direct.list()).map(entry => entry.name), ['third-space-only.txt'])
  direct.lock()
  await click('返回')
  await waitText(outerName)
  await waitGone('third-space-only.txt')
  const refreshedName = 'remote-synthetic.txt'
  const reconciliationName = 'reconciled-synthetic.txt'
  const conflictWinnerName = 'winner-synthetic.txt'
  const conflictLoserName = 'loser-synthetic.txt'
  async function uploadRemotely(name) {
    const remoteLayer = await remote.unlockOuter(newOuterPassword)
    try {
      await remoteLayer.upload(new File(['external synthetic writer'], name))
    } finally {
      remoteLayer.lock()
    }
  }
  await uploadRemotely(refreshedName)
  assert.ok(!(await browserText()).includes(refreshedName))

  await chrome.evaluate(() => {
    const fetchOriginal = window.fetch
    window.fetch = async () => {
      window.fetch = fetchOriginal
      window.__vaultTestFailedRefresh = true
      throw new TypeError('Synthetic network failure')
    }
    window.dispatchEvent(new Event('focus'))
  })
  await until(() => chrome.evaluate(() => window.__vaultTestFailedRefresh), 'failed silent refresh')
  assert.ok((await browserText()).includes(outerName))
  assert.equal(await chrome.evaluate(() => document.querySelector('[role=alert]') !== null), false)

  const requestsBeforeRefresh = requestBodies.length
  await chrome.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  await waitText(refreshedName)
  const refreshInputs = requestBodies.slice(requestsBeforeRefresh).map(body => JSON.parse(body))
  assert.deepEqual(refreshInputs.map(input => input.op), ['get', 'get'])
  assert.equal(new Set(refreshInputs.map(input => input.id)).size, 2, 'one index and one same-space upload mailbox check')

  await chrome.evaluate(() => {
    const fetchOriginal = window.fetch
    window.fetch = async (path, options) => {
      const op = options?.body && JSON.parse(options.body).op
      if (window.__vaultTestLostCommitResponse && op === 'get') {
        window.fetch = fetchOriginal
        window.__vaultTestFailedCommitConfirmation = true
        throw new TypeError('Synthetic failed commit confirmation')
      }
      const response = await fetchOriginal(path, options)
      if (op === 'commit') {
        const result = await response.json()
        window.__vaultTestLostCommitResponse = response.ok && typeof result.version === 'string'
        throw new TypeError('Synthetic lost commit response')
      }
      return response
    }
  })
  await upload(reconciliationName, Buffer.from('synthetic commit with no response'))
  assert.equal(await chrome.evaluate(() => window.__vaultTestLostCommitResponse), true)
  assert.equal(await chrome.evaluate(() => window.__vaultTestFailedCommitConfirmation), true)

  await chrome.evaluate(() => {
    const fetchOriginal = window.fetch
    window.fetch = async (path, options) => {
      if (options?.body && JSON.parse(options.body).op === 'commit') {
        window.fetch = fetchOriginal
        await new Promise(resolve => { window.__vaultTestResumeCommit = resolve })
      }
      return fetchOriginal(path, options)
    }
  })
  await chooseFile(conflictLoserName, Buffer.from('synthetic conflicting upload'))
  await until(() => chrome.evaluate(() => typeof window.__vaultTestResumeCommit === 'function'), 'the pending browser commit')
  try {
    await uploadRemotely(conflictWinnerName)
  } finally {
    await chrome.evaluate(() => window.__vaultTestResumeCommit())
  }
  await waitText(conflictWinnerName)
  assert.ok(!(await browserText()).includes(conflictLoserName))

  await shiftF10()
  await fillPasswords(innerPassword)
  await click('解锁')
  await waitText('inner-synthetic.txt')
  await waitGone(outerName)

  await click('返回')
  await waitText(outerName)
  await shiftF10()
  await click('恢复访问')
  const newInnerPassword = randomBytes(21).toString('base64url')
  await fillRecovery(innerRecovery, newInnerPassword)
  await click('恢复访问')
  await waitText('inner-synthetic.txt')
  await fileMenu('inner-synthetic.txt')
  await click('删除')
  await waitText('确认删除')
  await click('取消')
  await waitGone('确认删除')
  await waitText('inner-synthetic.txt')
  await click('删除')
  await waitText('确认删除')
  await click('确认删除')
  await waitGone('inner-synthetic.txt')
  await click('返回')
  await waitText(outerName)

  // Filenames, plaintext and credentials are absent from observed transport payloads.
  assert.ok(requestBodies.length > 10)
  assert.ok(requestBodies.every(body => typeof JSON.parse(body).op === 'string'))
  for (const secret of [outerPassword, innerPassword, thirdPassword, newOuterPassword, newInnerPassword, outerRecovery, innerRecovery, thirdRecovery,
    outerName, 'inner-synthetic.txt', refreshedName, reconciliationName, conflictWinnerName, conflictLoserName,
    outerBytes.toString(), innerBytes.toString()]) {
    assert.ok(requestBodies.every(body => !body.includes(secret)), 'Only ciphertext or opaque control data traverses the wire')
  }

  await chrome.send('Page.reload', { ignoreCache: true })
  await waitText('解锁')
  await waitGone(outerName)
  await fillPasswords(newOuterPassword)
  await click('解锁')
  await waitText(outerName)
  const idleControl = () => chrome.evaluate(() => document.querySelector('[role="combobox"][aria-label="闲置自动锁定"]')?.getAttribute('data-value') ??
    document.querySelector('select[aria-label="闲置自动锁定"]')?.value)
  assert.equal(await idleControl(), '0')
  await chrome.evaluate(() => {
    // Model a throttled background tab returning from sleep, without a five-minute real wait.
    const realNow = Date.now.bind(Date)
    const realTimeout = window.setTimeout.bind(window)
    window.cordissIdleTimeOffset = 0
    window.cordissIdleTimerStarted = false
    Date.now = () => realNow() + window.cordissIdleTimeOffset
    window.setTimeout = (callback, delay, ...args) => {
      if (delay >= 299_900 && delay <= 300_000) window.cordissIdleTimerStarted = true
      return realTimeout(callback, delay, ...args)
    }
  })
  await click('闲置自动锁定')
  await until(() => chrome.evaluate(() => {
    const option = [...document.querySelectorAll('[role="option"]')].find(item => item.textContent.includes('闲置 5 分钟锁定'))
    if (!option) return false
    option.click(); return true
  }), 'idle lock option')
  await until(() => chrome.evaluate(() => window.cordissIdleTimerStarted), 'five-minute vault idle timer')
  await chrome.evaluate(() => {
    window.cordissIdleTimeOffset = 300_001
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await waitText('私密空间已因闲置自动锁定。')
  await waitGone(outerName)
  await chrome.send('Page.reload', { ignoreCache: true })
  await waitText('解锁')
  await fillPasswords(newOuterPassword)
  await click('解锁')
  await waitText(outerName)
  assert.equal(await idleControl(), '5')
})
