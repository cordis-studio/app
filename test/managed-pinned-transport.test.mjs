import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as httpsServer } from 'node:https'
import { createServer as tcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { createPinnedTransport } from '../plugins/model-services/managed-pinned-transport.js'

const exec = promisify(execFile)
async function certificate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'managed-pinned-tls-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=loopback', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,digitalSignature,keyCertSign,cRLSign'])
  return { key: await readFile(key), cert: await readFile(cert), directory: dir }
}
async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }))
  return `https://127.0.0.1:${server.address().port}`
}

test('pinned requests retain headers, JSON, form-data, status and streamed responses', async t => {
  const identity = await certificate(t)
  let count = 0
  const server = httpsServer(identity, async (req, res) => {
    const bytes = []; for await (const chunk of req) bytes.push(chunk)
    const body = Buffer.concat(bytes).toString('utf8')
    assert.equal(req.headers.authorization, 'Bearer synthetic-only')
    assert.equal(req.headers['accept-encoding'], 'identity')
    count++
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n'); setTimeout(() => res.end('data: second\n\n'), 20)
    } else if (req.url === '/form') {
      assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/)
      assert.match(body, /fixture-file-content/)
      res.writeHead(201, { 'content-type': 'application/json', 'x-fixture': 'ok' }); res.end('{"created":true}')
    } else {
      assert.equal(body, '{"input":"synthetic"}')
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}')
    }
  })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: identity.cert }); t.after(() => transport.close())
  const headers = { Authorization: 'Bearer synthetic-only' }
  const json = await transport.fetch(origin + '/json', { method: 'POST', headers, body: '{"input":"synthetic"}' })
  assert.deepEqual(await json.json(), { ok: true })
  const form = new FormData(); form.set('file', new Blob(['fixture-file-content'], { type: 'text/plain' }), 'test.txt')
  const result = await transport.fetch(origin + '/form', { method: 'POST', headers, body: form })
  assert.equal(result.status, 201); assert.equal(result.headers.get('x-fixture'), 'ok'); assert.deepEqual(await result.json(), { created: true })
  const stream = await transport.fetch(origin + '/stream', { headers })
  assert.equal(await stream.text(), 'data: first\n\ndata: second\n\n')
  assert.equal(count, 3)
})

test('a listener with a different certificate receives no bearer or request body', async t => {
  const expected = await certificate(t), imposter = await certificate(t)
  let requests = 0
  const server = httpsServer(imposter, (_req, res) => { requests++; res.end('ok') })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: expected.cert }); t.after(() => transport.close())
  await assert.rejects(transport.fetch(origin + '/v8/management/credentials', {
    method: 'POST', headers: { Authorization: 'Bearer synthetic-only' }, body: 'synthetic-private-prompt',
  }))
  assert.equal(requests, 0)
})

test('a plain HTTP listener only receives TLS handshake bytes, never HTTP credentials or body', async t => {
  const identity = await certificate(t)
  const chunks = []
  const server = tcpServer(socket => {
    socket.on('data', chunk => { chunks.push(chunk); socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n') })
  })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: identity.cert }); t.after(() => transport.close())
  await assert.rejects(transport.fetch(origin + '/v8/management/credentials', {
    method: 'POST', headers: { Authorization: 'Bearer synthetic-only' }, body: 'synthetic-private-prompt',
  }))
  const captured = Buffer.concat(chunks).toString('latin1')
  assert(!captured.includes('synthetic-only')); assert(!captured.includes('synthetic-private-prompt'))
})

test('origin escape and redirects fail closed without reaching another listener', async t => {
  const identity = await certificate(t)
  let reached = 0
  const other = httpsServer(identity, (_req, res) => { reached++; res.end() })
  const otherOrigin = await listen(t, other)
  const server = httpsServer(identity, (_req, res) => { res.writeHead(302, { location: otherOrigin + '/steal' }); res.end() })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: identity.cert }); t.after(() => transport.close())
  await assert.rejects(transport.fetch(otherOrigin + '/bad', { headers: { Authorization: 'Bearer synthetic-only' } }))
  await assert.rejects(transport.fetch(origin + '/redirect', { headers: { Authorization: 'Bearer synthetic-only' } }), /redirect rejected/)
  assert.equal(reached, 0)
})

test('close interrupts an open stream and rejects later requests', async t => {
  const identity = await certificate(t)
  const server = httpsServer(identity, (_req, res) => { res.writeHead(200); res.write('partial') })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: identity.cert })
  const response = await transport.fetch(origin + '/stream')
  const reader = response.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'partial')
  transport.close()
  await assert.rejects(reader.read())
  await assert.rejects(transport.fetch(origin + '/again'), /transport closed/)
})


test('even a different certificate signed by the pinned certificate is rejected before HTTP', async t => {
  const root = await certificate(t), childDir = await mkdtemp(join(tmpdir(), 'managed-pinned-child-'))
  t.after(() => rm(childDir, { recursive: true, force: true }))
  const childKey = join(childDir, 'key.pem'), requestPath = join(childDir, 'request.pem'),
    childCert = join(childDir, 'cert.pem'), extensions = join(childDir, 'ext.cnf')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(extensions, 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n')
  await exec('/usr/bin/openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', childKey, '-out', requestPath, '-subj', '/CN=other-local-service'])
  await exec('/usr/bin/openssl', ['x509', '-req', '-in', requestPath, '-CA', join(root.directory, 'cert.pem'),
    '-CAkey', join(root.directory, 'key.pem'), '-CAcreateserial', '-sha256', '-out', childCert, '-days', '1', '-extfile', extensions])
  let requests = 0
  const server = httpsServer({ key: await readFile(childKey), cert: await readFile(childCert) }, (_req, res) => { requests++; res.end() })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: root.cert }); t.after(() => transport.close())
  await assert.rejects(transport.fetch(origin + '/request', { headers: { Authorization: 'Bearer synthetic-only' } }), /certificate mismatch/)
  assert.equal(requests, 0)
})

test('aborting an active response interrupts its body without reusing the connection', async t => {
  const identity = await certificate(t)
  const server = httpsServer(identity, (_req, res) => { res.writeHead(200); res.write('partial') })
  const origin = await listen(t, server)
  const transport = createPinnedTransport({ origin, certificate: identity.cert }); t.after(() => transport.close())
  const controller = new AbortController()
  const response = await transport.fetch(origin + '/stream', { signal: controller.signal })
  const reader = response.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'partial')
  controller.abort()
  await assert.rejects(reader.read())
})
