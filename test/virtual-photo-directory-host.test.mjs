import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openIdentityStore } from '../plugins/identity/src/index.js'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'
import { createPhotoCatalog } from '../plugins/media/photo-catalog.js'
import { fixture } from './fixtures/virtual-photo-sftp-fixture.mjs'
import { photo as jpegWithThumbnail } from './fixtures/jpeg-thumbnail-fixture.mjs'

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4])

test('virtual gallery delegates only one pinned root to authorized group members', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'virtual-photo-fixture-')), data = join(root, 'data')
  await mkdir(join(data, 'identity'), { recursive: true, mode: 0o700 })
  const admin = { username: 'fixture-admin', password: 'synthetic-password-admin-01!' }
  const viewer = { username: 'fixture-viewer', password: 'synthetic-password-viewer-01!' }
  const stranger = { username: 'fixture-stranger', password: 'synthetic-password-stranger-01!' }
  const identity = openIdentityStore({ databasePath: join(data, 'identity', 'identity.sqlite') })
  let groupId, viewerId
  try {
    await identity.bootstrapAdministrator({ ...admin, permissions: administratorPermissions })
    const { principal } = await identity.login(admin)
    const group = identity.createGroup(principal, { name: 'fixture-photo-viewers', permissions: [] })
    viewerId = (await identity.createSubject(principal, { ...viewer, kind: 'user', groupIds: [group.id] })).id
    await identity.createSubject(principal, { ...stranger, kind: 'user', groupIds: [identity.createGroup(principal,
      { name: 'fixture-other-viewers', permissions: [] }).id] })
    t.diagnostic('synthetic principals and group created')
    groupId = group.id
  } finally { identity.close() }
  const sftp = await fixture(); sftp.addPhotos(1, png); sftp.addFixtureGrandchild(png)
  let app, policy = true
  t.after(async () => { try { await app?.close(); await new Promise(done => sftp.server.close(done)) } finally { await rm(root, { recursive: true, force: true }) } })
  app = await startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory: data, pluginStore: [], hostFiles: [], externalStorage: [] },
    { verifySftpPolicy: async () => ({ allowed: policy, stamp: 'a'.repeat(64) }) })
  await app.host.mountPlugin('foreign-fixture', { name: 'foreign-fixture', inject: ['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('shared-photo-sources', { permission: 'media:virtual:session' }, () => ({ forbidden: false }))
  } })
  const origin = `http://127.0.0.1:${app.address.port}`
  async function login(credentials) {
    const response = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
    assert.equal(response.status, 200)
    const cookie = response.headers.get('set-cookie').split(';')[0]; await response.arrayBuffer(); return cookie
  }
  const adminCookie = await login(admin), viewerCookie = await login(viewer), strangerCookie = await login(stranger)
  const get = (cookie, path) => fetch(origin + path, { headers: { Cookie: cookie } })
  assert.equal((await get(viewerCookie, '/v1/plugins/foreign-fixture/shared-photo-sources')).status, 403)
  const action = (cookie, name, input) => fetch(origin + '/v1/actions/external-storage.' + name, { method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
  const identityAction = (cookie, name, input) => fetch(origin + '/v1/actions/identity.' + name, { method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ input }) })
  assert.notEqual((await fetch(origin + '/v1/plugins/media/shared-photo-sources')).status, 200)
  const keyResult = await identityAction(adminCookie, 'create-key', { name: 'synthetic-key', permissions: [] })
  assert.equal(keyResult.status, 200); const apiKey = (await keyResult.json()).result.token
  assert.notEqual((await fetch(origin + '/v1/plugins/media/shared-photo-sources', { headers: { Authorization: 'Bearer ' + apiKey } })).status, 200)
  const saved = await action(adminCookie, 'sftp-save-source', { label: 'Synthetic source', host: sftp.source.host,
    port: sftp.source.port, username: sftp.source.username, fingerprint: sftp.source.fingerprint })
  assert.equal(saved.status, 200); const source = (await saved.json()).result; sftp.setPublicKey(source.publicKey)
  assert.equal((await action(adminCookie, 'sftp-activate', { id: source.id, revision: source.revision })).status, 200)
  const ordinaryResult = await action(adminCookie, 'photo-source-add', { source: source.id, label: 'Synthetic ordinary', parts: ['data'] })
  assert.equal(ordinaryResult.status, 200); const ordinary = (await ordinaryResult.json()).result
  const created = await action(adminCookie, 'photo-virtual-save', { source: source.id, label: 'Synthetic virtual',
    parts: ['data', 'nested'], groupIds: [] })
  assert.equal(created.status, 200); const virtual = (await created.json()).result
  const adminSources = await (await get(adminCookie, '/v1/plugins/media/photo-sources')).json()
  assert.equal(adminSources.canManageVirtual, true)
  assert.equal(adminSources.sources.find(item => item.id === virtual.id)?.kind, 'virtual')
  assert.equal(adminSources.sources.find(item => item.id === ordinary.id)?.kind, 'virtual')
  const legacyDetail = await action(adminCookie, 'photo-virtual-detail', { id: ordinary.id })
  assert.equal(legacyDetail.status, 200); const legacy = (await legacyDetail.json()).result
  assert.deepEqual(legacy.parts, ['data']); assert.deepEqual(legacy.groupIds, [])
  // A legacy source is recognized without migration and displays only its
  // immediate files; nested images appear after opening their directory.
  const legacyRoot = await get(adminCookie, '/v1/plugins/media/photos?' + new URLSearchParams({ source: ordinary.id }))
  assert.equal(legacyRoot.status, 200)
  assert.deepEqual((await legacyRoot.json()).entries.map(item => item.name), ['synthetic-0000.png'])
  const detail = await action(adminCookie, 'photo-virtual-detail', { id: virtual.id })
  assert.equal(detail.status, 200); const managed = (await detail.json()).result
  assert.deepEqual(managed.parts, ['data', 'nested']); assert.equal(managed.canonicalRoot, '/data/nested')
  assert.deepEqual(managed.groupIds, [])
  assert.notEqual((await get(viewerCookie, '/v1/plugins/media/photo-sources')).status, 200)
  assert.equal((await (await get(viewerCookie, '/v1/plugins/media/shared-photo-sources')).json()).sources.length, 0)
  const granted = await action(adminCookie, 'photo-virtual-save', { id: virtual.id, source: source.id,
    label: 'Synthetic virtual', parts: ['data', 'nested'], groupIds: [groupId] })
  assert.equal(granted.status, 200)
  const groupSources = await (await get(viewerCookie, '/v1/plugins/media/shared-photo-sources')).json()
  assert.equal(groupSources.canManageVirtual, false)
  assert.deepEqual(groupSources.sources.map(item => item.kind), ['virtual'])
  assert.equal(Object.hasOwn(groupSources.sources[0], 'canonicalRoot'), false)
  assert.equal((await (await get(strangerCookie, '/v1/plugins/media/shared-photo-sources')).json()).sources.length, 0)
  assert.notEqual((await action(viewerCookie, 'photo-virtual-detail', { id: virtual.id })).status, 200)
  assert.notEqual((await get(viewerCookie, '/v1/plugins/external-storage/sources')).status, 200)
  assert.notEqual((await get(viewerCookie, '/v1/plugins/external-storage/listing?' + new URLSearchParams({ source: source.id, path: '' }))).status, 200)
  const groupDirectories = await get(viewerCookie, '/v1/plugins/media/shared-photo-directories?' + new URLSearchParams({ source: virtual.id }))
  assert.equal(groupDirectories.status, 200); const directChildren = (await groupDirectories.json()).entries
  assert.deepEqual(directChildren.map(item => item.label), ['deeper'])
  const beforeCombined = sftp.counts().authCount
  const combinedResponse = await get(viewerCookie, '/v1/plugins/media/shared-photo-directories?' + new URLSearchParams({ source: virtual.id, withPhotos: '1' }))
  assert.equal(combinedResponse.status, 200)
  const combined = await combinedResponse.json()
  assert.deepEqual(combined.entries.map(item => item.label), ['deeper'])
  assert.deepEqual(combined.photos.entries.map(item => item.name), ['child.png'])
  assert.ok(sftp.counts().authCount - beforeCombined <= 2, 'one SFTP connection projects both streams')
  assert.notEqual((await get(strangerCookie, '/v1/plugins/media/shared-photo-directories?' + new URLSearchParams({ source: virtual.id, withPhotos: '1' }))).status, 200)
  assert.equal((await get(viewerCookie, '/v1/plugins/media/shared-photo-directories?' + new URLSearchParams({ source: virtual.id, withPhotos: '1', cursor: 'invalid' }))).status, 400)
  assert.notEqual((await action(adminCookie, 'photo-virtual-save', { source: source.id, label: 'Synthetic duplicate',
    parts: ['data', 'nested'], groupIds: [] })).status, 200)
  const gallery = await get(viewerCookie, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id }))
  assert.equal(gallery.status, 200); const listing = await gallery.json()
  assert.deepEqual(listing.entries.map(item => item.name), ['child.png'])
  const image = await get(viewerCookie, listing.entries[0].previewUrl)
  assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
  assert.match(listing.entries[0].previewUrl, /^\/v1\/plugins\/media\/shared-photo-content\?/)
  const deeper = await get(viewerCookie, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id, directory: directChildren[0].id }))
  assert.equal(deeper.status, 200); assert.deepEqual((await deeper.json()).entries.map(item => item.name), ['grandchild.png'])
  assert.notEqual((await get(viewerCookie, '/v1/plugins/media/photos?' + new URLSearchParams({ source: ordinary.id }))).status, 200)
  const dirs = await get(adminCookie, '/v1/plugins/media/photo-directories?' + new URLSearchParams({ source: ordinary.id }))
  assert.equal(dirs.status, 200); const directory = (await dirs.json()).entries.find(item => item.label === 'nested')
  assert.ok(directory?.id); assert.equal(directory.kind, 'directory')
  const nested = await get(adminCookie, '/v1/plugins/media/photos?' + new URLSearchParams({ source: ordinary.id, directory: directory.id }))
  assert.equal(nested.status, 200); assert.deepEqual((await nested.json()).entries.map(item => item.name), ['child.png'])
  assert.notEqual((await get(viewerCookie, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id, directory: directory.id }))).status, 200)
  policy = false
  assert.notEqual((await get(viewerCookie, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id }))).status, 200)
  policy = true
  assert.equal((await get(viewerCookie, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id }))).status, 200)
  assert.equal((await identityAction(adminCookie, 'update-subject', { id: viewerId, groupIds: [] })).status, 200)
  assert.notEqual((await get(viewerCookie, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id }))).status, 200)
  assert.equal((await identityAction(adminCookie, 'update-subject', { id: viewerId, groupIds: [groupId] })).status, 200)
  const viewerAgain = await login(viewer)
  assert.equal((await get(viewerAgain, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id }))).status, 200)
  assert.equal((await action(adminCookie, 'photo-virtual-save', { id: virtual.id, source: source.id,
    label: 'Synthetic virtual', parts: ['data', 'nested'], groupIds: [] })).status, 200)
  assert.notEqual((await get(viewerAgain, listing.entries[0].previewUrl)).status, 200)
  assert.notEqual((await get(viewerAgain, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: virtual.id }))).status, 200)
  assert.equal((await action(adminCookie, 'photo-virtual-remove', { id: virtual.id })).status, 200)
  // Removing the virtual mapping never removes the underlying file.
  const freshDirs = await (await get(adminCookie, '/v1/plugins/media/photo-directories?' + new URLSearchParams({ source: ordinary.id }))).json()
  const freshDirectory = freshDirs.entries.find(item => item.label === 'nested')
  const original = await get(adminCookie, '/v1/plugins/media/photos?' + new URLSearchParams({ source: ordinary.id, directory: freshDirectory.id }))
  assert.equal(original.status, 200); assert.deepEqual((await original.json()).entries.map(item => item.name), ['child.png'])
  const legacyGrant = await action(adminCookie, 'photo-virtual-save', { id: ordinary.id, source: source.id,
    label: 'Synthetic ordinary', parts: ['data'], groupIds: [groupId] })
  assert.equal(legacyGrant.status, 200); assert.equal((await legacyGrant.json()).result.id, ordinary.id)
  const legacyShared = await (await get(viewerAgain, '/v1/plugins/media/shared-photo-sources')).json()
  assert.deepEqual(legacyShared.sources.map(item => item.id), [ordinary.id])
  const legacyLayer = await get(viewerAgain, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: ordinary.id }))
  assert.equal(legacyLayer.status, 200); assert.deepEqual((await legacyLayer.json()).entries.map(item => item.name), ['synthetic-0000.png'])
  const jpeg = jpegWithThumbnail()
  sftp.addTestPhoto('fixture-thumbnail.jpg', jpeg)
  const jpegPage = await (await get(viewerAgain, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: ordinary.id }))).json()
  const photo = jpegPage.entries.find(item => item.name === 'fixture-thumbnail.jpg')
  assert.match(photo.thumbnailUrl, /^\/v1\/plugins\/media\/shared-photo-thumbnail\?/)
  const thumb = await get(viewerAgain, photo.thumbnailUrl)
  assert.equal(thumb.status, 200); assert.equal(thumb.headers.get('content-type'), 'image/jpeg')
  assert.ok((await thumb.arrayBuffer()).byteLength < jpeg.length)
  const originalJpeg = await get(viewerAgain, photo.previewUrl)
  assert.equal(originalJpeg.status, 200); assert.deepEqual(Buffer.from(await originalJpeg.arrayBuffer()), jpeg)
  assert.notEqual((await get(strangerCookie, photo.thumbnailUrl)).status, 200)
  policy = false
  assert.notEqual((await get(viewerAgain, photo.thumbnailUrl)).status, 200)
  policy = true
  sftp.redirectPhotoRoot()
  assert.notEqual((await get(viewerAgain, '/v1/plugins/media/shared-photos?' + new URLSearchParams({ source: ordinary.id }))).status, 200)
  assert.notEqual((await get(viewerAgain, photo.thumbnailUrl)).status, 200)
  // Even a caller with storage permissions cannot use the restricted entry
  // points to resolve a future ordinary source.
  const ordinaryProvider = {
    async sources() { return [{ id: 'photo-ordinary-fixture', label: 'Ordinary fixture', kind: 'ordinary' }] },
    async resolve() { return { id: 'photo-ordinary-fixture', label: 'Ordinary fixture', kind: 'ordinary', binding: 'fixture' } },
    async list() { return { entries: [], nextCursor: null } },
    async open() { throw new Error('must_not_open') },
  }
  const catalog = createPhotoCatalog({ provider: ordinaryProvider })
  try {
    const principal = { id: 'fixture-user', kind: 'user', credential: { kind: 'session' } }, signal = new AbortController().signal
    const args = { principal, sourceId: 'photo-ordinary-fixture', signal, reauthorize: async () => true, virtualOnly: true }
    assert.deepEqual((await catalog.sources(args)).sources, [])
    await assert.rejects(catalog.page(args), { code: 'not_found' })
    await assert.rejects(catalog.directories(args), { code: 'not_found' })
    await assert.rejects(catalog.open({ ...args, imageId: 'irrelevant' }), { code: 'not_found' })
  } finally { catalog.close() }
})
