import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

// Install the guard before importing any host or candidate module, so any
// captured default fetch also denies all non-loopback destinations.
const nativeFetch = globalThis.fetch
let rejectedExternalFetches = 0
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname)) {
    rejectedExternalFetches++
    throw new Error('Synthetic test blocked non-loopback fetch')
  }
  return nativeFetch(input, init)
}
const hostRoot = await realpath(resolve(process.env.CORDISS_TEST_HOST_ROOT ?? process.cwd()))
const loadHost = name => import(pathToFileURL(join(hostRoot, name)).href)
const [{ openIdentityStore }, { startApplication }, { administratorPermissions }, { openPluginState }, { prepareCredentialCutover }] =
  await Promise.all([
    loadHost('plugins/identity/src/store.js'), loadHost('src/application.js'), loadHost('src/configuration.js'),
    loadHost('src/plugin-state.js'), loadHost('scripts/credential-cutover.mjs'),
  ])

const hash = value => createHash('sha256').update(value).digest('hex')
const fakeToken = 'cgk_' + 'A'.repeat(43)
const activeToken = 'cgk_' + 'B'.repeat(43)
const oldKeyId = 'synthetic-old-disabled-key'
const activeKeyId = 'synthetic-old-active-key'
const sourceId = 'synthetic-disabled-proxy'
const user = { username: 'upgrade-fixture', password: 'synthetic-upgrade-password-42' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const targetVersion = process.env.CORDISS_EXPECT_MODEL_VERSION ?? JSON.parse(await readFile(join(hostRoot, 'plugins/model-services/package.json'), 'utf8')).version
const previousVersion = process.env.CORDISS_SYNTHETIC_PREVIOUS_MODEL_VERSION ?? '1.12.3'
const initiallyEnabled = process.env.CORDISS_SYNTHETIC_MANAGED_ENABLED === '1'

async function treeSummary(root) {
  const entries = []
  async function visit(path) {
    const info = await lstat(path)
    const name = relative(root, path)
    if (info.isDirectory()) {
      entries.push([name, 'directory', info.mode & 0o777])
      for (const child of (await readdir(path)).sort()) await visit(join(path, child))
    } else {
      assert.ok(info.isFile())
      entries.push([name, 'file', info.mode & 0o777, hash(await readFile(path))])
    }
  }
  await visit(root)
  return entries
}

test('offline snapshot cutover loads candidate backend without executing old package or enabling disabled proxy', { timeout: 40000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'model-offline-upgrade-')))
  t.after(async () => { globalThis.fetch = nativeFetch; await rm(root, { recursive: true, force: true }) })
  await assert.rejects(fetch('https://non-loopback.invalid/'), /blocked non-loopback fetch/)
  rejectedExternalFetches = 0
  const oldData = join(root, 'original-data')
  const oldRelease = join(root, 'old-release')
  const release = join(root, 'candidate-release')
  const stage = join(root, 'stage')
  const oldRan = join(root, 'old-backend-executed')
  const proxyRan = join(root, 'disabled-proxy-executed')
  const oldProxyPluginRan = join(root, 'unrelated-proxy-plugin-executed')
  let received = 0
  const occupant = createServer((_request, response) => {
    received++
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}')
  })
  occupant.listen(0, '127.0.0.1')
  await once(occupant, 'listening')
  t.after(() => new Promise(resolve => { occupant.closeAllConnections(); occupant.close(resolve) }))
  const port = occupant.address().port
  const modelSource = resolve(process.env.CORDISS_MODEL_PACKAGE ?? join(hostRoot, 'plugins/model-services'))
  const proxySource = resolve(process.env.CORDISS_PROXY_PACKAGE ?? join(hostRoot, 'plugins/proxy-services'))
  await mkdir(oldData, { recursive: true, mode: 0o700 })
  await mkdir(join(oldRelease, 'src'), { recursive: true })
  await mkdir(join(release, 'src'), { recursive: true })
  await mkdir(join(release, 'plugins'), { recursive: true })
  await writeFile(join(oldRelease, 'src', 'main.js'), '// synthetic old release; never start')
  await copyFile(join(hostRoot, 'src/main.js'), join(release, 'src', 'main.js'))
  await cp(modelSource, join(release, 'plugins', 'model-services'), { recursive: true })
  await cp(proxySource, join(release, 'plugins', 'proxy-services'), { recursive: true })
  const candidateManifestPath = join(release, 'plugins', 'model-services', 'cordiss.plugin.json')
  const candidate = JSON.parse(await readFile(candidateManifestPath, 'utf8'))
  if (process.env.CORDISS_SYNTHETIC_VERSION_OVERRIDE === '1') {
    // Only for validating the cutover machinery before the fixed release exists.
    candidate.version = targetVersion
    await writeFile(candidateManifestPath, JSON.stringify(candidate))
  }
  assert.equal(candidate.version, targetVersion)
  const expectedBackend = await readFile(join(release, 'plugins', 'model-services', candidate.entries.backend))
  const oldPackage = join(oldData, 'plugin-manager', 'model-services', 'package')
  const previousPackage = process.env.CORDISS_PREVIOUS_MODEL_PACKAGE
  await cp(previousPackage ?? join(release, 'plugins', 'model-services'), oldPackage, { recursive: true })
  const oldManifestPath = join(oldPackage, 'cordiss.plugin.json')
  const oldManifest = previousPackage ? JSON.parse(await readFile(oldManifestPath, 'utf8')) : { ...candidate, version: previousVersion }
  if (previousPackage) {
    assert.equal(oldManifest.version, previousVersion)
    assert.deepEqual(oldManifest.permissions, candidate.permissions)
    assert.deepEqual(oldManifest.routeScopes ?? [], candidate.routeScopes ?? [])
    assert.deepEqual(oldManifest.configSchema, candidate.configSchema)
  } else {
    delete oldManifest.documentation
    await writeFile(oldManifestPath, JSON.stringify(oldManifest))
  }
  await writeFile(join(oldPackage, oldManifest.entries.backend),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(oldRan)}, 'old backend ran'); throw Error('old backend must never load');`)
  const priorRecord = { enabled: true, permissions: ['device:read'], scopes: [],
    settings: { localEnabled: false, localProvider: 'ollama', localPort: 11434 }, settingsRevision: 7,
    label: 'Synthetic model installation', description: 'fixture' }
  const recordPath = 'plugin-manager/model-services/installed.json'
  await writeFile(join(oldData, recordPath), JSON.stringify(priorRecord), { mode: 0o600 })

  const otherRoot = join(oldData, 'plugin-manager', 'proxy-services')
  await cp(join(release, 'plugins', 'proxy-services'), join(otherRoot, 'package'), { recursive: true })
  const otherManifest = JSON.parse(await readFile(join(otherRoot, 'package', 'cordiss.plugin.json'), 'utf8'))
  await writeFile(join(otherRoot, 'package', otherManifest.entries.backend),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(oldProxyPluginRan)}, 'proxy backend ran'); throw Error('disabled proxy plugin must never load');`)
  const otherRecord = { enabled: false, permissions: otherManifest.permissions, scopes: otherManifest.routeScopes ?? [],
    settings: { refreshSeconds: 25, localEnabled: false, localPort: 9090 }, settingsRevision: 4, label: 'Unrelated proxy fixture' }
  await writeFile(join(otherRoot, 'installed.json'), JSON.stringify(otherRecord), { mode: 0o600 })
  const otherBefore = await treeSummary(otherRoot)

  const proxyDir = join(oldData, 'model-services', 'cli-proxy')
  await mkdir(join(proxyDir, 'auth'), { recursive: true, mode: 0o700 })
  await writeFile(join(proxyDir, 'auth', 'fixture.marker'), 'synthetic auth only\n', { mode: 0o600 })
  const fakeExecutable = `#!/bin/sh\nprintf executed > ${proxyRan}\nexit 1\n`
  const platform = `${process.platform}-${process.arch}`
  await writeFile(join(proxyDir, `cli-proxy-api-8.0.67-${platform}`), fakeExecutable, { mode: 0o700 })
  await writeFile(join(proxyDir, 'config.yaml'), `oauth:\n  auth-dir: ${proxyDir}/auth\nplugins:\n  dir: ${proxyDir}/plugins\n`, { mode: 0o600 })
  const pluginState = await openPluginState(oldData)
  pluginState.forPlugin('model-services').update(value => Object.assign(value, {
    version: 1, upstreams: [{ id: sourceId, name: 'Synthetic', provider: 'cli-proxy', enabled: initiallyEnabled, managed: true,
      baseUrl: `http://127.0.0.1:${port}/v1/`, managementUrl: `http://127.0.0.1:${port}/v8/management/`,
      credential: 'synthetic-api', managementCredential: 'synthetic-management', models: ['fixture-approved', 'fixture-denied'], capabilities: ['chat', 'responses', 'embeddings'] }],
    managedProxy: { version: '8.0.67', binaryPlatform: platform, binaryDigest: hash(fakeExecutable), sourceId,
      port, enabled: initiallyEnabled, apiKey: 'synthetic-api', managementKey: 'synthetic-management' },
    keys: [{ id: oldKeyId, name: 'Synthetic disabled key', digest: hash(fakeToken), enabled: false, ownerId: null,
      models: ['fixture-approved'], quotaTokens: 123, usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00Z' },
    { id: activeKeyId, name: 'Synthetic active key', digest: hash(activeToken), enabled: true, ownerId: null,
      models: ['fixture-approved'], quotaTokens: 123, usedTokens: 0, reservedTokens: 0, createdAt: '2026-01-01T00:00:00Z' }],
    accounts: [], modelScopes: [], modelGroupPolicies: [], records: [], jobs: [], oauthSessions: [],
    legacyModelSnapshot: { [sourceId]: ['fixture-approved'] },
    totals: { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 },
  }))
  pluginState.close()
  const identity = openIdentityStore({ databasePath: join(oldData, 'identity', 'identity.sqlite') })
  await identity.bootstrapAdministrator({ ...user, permissions: administratorPermissions })
  identity.close()
  const sourceState = await readFile(join(oldData, 'plugin-state', 'state.sqlite'))
  const sourceMaster = await readFile(join(oldData, 'plugin-state', 'master.key'))
  const sourceRecord = await readFile(join(oldData, recordPath))
  const selected = await prepareCredentialCutover({ data: oldData, previousRelease: oldRelease, release, stage, modelOnly: true })
  assert.equal(selected.data, join(stage, 'data'))
  assert.deepEqual(await readFile(join(selected.data, 'plugin-state', 'state.sqlite')), sourceState)
  assert.deepEqual(await readFile(join(selected.data, 'plugin-state', 'master.key')), sourceMaster)
  assert.deepEqual(await readFile(join(oldData, recordPath)), sourceRecord)
  assert.deepEqual(await treeSummary(join(selected.data, 'plugin-manager', 'proxy-services')), otherBefore)
  const stagedRecord = JSON.parse(await readFile(join(selected.data, recordPath), 'utf8'))
  const { packageRevision, ...unchanged } = stagedRecord
  assert.deepEqual(unchanged, priorRecord)
  assert.match(packageRevision, /^revision-[A-Za-z0-9]{6}$/)
  const installedPackage = join(selected.data, 'plugin-manager', 'model-services', packageRevision, 'package')
  assert.deepEqual(await readFile(join(installedPackage, candidate.entries.backend)), expectedBackend)
  assert.equal((JSON.parse(await readFile(join(installedPackage, 'cordiss.plugin.json'), 'utf8'))).version, targetVersion)
  await assert.rejects(lstat(oldRan), { code: 'ENOENT' })
  await assert.rejects(lstat(proxyRan), { code: 'ENOENT' })
  await assert.rejects(lstat(oldProxyPluginRan), { code: 'ENOENT' })

  const app = await startApplication({ port: 0, bindHost: '127.0.0.1', dataDirectory: selected.data })
  try {
    const origin = `http://127.0.0.1:${app.address.port}`
    const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(user) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const detail = await fetch(origin + '/v1/plugins/plugin-manager/detail/model-services', { headers: { Cookie: cookie } })
    assert.equal(detail.status, 200)
    const info = await detail.json()
    assert.equal(info.plugin.version, targetVersion)
    assert.deepEqual(info.configuration.value, priorRecord.settings)
    assert.equal(info.configuration.revision, 7)
    const overview = await fetch(origin + '/v1/plugins/model-services/gateway/overview', { headers: { Cookie: cookie } })
    assert.equal(overview.status, 200)
    if (process.env.CORDISS_EXPECT_MANAGED_BLOCK === '1') {
      const headers = { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' }
      const enable = await fetch(origin + '/v1/plugins/model-services/gateway/managed-proxy', {
        method: 'POST', headers, body: '{}' })
      assert.equal(enable.status, Number(process.env.CORDISS_EXPECT_BLOCK_STATUS ?? 503))
      assert.equal((await enable.json()).error, 'managed_proxy_safety_hold')
      const manage = await fetch(origin + `/v1/plugins/model-services/gateway/management/${sourceId}/request`, {
        method: 'POST', headers, body: JSON.stringify({ method: 'GET', path: 'credentials' }) })
      assert.ok([500, 502, 503].includes(manage.status), `expected management egress denial, got ${manage.status}`)
      if (initiallyEnabled) {
        const modelList = await fetch(origin + '/v1/plugins/model-services/v1/models', {
          headers: { Authorization: `Bearer ${activeToken}` } })
        assert.equal(modelList.status, 200)
        const visibleModels = (await modelList.json()).data.map(item => item.id)
        assert.ok(visibleModels.some(id => id.endsWith('fixture-approved')))
        assert.ok(visibleModels.every(id => !id.endsWith('fixture-denied')))
        const forbidden = await fetch(origin + '/v1/plugins/model-services/v1/chat/completions', {
          method: 'POST', headers: { Authorization: `Bearer ${activeToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'fixture-denied', messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1 }) })
        assert.ok([403, 404].includes(forbidden.status), `unexpected access to unapproved model: ${forbidden.status}`)
        const chat = { model: 'fixture-approved', messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 1 }
        const requests = [
          ['chat/completions', chat], ['chat/completions', chat], ['chat/completions', chat],
          ['responses', { model: 'fixture-approved', input: 'synthetic', max_output_tokens: 1 }],
          ['embeddings', { model: 'fixture-approved', input: 'synthetic' }],
        ]
        for (const [path, input] of requests) {
          const result = await fetch(origin + `/v1/plugins/model-services/v1/${path}`, {
            method: 'POST', headers: { Authorization: `Bearer ${activeToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(input) })
          assert.equal(result.status, 503, `expected managed egress denial for ${path}`)
        }
      }
    }
    const activeModels = await fetch(origin + '/v1/plugins/model-services/v1/models', { headers: { Authorization: `Bearer ${activeToken}` } })
    assert.equal(activeModels.status, 200)
    assert.ok((await activeModels.json()).data.every(item => !item.id.endsWith('fixture-denied')))
    const models = await fetch(origin + '/v1/plugins/model-services/v1/models', { headers: { Authorization: `Bearer ${fakeToken}` } })
    assert.equal(models.status, 401)
    // Provider catalog sync starts after one second; wait past that boundary.
    await sleep(1500)
    await assert.rejects(lstat(oldRan), { code: 'ENOENT' })
    await assert.rejects(lstat(proxyRan), { code: 'ENOENT' })
    await assert.rejects(lstat(oldProxyPluginRan), { code: 'ENOENT' })
    assert.equal(received, 0)
  } finally { await app.close() }

  const afterStore = await openPluginState(selected.data)
  const after = afterStore.forPlugin('model-services').read()
  afterStore.close()
  assert.equal(after.managedProxy.enabled, initiallyEnabled)
  const sourceAfter = after.upstreams.find(item => item.id === sourceId)
  assert.equal(sourceAfter.enabled, initiallyEnabled)
  assert.equal(sourceAfter.provider, 'cli-proxy')
  assert.equal(sourceAfter.managed, true)
  const key = after.keys.find(item => item.id === oldKeyId)
  assert.equal(key.enabled, false)
  assert.deepEqual(key.models, ['fixture-approved'])
  assert.equal(key.quotaTokens, 123)
  const activeKey = after.keys.find(item => item.id === activeKeyId)
  assert.equal(activeKey.enabled, true)
  assert.deepEqual(activeKey.models, ['fixture-approved'])
  assert.equal(activeKey.quotaTokens, 123)
  assert.equal(activeKey.usedTokens, 0)
  assert.equal(activeKey.reservedTokens, 0)
  assert.deepEqual(after.records, [])
  assert.deepEqual(after.totals, { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 })
  assert.equal(await readFile(join(selected.data, 'model-services/cli-proxy/auth/fixture.marker'), 'utf8'), 'synthetic auth only\n')
  const db = new DatabaseSync(join(selected.data, 'identity', 'identity.sqlite'), { readOnly: true })
  try {
    const row = db.prepare("SELECT permissions, disabled, legacy_digest FROM plugin_credentials WHERE issuer = 'model-services' AND type = 'model-api' AND id = ?").get(oldKeyId)
    assert.deepEqual(JSON.parse(row.permissions), [])
    assert.equal(row.disabled, 1)
    assert.equal(row.legacy_digest, hash(fakeToken))
    const activeRow = db.prepare("SELECT permissions, disabled, legacy_digest FROM plugin_credentials WHERE issuer = 'model-services' AND type = 'model-api' AND id = ?").get(activeKeyId)
    assert.deepEqual(JSON.parse(activeRow.permissions), [])
    assert.equal(activeRow.disabled, 0)
    assert.equal(activeRow.legacy_digest, hash(activeToken))
  } finally { db.close() }
  assert.deepEqual(await readFile(join(oldData, recordPath)), sourceRecord)
  assert.deepEqual(await treeSummary(join(selected.data, 'plugin-manager', 'proxy-services')), otherBefore)
  assert.deepEqual(await treeSummary(otherRoot), otherBefore)
  assert.deepEqual((await readdir(join(oldData, 'plugin-manager/model-services'))).sort(), ['installed.json', 'package'])
  assert.equal(rejectedExternalFetches, 0, 'the application attempted a non-loopback fetch')
  console.log('PASS: pre-start snapshot upgrade loaded compiled candidate backend; old backend never executed')
  console.log(`PASS: saved grants/settings, managed state (${initiallyEnabled ? 'enabled' : 'disabled'}) and restricted disabled key retained`)
  console.log('PASS: no request reached synthetic occupying listener')
  console.log('PASS: unrelated installed proxy plugin record, file bytes and modes unchanged')
})
