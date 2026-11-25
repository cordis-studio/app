import assert from 'node:assert/strict'
import { request } from 'node:http'
import test from 'node:test'
import { createManagedOAuthRelay } from '../plugins/model-services/managed-oauth-relay.js'

const specs = { codex: { host: 'localhost', port: 0, path: '/auth/callback' }, devin: { host: '127.0.0.1', port: 0, path: '/callback' } }
function get(ticket, path, host = new URL(ticket.redirectUri).host) {
  const url = new URL(ticket.redirectUri)
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: url.port, path, headers: { host }, agent: false }, response => {
      let data = ''; response.on('data', value => { data += value }); response.on('end', () => resolve({ status: response.statusCode, data, headers: response.headers }))
    })
    req.on('error', reject); req.end()
  })
}

test('relay binds locally, checks state, consumes once, and never reflects code', async t => {
  const relay = createManagedOAuthRelay({ callbackSpecs: specs, timeoutMs: 3000 }); t.after(() => relay.close())
  const ticket = await relay.reserve('codex')
  await assert.rejects(relay.reserve('codex'))
  const session = { id: 'session', state: 'state-secret', sourceId: 'source', ownerId: 'owner', generation: 'gen-1' }
  ticket.activate(session)
  assert.equal((await get(ticket, '/auth/callback?state=wrong&code=synthetic')).status, 400)
  assert.equal((await get(ticket, '/auth/callback?state=state-secret&state=state-secret&code=synthetic')).status, 400)
  assert.equal((await get(ticket, '/wrong?state=state-secret&code=synthetic')).status, 400)
  assert.equal((await get(ticket, '/auth/callback?state=state-secret&code=synthetic', 'untrusted.invalid')).status, 400)
  const received = await get(ticket, '/auth/callback?state=state-secret&code=synthetic')
  assert.equal(received.status, 200); assert(!received.data.includes('synthetic')); assert.equal(received.headers['cache-control'], 'no-store')
  assert(!relay.hasPayload({ ...session, ownerId: 'other' })); assert(!relay.hasPayload({ ...session, generation: 'gen-2' }))
  assert(relay.hasPayload(session)); assert.deepEqual(relay.take(session), { state: 'state-secret', code: 'synthetic' })
  assert.equal(relay.take(session), null)
  const next = await relay.reserve('codex'); next.cancel()
})

test('cancellation and expiry release the listener and discard callbacks', async t => {
  const relay = createManagedOAuthRelay({ callbackSpecs: specs, timeoutMs: 30 }); t.after(() => relay.close())
  const first = await relay.reserve('devin'); first.activate({ id: 'a', state: 's', sourceId: 'p', ownerId: 'u', generation: 'g' })
  relay.cancel('a'); assert.equal(relay.hasPayload({ id: 'a', state: 's', sourceId: 'p', ownerId: 'u', generation: 'g' }), false)
  const second = await relay.reserve('devin'); second.activate({ id: 'b', state: 's', sourceId: 'p', ownerId: 'u', generation: 'g' })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(relay.hasPayload({ id: 'b', state: 's', sourceId: 'p', ownerId: 'u', generation: 'g' }), false)
  const third = await relay.reserve('devin'); third.cancel()
})

test('an occupied callback port fails closed and releases a partial bind', async t => {
  const { createServer } = await import('node:net')
  const blocker = createServer()
  await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen({ host: '::1', port: 0, ipv6Only: true }, resolve) })
  t.after(() => new Promise(resolve => blocker.close(resolve)))
  const port = blocker.address().port
  const relay = createManagedOAuthRelay({ callbackSpecs: { codex: { host: 'localhost', port, path: '/auth/callback' } } })
  t.after(() => relay.close())
  await assert.rejects(relay.reserve('codex'))
  const probe = createServer()
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen({ host: '127.0.0.1', port }, resolve) })
  await new Promise(resolve => probe.close(resolve))
})
