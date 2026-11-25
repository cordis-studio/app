import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionStore } from '../web/src/platform-client.js'

const principal = id => ({ id, kind: 'user', credential: { kind: 'session' }, permissions: ['storage:read'] })
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('session refresh preserves verified state only for temporary failures and invalid replies', async t => {
  const oldWindow = globalThis.window, oldFetch = globalThis.fetch, oldChannel = globalThis.BroadcastChannel
  const requests = [], channels = []
  globalThis.window = { location: { origin: 'http://session-fixture.invalid' } }
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => requests.push({ url: String(url), options, resolve, reject }))
  globalThis.BroadcastChannel = class {
    constructor() { this.sent = []; channels.push(this) }
    postMessage(value) { this.sent.push(value) }
    close() {}
    remote() { this.onmessage?.({ data: { changed: true } }) }
  }
  t.after(() => { globalThis.window = oldWindow; globalThis.fetch = oldFetch; globalThis.BroadcastChannel = oldChannel })
  const store = createSessionStore()
  const stop = store.subscribe(() => {})
  t.after(stop)
  const pending = () => requests.at(-1)
  async function answer(payload, status = 200) {
    const action = store.me()
    pending().resolve(json(payload, status))
    return action
  }
  const unavailable = async reply => {
    const action = store.me()
    reply(pending())
    await assert.rejects(action)
  }

  await unavailable(call => call.reject(new TypeError('synthetic network failure')))
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(store.getSnapshot().unavailable, true)
  const profile = { username: 'fixture-a' }
  await answer({ principal: principal('a'), profile })
  for (const respond of [
    call => call.reject(new TypeError('synthetic network failure')),
    call => call.resolve(json({ error: 'unavailable' }, 503)),
    call => call.resolve(json({})),
    call => call.resolve(json({ principal: principal('a'), profile: { avatar: 3 } })),
  ]) {
    await unavailable(respond)
    assert.equal(store.getSnapshot().principal.id, 'a')
    assert.deepEqual(store.getSnapshot().profile, profile)
    assert.equal(store.getSnapshot().unavailable, true)
    await answer({ principal: principal('a'), profile })
    assert.equal(store.getSnapshot().unavailable, false)
  }

  for (const changed of [
    { principal: { id: 'a' } },
    { principal: { ...principal('a'), credential: {} } },
    { principal: principal('different-user'), profile: { avatar: 3 } },
    { principal: { ...principal('a'), credential: { kind: 'api-key' } }, profile: { avatar: 3 } },
  ]) {
    await unavailable(call => call.resolve(json(changed)))
    assert.equal(store.getSnapshot().principal, null, 'an explicit identity change clears the prior session even if the reply is malformed')
    assert.equal(store.getSnapshot().profile, null)
    await answer({ principal: principal('a'), profile })
  }

  await answer({ principal: { ...principal('a'), credential: { kind: 'api-key' } } })
  assert.equal(store.getSnapshot().principal.credential.kind, 'api-key')
  await answer({ principal: principal('a'), profile })

  for (const status of [401, 403]) {
    await unavailable(call => call.resolve(json({ error: 'forbidden' }, status)))
    assert.equal(store.getSnapshot().principal, null)
    assert.equal(store.getSnapshot().unavailable, false)
    await answer({ principal: principal('a'), profile })
  }
  await answer({ principal: null, profile: 'invalid-profile' })
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(store.getSnapshot().profile, null)
  await answer({ principal: principal('a'), profile })

  const older = store.me(), olderRequest = pending()
  const newer = store.me(), newerRequest = pending()
  newerRequest.resolve(json({ principal: principal('b') }))
  await newer
  olderRequest.resolve(json({ principal: principal('a') }))
  await older
  assert.equal(store.getSnapshot().principal.id, 'b')
  const olderDenied = store.me(), olderDeniedRequest = pending()
  const latest = store.me(), latestRequest = pending()
  latestRequest.resolve(json({ principal: principal('b') }))
  await latest
  olderDeniedRequest.resolve(json({ error: 'forbidden' }, 401))
  await assert.rejects(olderDenied)
  assert.equal(store.getSnapshot().principal.id, 'b', 'an old denial cannot erase a newer validated session')
  const aborted = new AbortController()
  const ignored = store.me({ signal: aborted.signal }), ignoredRequest = pending()
  aborted.abort()
  ignoredRequest.resolve(json({ principal: principal('a') }))
  await ignored
  assert.equal(store.getSnapshot().principal.id, 'b')

  const logout = store.logout()
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(store.getSnapshot().logoutState, 'pending')
  pending().resolve(json({ error: 'unavailable' }, 503))
  await assert.rejects(logout)
  assert.equal(store.getSnapshot().logoutState, 'failed')
  const beforeFocus = requests.length
  await assert.rejects(store.me())
  channels[0].remote()
  await tick()
  assert.equal(requests.length, beforeFocus)
  assert.equal(store.getSnapshot().logoutState, 'failed')
  const retry = store.logout()
  pending().resolve(json({ ok: true }))
  await retry
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(store.getSnapshot().logoutState, null)
  assert.equal(channels[0].sent.length, 1)

  await answer({ principal: principal('a') })
  const login = store.login({ username: 'fixture', password: 'not-a-real-password' })
  const loginRequest = pending()
  channels[0].remote()
  assert.equal(store.getSnapshot().principal, null)
  loginRequest.resolve(json({ principal: principal('b') }))
  await login
  assert.equal(channels[0].sent.length, 2, 'successful change broadcasts even when a remote event raced it')
  assert.equal(store.getSnapshot().principal, null, 'do not restore a response superseded by a remote change')
  pending().resolve(json({ principal: principal('c') }))
  await tick()
  assert.equal(store.getSnapshot().principal.id, 'c')

  const racingLogout = store.logout()
  const racingLogoutRequest = pending()
  channels[0].remote()
  assert.equal(store.getSnapshot().principal, null)
  racingLogoutRequest.resolve(json({ ok: true }))
  await racingLogout
  assert.equal(channels[0].sent.length, 3, 'successful logout also broadcasts when a remote event races it')
  assert.equal(store.getSnapshot().principal, null)
  pending().resolve(json({ principal: null }))
  await tick()
  assert.equal(store.getSnapshot().logoutState, null)
  assert.equal(store.getSnapshot().principal, null)

  await answer({ principal: principal('c') })
  const invalidLogin = store.login({ username: 'fixture', password: 'not-a-real-password' })
  assert.equal(store.getSnapshot().principal, null)
  pending().resolve(json({ principal: { id: 'incomplete' } }))
  await assert.rejects(invalidLogin)
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(channels[0].sent.length, 4, 'a malformed successful login still announces its possibly changed cookie')
})

test('remote changes hide prior identity until the latest check completes, including cancellation and logout races', async t => {
  const oldWindow = globalThis.window, oldFetch = globalThis.fetch, oldChannel = globalThis.BroadcastChannel
  const requests = [], channels = []
  globalThis.window = { location: { origin: 'http://session-fixture.invalid' } }
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => requests.push({ url: String(url), options, resolve, reject }))
  globalThis.BroadcastChannel = class {
    constructor() { channels.push(this) }
    postMessage() {}
    close() {}
    remote() { this.onmessage?.({ data: { changed: true } }) }
  }
  t.after(() => { globalThis.window = oldWindow; globalThis.fetch = oldFetch; globalThis.BroadcastChannel = oldChannel })
  const store = createSessionStore()
  const stop = store.subscribe(() => {})
  t.after(stop)
  async function answer(value) {
    const operation = store.me()
    requests.at(-1).resolve(json({ principal: value }))
    return operation
  }
  await answer(principal('first'))
  channels[0].remote()
  const older = requests.at(-1)
  assert.equal(store.getSnapshot().checked, false)
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(store.getSnapshot().profile, null)
  const controller = new AbortController()
  const cancelled = store.me({signal:controller.signal})
  const newer = requests.at(-1)
  controller.abort()
  newer.reject(new DOMException('cancelled', 'AbortError'))
  await assert.rejects(cancelled, {name:'AbortError'})
  await tick()
  const fallback = requests.at(-1)
  assert.notEqual(fallback, newer)
  older.resolve(json({principal:principal('old')}))
  await tick()
  assert.equal(store.getSnapshot().checked, false, 'stale successful reply cannot restore the old identity')
  fallback.resolve(json({principal:principal('second')}))
  await tick()
  assert.equal(store.getSnapshot().principal.id, 'second')
  assert.equal(store.getSnapshot().checked, true)

  channels[0].remote()
  requests.at(-1).resolve(json({error:'unavailable'},503))
  await tick()
  assert.equal(store.getSnapshot().checked, true)
  assert.equal(store.getSnapshot().principal, null)
  assert.equal(store.getSnapshot().unavailable, true, 'a failed remote recheck must not restore the old account')
  await answer(principal('second'))

  channels[0].remote()
  const stale = requests.at(-1)
  const logout = store.logout()
  const logoutRequest = requests.at(-1)
  assert.equal(store.getSnapshot().logoutState, 'pending')
  stale.resolve(json({principal:principal('second')}))
  await tick()
  assert.equal(store.getSnapshot().principal, null)
  logoutRequest.resolve(json({error:'unavailable'},503))
  await assert.rejects(logout)
  assert.equal(store.getSnapshot().logoutState, 'failed')
  const count = requests.length
  channels[0].remote()
  await tick()
  assert.equal(requests.length, count, 'remote changes cannot silently retry a failed logout')
  assert.equal(store.getSnapshot().logoutState, 'failed')
  assert.equal(store.getSnapshot().principal, null)
})
