import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { registerPixAI } from './pixai.js'

function fixture() {
  const routes = new Map()
  const ctx = { route(path, options, handler) { routes.set(`${options.method ?? 'GET'} ${path}`, handler) } }
  const state = { credentialActive: true, groupActive: true, cancelCalled: false }
  const source = { id: 'pix', provider: 'pixai', enabled: true, baseUrl: 'https://api.pixai.art/v2/',
    credential: 'synthetic', capabilities: ['images'], models: ['100'] }
  const root = { pixaiLoraPolicyVersion: 1, upstreams: [source], jobs: [], records: [{ id: 'record', status: 'pending' }] }
  const fingerprint = createHash('sha256').update(source.baseUrl).update('\0').update(source.credential).digest('hex')
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }) }
  const h = {
    fail, send: (status, body) => ({ status, body }), errorPayload: code => ({ code }),
    publicError: error => ({ status: error.status ?? 500, code: error.code }),
    requireKey: () => state.credentialActive ? { id: 'key', ownerId: 'user' } : fail(401, 'invalid_api_key'),
    read: () => root, update: fn => fn(root),
    reserve: () => ({ source, keyId: 'key', ownerId: 'user', recordId: 'record' }),
    unknown: id => { const row = root.records.find(item => item.id === id); if (row?.status === 'pending') row.status = 'unknown' },
    settleMedia: () => {}, modelAllowed: () => state.groupActive,
    modelAclAllowed: () => true, sourceAllowed: () => state.groupActive,
    sourceExplicitAllowed: () => state.groupActive, sourceSupports: () => true,
    requestHeaders: () => ({}), timeoutSignal: signal => signal, maxRequestBytes: 1024,
    fetcher: async () => ({ ok: true }),
    readResponse: async () => ({ id: 'upstream-task', status: 'completed',
      outputs: { mediaIds: ['media'], mediaUrls: ['https://example.invalid/signed'] } }),
  }
  function register() { registerPixAI(ctx, h) }
  function addJob() {
    root.jobs.push({ id: 'local', upstreamId: 'upstream-task', sourceId: source.id, keyId: 'key', ownerId: 'user',
      sourceFingerprint: fingerprint, model: '100', modelDependencies: [], pixaiLoraAccess: 'scoped-v1',
      kind: 'pixai_image', status: 'running', createdAt: new Date().toISOString(), lastPolledAt: 0 })
  }
  return { routes, state, root, h, register, addJob }
}

for (const revoked of ['credentialActive', 'groupActive']) {
  test(`PixAI create settles but withholds completed outputs when ${revoked} is revoked during provider call`, async () => {
    const f = fixture()
    f.h.fetcher = async () => { f.state[revoked] = false; return { ok: true } }
    f.register()
    const response = await f.routes.get('POST v1/pixai/image/create')(
      { bearerToken: 'synthetic' }, { input: { modelVersionId: '100', prompt: 'test' } })
    assert.ok([401, 403, 404].includes(response.status), JSON.stringify(response))
    assert.equal(response.body?.outputs, undefined)
    assert.equal(f.root.records[0].status, 'completed')
    assert.equal(f.root.jobs.length, 1)
    assert.equal(f.root.jobs[0].status, 'completed')
  })
  test(`PixAI young-task 404 does not return local status after ${revoked} is revoked`, async () => {
    const f = fixture()
    f.addJob()
    f.h.fetcher = async () => {
      f.state[revoked] = false
      return { ok: false, status: 404, body: { cancel: async () => { f.state.cancelCalled = true } } }
    }
    f.register()
    const response = await f.routes.get('GET v1/pixai/tasks/:id')(
      { bearerToken: 'synthetic' }, { params: { id: 'local' } })
    assert.ok([401, 403, 404].includes(response.status), JSON.stringify(response))
    assert.notEqual(response.id, 'local')
    assert.equal(f.state.cancelCalled, true)
  })
}

test('PixAI completed create returns outputs while the credential and scope remain valid', async () => {
  const f = fixture()
  f.register()
  const response = await f.routes.get('POST v1/pixai/image/create')(
    { bearerToken: 'synthetic' }, { input: { modelVersionId: '100', prompt: 'test' } })
  assert.equal(response.status, 201)
  assert.deepEqual(response.body.outputs.mediaUrls, ['https://example.invalid/signed'])
  assert.equal(f.root.records[0].status, 'completed')
})
