import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openPluginState } from '../src/plugin-state.js'
import { openPlatformInbox } from '../src/platform-inbox.js'

test('inbox isolates recipients, schedules messages and relays opted-in critical alerts safely', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-inbox-'))
  let clock = Date.now(), allowed = true, mailFailure = false, holdNext = null
  const owner = { id: '11111111-1111-4111-8111-111111111111', permissions: ['device:read'] }
  const other = { id: '22222222-2222-4222-8222-222222222222', permissions: [] }
  const deliveries = []
  let store = await openPluginState(directory)
  let inbox = await openPlatformInbox({ dataDirectory: directory, state: store.forPlugin('platform-inbox'),
    canReceive: (id, permission) => allowed && id === owner.id && (!permission || permission === 'device:read'),
    now: () => clock, transportFactory: options => ({ sendMail: async message => {
      deliveries.push({ options, message })
      if (holdNext) { const hold = holdNext; holdNext = null; hold.started(); await hold.wait }
      if (mailFailure) throw new Error('simulated interrupted SMTP')
      return { accepted: [message.to] }
    } }) })
  t.after(async () => { inbox.close(); store.close(); await rm(directory, { force: true, recursive: true }) })

  const scheduled = inbox.forPlugin('fixture').send({ userId: owner.id, title: 'Scheduled', body: 'Fixture', deliverAt: clock + 20_000 })
  assert.equal(inbox.list(owner).messages.length, 0)
  clock += 20_000
  assert.equal(inbox.list(owner).unread, 1)
  assert.equal(inbox.list(other).messages.length, 0)
  assert.equal(inbox.markRead(other, scheduled.id), false)
  assert.equal(inbox.markRead(owner, scheduled.id), true)
  assert.equal(inbox.list(owner).unread, 0)
  assert.throws(() => inbox.forPlugin('fixture').send({ userId: other.id, title: 'x', body: 'x' }), TypeError)

  inbox.savePreferences(owner, { email: 'recipient@example.test', enabled: true })
  const input = { smtp: { enabled: true, host: 'smtp.example.test', port: 587, secure: false,
    from: 'sender@example.test', username: 'fixture', password: 'private-fixture-secret' },
    memory: { enabled: true, threshold: 90, seconds: 10, cooldownMinutes: 1 } }
  inbox.saveMailSettings(input)
  assert.equal(inbox.mailSettings().smtp.hasPassword, true)
  assert.equal(JSON.stringify(inbox.mailSettings()).includes('private-fixture-secret'), false)
  const beforeSmtp = inbox.mailSettings().smtp
  inbox.saveMailSettings({ memory: { ...input.memory, threshold: 95 } })
  assert.deepEqual(inbox.mailSettings().smtp, beforeSmtp, 'Saving alert settings preserves sender and credentials')
  const { password, ...smtpWithoutPassword } = input.smtp
  inbox.saveMailSettings({ smtp: { ...smtpWithoutPassword, port: 465 } })
  assert.equal(inbox.mailSettings().memory.threshold, 95, 'Saving sender settings preserves alerts')
  assert.equal(inbox.mailSettings().smtp.hasPassword, true)
  assert.throws(() => inbox.saveMailSettings({ memory: { ...input.memory, threshold: 1000 } }), TypeError)
  assert.equal(inbox.mailSettings().memory.threshold, 95, 'Invalid partial updates are not committed')
  inbox.saveMailSettings(input)
  inbox.observeMemory({ totalBytes: 100, usedBytes: 95 })
  clock += 10_000
  inbox.observeMemory({ totalBytes: 100, usedBytes: 95 })
  assert.equal(inbox.list(owner).messages[0].priority, 'critical')
  assert.equal(inbox.list(other).messages.length, 0, 'Restricted system alerts are not visible to other users')
  await inbox.flush()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].options.requireTLS, true)
  assert.equal(deliveries[0].message.to, 'recipient@example.test')
  assert.equal(inbox.list(owner).messages[0].mailState, 'sent')
  await inbox.flush()
  assert.equal(deliveries.length, 1, 'A delivered alert is not replayed')
  mailFailure = true
  const uncertain = inbox.forPlugin('fixture').send({ userId: owner.id, title: 'Uncertain delivery', body: 'Fixture', priority: 'critical' })
  await inbox.flush()
  assert.equal(inbox.list(owner).messages.find(message => message.id === uncertain.id).mailState, 'uncertain')
  await inbox.flush()
  assert.equal(deliveries.length, 2, 'An uncertain SMTP submission is not replayed')
  mailFailure = false
  let release, signalStarted
  const wait = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { signalStarted = resolve })
  holdNext = { wait, started: signalStarted }
  const first = inbox.forPlugin('fixture').send({ userId: owner.id, title: 'First', body: 'Fixture', priority: 'critical' })
  const second = inbox.forPlugin('fixture').send({ userId: owner.id, title: 'Second', body: 'Fixture', priority: 'critical' })
  const flushing = inbox.flush()
  await started
  const cancelled = deliveries.at(-1).message.subject === 'First' ? second : first
  inbox.savePreferences(owner, { email: 'recipient@example.test', enabled: false })
  release()
  await flushing
  assert.equal(inbox.list(owner).messages.find(message => message.id === cancelled.id).mailState, 'cancelled')
  inbox.savePreferences(owner, { email: 'recipient@example.test', enabled: true })
  await inbox.flush()
  assert.equal(deliveries.length, 3, 'A cancelled delivery is not sent after opting in again')
  clock += 10_000
  inbox.observeMemory({ totalBytes: 100, usedBytes: 95 })
  clock += 10_000
  inbox.observeMemory({ totalBytes: 100, usedBytes: 95 })
  assert.equal(deliveries.length, 3, 'Cooldown suppresses repeated alerts')

  allowed = false
  clock += 60_000
  inbox.observeMemory({ totalBytes: 100, usedBytes: 95 })
  clock += 10_000
  inbox.observeMemory({ totalBytes: 100, usedBytes: 95 })
  await inbox.flush()
  assert.equal(deliveries.length, 3, 'Permission is rechecked before sending')
  allowed = true
  const afterRestart = inbox.forPlugin('fixture').send({ userId: owner.id, title: 'After restart', body: 'Scheduled', deliverAt: clock + 30_000 })
  inbox.close(); store.close()
  assert.equal((await readFile(join(directory, 'plugin-state', 'state.sqlite'))).includes(Buffer.from('private-fixture-secret')), false)
  store = await openPluginState(directory)
  inbox = await openPlatformInbox({ dataDirectory: directory, state: store.forPlugin('platform-inbox'),
    canReceive: () => true, now: () => clock, transportFactory: () => ({ sendMail: async () => {} }) })
  assert.ok(inbox.list(owner).messages.some(message => message.id === scheduled.id && message.read))
  assert.equal(inbox.list(owner).messages.some(message => message.id === afterRestart.id), false)
  clock += 30_000
  assert.equal(inbox.list(owner).messages.some(message => message.id === afterRestart.id), true)
  assert.equal(inbox.preferences(owner).email, 'recipient@example.test')
})
