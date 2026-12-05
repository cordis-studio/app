import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { openPluginState } from '../src/plugin-state.js'
import { createUserPreferences } from '../src/user-preferences.js'

test('appearance follows the authenticated user, survives restart, and rejects cross-account writes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-appearance-'))
  let app
  t.after(async () => { await app?.close(); await rm(directory, { recursive: true, force: true }) })
  const password = 'fixture password for account settings'
  const store = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  let first, second, apiKey
  try {
    first = await store.bootstrapAdministrator({ username: 'first', password, permissions: administratorPermissions })
    const { principal } = await store.login({ username: 'first', password })
    second = await store.createSubject(principal, { username: 'second', kind: 'user', password })
    apiKey = store.createKey(principal, { name: 'fixture', permissions: ['device:read'] }).token
  } finally { store.close() }
  app = await startApplication({ port: 0, dataDirectory: directory, plugins: [] })
  let origin = `http://127.0.0.1:${app.address.port}`
  const login = async username => {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const request = (cookie, input, requestOrigin = origin) => fetch(origin + '/v1/system/preferences', {
    method: input ? 'POST' : 'GET', headers: { ...(cookie && { Cookie: cookie }),
      ...(input && { Origin: requestOrigin, 'Content-Type': 'application/json' }) },
    ...(input && { body: JSON.stringify(input) }),
  })
  const firstCookie = await login('first')
  const secondCookie = await login('second')
  assert.equal((await request()).status, 403)
  assert.equal((await fetch(origin + '/v1/system/preferences', { headers: { Authorization: `Bearer ${apiKey}` } })).status, 403)
  assert.equal((await (await request(firstCookie)).json()).preferences.theme, 'blue')
  assert.equal((await (await request(secondCookie)).json()).preferences.theme, 'blue')
  const patch = { theme: 'purple', font: 'serif', fontSize: 'large', locale: 'en', hiddenNavigation: ['#/app/plugins/downloads'],
    pinnedNavigation: ['#/app/plugins/private-vault'],
    listOpen: false, listWidth: 300, tableDensity: 'compact' }
  assert.equal((await request(firstCookie, { subjectId: first.id, patch })).status, 200)
  const listUpdate = await (await request(firstCookie, { subjectId: first.id, patch: { listWidth: 300 } })).json()
  assert.equal(listUpdate.preferences.theme, 'purple')
  assert.deepEqual(listUpdate.preferences.hiddenNavigation, ['#/app/plugins/downloads'])
  assert.deepEqual(listUpdate.preferences.pinnedNavigation, ['#/app/plugins/private-vault'])
  assert.equal((await request(secondCookie, { subjectId: first.id, patch: { theme: 'pink' } })).status, 403)
  assert.equal((await request(firstCookie, { subjectId: first.id, patch }, 'https://invalid.example')).status, 403)
  assert.equal((await request(firstCookie, { subjectId: first.id, patch: { theme: 'invalid' } })).status, 400)
  assert.equal((await request(firstCookie, { subjectId: first.id, patch: { listWidth: 175 } })).status, 400)
  assert.equal((await (await request(secondCookie)).json()).preferences.theme, 'blue')
  assert.equal((await (await request(secondCookie)).json()).preferences.listOpen, true)
  assert.equal((await (await request(secondCookie)).json()).preferences.listWidth, 228)
  assert.equal((await (await request(secondCookie)).json()).preferences.tableDensity, 'standard')
  await app.close()
  app = await startApplication({ port: 0, dataDirectory: directory, plugins: [] })
  origin = `http://127.0.0.1:${app.address.port}`
  const afterRestart = await (await request(await login('first'))).json()
  assert.equal(afterRestart.subjectId, first.id)
  for (const [key, value] of Object.entries(patch)) assert.deepEqual(afterRestart.preferences[key], value)
  assert.deepEqual(afterRestart.preferences.fileLocationOrder, [])
  assert.deepEqual(afterRestart.preferences.filePinnedOrder, [])
  assert.deepEqual(afterRestart.preferences.fileQuickOrder, [])
  assert.equal((await (await request(await login('second'))).json()).subjectId, second.id)
  const backing = await openPluginState(directory)
  try {
    const stored = backing.forPlugin('user-preferences')
    stored.update(root => { root.users[first.id] = { theme: 'invalid-saved-theme' } })
    const firstAgain = await login('first')
    assert.equal((await request(firstAgain)).status, 503)
    assert.equal((await request(firstAgain, { subjectId: first.id, patch: { theme: 'blue' } })).status, 503)
    assert.deepEqual(stored.read().users[first.id], { theme: 'invalid-saved-theme' })
  } finally { backing.close() }
})

test('legacy reordered navigation preserves prior choices and explicit pins', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const saved = { users: { [id]: { hiddenNavigation: ['#/app/plugins/backups'],
    navigationOrder: ['#overview', '#/app/plugins/private-vault', '#/app/plugins/example', '#/app/plugins/backups'] } } }
  const state = { read: () => structuredClone(saved), update: callback => callback(saved) }
  const preferences = createUserPreferences(state)
  assert.deepEqual(preferences.read(id).pinnedNavigation, ['#overview', '#/app/plugins/private-vault', '#/app/plugins/example'])
  assert.deepEqual(preferences.update(id, { theme: 'green' }).hiddenNavigation, ['#/app/plugins/backups'])
  assert.deepEqual(preferences.read(id).pinnedNavigation, ['#overview', '#/app/plugins/private-vault', '#/app/plugins/example'])
  assert.deepEqual(preferences.update(id, { pinnedNavigation: ['#/app/plugins/private-vault'] }).pinnedNavigation,
    ['#/app/plugins/private-vault'])
})
