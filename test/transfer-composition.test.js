import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('application wires the trusted SQLite publication guard to storage routes', { timeout: 20000 }, async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'cordiss-transfer-composition-'))
  let app
  t.after(async () => {
    try { await app?.close() } finally { await rm(dataDirectory, { recursive: true, force: true }) }
  })
  const username = 'transfer-composition'
  const password = 'independent transfer composition password'
  const extraPermission = 'example:transfer-composition'
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let account, key
  try {
    account = await identity.bootstrapAdministrator({ username, password,
      permissions: [...administratorPermissions, extraPermission] })
    const session = await identity.login({ username, password })
    key = identity.createKey(session.principal, { name: 'preserved test key',
      permissions: ['storage:access', 'storage:read', 'storage:delete', extraPermission] })
  } finally { identity.close() }

  app = await startApplication({ port: 0, dataDirectory, pluginStore: [] })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';', 1)[0]
  await login.arrayBuffer()
  const base = origin + '/v1/plugins/storage/user/' + account.id
  const upload = await fetch(base + '/files?name=composition.txt', {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('isolated host composition'),
  })
  assert.equal(upload.status, 201)
  const entry = await upload.json()
  const endpoint = base + '/entries/' + entry.id
  const keyPrepare = await fetch(endpoint + '/transfer-snapshot', {
    method: 'POST', headers: { Origin: origin, Authorization: 'Bearer ' + key.token,
      'Content-Type': 'application/json' }, body: JSON.stringify({ requiredPermissions: [extraPermission] }),
  })
  assert.equal(keyPrepare.status, 403)
  const post = (suffix, body) => fetch(endpoint + suffix, {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const prepared = await post('/transfer-snapshot', { requiredPermissions: [extraPermission] })
  assert.equal(prepared.status, 201)
  const { snapshot } = await prepared.json()
  const committed = await post('/transfer-trash', { snapshot })
  assert.equal(committed.status, 201)
  const receipt = await committed.json()
  assert.equal(receipt.id, entry.id)
  const replay = await post('/transfer-trash', { snapshot })
  assert.deepEqual(await replay.json(), receipt)
  const keyStillWorks = await fetch(base + '/entries', { headers: { Authorization: 'Bearer ' + key.token } })
  assert.equal(keyStillWorks.status, 200)
})
