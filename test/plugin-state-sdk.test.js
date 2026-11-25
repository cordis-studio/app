import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createHost } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const manifest = id => ({ id, version: '1.0.0', sdkVersion: '1.0.0', entries: { backend: 'dist/backend.mjs' } })

test('SDK state is scoped, transactional and revoked on unload; bearer forwarding is explicit and rejects duplicates', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-plugin-state-'))
  const pluginState = await openPluginState(directory)
  const host = await createHost({ pluginState })
  t.after(async () => { await host.close(); pluginState.close(); await rm(directory, { recursive: true, force: true }) })
  const handles = new Map()
  const mount = id => mountServerPlugin(host, manifest(id), { id, setup(ctx) {
    handles.set(id, ctx.pluginState)
    ctx.route('bearer', { public: true, bearer: true }, req => ({ token: req.bearerToken }))
    ctx.route('ordinary', { public: true }, req => ({ token: req.bearerToken ?? null, authorization: req.headers.authorization ?? null }))
    ctx.route('stream', { public: true }, () => ctx.respond(201, Readable.from(['first', 'second']), { 'Content-Type': 'text/plain' }))
    ctx.route('limited', { public: true, method: 'POST', body: 'json', maxBodyBytes: 8 }, (_req, { input }) => input)
  } })
  const stopA = await mount('fixture-a')
  await mount('fixture-b')
  const a = handles.get('fixture-a')
  const b = handles.get('fixture-b')
  a.update(value => { value.message = 'A'; value.number = 1 })
  b.update(value => { value.message = 'B' })
  assert.deepEqual(a.read(), { message: 'A', number: 1 })
  assert.deepEqual(a.readWithRevision(), { state: a.read(), revision: a.revision() })
  assert.deepEqual(b.read(), { message: 'B' })
  assert.throws(() => a.update(value => { value.number = 2; throw new Error('abort') }), /abort/)
  assert.equal(a.read().number, 1)
  assert.throws(() => a.update(async value => { value.number = 3 }), /synchronous/)
  assert.equal(a.read().number, 1)
  const address = await host.listen(0)
  const base = `http://127.0.0.1:${address.port}/v1/plugins/fixture-a/`
  assert.deepEqual(await (await fetch(base + 'ordinary', { headers: { Authorization: 'Bearer testtoken' } })).json(),
    { token: null, authorization: null })
  assert.deepEqual(await (await fetch(base + 'bearer', { headers: { Authorization: 'Bearer testtoken' } })).json(),
    { token: 'testtoken' })
  const duplicate = await new Promise((resolve, reject) => {
    const call = request(base + 'bearer', { headers: ['Host', `127.0.0.1:${address.port}`,
      'Authorization', 'Bearer one', 'Authorization', 'Bearer two'] }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))))
    })
    call.on('error', reject)
    call.end()
  })
  assert.deepEqual(duplicate, { token: null })
  const stream = await fetch(base + 'stream')
  assert.equal(stream.status, 201)
  assert.equal(await stream.text(), 'firstsecond')
  assert.equal((await fetch(base + 'limited', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"longer":1}' })).status, 413)
  await stopA()
  assert.throws(() => a.read())
  assert.throws(() => a.revision())
  assert.throws(() => a.update(value => { value.message = 'escaped' }))
  assert.deepEqual(b.read(), { message: 'B' })
  assert.equal((await fetch(base + 'bearer')).status, 404)
})


test('SDK rejects partial or malformed state revision capabilities and still loads unversioned old state', async t => {
  const make = state => createHost({ pluginState: { forPlugin: () => ({ read: () => ({}), update() {}, ...state }) } })
  for (const state of [{ revision() { return '1' } }, { readWithRevision() { return { revision: '1', state: {} } } }, { revision: 12 }]) {
    const probe = await make(state)
    t.after(() => probe.close())
    await assert.rejects(mountServerPlugin(probe, manifest('partial-state'), { id: 'partial-state', setup() { assert.fail('Setup was not permitted') } }))
  }
  const old = await make({})
  t.after(() => old.close())
  await mountServerPlugin(old, manifest('unversioned-state'), { id: 'unversioned-state', setup(ctx) {
    assert.equal(ctx.pluginState.revision, undefined)
    assert.equal(ctx.pluginState.readWithRevision, undefined)
  } })
})
