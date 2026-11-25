import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCloudBackups } from '../plugins/external-storage/cloud-backup.js'

const ownerId = '11111111-1111-4111-8111-111111111111'
const dueId = '22222222-2222-4222-8222-222222222222'
const runningId = '33333333-3333-4333-8333-333333333333'
const principal = { id: ownerId, kind: 'user', credential: { kind: 'session' }, permissions: ['storage:read', 'tasks:start'] }

function fixture() {
  const makePlan = (id, lastStatus) => ({ id, ownerId, folderId: dueId, name: 'synthetic', sourceId: 'fixture',
    sourceGrant: 'synthetic-grant', intervalHours: 24, enabled: true, nextAt: 10, lastStatus, lastFinishedAt: null,
    token: 'synthetic-token', keyId: 'synthetic-key' })
  const root = { cloudBackupPlans: [makePlan(dueId, null), makePlan(runningId, 'running')] }
  const source = { id: 'fixture', type: 'google-drive', subjects: [ownerId], google: { grantId: 'synthetic-grant' } }
  const actions = new Map(), routes = new Map()
  let clean, updates = 0, starts = 0, outbound = 0
  const store = { read: () => structuredClone(root), update: fn => { updates++; return fn(root) } }
  const ctx = { platformActions: { register: (name, _, fn) => actions.set(name, fn) },
    platformRoutes: { register: (name, _, fn) => routes.set(name, fn) },
    platformTasks: { start: async () => { starts++ } },
    effect: fn => { clean = fn() } }
  const lifecycle = new AbortController()
  registerCloudBackups(ctx, { store, locations: () => [source], visible: () => true, sameConnection: () => true,
    fetcher: () => { outbound++; throw new Error('unexpected outbound request') }, google: {}, lifecycle,
    getBackupDelegation: () => ({ resolve: () => principal }), respond: (status, body) => ({ status, body }) })
  return { root, actions, routes, counts: () => ({ updates, starts, outbound }), close: () => { clean?.(); lifecycle.abort() } }
}

test('maintenance freezes plans and blocks manual actions and scheduled work', async t => {
  const previous = process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE
  process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = '1'
  t.after(() => { if (previous === undefined) delete process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE; else process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = previous })
  const f = fixture(); t.after(() => f.close())
  const original = structuredClone(f.root)
  assert.equal(f.routes.get('backup-plans')({ url: 'http://localhost/' }, { principal }).schedulerPaused, true)
  for (const name of ['create-backup-plan', 'remove-backup-plan', 'set-backup-plan', 'set-location-backup-plan', 'run-backup-plan']) {
    await assert.rejects(f.actions.get(name)({ input: { id: dueId }, principal, reauthorize: async () => true }),
      error => error.code === 'backup_maintenance' && error.status === 503, name)
  }
  await delay(1200)
  assert.deepEqual(f.root, original)
  assert.deepEqual(f.counts(), { updates: 0, starts: 0, outbound: 0 })
})

test('normal startup recovers interrupted plans and launches an overdue plan', async t => {
  const previous = process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE
  process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = '0'
  t.after(() => { if (previous === undefined) delete process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE; else process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = previous })
  const f = fixture(); t.after(() => f.close())
  assert.equal(f.routes.get('backup-plans')({ url: 'http://localhost/' }, { principal }).schedulerPaused, false)
  assert.equal(f.root.cloudBackupPlans[1].lastStatus, 'interrupted')
  assert.ok(f.root.cloudBackupPlans[1].nextAt > Date.now())
  await delay(1200)
  assert.equal(f.counts().starts, 1)
  assert.equal(f.counts().outbound, 0)
  assert.equal(f.root.cloudBackupPlans[0].lastStatus, 'running')
})

test('an unexpected configured value fails closed', t => {
  const previous = process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE
  process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = ''
  t.after(() => { if (previous === undefined) delete process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE; else process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE = previous })
  const f = fixture(); t.after(() => f.close())
  assert.equal(f.routes.get('backup-plans')({ url: 'http://localhost/' }, { principal }).schedulerPaused, true)
  assert.equal(f.counts().updates, 0)
})
