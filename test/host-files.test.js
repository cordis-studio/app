import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, statfs, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { openHostDirectories } from '../src/drivers/host-directory.js'
import { validateHostFileLocations } from '../src/host-files.js'

const endpoint = '/v1/plugins/host-files'
const loginPath = '/v1/plugins/identity/login'

test('host file configuration requires a unique source and explicit account IDs', () => {
  const share = { id: 'fixture', label: 'Files', root: '/fixture', subjects: ['3bf7aa20-544a-4f3c-9300-35d5840e8f00'] }
  assert.deepEqual(validateHostFileLocations(), [])
  assert.deepEqual(validateHostFileLocations([share]), [share])
  assert.throws(() => validateHostFileLocations([share, share]), /Invalid hostFiles/)
  assert.throws(() => validateHostFileLocations([{ ...share, root: 'fixture' }]), /Invalid hostFiles/)
  assert.throws(() => validateHostFileLocations([{ ...share, subjects: [] }]), /Invalid hostFiles/)
  assert.throws(() => validateHostFileLocations([{ ...share, subjects: ['admin'] }]), /Invalid hostFiles/)
  assert.throws(() => validateHostFileLocations([{ ...share, writable: true }]), /Invalid hostFiles/)
  assert.throws(() => validateHostFileLocations([{ ...share, operations: ['chmod'] }]), /Invalid hostFiles/)
  assert.deepEqual(validateHostFileLocations([{ ...share, operations: ['download'] }]),
    [{ ...share, operations: ['download'] }])
})

test('macOS listings hide mounted data volumes and reject attempts to traverse them', {
  skip: process.platform !== 'darwin',
}, async t => {
  const volumesPath = '/System/Volumes'
  const dataPath = join(volumesPath, 'Data')
  const [volumes, data] = await Promise.all([statfs(volumesPath), statfs(dataPath)]).catch(() => [])
  if (!volumes || !data) return t.skip('requires the macOS system and data volumes')

  const directories = await openHostDirectories([{ id: 'system-fixture', root: '/System' }])
  t.after(() => directories.close())
  await assert.rejects(directories.list('system-fixture', ['Volumes', 'Data']), { code: 'not_found' })
  const entries = await directories.list('system-fixture', ['Volumes'])
  assert.ok(!entries.some(entry => entry.name === 'Data'))
})

test('authorized browser sessions can visit and search live host folders through a confined read-only source', {
  timeout: 15_000,
}, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-host-files-test-'))
  let app
  t.after(async () => {
    try { await app?.close() } finally { await rm(temporary, { recursive: true, force: true }) }
  })

  const dataDirectory = join(temporary, 'data')
  const shared = join(temporary, 'shared')
  const nested = join(shared, '资料')
  const outside = join(temporary, 'outside')
  await mkdir(nested, { recursive: true })
  await mkdir(outside)
  await writeFile(join(nested, 'Report\t实验.txt'), 'fixture')
  await writeFile(join(outside, 'private-report.txt'), 'outside')
  await symlink(outside, join(shared, 'shortcut'))

  const adminCredentials = { username: 'fixture-admin', password: randomBytes(24).toString('base64url') }
  const viewerCredentials = { username: 'fixture-viewer', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let admin, apiKey
  try {
    admin = await identity.bootstrapAdministrator({ ...adminCredentials, permissions: administratorPermissions })
    const session = await identity.login(adminCredentials)
    const read = ['storage:access', 'storage:read']
    const group = identity.createGroup(session.principal, { name: 'Fixture readers', permissions: read })
    await identity.createSubject(session.principal, { ...viewerCredentials, kind: 'user', groupIds: [group.id] })
    apiKey = identity.createKey(session.principal, { name: 'Fixture API key', permissions: read }).token
    identity.logout(session.principal)
  } finally {
    identity.close()
  }

  app = await startApplication({
    port: 0,
    dataDirectory,
    hostFiles: [{ id: 'fixture', label: '本机文件', root: shared, subjects: [admin.id] }],
  })
  const origin = 'http://127.0.0.1:' + app.address.port
  async function login(credentials) {
    const response = await fetch(origin + loginPath, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
    return response.headers.get('set-cookie').split(';', 1)[0]
  }
  const adminCookie = await login(adminCredentials)
  const viewerCookie = await login(viewerCredentials)

  function get(route, cookie, parameters = {}, options = {}) {
    const url = new URL(origin + endpoint + '/' + route)
    url.search = new URLSearchParams(parameters).toString()
    return fetch(url, { ...options, headers: { ...(cookie && { Cookie: cookie }), ...options.headers } })
  }

  assert.equal((await get('locations')).status, 401)
  const bearer = await get('locations', null, {}, { headers: { Authorization: 'Bearer ' + apiKey } })
  assert.equal(bearer.status, 403)
  assert.deepEqual(await (await get('locations', adminCookie)).json(), [{ id: 'fixture', label: '本机文件', root: shared }])
  assert.deepEqual(await (await get('locations', viewerCookie)).json(), [])
  assert.deepEqual(await (await get('search', viewerCookie, { query: 'report' })).json(), { matches: [], truncated: false })
  assert.equal((await get('entries', viewerCookie, { location: 'fixture' })).status, 404)

  const rootQuery = { location: 'fixture' }
  const rootResponse = await get('entries', adminCookie, rootQuery)
  assert.equal(rootResponse.status, 200)
  assert.equal(rootResponse.headers.get('cache-control'), 'no-store')
  const rows = await rootResponse.json()
  assert.deepEqual(rows.map(({ name, kind }) => ({ name, kind })), [{ name: '资料', kind: 'directory' }])
  const directory = rows[0]
  const childQuery = { ...rootQuery, parentId: directory.id }
  const nestedRows = await (await get('entries', adminCookie, childQuery)).json()
  assert.deepEqual(nestedRows.map(({ name, kind, size }) => ({ name, kind, size })),
    [{ name: 'Report\t实验.txt', kind: 'file', size: 7 }])
  assert.equal((await get('entries', adminCookie, { ...rootQuery, parentId: '../outside' })).status, 400)
  assert.equal((await get('entries', adminCookie, { ...rootQuery, parentId: 'A' + directory.id })).status, 400)
  assert.equal((await get('entries', adminCookie, { ...rootQuery, path: outside })).status, 400)
  assert.ok([404, 405].includes((await get('entries', adminCookie, rootQuery, { method: 'POST' })).status))

  const search = await (await get('search', adminCookie, { query: 'rEpOrT' })).json()
  assert.deepEqual(search, {
    matches: [{ locationId: 'fixture', entry: nestedRows[0], trail: [{ id: directory.id, name: directory.name }] }],
    truncated: false,
  })
  await writeFile(join(nested, 'after-start.txt'), 'live')
  assert.ok((await (await get('entries', adminCookie, childQuery)).json()).some(row => row.name === 'after-start.txt'))
  if (process.geteuid?.() !== 0) {
    await chmod(nested, 0)
    try {
      assert.equal((await get('entries', adminCookie, childQuery)).status, 403)
    } finally {
      await chmod(nested, 0o755)
    }
  }

  const moved = join(shared, 'moved')
  await rename(nested, moved)
  await symlink(outside, nested)
  assert.equal((await get('entries', adminCookie, childQuery)).status, 404)
  const relocated = join(temporary, 'relocated')
  await rename(shared, relocated)
  await mkdir(shared)
  await writeFile(join(shared, 'replacement.txt'), 'replacement')
  const originalRows = await (await get('entries', adminCookie, rootQuery)).json()
  assert.deepEqual(originalRows.map(row => row.name), ['moved'])

  await Promise.all(Array.from({ length: 70 }, (_, index) => mkdir(join(relocated, 'directory-' + index))))
  const bounded = await (await get('search', adminCookie, { query: 'no-possible-match' })).json()
  assert.deepEqual(bounded, { matches: [], truncated: true })
})

test('host file actions honor the location grant, current session and filesystem permissions', { timeout: 15_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'cordiss-host-file-actions-'))
  let app
  t.after(async () => {
    try { await app?.close() } finally { await rm(temporary, { recursive: true, force: true }) }
  })

  const dataDirectory = join(temporary, 'data')
  const shared = join(temporary, 'shared')
  await mkdir(shared)
  await writeFile(join(shared, '文档.txt'), 'fixture')

  const adminCredentials = { username: 'action-admin', password: randomBytes(24).toString('base64url') }
  const readerCredentials = { username: 'action-reader', password: randomBytes(24).toString('base64url') }
  const identity = openIdentityStore({ databasePath: join(dataDirectory, 'identity', 'identity.sqlite') })
  let admin, reader
  try {
    admin = await identity.bootstrapAdministrator({ ...adminCredentials, permissions: administratorPermissions })
    const session = await identity.login(adminCredentials)
    const group = identity.createGroup(session.principal, { name: 'Readers', permissions: ['storage:access', 'storage:read'] })
    reader = await identity.createSubject(session.principal, { ...readerCredentials, kind: 'user', groupIds: [group.id] })
  } finally {
    identity.close()
  }

  const share = { id: 'archive', label: 'Archive', root: shared, subjects: [admin.id, reader.id] }
  app = await startApplication({ port: 0, dataDirectory, hostFiles: [
    { ...share, operations: ['download', 'createDirectory', 'rename', 'move', 'delete', 'upload'] },
    { ...share, id: 'view', operations: ['download'] },
  ] })
  const origin = 'http://127.0.0.1:' + app.address.port

  async function login(credentials) {
    const result = await fetch(origin + loginPath, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
    })
    assert.equal(result.status, 200)
    await result.arrayBuffer()
    return result.headers.get('set-cookie').split(';', 1)[0]
  }

  const adminCookie = await login(adminCredentials)
  const readerCookie = await login(readerCredentials)
  function action(route, cookie, parameters = {}, { method = 'GET', body, headers } = {}) {
    const url = new URL(origin + endpoint + '/' + route)
    url.search = new URLSearchParams({ location: 'archive', ...parameters }).toString()
    const json = body !== undefined && !Buffer.isBuffer(body)
    return fetch(url, { method, headers: {
      Cookie: cookie, ...(method !== 'GET' && { Origin: origin }),
      ...(body !== undefined && { 'Content-Type': json ? 'application/json' : 'application/octet-stream' }), ...headers,
    }, body: json ? JSON.stringify(body) : body })
  }
  const listing = async (cookie = adminCookie, query = {}) => {
    const response = await action('listing', cookie, query)
    assert.equal(response.status, 200)
    return response.json()
  }

  const initial = await listing()
  assert.deepEqual(initial.capabilities, { createDirectory: true, upload: true, uploadSizeLimitKind: 'protocol', moveInto: true })
  assert.deepEqual(initial.entries[0].capabilities, { download: true, rename: true, move: true, delete: true })
  const restricted = await listing(readerCookie)
  assert.deepEqual(restricted.capabilities, { createDirectory: false, upload: false, moveInto: false })
  assert.deepEqual(restricted.entries[0].capabilities, { download: true, rename: false, move: false, delete: false })
  assert.deepEqual((await listing(adminCookie, { location: 'view' })).capabilities, { createDirectory: false, upload: false, moveInto: false })
  const file = restricted.entries[0]
  const downloaded = await action('download', readerCookie, { id: file.id })
  assert.equal(downloaded.status, 200)
  assert.match(downloaded.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/)
  assert.equal(await downloaded.text(), 'fixture')
  assert.equal((await action('download', adminCookie, { id: file.id })).status, 400, 'Entry IDs are bound to the session account')
  assert.equal((await action('entries', readerCookie, { id: file.id }, { method: 'DELETE' })).status, 403)

  const create = { method: 'POST', body: { name: 'new-folder' } }
  assert.equal((await action('mkdir', adminCookie, {}, { ...create, headers: { Origin: 'http://localhost:1' } })).status, 403)
  assert.equal((await action('mkdir', adminCookie, { location: 'view' }, create)).status, 403)
  assert.equal((await action('mkdir', adminCookie, {}, { ...create, body: { name: '../escape' } })).status, 400)
  assert.equal((await action('mkdir', adminCookie, {}, create)).status, 204)
  const folder = (await listing()).entries.find(entry => entry.name === 'new-folder')
  assert.ok(folder)

  if (process.geteuid?.() !== 0) {
    await chmod(join(shared, folder.name), 0o500)
    try {
      assert.deepEqual((await listing(adminCookie, { parentId: folder.id })).capabilities, { createDirectory: false, upload: false, moveInto: false })
      assert.equal((await action('mkdir', adminCookie, {}, { ...create, body: { parentId: folder.id, name: 'blocked' } })).status, 403)
    } finally {
      await chmod(join(shared, folder.name), 0o700)
    }
  }

  const blob = Buffer.from([0, 3, 255])
  const upload = { method: 'POST', body: blob, headers: { 'X-Upload-Size': '3' } }
  const uploadPath = { parentId: folder.id, name: 'blob.bin' }
  assert.equal((await action('upload', adminCookie, uploadPath, upload)).status, 204)
  assert.equal((await action('upload', adminCookie, uploadPath, upload)).status, 409)
  assert.deepEqual(await readFile(join(shared, folder.name, 'blob.bin')), blob)
  assert.equal((await action('entries', adminCookie, { id: folder.id }, { method: 'DELETE' })).status, 409,
    'Directory deletion is nonrecursive')

  const item = (await listing(adminCookie, { parentId: folder.id })).entries[0]
  assert.equal((await action('move', adminCookie, { id: item.id }, { method: 'PATCH', body: { name: 'renamed.bin' } })).status, 204)
  const renamed = (await listing(adminCookie, { parentId: folder.id })).entries[0]
  assert.equal(renamed.name, 'renamed.bin')
  assert.equal((await action('move', adminCookie, { id: renamed.id }, {
    method: 'PATCH', body: { parentId: null, name: renamed.name },
  })).status, 204)
  const moved = (await listing()).entries.find(entry => entry.name === renamed.name)
  assert.deepEqual(await readFile(join(shared, renamed.name)), blob)
  assert.equal((await action('entries', adminCookie, { id: moved.id }, { method: 'DELETE' })).status, 204)
  assert.equal((await action('entries', adminCookie, { id: folder.id }, { method: 'DELETE' })).status, 204)
  assert.deepEqual((await listing()).entries.map(entry => entry.name), ['文档.txt'])
})
