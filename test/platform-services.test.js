import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('core health migration and inbox routes enforce session, recipient and administrator boundaries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-core-services-'))
  const probe = createServer((_request, response) => response.writeHead(200).end('healthy'))
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const legacyPath = join(directory, 'plugin-manager', 'service-health', 'installed.json')
  await mkdir(join(directory, 'plugin-manager', 'service-health'), { recursive: true })
  const legacy = JSON.stringify({ enabled: true, permissions: ['device:read'], scopes: [], settingsRevision: 2,
    settings: { localEnabled: true, localLabel: 'fixture service', localPort: probe.address().port, localPath: '/', intervalSeconds: 15 } })
  await writeFile(legacyPath, legacy)
  const identity = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  const admin = { username: 'inbox-admin', password: 'fixture-admin-password' }
  const viewer = { username: 'inbox-viewer', password: 'fixture-viewer-password' }
  const accountAdmin = { username: 'inbox-account-admin', password: 'fixture-account-admin-password' }
  await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
  const { principal } = await identity.login(admin)
  const user = await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [] })
  const accountGroup = await identity.createGroup(principal, { name: 'Account administrators', permissions: ['identity:subjects:manage'] })
  await identity.createSubject(principal, { ...accountAdmin, kind: 'user', groupIds: [accountGroup.id] })
  identity.close()
  let app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  t.after(async () => { await app?.close(); await new Promise(resolve => { probe.close(resolve); probe.closeAllConnections() });
    await rm(directory, { force: true, recursive: true }) })
  let origin = 'http://127.0.0.1:' + app.address.port
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  let adminCookie = await login(admin), viewerCookie = await login(viewer), accountAdminCookie = await login(accountAdmin)
  const request = (path, cookie, input, suppliedOrigin = origin) => fetch(origin + path, {
    method: input === undefined ? 'GET' : 'POST', headers: { ...(cookie && { Cookie: cookie }),
      ...(input !== undefined && { Origin: suppliedOrigin, 'Content-Type': 'application/json' }) },
    ...(input !== undefined && { body: JSON.stringify(input) }),
  })
  assert.equal((await request('/v1/system/inbox')).status, 403)
  assert.equal((await request('/v1/system/health', viewerCookie)).status, 403)
  const health = await (await request('/v1/system/health', adminCookie)).json()
  assert.equal(health.services[0].label, 'fixture service')
  assert.equal(health.services[0].status, 'healthy')
  const config = await (await request('/v1/system/health/config', adminCookie)).json()
  assert.equal(config.revision, 2)
  assert.equal((await request('/v1/system/health/config', viewerCookie)).status, 403)
  assert.equal((await request('/v1/system/health/config', adminCookie, { value: config.value, revision: 2 }, 'https://other.invalid')).status, 403)
  assert.equal((await request('/v1/system/health/config', adminCookie, { value: { ...config.value, localLabel: 'updated fixture' }, revision: 2 })).status, 200)
  assert.equal((await request('/v1/system/health/config', adminCookie, { value: config.value, revision: 2 })).status, 409)
  assert.equal(await readFile(legacyPath, 'utf8'), legacy)

  const announcement = { title: 'Fixture announcement', body: 'Temporary message', priority: 'info' }
  assert.equal((await request('/v1/system/inbox/announcements', viewerCookie, announcement)).status, 403)
  assert.equal((await request('/v1/system/inbox/announcements', adminCookie, announcement, 'https://other.invalid')).status, 403)
  assert.equal((await request('/v1/system/inbox/announcements', adminCookie, announcement)).status, 200)
  const messages = await (await request('/v1/system/inbox', viewerCookie)).json()
  assert.equal(messages.unread, 1)
  assert.equal(messages.messages[0].title, announcement.title)
  assert.equal((await request('/v1/system/inbox/read', viewerCookie, { id: messages.messages[0].id })).status, 200)
  assert.equal((await (await request('/v1/system/inbox', viewerCookie)).json()).unread, 0)
  assert.equal((await request('/v1/system/inbox/mail', viewerCookie)).status, 403)
  assert.equal((await request('/v1/system/inbox/alerts', viewerCookie)).status, 403)
  assert.equal((await request('/v1/system/inbox/alerts', accountAdminCookie)).status, 403,
    'account administration alone does not grant script execution')
  assert.equal((await request('/v1/system/inbox/alerts', adminCookie)).status, 200)
  assert.equal((await request('/v1/system/inbox/preferences', viewerCookie,
    { email: 'fixture@example.test', enabled: true })).status, 200)
  assert.equal((await request('/v1/plugins/identity/logout', viewerCookie, {})).status, 200)
  assert.equal((await request('/v1/system/inbox', viewerCookie)).status, 403, 'A revoked session cannot read messages')
  viewerCookie = await login(viewer)
  const mail = { smtp: { enabled: false, host: 'smtp.example.test', port: 587, secure: false,
    username: 'fixture', password: 'fixture-private-password', from: 'sender@example.test' },
  memory: { enabled: false, threshold: 90, seconds: 60, cooldownMinutes: 60 } }
  assert.equal((await request('/v1/system/inbox/mail', adminCookie, mail)).status, 200)
  assert.equal(JSON.stringify(await (await request('/v1/system/inbox/mail', adminCookie)).json()).includes(mail.smtp.password), false)

  let ungranted
  const disposeUngrant = await mountServerPlugin(app.host, { id: 'notice-ungranted', version: '1.0.0', sdkVersion: '1.0.0',
    entries: { backend: 'backend.mjs' }, permissions: [] },
  { id: 'notice-ungranted', setup(ctx) { ungranted = ctx.notifications } }, { grants: [] })
  assert.equal(ungranted, undefined)
  await disposeUngrant()

  let capability
  const dispose = await mountServerPlugin(app.host, { id: 'notice-fixture', version: '1.0.0', sdkVersion: '1.0.0',
    entries: { backend: 'backend.mjs' }, permissions: ['notifications:send'] },
  { id: 'notice-fixture', setup(ctx) { capability = ctx.notifications } }, { grants: ['notifications:send'] })
  const scheduled = capability.send({ userId: user.id, title: 'Scheduled fixture', body: 'Later', deliverAt: Date.now() + 60_000 })
  assert.ok(scheduled.id)
  assert.equal((await (await request('/v1/system/inbox', viewerCookie)).json()).messages.length, 1)
  await dispose()
  assert.throws(() => capability.send({ userId: user.id, title: 'x', body: 'y' }))
  const catalog = await (await request('/v1/plugins/plugin-manager/catalog', adminCookie)).json()
  assert.equal([...catalog.installed, ...catalog.store].some(item => item.id === 'service-health'), false)
  await app.close()
  app = await startApplication({ port: 0, dataDirectory: directory, pluginStore: [] })
  origin = 'http://127.0.0.1:' + app.address.port
  adminCookie = await login(admin); viewerCookie = await login(viewer)
  assert.equal((await (await request('/v1/system/health/config', adminCookie)).json()).value.localLabel, 'updated fixture')
  assert.equal((await (await request('/v1/system/inbox', viewerCookie)).json()).messages[0].read, true)
  assert.equal((await (await request('/v1/system/inbox/preferences', viewerCookie)).json()).email, 'fixture@example.test')
})
