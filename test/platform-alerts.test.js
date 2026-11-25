import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openPluginState } from '../src/plugin-state.js'
import { openPlatformInbox } from '../src/platform-inbox.js'

test('custom rules persist, can be tested without sending, and deliver through the existing inbox', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-alerts-'))
  const owner = { id: '11111111-1111-4111-8111-111111111111', permissions: ['device:read'] }
  let store = await openPluginState(directory), inbox, clock = Date.now()
  t.after(async () => { inbox?.close(); store?.close(); await rm(directory, { recursive: true, force: true }) })
  const open = () => openPlatformInbox({ dataDirectory: directory, state: store.forPlugin('platform-inbox'),
    canReceive: (id, permission) => id === owner.id && (!permission || permission === 'device:read'), now: () => clock })
  inbox = await open()
  const saved = inbox.saveAlertRule({ name: 'Fixture', kind: 'custom', enabled: false, threshold: 90, seconds: 0,
    cooldownMinutes: 1, script: "notify({ title: 'Fixture alert', body: 'Synthetic data', priority: 'critical' })" }).rule
  const { status, lastAlertAt, ...input } = saved
  assert.deepEqual(await inbox.testAlertRule(input), { ok: true, matched: true })
  assert.equal(inbox.list(owner).messages.length, 0, 'testing does not send a notification')
  inbox.saveAlertRule({ ...input, enabled: true })
  inbox.observeSnapshot({ sampledAt: clock, cpu: { usage: .5 } })
  for (let i = 0; i < 100 && inbox.list(owner).messages.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(inbox.list(owner).messages[0].title, 'Fixture alert')
  clock += 10_000; inbox.observeSnapshot({ sampledAt: clock })
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(inbox.list(owner).messages.length, 1, 'cooldown prevents duplicate notifications')
  inbox.close(); store.close()
  store = await openPluginState(directory); inbox = await open()
  assert.equal(inbox.alertRules().rules.find(rule => rule.id === saved.id).enabled, true)
  assert.equal(inbox.list(owner).messages.length, 1)
})
