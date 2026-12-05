import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { createVaultClient } from '../plugins/private-vault/client.js'
import { browserBinary } from '../plugins/private-vault/test/chrome-harness.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const bearer = token => ({ Authorization: 'Bearer ' + token })
const random = () => randomBytes(16).toString('hex')

test('an agent moves an approved folder through the real authorization page', { timeout: 90000 }, async t => {
  const binary = await browserBinary()
  if (!binary) return t.skip('Chromium is needed for the owner authorization page')
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-agent-move-http-'))
  const username = 'owner-fixture', password = random(), spacePassword = '583126'
  let app, browser
  t.after(async () => {
    await browser?.close()
    await app?.close()
    await rm(directory, { recursive: true, force: true })
  })
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  let apiKey, writeKey, trashKey, trashKeyId, blindTrashKey, blindWriteKey
  try {
    await identity.bootstrapAdministrator({ username, password, permissions: administratorPermissions })
    const session = await identity.login({ username, password })
    apiKey = identity.createKey(session.principal,
      { name: 'fixture-agent', permissions: ['storage:access', 'storage:read'] }).token
    writeKey = identity.createKey(session.principal,
      { name: 'fixture-writer', permissions: ['storage:access', 'storage:read', 'storage:write'] }).token
    const trashCredential = identity.createKey(session.principal,
      { name: 'fixture-trash', permissions: ['storage:access', 'storage:read', 'storage:write', 'storage:delete'] })
    trashKey = trashCredential.token
    trashKeyId = trashCredential.key.id
    blindTrashKey = identity.createKey(session.principal,
      { name: 'fixture-blind-delete', permissions: ['storage:access', 'storage:delete'] }).token
    blindWriteKey = identity.createKey(session.principal,
      { name: 'fixture-blind-write', permissions: ['storage:access', 'storage:write'] }).token
  }
  finally { identity.close() }
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory: directory,
    allowLoopbackSecureContext: true, pluginStore: [], plugins: [] })
  const origin = 'http://127.0.0.1:' + app.address.port
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
  assert.equal(login.status, 200)
  const ownerId = (await login.json()).principal.id, cookie = login.headers.get('set-cookie').split(';')[0]
  const request = (path, input = {}) => fetch(origin + path, {
    ...input, headers: { Origin: origin, Cookie: cookie, ...input.headers },
  })
  const client = createVaultClient({ request: async (input, { signal }) => {
    const response = await request('/v1/plugins/private-vault/objects', { method: 'POST', signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, expectedPrincipalId: ownerId }) })
    assert.equal(response.status, 200)
    return response.json()
  } })
  const { layer } = await client.createOuter(spacePassword)
  const storage = '/v1/plugins/storage/user/' + ownerId
  async function mkdir(name, parentId = null) {
    const response = await request(storage + '/entries', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parentId }) })
    assert.equal(response.status, 201)
    return response.json()
  }
  const folder = await mkdir('待移动')
  await mkdir('空目录', folder.id)
  const payload = Buffer.from('hello')
  const uploaded = await request(storage + '/files?' + new URLSearchParams({ parentId: folder.id, name: 'file.txt' }),
    { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: payload })
  assert.equal(uploaded.status, 201)
  const agentIdentity = await fetch(origin + '/v1/plugins/identity/me', { headers: bearer(apiKey) })
  assert.equal(agentIdentity.status, 200)
  assert.equal((await agentIdentity.json()).principal.id, ownerId)
  const agentListing = await fetch(origin + storage + '/entries', { headers: bearer(apiKey) })
  assert.equal(agentListing.status, 200)
  assert.ok((await agentListing.json()).some(entry => entry.id === folder.id))
  const agentFolderResponse = await fetch(origin + storage + '/entries', { method: 'POST',
    headers: { ...bearer(writeKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'agent-created', parentId: null }) })
  assert.equal(agentFolderResponse.status, 201)
  const agentFolder = await agentFolderResponse.json()
  const agentUpload = await fetch(origin + storage + '/files?' + new URLSearchParams({ name: 'agent.txt', parentId: agentFolder.id }),
    { method: 'POST', headers: { ...bearer(writeKey), 'Content-Type': 'application/octet-stream' }, body: 'agent-file' })
  assert.equal(agentUpload.status, 201)
  const agentFile = await agentUpload.json()
  const agentRename = await fetch(origin + storage + '/entries/' + agentFile.id, { method: 'PATCH',
    headers: { ...bearer(writeKey), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'renamed.txt' }) })
  assert.equal(agentRename.status, 200)
  const agentRead = await fetch(origin + storage + '/entries/' + agentFile.id + '/content', { headers: bearer(apiKey) })
  assert.equal(await agentRead.text(), 'agent-file')
  const agentTrash = (key, id) => fetch(origin + storage + '/trash', { method: 'POST',
    headers: { ...bearer(key), 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
  assert.equal((await agentTrash(writeKey, agentFile.id)).status, 403)
  assert.equal((await agentTrash(blindTrashKey, agentFile.id)).status, 403)
  assert.equal((await agentTrash(trashKey, agentFile.id)).status, 201)
  const listedTrash = await fetch(origin + storage + '/trash', { headers: bearer(apiKey) })
  assert.ok((await listedTrash.json()).entries.some(entry => entry.id === agentFile.id))
  const purge = await fetch(origin + storage + '/trash/' + agentFile.id, { method: 'DELETE', headers: bearer(trashKey) })
  assert.equal(purge.status, 403)
  const blindRestore = await fetch(origin + storage + '/trash/' + agentFile.id + '/restore', { method: 'POST',
    headers: { ...bearer(blindWriteKey), 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(blindRestore.status, 403)
  const restore = await fetch(origin + storage + '/trash/' + agentFile.id + '/restore', { method: 'POST',
    headers: { ...bearer(writeKey), 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(restore.status, 200)
  assert.equal(await (await fetch(origin + storage + '/entries/' + agentFile.id + '/content', { headers: bearer(apiKey) })).text(), 'agent-file')
  const manager = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  try {
    const session = await manager.login({ username, password })
    manager.revokeKey(session.principal, { id: trashKeyId })
  } finally { manager.close() }
  assert.equal((await agentTrash(trashKey, agentFile.id)).status, 401)

  const base = origin + '/v1/plugins/private-vault/agent'
  async function challenge(source, ttl) {
    const response = await fetch(base + '/move-requests', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client: 'fixture-agent', folder: '/',
        source_id: source.id, parent_id: source.parentId, size: 5, ...(ttl && { ttl_seconds: ttl }) }) })
    assert.equal(response.status, 201)
    return response.json()
  }
  browser = await chromium.launch({ executablePath: binary, headless: true, args: ['--no-sandbox', '--disable-gpu'] })
  const context = await browser.newContext()
  assert.equal((await context.request.post(origin + '/v1/plugins/identity/login', {
    headers: { Origin: origin }, data: { username, password },
  })).status(), 200)
  const secretOnWire = []
  context.on('request', request => {
    const body = request.postDataBuffer()
    if (body?.includes(spacePassword)) secretOnWire.push(true)
  })
  async function approve(challenge, expectedSource) {
    const page = await context.newPage()
    await page.goto(challenge.verification_uri)
    await page.getByRole('heading', { name: '私密空间移动授权' }).waitFor()
    await page.getByText(challenge.user_code, { exact: true }).waitFor()
    await page.getByText(expectedSource, { exact: true }).waitFor()
    const pin = page.getByRole('group', { name: '目标空间密码' })
    await pin.focus()
    await page.keyboard.type(spacePassword)
    await page.getByRole('button', { name: '允许移动' }).click()
    await page.getByRole('button', { name: '撤销移动授权' }).waitFor()
    await page.close()
    const response = await fetch(challenge.token_endpoint, { method: 'POST', headers: bearer(challenge.device_code) })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.scope, 'vault:move')
    assert.equal(result.upload_endpoint, undefined)
    return result
  }
  const challengeA = await challenge(folder)
  const sourceEndpoint = base + '/requests/' + new URL(challengeA.verification_uri).pathname.split('/').at(-1) + '/source'
  assert.notEqual((await fetch(sourceEndpoint, { headers: bearer(apiKey) })).status, 200)
  const token = await approve(challengeA, '/待移动 · 5 字节')
  const deniedUpload = await fetch(base + '/files/' + random(), { method: 'PUT', headers: bearer(token.access_token), body: 'x' })
  assert.equal(deniedUpload.status, 403)
  const moved = await fetch(token.move_endpoint, { method: 'POST', headers: bearer(token.access_token) })
  assert.equal(moved.status, 201, JSON.stringify(await moved.clone().json()))
  assert.equal((await moved.json()).source_id, folder.id)
  const again = await fetch(token.move_endpoint, { method: 'POST', headers: bearer(token.access_token) })
  assert.equal(again.status, 200)
  assert.equal((await again.json()).replayed, true)
  assert.equal((await (await request(storage + '/entries')).json()).some(entry => entry.id === folder.id), false)
  assert.equal((await (await request(storage + '/trash')).json()).entries[0].id, folder.id)
  const [saved] = await layer.list()
  const entries = await layer.list(saved.id)
  assert.equal(await new Response(await layer.download(entries.find(e => e.name === 'file.txt').id)).text(), 'hello')
  assert.ok(entries.some(e => e.name === '空目录'))

  const changed = await mkdir('会变化')
  const challengeB = await challenge(changed), tokenB = await approve(challengeB, '/会变化 · 0 字节')
  const renamed = await request(storage + '/entries/' + changed.id, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parentId: null, name: '已更名' }) })
  assert.equal(renamed.status, 200)
  const rejected = await fetch(tokenB.move_endpoint, { method: 'POST', headers: bearer(tokenB.access_token) })
  assert.equal(rejected.status, 409)
  assert.equal((await rejected.json()).error, 'source_changed')
  assert.equal((await (await request(storage + '/entries')).json()).find(entry => entry.id === changed.id).name, '已更名')

  const uploadChallengeResponse = await fetch(base + '/requests', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client: 'upload-agent' }) })
  const uploadChallenge = await uploadChallengeResponse.json()
  const uploadPage = await context.newPage()
  await uploadPage.goto(uploadChallenge.verification_uri)
  const uploadPin = uploadPage.getByRole('group', { name: '目标空间密码' })
  await uploadPin.focus()
  await uploadPage.keyboard.type(spacePassword)
  await uploadPage.getByRole('button', { name: '允许上传' }).click()
  await uploadPage.getByRole('button', { name: '撤销上传授权' }).waitFor()
  await uploadPage.close()
  const uploadToken = await (await fetch(uploadChallenge.token_endpoint, {
    method: 'POST', headers: bearer(uploadChallenge.device_code),
  })).json()
  assert.equal(uploadToken.scope, 'vault:upload')
  assert.equal((await fetch(base + '/moves', { method: 'POST', headers: bearer(uploadToken.access_token) })).status, 403)

  const expiredSource = await mkdir('授权到期')
  const expires = await challenge(expiredSource, 3), expiringToken = await approve(expires, '/授权到期 · 0 字节')
  await new Promise(resolve => setTimeout(resolve, 3100))
  const expired = await fetch(expiringToken.move_endpoint, { method: 'POST', headers: bearer(expiringToken.access_token) })
  assert.equal(expired.status, 401)
  assert.match((await expired.json()).authorization_endpoint, /\/move-requests$/)
  assert.ok((await (await request(storage + '/entries')).json()).some(entry => entry.id === expiredSource.id))
  assert.deepEqual(secretOnWire, [])
})
