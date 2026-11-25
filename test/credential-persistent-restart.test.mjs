import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/store.js'
import { restoreLegacyPlatformKeys } from '../plugins/identity/test/fixtures/legacy-platform-db.js'
import { prepareCredentialCutover, selectCredentialCutover } from '../scripts/credential-cutover.mjs'

const password = 'synthetic release rehearsal password'
const execute = promisify(execFile)
const packages = {
  'model-services': ['1.11.4', '1.12.0', 'createModelServicesPlugin'],
  'proxy-services': ['1.9.1', '1.10.0', 'createProxyServicesPlugin'],
}

async function releasePackage(root, id, version, factory, v1) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const manifest = { id, version, sdkVersion: '1.0.0', entries: { backend: 'backend.mjs' }, permissions: ['device:read'] }
  await writeFile(join(root, 'cordiss.plugin.json'), JSON.stringify(manifest), { mode: 0o600 })
  await writeFile(join(root, 'backend.mjs'), `export function ${factory}() {}\n${v1 ? 'export const credentialContractVersion = 1\n' : ''}`)
  return manifest
}

for (const placement of ['previous', 'current-project']) {
  test(`published cutover restarts via ${placement} data and preserves revocation in a NAS copy`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cordiss-cutover-restart-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const previousRelease = join(root, 'previous')
    const release = join(root, 'candidate')
    const data = join(placement === 'current-project' ? release : previousRelease, 'data')
    const stage = join(root, 'staging')
    for (const folder of [previousRelease, release]) {
      await mkdir(join(folder, 'src'), { recursive: true })
      const dependency = join(folder, 'node_modules', 'release-local-fixture')
      await mkdir(dependency, { recursive: true })
      await writeFile(join(dependency, 'index.js'), `module.exports = ${JSON.stringify(basename(folder))}`)
      await writeFile(join(folder, 'src/main.js'), `
        const { join } = require('node:path')
        const { DatabaseSync } = require('node:sqlite')
        const origin = process.env.CORDISS_DATA_DIR ?? join(__dirname, '..', 'data')
        const db = new DatabaseSync(join(origin, 'identity', 'identity.sqlite'), { readOnly: true })
        try { console.log(JSON.stringify([require('release-local-fixture'), db.prepare('PRAGMA user_version').get().user_version])) }
        finally { db.close() }
      `)
    }
    for (const [id, [previous, next, factory]] of Object.entries(packages)) {
      const rootForPlugin = join(data, 'plugin-manager', id)
      const oldManifest = await releasePackage(join(rootForPlugin, 'revision-frozen', 'package'), id, previous, factory, false)
      await releasePackage(join(release, 'plugins', id), id, next, factory, true)
      await writeFile(join(rootForPlugin, 'installed.json'), JSON.stringify({
        enabled: true, packageRevision: 'revision-frozen', permissions: oldManifest.permissions, scopes: [],
      }), { mode: 0o600 })
    }
    await mkdir(join(data, 'plugin-state'), { recursive: true, mode: 0o700 })
    await writeFile(join(data, 'plugin-state/state.sqlite'), 'synthetic opaque state', { mode: 0o600 })
    await writeFile(join(data, 'plugin-state/master.key'), Buffer.alloc(32), { mode: 0o600 })
    const identityPath = base => join(base, 'identity', 'identity.sqlite')
    const legacyPath = identityPath(data)
    const legacy = openIdentityStore({ databasePath: legacyPath })
    const admin = await legacy.bootstrapAdministrator({ username: 'rehearsal', password, permissions: ['example:read'] })
    const session = await legacy.login({ username: admin.username, password })
    const known = legacy.createKey(session.principal, { name: 'Synthetic legacy key', permissions: ['example:read'] })
    legacy.close()
    const previousDatabase = new DatabaseSync(legacyPath)
    restoreLegacyPlatformKeys(previousDatabase)
    previousDatabase.exec('ALTER TABLE sessions DROP COLUMN origin; PRAGMA user_version = 10')
    previousDatabase.close()

    const argumentsForCutover = { data, previousRelease, release, stage }
    async function launch(folder, override) {
      const cwd = folder
      const env = override ? { CORDISS_DATA_DIR: override } : {}
      const { stdout } = await execute(process.execPath, ['src/main.js'], { cwd, env })
      return JSON.parse(stdout)
    }
    if (placement === 'current-project') {
      await assert.rejects(prepareCredentialCutover(argumentsForCutover, { afterStagePlugin() { throw new Error('synthetic interrupted preparation') } }), /interrupted/)
      assert.deepEqual(await launch(previousRelease, data), ['previous', 10])
    }
    const selected = await prepareCredentialCutover(argumentsForCutover)
    const candidate = openIdentityStore({ databasePath: identityPath(selected.data) })
    const owner = candidate.resolveSession(session.token)
    assert.equal(candidate.resolveApiKey(known.token)?.id, admin.id)
    const proxy = candidate.credentialCenter.forPlugin('proxy-services')
    const [link, basic] = proxy.issueBatch(['proxy-subscription', 'proxy-connect'].map(type => ({
      type, subjectId: admin.id, name: 'Synthetic proxy pair', resourceId: 'proxy-fixture',
    })))
    candidate.revokeKey(owner, { id: known.key.id })
    candidate.close()

    if (placement === 'current-project') {
      await assert.rejects(selectCredentialCutover(stage, 'publish', { afterPublishStep(step) {
        if (step === 'archive') throw new Error('synthetic interrupted publication')
      } }), /interrupted/)
      await assert.rejects(selectCredentialCutover(stage, 'selection'))
    }
    await selectCredentialCutover(stage, 'publish')
    assert.deepEqual(await launch(release), ['candidate', 12])
    assert.deepEqual(await launch(release, data), ['candidate', 12])
    await assert.rejects(selectCredentialCutover(stage, 'restore'))
    assert.equal(await realpath(data), await realpath(join(release, 'data')))
    for (const normalPath of [data, join(release, 'data')]) {
      const restarted = openIdentityStore({ databasePath: identityPath(normalPath) })
      try {
        assert.equal(restarted.resolveApiKey(known.token), null)
        const restored = restarted.credentialCenter.forPlugin('proxy-services')
        assert.equal(restored.resolve(link.credential.type, link.token)?.id, link.credential.id)
        assert.equal(restored.resolve(basic.credential.type, basic.token)?.id, basic.credential.id)
      } finally { restarted.close() }
    }

    // A full stopped backup copies the authoritative tree, following the root
    // selector and keeping the identity pair inside it.
    const nas = join(root, `nas-${basename(stage)}`)
    const { cp } = await import('node:fs/promises')
    await cp(await realpath(data), nas, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
    const migrated = openIdentityStore({ databasePath: identityPath(nas) })
    try {
      assert.equal(migrated.resolveApiKey(known.token), null)
      assert.equal(migrated.credentialCenter.forPlugin('proxy-services').reveal(link.credential.type, link.credential.id) === link.token, true)
    } finally { migrated.close() }
  })
}
