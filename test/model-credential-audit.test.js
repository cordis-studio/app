import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { beginModelCredentialAudit, createAuditedModelRoute, modelAuditOperation } from '../plugins/model-services/model-credential-audit.js'

test('audit accepts only route templates and records one actual completion without credentials', () => {
  assert.equal(modelAuditOperation('POST', 'v1/chat/completions'), 'model.serve')
  assert.equal(modelAuditOperation('GET', 'v1/audio/speech/tasks/:id'), 'model.serve')
  assert.equal(modelAuditOperation('GET', 'v1/models?token=secret'), null)
  assert.equal(modelAuditOperation('GET', 'v1/models/../../secret'), null)
  const records = []; let now = 100
  const finish = beginModelCredentialAudit({ getCredentials: () => ({ recordUsage: (...args) => records.push(args) }),
    credentialId: 'key-id', operation: modelAuditOperation('GET', 'v1/models'), clock: () => now })
  now = 150; finish(null); finish(200)
  assert.deepEqual(records, [['model-api', 'key-id', { operation: 'model.serve', status: null, durationMs: 50 }]])
  assert(!JSON.stringify(records).includes('token'))
})

test('host completion hook avoids duplicate audit; fallback waits for stream or abort', async () => {
  const routes = new Map(), records = [], details = new WeakMap(), abort = new AbortController()
  const credentials = { recordUsage: (...args) => records.push(args) }
  const route = createAuditedModelRoute({ register: (path, _options, handler) => routes.set(path, handler),
    identify: token => token === 'valid' ? 'key-id' : null, getCredentials: () => credentials, responseDetails: details })
  const response = (status, body) => { const result = { body }; details.set(result, { status, body }); return result }
  route('v1/models', { public: true, bearer: true }, () => response(403, { error: 'forbidden' }))
  let hostArgs
  const withHost = routes.get('v1/models')({ bearerToken: 'valid' }, { auditCredential: (...args) => { hostArgs = args; return true } })
  assert.deepEqual(hostArgs, ['model-api', 'key-id', 'model.serve'])
  assert.equal(withHost.body.error, 'forbidden'); assert.equal(records.length, 0)
  routes.get('v1/models')({ bearerToken: 'invalid' }, {})
  assert.equal(records.length, 0)
  routes.get('v1/models')({ bearerToken: 'valid' }, {})
  assert.equal(records.length, 1); assert.equal(records[0][2].status, 403)
  const stream = new Readable({ read() {} })
  route('v1/responses', { public: true, bearer: true, method: 'POST' }, () => response(200, stream))
  routes.get('v1/responses')({ bearerToken: 'valid' }, { signal: abort.signal })
  assert.equal(records.length, 1)
  abort.abort(); stream.destroy()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(records.length, 2); assert.equal(records[1][2].status, null)
})

test('audit failure, timing errors and invalid statuses never affect callers', () => {
  let now = 1
  const finish = beginModelCredentialAudit({ getCredentials: () => ({ recordUsage() { throw Error('unavailable') } }),
    credentialId: 'key-id', operation: modelAuditOperation('POST', 'v1/responses'), clock: () => now })
  now = 2; assert.doesNotThrow(() => finish(200))
  const records = []
  const ended = beginModelCredentialAudit({ getCredentials: () => ({ recordUsage: (...args) => records.push(args) }),
    credentialId: 'key-id', operation: modelAuditOperation('POST', 'v1/responses'), clock: () => now })
  ended(999)
  assert.equal(records[0][2].status, null)
  assert.equal(beginModelCredentialAudit({ getCredentials: () => null, credentialId: '', operation: 'x' }), null)
})
