import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request as openRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createVaultClient } from '../plugins/private-vault/client.js'
import { browserBinary } from '../plugins/private-vault/test/chrome-harness.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const run = promisify(execFile)
const id = () => randomBytes(16).toString('hex')
const bearer = (token) => ({ Authorization: 'Bearer ' + token })

test(
  'browser-approved HTTP users upload with curl across spaces, expiry, revocation and restart',
  { timeout: 120000 },
  async (t) => {
    const binary = await browserBinary()
    if (!binary) return t.skip('Chromium is needed for the actual owner authorization page')
    const directory = await mkdtemp(join(tmpdir(), 'cordiss-agent-upload-'))
    const username = 'fixture-owner',
      accountKey = id(),
      firstKey = '582619',
      peerKey = id()
    let app, browser, origin, base
    async function start() {
      app = await startApplication({
        port: 0,
        bindHost: '127.0.0.1',
        dataDirectory: directory,
        allowLoopbackSecureContext: true,
        pluginStore: [],
        plugins: [],
      })
      origin = 'http://127.0.0.1:' + app.address.port
      base = origin + '/v1/plugins/private-vault/agent'
    }
    t.after(async () => {
      await browser?.close()
      await app?.close()
      await rm(directory, { recursive: true, force: true })
    })
    const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
    try {
      await identity.bootstrapAdministrator({
        username,
        password: accountKey,
        permissions: administratorPermissions,
      })
    } finally {
      identity.close()
    }
    await start()
    async function owner() {
      const resp = await fetch(origin + '/v1/plugins/identity/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: accountKey }),
      })
      assert.equal(resp.status, 200)
      const cookie = resp.headers.get('set-cookie').split(';')[0],
        ownerId = (await resp.json()).principal.id
      const client = createVaultClient({
        request: async (input, { signal }) => {
          const response = await fetch(origin + '/v1/plugins/private-vault/objects', {
            method: 'POST',
            signal,
            headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...input, expectedPrincipalId: ownerId }),
          })
          assert.equal(response.status, 200)
          return response.json()
        },
      })
      return { client, cookie, ownerId }
    }
    const authenticated = await owner()
    const first = (await authenticated.client.createOuter(firstKey)).layer
    const peer = (await first.createNext(peerKey)).layer
    const firstFolder = await first.mkdir('收件箱'),
      peerFolder = await peer.mkdir('收件箱')
    await first.upload(new File(['unchanged'], 'same.txt'), { parentId: firstFolder.id })
    browser = await chromium.launch({
      executablePath: binary,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    })
    const context = await browser.newContext()
    const login = await context.request.post(origin + '/v1/plugins/identity/login', {
      headers: { Origin: origin },
      data: { username, password: accountKey },
    })
    assert.equal(login.status(), 200)
    const appearance = await context.request.post(origin + '/v1/system/preferences', {
      headers: { Origin: origin },
      data: { subjectId: authenticated.ownerId, patch: { theme: 'gray' } },
    })
    assert.equal(appearance.status(), 200)
    const secretsOnWire = []
    context.on('request', (request) => {
      const body = request.postDataBuffer()
      if (body && (body.includes(firstKey) || body.includes(peerKey)))
        secretsOnWire.push('vault password appeared on wire')
    })
    async function challenge(client, ttl) {
      const response = await fetch(base + '/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client,
          folder: '/收件箱',
          name: '相册.bin',
          size: 4096,
          ...(ttl && { ttl_seconds: ttl }),
        }),
      })
      assert.equal(response.status, 201)
      return response.json()
    }
    const poll = (challenge) =>
      fetch(challenge.token_endpoint, { method: 'POST', headers: bearer(challenge.device_code) })
    async function approve(challenge, password, ttl, testWrong = false) {
      const p = await context.newPage()
      if (testWrong) await p.setViewportSize({ width: 320, height: 680 })
      const nav = await p.goto(challenge.verification_uri)
      assert.equal(nav.headers()['x-frame-options'], 'DENY')
      await p.getByText(challenge.user_code, { exact: true }).waitFor()
      const pin = p.getByRole('group', { name: '目标空间密码' })
      await pin.waitFor()
      await p.waitForFunction(() => document.documentElement.dataset.theme === 'gray')
      assert.equal(await p.getByRole('button', { name: '允许上传' }).isDisabled(), true)
      if (testWrong) {
        const validity = p.getByRole('combobox', { name: '有效期' })
        assert.match(await validity.textContent(), /30 分钟/)
        await validity.click()
        await p.getByRole('option', { name: '1 小时' }).click()
        assert.match(await validity.textContent(), /1 小时/)
        await validity.click()
        await p.getByRole('option', { name: '30 分钟' }).click()
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true)
        const keySizes = await p.locator('.vault-keypad button').evaluateAll(buttons =>
          buttons.every(button => button.getBoundingClientRect().height >= 44))
        assert.equal(keySizes, true)
        await p.locator('.vault-keypad').getByRole('button', { name: '1', exact: true }).click()
        await p.getByRole('button', { name: '使用键盘输入' }).click()
        assert.equal(await p.getByLabel('目标空间密码').inputValue(), '')
        await p.getByRole('button', { name: '使用数字键盘' }).click()
        assert.equal(await pin.locator('output').getAttribute('data-length'), '0')
        for (const digit of '654321') await p.locator('.vault-keypad').getByRole('button', { name: digit, exact: true }).click()
        await p.getByRole('button', { name: '删除一位' }).click()
        assert.equal(await pin.locator('output').getAttribute('data-length'), '5')
        await p.locator('.vault-keypad').getByRole('button', { name: '1', exact: true }).click()
        await p.getByRole('button', { name: '允许上传' }).click()
        await p.getByRole('alert').waitFor()
        assert.match(await p.getByRole('alert').textContent(), /密码未能打开/)
        assert.equal(await pin.locator('output').getAttribute('data-length'), '0')
        assert.equal((await poll(challenge)).status, 202)
      }
      if (ttl) {
        if (ttl === '2s') assert.match(await p.getByRole('combobox', { name: '有效期' }).textContent(), /90 秒/)
        await p.getByRole('combobox', { name: '有效期' }).click()
        await p.getByRole('option', { name: '自定义' }).click()
        await p.getByLabel('自定义有效期').fill(ttl)
      }
      if (/^\d{6}$/.test(password)) {
        await pin.focus()
        await p.keyboard.type(password)
        assert.equal(await pin.locator('output').getAttribute('data-length'), '6')
      } else {
        await p.getByRole('button', { name: '使用键盘输入' }).click()
        const input = p.getByLabel('目标空间密码')
        await input.fill(password)
      }
      await p.getByRole('button', { name: '允许上传' }).click()
      await p.getByRole('button', { name: '撤销上传授权' }).waitFor()
      await p.close()
      const reply = await poll(challenge)
      assert.equal(reply.status, 200)
      const result = await reply.json()
      assert.equal(result.scope, 'vault:upload')
      return result
    }
    const A = await challenge('session A')
    assert.equal((await poll(A)).status, 202)
    const grantA = await approve(A, firstKey, undefined, true)
    assert.ok(grantA.expires_in >= 1790 && grantA.expires_in <= 1800)
    const appearanceFailure = await challenge('appearance fallback')
    const fallbackPage = await context.newPage()
    await fallbackPage.route('**/v1/system/preferences', route => route.abort())
    await fallbackPage.goto(appearanceFailure.verification_uri)
    await fallbackPage.getByRole('group', { name: '目标空间密码' }).waitFor()
    await fallbackPage.getByRole('button', { name: '拒绝' }).click()
    await fallbackPage.getByText('该请求已结束。').waitFor()
    assert.equal((await poll(appearanceFailure)).status, 403)
    await fallbackPage.close()
    const name = '实际 curl 文件.bin',
      contents = randomBytes(1024 * 1024 + 41)
    const local = join(directory, 'synthetic-source')
    await writeFile(local, contents)
    const uploadId = id()
    const curlArgs = [
      '--noproxy',
      '*',
      '--silent',
      '--show-error',
      '--fail-with-body',
      '-H',
      'Authorization: Bearer ' + grantA.access_token,
      '-H',
      'X-Upload-Name: ' + encodeURIComponent(name),
      '--upload-file',
      local,
      grantA.upload_endpoint + '/' + uploadId,
    ]
    const { stdout } = await run('curl', curlArgs)
    assert.equal(JSON.parse(stdout).bytes, contents.length)
    assert.equal(JSON.parse((await run('curl', curlArgs)).stdout).replayed, true)
    const put = (grant, body, n = name, key = id()) =>
      fetch(grant.upload_endpoint + '/' + key, {
        method: 'PUT',
        headers: { ...bearer(grant.access_token), 'X-Upload-Name': encodeURIComponent(n) },
        body,
      })
    assert.equal((await put(grantA, 'different length', name, uploadId)).status, 409)
    assert.equal((await put(grantA, 'same base name')).status, 201)
    assert.equal((await put(grantA, 'x', '../wrong')).status, 400)
    const objectsWithUpload = await fetch(origin + '/v1/plugins/private-vault/objects', {
      method: 'POST',
      headers: { ...bearer(grantA.access_token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'get', id: 'root' }),
    })
    assert.ok([401, 403].includes(objectsWithUpload.status))
    const visible = await first.list(firstFolder.id),
      file = visible.find((e) => e.name === name)
    assert.ok(file)
    assert.ok(visible.some((e) => e.name === '实际 curl 文件 (2).bin'))
    assert.deepEqual(Buffer.from(await new Response(await first.download(file.id)).arrayBuffer()), contents)
    assert.deepEqual(await peer.list(peerFolder.id), [])
    await first.remove(file.id)
    assert.equal(JSON.parse((await run('curl', curlArgs)).stdout).replayed, true)
    assert.ok(!(await first.list(firstFolder.id)).some((e) => e.id === file.id))
    const B = await challenge('independent session B', 90)
    const grantB = await approve(B, peerKey, '2s')
    const large = randomBytes(1024 * 1024 + 31)
    const response = Promise.withResolvers()
    const transfer = openRequest(
      grantB.upload_endpoint + '/' + id(),
      {
        method: 'PUT',
        headers: {
          ...bearer(grantB.access_token),
          'Content-Length': large.length,
          'X-Upload-Name': encodeURIComponent(name),
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => response.resolve(res.statusCode))
      },
    )
    transfer.on('error', response.reject)
    transfer.write(large.subarray(0, 1024 * 1024))
    await wait(Math.max(0, grantB.expires_at - Date.now()) + 200)
    const denied = await put(grantB, 'too late')
    assert.equal(denied.status, 401)
    assert.equal((await denied.json()).authorization_endpoint, base + '/requests')
    transfer.end(large.subarray(1024 * 1024))
    assert.equal(await response.promise, 201)
    const [privateFile] = await peer.list(peerFolder.id)
    assert.equal(privateFile.name, name)
    assert.deepEqual(Buffer.from(await new Response(await peer.download(privateFile.id)).arrayBuffer()), large)
    const sameId = privateFile.id
    const badGrant = await challenge('cancel me')
    const control = badGrant.verification_uri.replace(
      '/app/plugins/private-vault/authorize/',
      '/v1/plugins/private-vault/agent/requests/',
    )
    const missingSession = await fetch(control)
    assert.ok([401, 403].includes(missingSession.status))
    const fakeBinding = {
      mailbox: 'a'.repeat(64),
      proof: randomBytes(32).toString('base64url'),
      writer: randomBytes(32).toString('base64url'),
      binding: randomBytes(64).toString('base64url'),
    }
    const decision = {
      decision: 'allow',
      expected_owner: authenticated.ownerId,
      duration_seconds: 60,
      binding: fakeBinding,
    }
    const forgedOrigin = await context.request.post(control + '/decision', {
      headers: { Origin: 'https://foreign.invalid' },
      data: decision,
    })
    assert.equal(forgedOrigin.status(), 403)
    const forgedBinding = await context.request.post(control + '/decision', {
      headers: { Origin: origin },
      data: decision,
    })
    assert.equal(forgedBinding.status(), 400)
    assert.equal((await poll(badGrant)).status, 202)
    const denyPage = await context.newPage()
    await denyPage.goto(badGrant.verification_uri)
    await denyPage.getByRole('button', { name: '拒绝' }).click()
    await denyPage.getByText('该请求已结束。').waitFor()
    await denyPage.close()
    assert.equal((await poll(badGrant)).status, 403)
    const page = await context.newPage()
    await page.goto(A.verification_uri)
    await page.getByRole('button', { name: '撤销上传授权' }).click()
    await page.getByText('该请求已结束。').waitFor()
    await page.close()
    assert.equal((await put(grantA, 'revoked')).status, 401)
    const C = await challenge('queue before restart')
    const grantC = await approve(C, peerKey, '5m')
    const concurrent = await Promise.all([
      put(grantC, 'restart fixture bytes', '未打开过的文件.txt'),
      put(grantC, 'second concurrent file', '并发文件.txt'),
    ])
    assert.deepEqual(
      concurrent.map((r) => r.status),
      [201, 201],
    )
    const cancelledTransfer = Promise.withResolvers()
    const interrupted = openRequest(
      grantC.upload_endpoint + '/' + id(),
      {
        method: 'PUT',
        headers: {
          ...bearer(grantC.access_token),
          'Content-Length': large.length,
          'X-Upload-Name': 'cancelled.bin',
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => cancelledTransfer.resolve(res.statusCode))
      },
    )
    interrupted.on('error', cancelledTransfer.reject)
    interrupted.write(large.subarray(0, 1024 * 1024))
    const staging = join(directory, 'storage', 'staging')
    for (let i = 0; i < 100 && !(await readdir(staging)).length; i++) await wait(30)
    assert.ok((await readdir(staging)).length, 'a ciphertext block is staged before manual revocation')
    await fetch(base + '/revoke', { method: 'POST', headers: bearer(grantC.access_token) })
    interrupted.end(large.subarray(1024 * 1024))
    assert.notEqual(await cancelledTransfer.promise, 201)
    const abandoned = await challenge('withdrawn')
    assert.equal(
      (await fetch(base + '/revoke', { method: 'POST', headers: bearer(abandoned.device_code) })).status,
      200,
    )
    assert.equal((await poll(abandoned)).status, 410)
    for (const subdir of ['blobs', 'staging']) {
      const dir = join(directory, 'storage', subdir)
      for (const entry of await readdir(dir)) {
        const encrypted = await readFile(join(dir, entry))
        for (const plain of [
          contents.subarray(0, 64),
          large.subarray(0, 64),
          Buffer.from('restart fixture bytes'),
          Buffer.from(name),
          Buffer.from(peerKey),
        ])
          assert.equal(encrypted.includes(plain), false, 'vault storage persists ciphertext')
      }
    }
    await context.close()
    assert.deepEqual(secretsOnWire, [])
    first.lock()
    await app.close()
    app = undefined
    await start()
    const restarted = await owner(),
      reopened = await restarted.client.unlockSpace(peerKey)
    const arrived = await reopened.list(peerFolder.id)
    const after = arrived.find((f) => f.id === sameId)
    const queued = arrived.find((f) => f.name === '未打开过的文件.txt')
    const parallel = arrived.find((f) => f.name === '并发文件.txt')
    assert.equal(arrived.length, 3)
    assert.equal(await new Response(await reopened.download(parallel.id)).text(), 'second concurrent file')
    assert.equal(await new Response(await reopened.download(queued.id)).text(), 'restart fixture bytes')
    const stale = await put({ ...grantC, upload_endpoint: base + '/files' }, 'restart requires fresh consent')
    assert.equal(stale.status, 401)
    assert.equal(after.id, sameId)
    assert.deepEqual(Buffer.from(await new Response(await reopened.download(after.id)).arrayBuffer()), large)
    await reopened.remove(after.id)
    await reopened.remove(queued.id)
    await reopened.remove(parallel.id)
    assert.deepEqual(await reopened.list(peerFolder.id), [])
    reopened.lock()
  },
)
