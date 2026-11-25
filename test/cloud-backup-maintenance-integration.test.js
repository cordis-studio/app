import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'
import { openPluginState } from '../src/plugin-state.js'

test('migration startup leaves real encrypted plan records unchanged and rejects manual execution', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-backup-maintenance-'))
  const previous = process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE
  const originalFetch = globalThis.fetch
  let app, outbound = 0
  t.after(async () => {
    await app?.close()
    globalThis.fetch = originalFetch
    if (previous === undefined) delete process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE
    else process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = previous
    await rm(dir, { recursive: true, force: true })
  })
  const credentials = { username: 'maintenance-admin', password: 'synthetic-maintenance-password' }
  const identity = openIdentityStore({ databasePath: join(dir, 'identity/identity.sqlite') })
  const owner = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions })
  const session = await identity.login(credentials)
  const key = identity.createKey(session.principal, { name: 'synthetic', permissions: ['storage:read', 'tasks:start'], expiresInDays: 0 }, { selfOnly: true })
  identity.close()
  const source = { id: 'fixture-drive', label: 'Synthetic', type: 'google-drive', subjects: [owner.id], revision: 1,
    google: { clientId: 'synthetic', refreshToken: 'synthetic', grantId: 'synthetic-grant' } }
  const plan = lastStatus => ({ id: randomUUID(), ownerId: owner.id, folderId: randomUUID(), name: 'Synthetic', sourceId: source.id,
    sourceGrant: source.google.grantId, intervalHours: 24, enabled: true, nextAt: 10,
    lastStatus, lastFinishedAt: null, token: key.token, keyId: key.key.id })
  const savedPlans = [plan(null), plan('running')]
  const state = await openPluginState(dir)
  state.forPlugin('external-storage').update(root => Object.assign(root, { version: 1, overrides: [source], removed: [], cloudBackupPlans: savedPlans }))
  state.close()
  globalThis.fetch = (input, options) => {
    const target = new URL(typeof input === 'string' ? input : input.href ?? input.url)
    if (!['127.0.0.1', 'localhost'].includes(target.hostname)) { outbound++; throw new Error('unexpected external network') }
    return originalFetch(input, options)
  }
  process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = '1'
  app = await startApplication({ port: 0, dataDirectory: dir, pluginStore: [] })
  const origin = `http://127.0.0.1:${app.address.port}`
  const login = await fetch(origin + '/v1/plugins/identity/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const response = await fetch(origin + '/v1/plugins/external-storage/backup-plans', { headers: { Cookie: cookie } })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).schedulerPaused, true)
  const run = await fetch(origin + '/v1/actions/external-storage.run-backup-plan', { method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ input: { id: savedPlans[0].id } }) })
  assert.equal(run.status, 503)
  await delay(1200)
  await app.close(); app = undefined
  const readback = await openPluginState(dir)
  const result = readback.forPlugin('external-storage').read().cloudBackupPlans
  readback.close()
  assert.deepEqual(result, savedPlans)
  assert.equal(outbound, 0)
})
