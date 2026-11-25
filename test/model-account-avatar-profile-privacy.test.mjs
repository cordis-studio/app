import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const project = process.env.CORDISS_PROJECT_ROOT ?? process.cwd()
const { openIdentityStore } = await import(pathToFileURL(join(project, 'plugins/identity/src/store.js')))
const { administratorPermissions } = await import(pathToFileURL(join(project, 'src/configuration.js')))
const { startApplication } = await import(pathToFileURL(join(project, 'src/application.js')))
const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='

test('real identity profile endpoint protects private avatars and never returns private profile fields', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'model-avatar-privacy-'))
  const password = randomBytes(24).toString('base64url')
  const admin = { username: 'avatar-admin', password }, owner = { username: 'avatar-owner', password }, viewer = { username: 'avatar-viewer', password }
  const identity = openIdentityStore({ databasePath: join(directory, 'identity/identity.sqlite') })
  let app
  t.after(async () => { await app?.close(); await rm(directory, { recursive: true, force: true }) })
  try {
    await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
    const administrator = (await identity.login(admin)).principal
    const ownerSubject = await identity.createSubject(administrator, { ...owner, kind: 'user', groupIds: [] })
    await identity.createSubject(administrator, { ...viewer, kind: 'user', groupIds: [] })
    const service = await identity.createSubject(administrator, { username: 'avatar-service', kind: 'service', groupIds: [] })
    const ownerPrincipal = (await identity.login(owner)).principal
    identity.updateProfile(ownerPrincipal, { displayName: 'Synthetic owner', avatar, bio: 'PRIVATE BIO' })
    app = await startApplication({ port: 0, dataDirectory: directory, plugins: [] })
    const origin = `http://127.0.0.1:${app.address.port}`
    async function login(credentials) {
      const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials), signal: AbortSignal.timeout(5000) })
      assert.equal(response.status, 200)
      return response.headers.get('set-cookie').split(';')[0]
    }
    const adminCookie = await login(admin), ownerCookie = await login(owner), viewerCookie = await login(viewer)
    const profile = (id, cookie) => fetch(origin + '/v1/plugins/identity/profiles/' + id, {
      headers: cookie ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(5000) })
    assert.equal((await profile(ownerSubject.id, viewerCookie)).status, 404)
    assert.equal((await profile(ownerSubject.id)).status, 404)
    assert.equal((await profile(service.id, adminCookie)).status, 404)
    for (const cookie of [ownerCookie, adminCookie]) {
      const response = await profile(ownerSubject.id, cookie)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const data = await response.json()
      assert.deepEqual(data, { displayName: 'Synthetic owner', avatar, published: false })
      assert(!JSON.stringify(data).includes('PRIVATE BIO'))
    }
    const publish = await fetch(origin + '/v1/plugins/identity/me/profile/visibility', { method: 'POST',
      headers: { Cookie: ownerCookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ published: true }) })
    assert.equal(publish.status, 200)
    assert.deepEqual(await (await profile(ownerSubject.id, viewerCookie)).json(), { displayName: 'Synthetic owner', avatar, published: true })
    const unpublish = await fetch(origin + '/v1/plugins/identity/me/profile/visibility', { method: 'POST',
      headers: { Cookie: ownerCookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ published: false }) })
    assert.equal(unpublish.status, 200)
    assert.equal((await profile(ownerSubject.id, viewerCookie)).status, 404)
  } finally { identity.close() }
})
